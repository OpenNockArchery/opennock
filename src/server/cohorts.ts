import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Bootstrap,Cohort,CohortDefinition,CohortRevision,User,Round} from '../domain/types';
import {latestMembership,evaluateComparisonView,validateComparisonViewDefinition,type CohortMembership,type ComparisonView,type ComparisonViewDefinition} from '../domain/cohorts';
import {validateAnalysisMetrics} from '../domain/analysis';
import {cohortDefinitionSchema,cohortSchema} from './cohort-metadata-schema';
import {cohortMembershipSchema,comparisonViewDefinitionSchema,comparisonViewSchema} from './cohorts-schema';
import {coachingRoster,rosterPermissions} from './clubs';
import {coachingSnapshot} from './coaching';
import {canManageProgress,canUseComparisonDefinition,filterBootstrap} from './access';
import {hasRole,userFromId} from './auth';
import {commit,get,hash,now,site,type Env,type Change,type Site,type AuthorizationGuard} from './db';
import {loadRound,pinRound} from './rounds';
import {readJson} from './request';
import {settled,settledSave} from './settled-read';

const key=z.string().min(1).max(200).refine(value=>value.trim()===value,'Stable identities cannot contain surrounding whitespace.'),version=z.number().int().nonnegative(),reason=z.string().trim().min(1).max(2000);
function fail(message:string,status:400|403|404|409=400):never{throw new HTTPException(status,{message});}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const parsed=schema.safeParse(input);if(!parsed.success)fail('Some coaching team or comparison fields have an invalid format.');return parsed.data;}
function admin(user:User){if(!hasRole(user,'admin'))fail('Administrator access is required to change coaching teams or membership.',403);}
function bounded(value:unknown){if(new TextEncoder().encode(JSON.stringify(value)).byteLength>900_000)fail('This history exceeds the local review size limit. No changes were made.');}
function sameGeneration(a:number,b:number){if(a!==b)fail('The site was restored. Reload before retrying this command.',409);}
const canonical=<T>(value:T):T=>JSON.parse(JSON.stringify(value));
function definitionOf(cohort:Cohort):CohortDefinition{return {name:cohort.name,archerIds:cohort.archerIds,coachIds:cohort.coachIds};}
async function viewAccess(env:Env,state:Site,user:User,data:Bootstrap,definitions:ComparisonViewDefinition[]):Promise<AuthorizationGuard|undefined>{
 const clubs=definitions.flatMap(d=>d.population.kind==='club'?[d.population.clubId]:[]);
 const rosters=clubs.length?await rosterPermissions(env.DB,state,user):undefined;
 if(!definitions.every(d=>canUseComparisonDefinition(user,data,d,rosters)))fail('Current coaching access is required for every selection in this comparison.',403);
 // The commit already checks the workspace revision, roles and session. An
 // expiring roster grant can lapse without a revision, even during a save.
 const deadline=clubs.map(id=>rosters?.get(id)).filter((date):date is string=>!!date).sort()[0];
 return deadline?{conditions:["julianday(?)>julianday('now')"],values:[deadline]}:undefined;
}

async function unchanged(env:Env,state:Site){
 const latest=await site(env.DB);
 if(latest.site_id!==state.site_id||latest.generation!==state.generation||latest.revision!==state.revision)fail('The workspace changed. Reload the comparison.',409);
}

export async function saveCohort(env:Env,user:User,input:unknown){
 admin(user);
 const value=parse(cohortDefinitionSchema.extend({id:key,commandId:key,expectedVersion:version,reason:z.string().trim().max(2000).default('')}).strict(),input),{state,data}=await coachingSnapshot(env,user);
 const definition=definitionOf(value),fingerprint=await hash(JSON.stringify(value)),before=await get<Cohort>(env.DB,state.generation,'cohorts',value.id);
 const replay=async()=>{const current=await coachingSnapshot(env,user);sameGeneration(state.generation,current.state.generation);admin(user);const prior=await get<Cohort>(env.DB,current.state.generation,'cohorts',value.id),found=prior?.body.history?.find(h=>h.id===value.commandId);if(!found)return null;if(found.actorId!==user.id||found.requestHash!==fingerprint)fail('This cohort command already identifies different content.',409);return {cohort:{...prior!.body,_version:prior!.version}};};
 if(before?.body.history?.some(h=>h.id===value.commandId))return (await replay())!;
 if((before?.version??0)!==value.expectedVersion)fail('This team changed. Review its latest scope before saving.',409);
 if(before&&!value.reason)fail('Explain the change to this team or coaching access.');
 if(value.archerIds.some(id=>!data.people.some(person=>person.id===id)))fail('Choose existing archers for current coaching access.');
 for(const id of value.coachIds){const coach=await userFromId(env.DB,id);if(!coach||!hasRole(coach,'coach'))fail('Choose active members with the coach role.');}
 const history:CohortRevision[]=before?.body.history??(before?[{id:`legacy:${await hash(before.id)}`,version:before.version,at:null,actorId:null,reason:'Original scope retained; its earlier author and date were not captured.',requestHash:'legacy',definition:definitionOf(before.body),legacy:true}]:[]);
 if(history.length>=200)fail('This team has reached the local revision limit. Its history is retained.');
 const cohort:Cohort=canonical({id:value.id,...definition,revision:(before?.version??0)+1,history:[...history,{id:value.commandId,version:(before?.version??0)+1,at:now(),actorId:user.id,reason:value.reason||'Initial coaching team and access scope',requestHash:fingerprint,definition}]});bounded(cohort);parse(cohortSchema,cohort);
 let saved:boolean;try{saved=await commit(env.DB,state,user,[{collection:'cohorts',id:cohort.id,before,body:cohort}],{kind:'coaching-team-scope-saved',before:before?.body,after:cohort,reason:value.reason||undefined},[],undefined,state.revision);}catch(error){const raced=await replay();if(raced)return raced;throw error;}
 if(!saved){const raced=await replay();if(raced)return raced;fail('The team or permissions changed. Review before saving.',409);}
 return {cohort:{...cohort,_version:(before?.version??0)+1}};
}

