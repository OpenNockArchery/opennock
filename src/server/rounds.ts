import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Event,Round,User} from '../domain/types';
import {roundIdOf} from '../domain/types';
import {roundPolicy,roundsForEvent} from '../domain/rounds';
import {hasRole} from './auth';
import {commit,earlierSave,get,id,now,site,type Aggregate,type AuditInput,type Change,type Env,type Guard,type Site} from './db';
import {readJson} from './request';
import {settledSave} from './settled-read';

function deny(message:string,status:400|403|404|409=400):never{throw new HTTPException(status,{message});}
const key=z.string().min(1).max(200),version=z.number().int().nonnegative();
const edit=z.object({id:key,eventId:key,name:z.string().trim().min(1).max(200),presetId:key,presetVersion:z.number().int().positive(),recordPolicy:z.enum(['single','double']),expectedVersion:version.default(0)}).strict();
const policyInput=z.object({expectedVersion:version,policy:z.enum(['single','double']),reason:z.string().trim().min(1).max(2000)}).strict();
const stateInput=z.object({expectedVersion:version,reason:z.string().trim().min(1).max(2000).optional()}).strict();
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const result=schema.safeParse(input);if(!result.success)deny('Invalid round fields.');return result.data;}
function admin(user:User){if(!hasRole(user,'admin'))deny('Administrator access is required.',403);}

export interface RoundContext {round:Round; stored:Aggregate<Round>|null; event:Aggregate<Event>}
export function storedRoundContext(event:Aggregate<Event>,stored:Aggregate<Round>):RoundContext|null{
  return stored.body.eventId===event.id?{event,stored,round:stored.body}:null;
}
/** Legacy compatibility never mutates an operation, its receipt hash or its original key. */
export async function loadRound(db:D1Database,state:Site,ref:{eventId:string;roundId?:string}):Promise<RoundContext|null>{
  const event=await get<Event>(db,state.generation,'events',ref.eventId);if(!event)return null;
  const stored=await get<Round>(db,state.generation,'rounds',roundIdOf(ref));
  if(stored)return storedRoundContext(event,stored);
  if(roundIdOf(ref)!==event.id)return null;
  const round=roundsForEvent({},event.body)[0];
  const first=await db.prepare(`SELECT seq,at FROM journal WHERE generation=? AND collection='grants'
    AND json_extract(body,'$.eventId')=? AND (json_extract(body,'$.actions') IS NULL OR EXISTS(SELECT 1 FROM json_each(json_extract(body,'$.actions')) WHERE value='score'))
    ORDER BY seq LIMIT 1`).bind(state.generation,event.id).first<{seq:number;at:string}>();
  if(first){
    round.sealedAt=first.at;
    const history=await db.prepare(`SELECT body FROM journal WHERE generation=? AND collection='events' AND entity_id=?
      AND (seq>=? OR seq=(SELECT MAX(seq) FROM journal WHERE generation=? AND collection='events' AND entity_id=? AND seq<?)) ORDER BY seq`)
      .bind(state.generation,event.id,first.seq,state.generation,event.id,first.seq).all<{body:string}>();
    const signatures=new Set([...history.results.map(row=>JSON.parse(row.body) as Event),event.body].map(e=>JSON.stringify([e.presetId,e.presetVersion,e.recordPolicy])));
    if(signatures.size>1)round.legacyCaptureAmbiguous=true;
  }else if(event.body.status==='draft')round.status='draft';
  return {round,stored:null,event};
}
export function roundGuards(context:RoundContext):Guard[]{return [{collection:'events',id:context.event.id,version:context.event.version},...(context.stored?[{collection:'rounds',id:context.stored.id,version:context.stored.version}]:[])];}
export function pinRound(context:RoundContext,seal=false):Change[]{
  if(context.stored&&(!seal||context.round.sealedAt&&context.round.status!=='draft'))return [];
  return [{collection:'rounds',id:context.round.id,before:context.stored,body:{...context.round,...(seal?{sealedAt:context.round.sealedAt??now(),status:context.round.status==='draft'?'open':context.round.status}:{})}}];
}