export async function declareMembership(env:Env,user:User,input:unknown):Promise<{membership:CohortMembership}>{
 admin(user);
 const value=parse(z.object({id:key,cohortId:key,archerId:key,effectiveOn:z.iso.date(),member:z.boolean(),reason,expectedPreviousId:key.nullable(),expectedRevision:version}).strict(),input),{state,data}=await coachingSnapshot(env,user),fingerprint=await hash(JSON.stringify(value));
 if(!data.cohorts.some(c=>c.id===value.cohortId)||!data.people.some(p=>p.id===value.archerId))fail('Choose an existing coaching team and archer.');
 const replay=async()=>{const current=await coachingSnapshot(env,user);sameGeneration(state.generation,current.state.generation);admin(user);const prior=await get<CohortMembership>(env.DB,current.state.generation,'cohortMemberships',value.id);if(!prior)return null;if(prior.body.actorId!==user.id||prior.body.requestHash!==fingerprint)fail('This membership command already identifies different content.',409);return {membership:prior.body};};
 if(await get(env.DB,state.generation,'cohortMemberships',value.id))return (await replay())!;
 if(state.revision<value.expectedRevision)fail('The site changed. Review membership before retrying.',409);
 const latest=latestMembership(data.cohortMemberships??[],value);if(latest.status==='ambiguous')fail('Membership history needs review.',409);
 const previous=latest.status==='resolved'?latest.membership:undefined;
 if((previous?.id??null)!==value.expectedPreviousId)fail('Membership changed. Review its latest declaration.',409);
 if(previous&&value.effectiveOn<previous.effectiveOn)fail('A new membership declaration cannot rewrite an earlier effective date.');
 const membership:CohortMembership=canonical({id:value.id,cohortId:value.cohortId,archerId:value.archerId,effectiveOn:value.effectiveOn,member:value.member,sequence:(previous?.sequence??0)+1,...(previous?{previousId:previous.id}:{}),actorId:user.id,at:now(),reason:value.reason,requestHash:fingerprint});parse(cohortMembershipSchema,membership);
 let saved:boolean;try{saved=await commit(env.DB,state,user,[{collection:'cohortMemberships',id:membership.id,before:null,body:membership}],{kind:'cohort-membership-declared',before:previous,after:membership,reason:value.reason},[],undefined,state.revision);}catch(error){const raced=await replay();if(raced)return raced;throw error;}
 if(!saved){const raced=await replay();if(raced)return raced;fail('Membership or permissions changed. Review before retrying.',409);}
 return {membership};
}