export interface RoundPlan {round:Round;version:number;changes:Change[];guards:Guard[];audit:AuditInput;action:'prepare'|'rule'}
/** Authorization belongs to the caller. Commit the plan with its original site revision and current authority guard. */
export async function planSaveRound(env:Env,state:Site,user:User,input:unknown):Promise<RoundPlan>{
  const value=parse(edit,input),event=await get<Event>(env.DB,state.generation,'events',value.eventId);
  if(!event)deny('Event not found.',404);
  if(value.id!==event.id&&await get(env.DB,state.generation,'events',value.id))deny('This identity is reserved for another event\'s original round.');
  if(['published','closed'].includes(event.body.status))deny('This event is locked.',409);
  if(!await get(env.DB,state.generation,'presets',`${value.presetId}@${value.presetVersion}`))deny('Choose an existing rule version.');
  const existing=await loadRound(env.DB,state,{eventId:value.eventId,roundId:value.id});
  if(await get(env.DB,state.generation,'rounds',value.id)&&!existing)deny('This round belongs to another event.');
  if((existing?.stored?.version??0)!==value.expectedVersion)deny('This round changed. Refresh before saving.',409);
  if(existing&&(existing.round.sealedAt||existing.round.status!=='draft'))deny('Prepared round rules are pinned. Create a new round or record a policy ruling.',409);
  const ordinal=await env.DB.prepare("SELECT MAX(CAST(json_extract(body,'$.ordinal') AS INTEGER)) AS maximum,COUNT(*) AS count FROM aggregates WHERE generation=? AND collection='rounds' AND event_id=? AND deleted=0").bind(state.generation,value.eventId).first<{maximum:number|null;count:number}>();if(!existing&&(ordinal?.count??0)+1+(value.id!==event.id&&!await get(env.DB,state.generation,'rounds',event.id)?1:0)>200)deny('This event has reached the round limit.',409);const at=now();
  const declaration={id:id(),policy:value.recordPolicy,kind:'initial' as const,effectiveAt:at,actorId:user.id,scope:'whole-round' as const};
  const declarations=existing?[...existing.round.policyDeclarations]:[declaration];
  if(existing&&roundPolicy(existing.round)!==value.recordPolicy)deny('Use the reasoned policy override action to change record policy.');
  const round:Round={...(existing?.round.classificationPolicy?{classificationPolicy:existing.round.classificationPolicy}:{}),id:value.id,eventId:value.eventId,name:value.name,ordinal:existing?.round.ordinal??Math.max(1,ordinal?.maximum??1)+1,presetId:value.presetId,presetVersion:value.presetVersion,status:'draft',policyDeclarations:declarations};
  const legacy=await loadRound(env.DB,state,{eventId:value.eventId});
  const changes:Change[]=[...(legacy&&legacy.round.id!==round.id?pinRound(legacy):[]),{collection:'rounds',id:round.id,before:existing?.stored??null,body:round}];
  return {round,version:(existing?.stored?.version??0)+1,changes,guards:[{collection:'events',id:event.id,version:event.version}],audit:{kind:existing?'round-updated':'round-created',before:existing?.round,after:round},action:'prepare'};
}
/** A retry after a lost reply gets the receipt of the save it repeats. */
async function orEarlier<T>(save:()=>Promise<T>,earlier:()=>Promise<T|null>):Promise<T>{
  try{return await save();}
  catch(error){const saved=error instanceof HTTPException&&error.status===409?await earlier():null;if(saved)return saved;throw error;}
}
export async function saveRound(env:Env,user:User,input:unknown){
  admin(user);const state=await site(env.DB);
  return orEarlier(async()=>{
    const plan=await planSaveRound(env,state,user,input);
    if(!await commit(env.DB,state,user,plan.changes,plan.audit,plan.guards,undefined,state.revision))deny('The round or event changed. Refresh before saving.',409);
    return {round:{...plan.round,_version:plan.version}};
  },async()=>{
    const value=parse(edit,input);
    for(const kind of value.expectedVersion?['round-updated']:['round-created','round-updated']){
      const round=await earlierSave<Round>(env.DB,state,user,kind,{collection:'rounds',id:value.id,expectedVersion:value.expectedVersion},saved=>saved.eventId===value.eventId&&saved.name===value.name&&
        saved.presetId===value.presetId&&saved.presetVersion===value.presetVersion&&roundPolicy(saved)===value.recordPolicy);
      if(round)return {round};
    }
    return null;
  });
}
export async function planChangeRound(env:Env,state:Site,user:User,roundId:string,action:'open'|'close'|'policy',input:unknown,allowClosedEvent=false):Promise<RoundPlan>{
  const policyValue=action==='policy'?parse(policyInput,input):undefined,value=policyValue??parse(stateInput,input);
  const stored=await get<Round>(env.DB,state.generation,'rounds',roundId),eventId=stored?.body.eventId??roundId;
  const context=await loadRound(env.DB,state,{eventId,roundId});if(!context)deny('Round not found.',404);
  if((context.stored?.version??0)!==value.expectedVersion)deny('This round changed. Review the current version.',409);
  if(context.event.body.status==='closed'&&(!allowClosedEvent||action==='close'))deny('The event is closed.',409);
  const required:RoundPlan['action']=(action==='policy'&&(!!context.round.sealedAt||context.round.status!=='draft')||action==='open'&&(context.round.status==='closed'||['closed','published'].includes(context.event.body.status)))?'rule':'prepare';
  const at=now(),round:Round={...context.round},changes:Change[]=[];
  let reason:string|undefined,kind=`round-${action}`;
  if(policyValue){
    if(roundPolicy(round)===policyValue.policy)deny('The selected policy is already current.');
    if(round.policyDeclarations.length>=200)deny('This round has reached its policy history limit.',409);
    reason=policyValue.reason;const ruling=!!round.sealedAt||round.status!=='draft';
    kind=ruling?'round-policy-ruling':'round-policy-override';
    round.policyDeclarations=[...round.policyDeclarations,{id:id(),policy:policyValue.policy,kind:ruling?'ruling':'override',effectiveAt:at,actorId:user.id,reason,scope:'whole-round'}];
    if(ruling){round.sealedAt??=at;round.status='open';delete round.publication;}
    if(['published','closed'].includes(context.event.body.status))changes.push({collection:'events',id:eventId,before:context.event,body:{...context.event.body,status:'review',publication:undefined}});
  }else if(action==='open'){
    if(round.status==='open')deny('This round is already open.',409);
    if(round.status==='closed'){
      if(!value.reason)deny('Reopening a closed round requires a reason.');
      reason=value.reason;kind='round-reopened';delete round.publication;
      if(['published','closed'].includes(context.event.body.status))changes.push({collection:'events',id:eventId,before:context.event,body:{...context.event.body,status:'review',publication:undefined}});
    }
    round.status='open';round.sealedAt??=at;
  }else if(action==='close'){
    if(round.status!=='open')deny('Only an open round can be closed.',409);
    round.status='closed';
  }
  changes.push({collection:'rounds',id:round.id,before:context.stored,body:round});
  return {round,version:(context.stored?.version??0)+1,changes,guards:roundGuards(context),audit:{kind,before:context.round,after:round,reason},action:required};
}
export async function changeRound(env:Env,user:User,roundId:string,action:'open'|'close'|'policy',input:unknown){
  admin(user);const state=await site(env.DB);
  return orEarlier(async()=>{
    const plan=await planChangeRound(env,state,user,roundId,action,input);
    if(!await commit(env.DB,state,user,plan.changes,plan.audit,plan.guards,undefined,state.revision))deny('The round changed during review. Refresh before applying.',409);
    return {round:{...plan.round,_version:plan.version}};
  },async()=>{
    const value=action==='policy'?parse(policyInput,input):parse(stateInput,input),policy='policy' in value?value.policy:undefined;
    for(const kind of action==='policy'?['round-policy-override','round-policy-ruling']:action==='open'?['round-open','round-reopened']:['round-close']){
      const round=await earlierSave<Round>(env.DB,state,user,kind,{collection:'rounds',id:roundId,expectedVersion:value.expectedVersion},(saved,reason)=>
        (reason??undefined)===(kind==='round-open'||kind==='round-close'?undefined:value.reason)&&(!policy||roundPolicy(saved)===policy));
      if(round)return {round};
    }
    return null;
  });
}
export function roundRoutes(app:Hono<AppEnv>){
  app.post('/api/rounds',settledSave(async c=>c.json(await saveRound(c.env,c.get('user'),await readJson(c.req.raw,20_000)))));
  for(const action of ['open','close','policy'] as const)app.post(`/api/rounds/:id/${action}`,settledSave(async c=>c.json(await changeRound(c.env,c.get('user'),c.req.param('id')!,action,await readJson(c.req.raw,5000)))));
}