export async function saveComparisonView(env:Env,user:User,input:unknown){
 const value=parse(z.object({id:key,commandId:key,expectedVersion:version,name:z.string().trim().min(1).max(200),definition:comparisonViewDefinitionSchema,reason:z.string().trim().max(2000).default('')}).strict(),input),{state,data}=await coachingSnapshot(env,user);
 const fingerprint=await hash(JSON.stringify(value)),before=await get<ComparisonView>(env.DB,state.generation,'comparisonViews',value.id);
 if(before&&before.body.authorId!==user.id)fail('Only the author can revise this saved comparison.',403);
 const check=(state:Site,data:Bootstrap,previous?:ComparisonView)=>viewAccess(env,state,user,data,[value.definition,...(previous?.history??[]).map(h=>h.definition)]);
 const authorization=await check(state,data,before?.body);
 const replay=async()=>{
  const current=await coachingSnapshot(env,user);sameGeneration(state.generation,current.state.generation);
  const prior=await get<ComparisonView>(env.DB,current.state.generation,'comparisonViews',value.id);
  const found=prior?.body.history.find(h=>h.id===value.commandId);
  if(prior&&prior.body.authorId!==user.id||found&&found.actorId!==user.id)fail('This comparison belongs to another author.',403);
  await check(current.state,current.data,prior?.body);
  if(!prior||!found)return null;
  if(found.requestHash!==fingerprint)fail('This comparison command already identifies different content.',409);
  await unchanged(env,current.state);
  return {view:{...prior.body,_version:prior.version}};
 };
 if(before?.body.history.some(h=>h.id===value.commandId))return (await replay())!;
 if((before?.version??0)!==value.expectedVersion)fail('This comparison changed. Your draft is retained; review the latest version.',409);
 if(before&&!value.reason)fail('Explain the comparison revision.');
 const issues=validateComparisonViewDefinition(value.definition),preset=data.presets.find(p=>p.id===value.definition.setup.presetId&&p.version===value.definition.setup.presetVersion);
 if(!preset)fail('Pin an existing scoring rule version.');
 issues.push(...validateAnalysisMetrics(value.definition.metrics,preset));
 if(issues.length)fail(issues.join(' '));
 if((before?.body.history.length??0)>=200)fail('This comparison has reached the local revision limit. Its history is retained.');
 // An explicit view must remain restorable even when the first round is still
 // represented by the bounded legacy event projection. Persist that same context.
 const roundChanges:Change[]=[],seenRounds=new Set<string>();
 if(value.definition.selection.kind==='explicit')for(const ref of value.definition.selection.rounds){
  if(seenRounds.has(ref.roundId))continue;seenRounds.add(ref.roundId);
  const round=data.rounds?.find(r=>r.id===ref.roundId&&r.eventId===ref.eventId) as (Round&{_version?:number})|undefined;
  if(round?._version!==0)continue;
  const context=await loadRound(env.DB,state,ref);if(!context)fail('A selected round changed. Review before saving.',409);
  roundChanges.push(...pinRound(context));
 }

 const at=now(),view:ComparisonView=canonical({id:value.id,name:value.name,authorId:user.id,authorName:before?.body.authorName??user.name,createdAt:before?.body.createdAt??at,updatedAt:at,revision:(before?.version??0)+1,definition:value.definition,history:[...(before?.body.history??[]),{id:value.commandId,version:(before?.version??0)+1,name:value.name,at,actorId:user.id,actorName:user.name,reason:value.reason||'Initial comparison definition',requestHash:fingerprint,definition:value.definition}]});bounded(view);parse(comparisonViewSchema,view);
 // Only the author reads a saved comparison. Administrators can read the audit,
 // so it records the save without the name, definition or reason.
 let saved:boolean;try{saved=await commit(env.DB,state,user,[...roundChanges,{collection:'comparisonViews',id:view.id,before,body:view}],{kind:'coaching-comparison-saved'},[],undefined,state.revision,[],authorization);}catch(error){const raced=await replay();if(raced)return raced;throw error;}
 if(!saved){const raced=await replay();if(raced)return raced;fail('The comparison or coaching permissions changed. Review before retrying.',409);}
 return {view:{...view,_version:(before?.version??0)+1}};
}

export function cohortRoutes(app:Hono<AppEnv>){
 app.post('/api/coaching/cohorts',settledSave(async c=>c.json(await saveCohort(c.env,c.get('user'),await readJson(c.req.raw)))));
 app.post('/api/coaching/membership',settledSave(async c=>c.json(await declareMembership(c.env,c.get('user'),await readJson(c.req.raw)))));
 app.post('/api/coaching/views',settledSave(async c=>c.json(await saveComparisonView(c.env,c.get('user'),await readJson(c.req.raw)))));
 app.get('/api/coaching/club-roster',settled(async c=>{
  const user=c.get('user'),clubId=parse(key,c.req.query('clubId')),state=await site(c.env.DB);
  return c.json(await coachingRoster(c.env.DB,state,user,clubId));
 }));
 app.get('/api/coaching/comparison',settled(async c=>{
  const user=c.get('user'),{state,data}=await coachingSnapshot(c.env,user);
  const candidate=data.comparisonViews?.find(v=>v.authorId===user.id&&v.id===c.req.query('viewId'));
  const rosters=candidate?.history.some(h=>h.definition.population.kind==='club')?await rosterPermissions(c.env.DB,state,user):undefined;
  const filtered=filterBootstrap(data,user,rosters),view=filtered.comparisonViews?.find(v=>v.id===candidate?.id);
  if(!view)fail('Saved comparison is unavailable.',404);
  const population=view.definition.population;
  const clubRoster=population.kind==='club'?await coachingRoster(c.env.DB,state,user,population.clubId):undefined;
  if(rosters)await unchanged(c.env,state);
  const comparison=evaluateComparisonView(view.definition,filtered,{
   archerIds:filtered.people.filter(p=>canManageProgress(user,p,data)).map(p=>p.id),
   cohortIds:filtered.cohorts.map(c=>c.id),clubRoster
  });
  return c.json({viewId:view.id,definitionVersion:view.revision,definition:view.definition,comparison});
 }));
}
