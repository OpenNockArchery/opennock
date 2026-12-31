import {prepareOrderRecords} from './shooting-order';
import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Entry,Event,Grant,Group,Lane,LaneVisit,Preset,Round,User} from '../domain/types';
import {grantAllows,roundIdOf} from '../domain/types';
import {assignmentGuard,checkIndependentKeepers,revokeAssignment,validateActiveAssignment} from './assignment-lifecycle';
import {eligibleSelfScorers,validateScoringAccess} from './self-scoring';
import type {EventAction} from '../domain/event-management';
import {isClubKey,isClubTimestamp} from '../domain/clubs';
import {assignmentAt,setupDivision} from '../domain/assignments';
import {roundPolicy,roundsForEvent} from '../domain/rounds';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {replayEventCommand,commitEventCommand,type EventCommand} from './event-command';
import {get,id,now,site,type Aggregate,type Change,type Env,type Site} from './db';
import {loadRound,pinRound,planSaveRound,planChangeRound,roundGuards} from './rounds';
import {prepareRoundLaneVisits} from './round-lanes';
import {hostedConfig} from './hosted-auth';
import {readJson} from './request';
import {movedMessage,movedSince,picksSchema} from '../domain/group-picks';
import {settledRead,settledSave} from './settled-read';

const key=z.string().refine(isClubKey),version=z.number().int().nonnegative().safe(),reason=z.string().trim().min(1).max(2000),name=z.string().trim().min(1).max(200);
const base={commandId:z.uuid(),eventId:key,expectedGeneration:z.number().int().positive().safe()};
const roundSave=z.object({id:key,expectedVersion:version,name,presetId:key,presetVersion:z.number().int().positive().safe(),recordPolicy:z.enum(['single','double']),reason}).strict();
const roundState=z.object({roundId:key,expectedVersion:version,reason}).strict();
const roundPolicyInput=roundState.extend({policy:z.enum(['single','double'])}).strict();
const keys=z.array(key).max(1000).refine(items=>new Set(items).size===items.length);
const task=z.object({id:key,expectedVersion:version,roundId:key,userId:key,keeperId:key,entryIds:keys.refine(items=>items.length>0),slot:z.enum(['A','B']),mode:z.enum(['digital','paper']),selfScoring:z.literal(true).optional(),actions:z.array(z.enum(['score','check-in','assign-lane','correct'])).min(1).max(4).refine(items=>new Set(items).size===items.length),expiresAt:z.string().refine(isClubTimestamp),revoked:z.boolean(),reason}).strict();
const group=z.object({id:key,expectedVersion:version,name,laneId:key.nullable(),entryIds:keys,expectedAssignments:picksSchema.optional(),reason}).strict();
const starting=z.object({entryId:key,expectedVersion:version.refine(value=>value>0),groupId:key.nullable(),laneId:key.nullable(),reason}).strict();
export const eventPreparationCommandSchema=z.discriminatedUnion('kind',[
 z.object({...base,kind:z.literal('round-save'),input:roundSave}).strict(),z.object({...base,kind:z.literal('round-open'),input:roundState}).strict(),z.object({...base,kind:z.literal('round-close'),input:roundState}).strict(),z.object({...base,kind:z.literal('round-policy'),input:roundPolicyInput}).strict(),z.object({...base,kind:z.literal('task-save'),input:task}).strict(),z.object({...base,kind:z.literal('group-save'),input:group}).strict(),z.object({...base,kind:z.literal('entry-starting-assignment'),input:starting}).strict(),
]);
type Command=z.infer<typeof eventPreparationCommandSchema>;
function fail(message:string,status:400|403|409|413|503=400):never{throw new HTTPException(status,{message});}
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
function parse(input:unknown):Command{const result=eventPreparationCommandSchema.safeParse(input);if(!result.success)fail('Some preparation fields have an invalid format.');return result.data;}
function unlocked(ctx:EventAccessContext){if(['closed','published'].includes(ctx.event.body.status))fail('This event is locked. Use a reviewed ruling before changing preparation.',409);}
function exact(row:Aggregate<unknown>|null,expected:number){if((row?.version??0)!==expected)fail('This preparation record changed. Reload and review before saving.',409);}
export async function rows<T>(env:Env,state:Site,collection:string,eventId:string|null,limit=2000):Promise<Aggregate<T>[]>{
 const where=`generation=? AND collection=? AND deleted=0${eventId===null?'':' AND event_id=?'}`,values=[state.generation,collection,...(eventId===null?[]:[eventId])];
 const result=await env.DB.prepare(`WITH selected AS MATERIALIZED (
  SELECT id,version,length(CAST(body AS BLOB))*2 AS charged_bytes FROM aggregates WHERE ${where} ORDER BY id LIMIT ?
 ), budget AS (SELECT COUNT(*) AS row_count,COALESCE(SUM(charged_bytes),0) AS charged_bytes FROM selected)
 SELECT b.row_count,b.charged_bytes,a.generation,a.collection,a.id,a.version,a.body,a.deleted FROM budget b
 LEFT JOIN selected s ON b.row_count<=? AND b.charged_bytes<=?
 LEFT JOIN aggregates a ON a.generation=? AND a.collection=? AND a.id=s.id AND a.version=s.version AND a.deleted=0
 ORDER BY s.id`).bind(...values,limit+1,limit,2*1024*1024,state.generation,collection).all<Omit<Aggregate<T>,'body'>&{body:string|null;row_count:number;charged_bytes:number}>();
 const budget=result.results[0];if(!budget||budget.row_count>limit||budget.charged_bytes>2*1024*1024)fail('This preparation scope exceeds the bounded editor limit.',413);
 return result.results.filter((row):row is typeof row&{body:string}=>row.body!==null).map(row=>({generation:row.generation,collection:row.collection,id:row.id,version:row.version,deleted:row.deleted,body:JSON.parse(row.body) as T}));
}
const can=(ctx:EventAccessContext,action:EventAction)=>ctx.actions.includes(action);
function roundView(round:Round,version:number,ctx:EventAccessContext){const locked=['closed','published'].includes(ctx.event.body.status),ruling=!!round.sealedAt||round.status!=='draft';return {id:round.id,eventId:round.eventId,name:round.name,ordinal:round.ordinal,presetId:round.presetId,presetVersion:round.presetVersion,status:round.status,recordPolicy:roundPolicy(round),sealed:!!round.sealedAt,version,canSave:can(ctx,'prepare')&&!locked&&!ruling,canOpen:round.status!=='open'&&(round.status==='closed'?can(ctx,'rule'):!locked&&can(ctx,'prepare')),canClose:can(ctx,'prepare')&&!locked&&round.status==='open',canPolicy:ruling?can(ctx,'rule'):can(ctx,'prepare')&&!locked};}
function entryView(entry:Entry,version:number,editable:boolean){const {id,name,archerNumber,bow,division,status,groupId,laneId,distance,unit,face}=entry;return {id,name,archerNumber,bow,division,status,groupId,laneId,distance,...(unit?{unit}:{}),...(face?{face}:{}),version,canAssign:editable};}
function groupView(value:Group,version:number,editable:boolean){const {id,eventId,name,laneId,entryIds}=value;return {id,eventId,name,laneId,entryIds,version,canEdit:editable};}
function grantView(value:Grant,version:number){const {id,eventId,roundId,policyDeclarationId,userId,keeperId,keeperName,entryIds,slot,mode,selfScoring,actions,expiresAt,revoked}=value;return {id,eventId,...(roundId?{roundId}:{}),...(policyDeclarationId?{policyDeclarationId}:{}),userId,keeperId,keeperName,entryIds,slot,...(mode?{mode}:{}),...(selfScoring?{selfScoring}:{}),...(actions?{actions}:{}),expiresAt,revoked,version};}
async function stable(env:Env,ctx:EventAccessContext){const fresh=await authorizeEventAction(env.DB,ctx.state,ctx.user,ctx.event.id,ctx.required);if(!same(fresh.actions,ctx.actions)||!same(fresh.guard,ctx.guard))fail('Event permissions changed. Reload before continuing.',409);}
async function anyAccess(env:Env,state:Site,user:User,eventId:string){for(const action of ['prepare','assign-tasks','rule'] as const){try{return await authorizeEventAction(env.DB,state,user,eventId,action);}catch(error){if(!(error instanceof HTTPException)||error.status!==403)throw error;}}return fail('Current event preparation permission is required.',403);}
async function pinnedEntries(env:Env,state:Site,eventId:string):Promise<Set<string>>{
 const result=await env.DB.prepare(`SELECT DISTINCT entry_id AS id FROM aggregates WHERE generation=? AND event_id=? AND collection='scores' AND deleted=0
 UNION SELECT DISTINCT j.value AS id FROM aggregates g,json_each(g.body,'$.entryIds') j WHERE g.generation=? AND g.event_id=? AND g.collection='grants' AND g.deleted=0 AND (json_extract(g.body,'$.actions') IS NULL OR EXISTS(SELECT 1 FROM json_each(g.body,'$.actions') WHERE value IN ('score','correct')))
 UNION SELECT DISTINCT entry_id AS id FROM aggregates WHERE generation=? AND event_id=? AND collection='laneVisits' AND deleted=0 AND (COALESCE(json_extract(body,'$.firstEnd'),1)>1 OR json_extract(body,'$.kind')='visit') LIMIT 2001`).bind(state.generation,eventId,state.generation,eventId,state.generation,eventId).all<{id:string}>();if(result.results.length>2000)fail('This event exceeds the preparation editor limit.',413);return new Set(result.results.map(row=>row.id));
}
const ACCOUNT_PAGE=50;
async function accounts(env:Env,after=''){
 const values=(await env.DB.prepare(`SELECT u.id,u.name FROM "user" u JOIN members m ON m.user_id=u.id WHERE m.active=1${hostedConfig(env)?' AND u.emailVerified=1':''} AND u.id>? ORDER BY u.id LIMIT ?`).bind(after,ACCOUNT_PAGE+1).all<{id:string;name:string}>()).results;
 const page=values.slice(0,ACCOUNT_PAGE);return {accounts:page,accountsNext:values.length>ACCOUNT_PAGE?page.at(-1)!.id:null};
}
/** Task discovery is explicitly authorized independently of workspace administration.
 * It returns only active account identities and never person profiles or emails. */
export async function readEventPreparationAccounts(env:Env,user:User,eventId:string,input:unknown={}){
 const checked=z.object({after:key.optional()}).strict().safeParse(input);if(!checked.success)fail('Choose a valid account page.');
 const state=await site(env.DB),ctx=await authorizeEventAction(env.DB,state,user,eventId,'assign-tasks');
 const page=await accounts(env,checked.data.after);await stable(env,ctx);
 return {siteId:state.site_id,generation:state.generation,revision:state.revision,eventId,after:checked.data.after??null,...page};
}
export async function readEventPreparation(env:Env,user:User,eventId:string){
 const state=await site(env.DB),ctx=await anyAccess(env,state,user,eventId),preparation=can(ctx,'prepare')||can(ctx,'assign-tasks'),assign=can(ctx,'assign-tasks');
 const roundRows=await rows<Round>(env,state,'rounds',eventId,200),legacy=roundRows.some(row=>row.id===eventId)?null:await loadRound(env.DB,state,{eventId});
 const rounds=[...roundRows.map(row=>roundView(row.body,row.version,ctx)),...(legacy?[roundView(legacy.round,0,ctx)]:[])].sort((a,b)=>a.ordinal-b.ordinal||a.id.localeCompare(b.id));
 if(rounds.length>200)fail('This event exceeds the round editor limit.',413);
 const presets=(await rows<Preset>(env,state,'presets',null,500)).map(({body:p})=>({id:p.id,name:p.name,version:p.version,ends:p.ends,arrowsPerEnd:p.arrowsPerEnd,distance:p.distance,unit:p.unit,face:p.face,recordPolicy:p.recordPolicy}));
 const entryRows=preparation?await rows<Entry>(env,state,'entries',eventId):[],groupRows=preparation?await rows<Group>(env,state,'groups',eventId):[],pinned=preparation?await pinnedEntries(env,state,eventId):new Set<string>(),editable=can(ctx,'prepare')&&!['closed','published'].includes(ctx.event.body.status);
 const lockedGroups=new Set(groupRows.filter(group=>group.body.entryIds.some(id=>pinned.has(id))||entryRows.some(entry=>entry.body.groupId===group.id&&pinned.has(entry.id))).map(group=>group.id));
 const groups=groupRows.map(row=>groupView(row.body,row.version,editable&&!lockedGroups.has(row.id)));
 const lanes=preparation?(await rows<Lane>(env,state,'lanes',null,500)).map(({body:{id,name,distance,unit,face}})=>({id,name,distance,unit,face})):[],grants=assign?(await rows<Grant>(env,state,'grants',eventId)).map(row=>grantView(row.body,row.version)):[],choices=assign?await accounts(env):{accounts:[],accountsNext:null};
 const people=assign?(await env.DB.prepare(`SELECT p.id,json_extract(p.body,'$.name') AS name FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.deleted=0 AND EXISTS(SELECT 1 FROM aggregates e WHERE e.generation=p.generation AND e.collection='entries' AND e.event_id=? AND e.deleted=0 AND json_extract(e.body,'$.archerId')=p.id) ORDER BY p.id LIMIT 2001`).bind(state.generation,eventId).all<{id:string;name:string}>()).results:[];
 const keepers=people;if(keepers.length>2000)fail('The event keeper picker exceeds its bounded limit.',413);
 // Profile and membership changes need not advance the event revision. Read
 // eligibility after loading the account choices and before the access fence.
 const allowSelfScoring=ctx.event.body.allowSelfScoring===true;
 const eligible=assign&&allowSelfScoring?await eligibleSelfScorers(env,state,entryRows.map(row=>row.id)):new Map<string,string>();
 const entries=entryRows.map(row=>{
  const entry=entryView(row.body,row.version,editable&&!pinned.has(row.id)&&(!row.body.groupId||!lockedGroups.has(row.body.groupId)));
  const selfScorerId=eligible.get(row.id);return {...entry,...(selfScorerId?{selfScorerId}:{})};
 });
 await stable(env,ctx);return {siteId:state.site_id,generation:state.generation,revision:state.revision,eventId,eventStatus:ctx.event.body.status,allowSelfScoring,actions:ctx.actions,rounds,presets,entries,groups,lanes,grants,...choices,keepers};
}
/** Resolve requirements from the version the caller reviewed, so exact receipts remain replayable after later round changes. */
async function requiredActions(env:Env,state:Site,command:Command):Promise<EventAction[]>{
 if(command.kind==='task-save'){const old=command.input.expectedVersion>0?await env.DB.prepare("SELECT body FROM journal WHERE generation=? AND collection='grants' AND entity_id=? AND version=? AND deleted=0 ORDER BY seq DESC LIMIT 1").bind(state.generation,command.input.id,command.input.expectedVersion).first<{body:string}>():null;const before=old?JSON.parse(old.body) as Grant:null;return ['assign-tasks',...(command.input.actions.includes('correct')||before?.actions?.includes('correct')?['correct' as const]:[])];}
 if(command.kind==='round-open'||command.kind==='round-policy'){
  const current=await loadRound(env.DB,state,{eventId:command.eventId,roundId:command.input.roundId});if(!current)fail('Choose a round in this event.',403);let reviewed=current.round;
  if((current.stored?.version??0)!==command.input.expectedVersion){
   if(command.input.expectedVersion>0){const old=await env.DB.prepare(`SELECT body FROM journal WHERE generation=? AND collection='rounds' AND entity_id=? AND version=? AND deleted=0 ORDER BY seq DESC LIMIT 1`).bind(state.generation,command.input.roundId,command.input.expectedVersion).first<{body:string}>();if(old)reviewed=JSON.parse(old.body) as Round;}
   else{const old=await env.DB.prepare(`SELECT e.body FROM journal e WHERE e.generation=? AND e.collection='events' AND e.entity_id=? AND e.seq<(SELECT MIN(r.seq) FROM journal r WHERE r.generation=e.generation AND r.collection='rounds' AND r.entity_id=?) AND e.mutation_id<>(SELECT r.mutation_id FROM journal r WHERE r.generation=e.generation AND r.collection='rounds' AND r.entity_id=? ORDER BY r.seq LIMIT 1) ORDER BY e.seq DESC LIMIT 1`).bind(state.generation,command.eventId,command.input.roundId,command.input.roundId).first<{body:string}>();if(old)reviewed=roundsForEvent({},JSON.parse(old.body) as Event)[0];}
  }
  if(reviewed.eventId!==command.eventId)fail('Choose a round in this event.',403);
  return [command.kind==='round-policy'?(reviewed.sealedAt||reviewed.status!=='draft'?'rule':'prepare'):(reviewed.status==='closed'?'rule':'prepare')];
 }
 return ['prepare'];
}
async function taskPlan(env:Env,ctx:EventAccessContext,value:z.infer<typeof task>){
 const before=await get<Grant>(env.DB,ctx.state.generation,'grants',value.id);exact(before,value.expectedVersion);
 if(before&&(before.body.eventId!==ctx.event.id||before.body.userId!==value.userId||before.body.keeperId!==value.keeperId||before.body.slot!==value.slot||roundIdOf(before.body)!==value.roundId))fail('Task identity is fixed. Revoke it and create a new assignment.',403);
 if(before&&(before.body.mode??'digital')!==value.mode)fail('Task source mode is fixed. Revoke it and create a new assignment.');
 // Return the same explicit defaults the organizer reviewed, even when an
 // older assignment omitted them. Keep the audit and stored record exact.
 const record=(item:Grant)=>({
  audit:{kind:'event-task-saved',before:before?.body,after:item,reason:value.reason},
  result:{grant:grantView({...item,roundId:roundIdOf(item),mode:item.mode??'digital',actions:item.actions??['score']},(before?.version??0)+1)}
 });
 if(value.revoked){
  const item=revokeAssignment(before);
  return {ctx,changes:[{collection:'grants',id:item.id,before,body:item}],guards:[],...record(item)};
 }
 await validateActiveAssignment(env.DB,ctx.state,before,value);
 if(!before){const count=await env.DB.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE generation=? AND collection='grants' AND event_id=? AND deleted=0").bind(ctx.state.generation,ctx.event.id).first<{n:number}>();if((count?.n??0)>=2000)fail('This event has reached its task assignment limit.',413);}
 const context=await loadRound(env.DB,ctx.state,{eventId:ctx.event.id,roundId:value.roundId});if(!context)fail('Choose a round in this event.',403);
 const entries=await rows<Entry>(env,ctx.state,'entries',ctx.event.id);if(value.entryIds.some(id=>!entries.some(entry=>entry.id===id)))fail('Every assigned entry must belong to this event.',403);
 if(['closed','published'].includes(ctx.event.body.status)&&!value.actions.every(action=>action==='correct'))fail('The event is locked; only correction assignments or revocation are allowed.',409);
 const grantee=await env.DB.prepare(`SELECT u.id,u.name FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=? AND m.active=1${hostedConfig(env)?' AND u.emailVerified=1':''}`).bind(value.userId).first<{id:string;name:string}>();
 let keeperName:string,keeperAccount=false;
 if(!grantee)fail('Choose a current active account.',403);
 if(value.mode==='digital'&&value.actions.includes('score')){
  if(value.keeperId!==value.userId)fail('A digital keeper must be the assigned authenticated account.');
  keeperName=grantee.name;
 }else{
  const known=await env.DB.prepare(`SELECT u.name,1 AS account FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=? AND m.active=1${hostedConfig(env)?' AND u.emailVerified=1':''}
    UNION ALL SELECT json_extract(p.body,'$.name') AS name,0 AS account FROM aggregates p WHERE p.generation=? AND p.collection='people' AND p.id=? AND p.deleted=0
    AND EXISTS(SELECT 1 FROM aggregates e WHERE e.generation=p.generation AND e.collection='entries' AND e.event_id=? AND e.deleted=0 AND json_extract(e.body,'$.archerId')=p.id) LIMIT 1`)
    .bind(value.keeperId,ctx.state.generation,value.keeperId,ctx.event.id).first<{name:string;account:number}>();
  if(!known)fail('Choose an existing keeper for this event.',403);
  keeperName=known.name;keeperAccount=!!known.account;
 }
 const item:Grant={id:value.id,eventId:ctx.event.id,roundId:value.roundId,...(before?(before.body.policyDeclarationId?{policyDeclarationId:before.body.policyDeclarationId}:{}):{policyDeclarationId:context.round.policyDeclarations.at(-1)!.id}),userId:value.userId,keeperId:value.keeperId,keeperName,entryIds:value.entryIds,slot:value.slot,mode:value.mode,...(value.selfScoring?{selfScoring:true}:{}),actions:value.actions,expiresAt:value.expiresAt,revoked:false};
 let guard=await validateScoringAccess(env,ctx.state,item,entries.map(row=>row.body),ctx.guard);
 const capture=grantAllows(item,'score')||grantAllows(item,'correct'),changes:Change[]=[];
 if(grantAllows(item,'score')){
  if(context.round.status==='closed')fail('This round is closed. Use a correction assignment.',409);
  const declaration=context.round.policyDeclarations.find(d=>d.id===(item.policyDeclarationId??`${ctx.event.id}:initial`));if(!declaration)fail('The pinned task policy is unavailable.',409);if(item.slot==='B'&&declaration.policy==='single')fail('The pinned policy permits only one keeper. Record a policy ruling and create new access.');
  const grants=await rows<Grant>(env,ctx.state,'grants',ctx.event.id);
  guard=await checkIndependentKeepers(env.DB,ctx.state,item,grants.map(row=>row.body),guard);
 }
 if(capture)changes.push(...pinRound(context,true),...await prepareRoundLaneVisits(env.DB,ctx.state,context,item.entryIds,ctx.user));
 changes.push({collection:'grants',id:item.id,before,body:item},...await prepareOrderRecords(env.DB,ctx.state,item,ctx.user));
 ctx={...ctx,guard:assignmentGuard(env,before,item,keeperAccount,guard)};
 return {ctx,changes,guards:roundGuards(context),...record(item)};
}
async function startingVisits(env:Env,ctx:EventAccessContext,changes:Change[]):Promise<Change[]>{
 const changed=changes.filter(change=>change.collection==='entries');if(!changed.length)return [];
 const context=await loadRound(env.DB,ctx.state,{eventId:ctx.event.id});if(!context)fail('Starting round is unavailable.',409);
 const preset=await get<Preset>(env.DB,ctx.state.generation,'presets',`${context.round.presetId}@${context.round.presetVersion}`);if(!preset)fail('Starting rule version is unavailable.',409);
 const visits=(await rows<LaneVisit>(env,ctx.state,'laneVisits',ctx.event.id)).map(row=>row.body),result:Change[]=[];
 for(const change of changed){const entry=change.body as Entry;
  const pendingGroup=changes.find(candidate=>candidate.collection==='groups'&&candidate.id===entry.groupId),group=entry.groupId?(pendingGroup?.body as Group|undefined)??(await get<Group>(env.DB,ctx.state.generation,'groups',entry.groupId))?.body:undefined;
  if(entry.groupId&&(!group||group.eventId!==ctx.event.id))fail('The starting group is unavailable.',409);
  const laneId=group?group.laneId:entry.laneId,lane=laneId?await get<Lane>(env.DB,ctx.state.generation,'lanes',laneId):null;if(laneId&&!lane)fail('The starting lane is unavailable.',409);
  const current=assignmentAt({laneVisits:visits},{eventId:ctx.event.id,entryId:entry.id,end:1});if(current.status==='ambiguous')fail('The retained starting assignment is ambiguous. Use a reviewed effective movement.',409);
  const previous=current.status==='resolved'?current.visit:undefined;
  const visit:LaneVisit={id:id(),eventId:ctx.event.id,roundId:ctx.event.id,entryId:entry.id,groupId:entry.groupId,laneId,firstEnd:1,lastEnd:null,distance:entry.distance,unit:entry.unit??preset.body.unit,face:entry.face??lane?.body.face??preset.body.face,setup:{bow:entry.bow,division:setupDivision(entry,entry.division,previous),archerNumber:entry.archerNumber},sequence:(previous?.sequence??0)+1,...(previous?{previousVisitId:previous.id}:{}),at:now(),actorId:ctx.user.id,kind:'assignment',reason:'Reviewed starting assignment before capture access.'};
  result.push({collection:'laneVisits',id:visit.id,before:null,body:visit});
 }return result;
}
function replaceChange<T extends {id:string}>(changes:Change[],collection:string,row:Aggregate<unknown>|null,body:T){const existing=changes.find(change=>change.collection===collection&&change.id===body.id);if(existing)existing.body=body;else changes.push({collection,id:body.id,before:row,body});}
async function startingPlan(env:Env,ctx:EventAccessContext,command:Extract<Command,{kind:'group-save'|'entry-starting-assignment'}>){
 unlocked(ctx);const entryRows=await rows<Entry>(env,ctx.state,'entries',ctx.event.id),groupRows=await rows<Group>(env,ctx.state,'groups',ctx.event.id),pinned=await pinnedEntries(env,ctx.state,ctx.event.id),changes:Change[]=[];
 const laneId=command.input.laneId;if(laneId&&!await get<Lane>(env.DB,ctx.state.generation,'lanes',laneId))fail('Choose an existing lane.');
 const ensureEditable=(ids:string[])=>{if(ids.some(id=>pinned.has(id)))fail('Capture access or score history already pins this starting assignment. Use a reviewed effective movement.',409);};
 if(command.kind==='group-save'){
  const value=command.input,before=await get<Group>(env.DB,ctx.state.generation,'groups',value.id);if(before&&before.body.eventId!==ctx.event.id)fail('This group belongs to another event.',403);exact(before,value.expectedVersion);if(!before&&groupRows.length>=2000)fail('This event has reached its group limit.',413);
  if(value.entryIds.some(id=>!entryRows.some(row=>row.id===id)))fail('Every group entry must belong to this event.',403);
  if(entryRows.some(row=>row.body.groupId===value.id&&!value.entryIds.includes(row.id)))fail('Leaving a group requires an explicit next starting assignment first.',409);
  const moved=movedSince(entryRows.map(row=>row.body),value.id,value.entryIds,value.expectedAssignments);if(moved.length)fail(movedMessage(moved),409);
  const affected=[...new Set([...(before?.body.entryIds??[]),...value.entryIds,...entryRows.filter(row=>row.body.groupId===value.id).map(row=>row.id)])];ensureEditable(affected);
  const item:Group={id:value.id,eventId:ctx.event.id,name:value.name,laneId:value.laneId,entryIds:value.entryIds};replaceChange(changes,'groups',before,item);
  for(const row of entryRows.filter(row=>value.entryIds.includes(row.id))){
   if(row.body.groupId!==item.id||before?.body.laneId!==item.laneId){replaceChange(changes,'entries',row,{...row.body,groupId:item.id,laneId:null});
    if(row.body.groupId&&row.body.groupId!==item.id){const old=groupRows.find(group=>group.id===row.body.groupId);if(!old)fail('The prior group is unavailable.',409);const pending=changes.find(change=>change.collection==='groups'&&change.id===old.id);const body=(pending?.body??old.body) as Group;replaceChange(changes,'groups',old,{...body,entryIds:body.entryIds.filter(id=>id!==row.id)});}
   }
  }
 }else{
  const value=command.input,row=await get<Entry>(env.DB,ctx.state.generation,'entries',value.entryId);if(!row||row.body.eventId!==ctx.event.id)fail('Choose an entry in this event.',403);exact(row,value.expectedVersion);ensureEditable([row.id]);
  if(value.groupId&&value.laneId!==null)fail('A grouped entry inherits its group lane.');
  const target=value.groupId?groupRows.find(group=>group.id===value.groupId):undefined;if(value.groupId&&!target)fail('Choose a group in this event.',403);
  for(const group of groupRows.filter(group=>group.id===value.groupId||group.id===row.body.groupId))ensureEditable(group.body.entryIds);
  const body={...row.body,groupId:value.groupId,laneId:value.laneId};if(body.groupId===row.body.groupId&&body.laneId===row.body.laneId)fail('This starting assignment is already current.',409);replaceChange(changes,'entries',row,body);
  for(const group of groupRows){const members=group.id===value.groupId?(group.body.entryIds.includes(row.id)?group.body.entryIds:[...group.body.entryIds,row.id]):group.body.entryIds.filter(id=>id!==row.id);if(!same(members,group.body.entryIds))replaceChange(changes,'groups',group,{...group.body,entryIds:members});}
 }
 changes.push(...await startingVisits(env,ctx,changes));
 const changedEntries=changes.filter(change=>change.collection==='entries').map(change=>entryView(change.body as Entry,(change.before?.version??0)+1,true)),changedGroups=changes.filter(change=>change.collection==='groups').map(change=>groupView(change.body as Group,(change.before?.version??0)+1,!(change.body as Group).entryIds.some(id=>pinned.has(id))));
 const result=command.kind==='group-save'?{group:changedGroups.find(group=>group.id===command.input.id)!,entries:changedEntries}:{entry:changedEntries.find(entry=>entry.id===command.input.entryId)!,groups:changedGroups};
 return {changes,audit:{kind:'event-'+command.kind,reason:command.input.reason},result};
}
export async function saveEventPreparation(env:Env,user:User,eventId:string,input:unknown){
 const command=parse(input);if(command.eventId!==eventId)fail('This preparation command belongs to another event.',403);
 const state=await site(env.DB);if(command.expectedGeneration!==state.generation)fail('This preparation command belongs to another workspace generation.',409);
 await anyAccess(env,state,user,eventId);
 const required=await requiredActions(env,state,command),ctx=await authorizeEventAction(env.DB,state,user,eventId,required);
 const prior=await replayEventCommand(env,ctx,command as EventCommand);if(prior)return prior;
 if(command.kind==='task-save'){const plan=await taskPlan(env,ctx,command.input);return commitEventCommand(env,plan.ctx,command,plan);}
 if(command.kind==='group-save'||command.kind==='entry-starting-assignment'){const plan=await startingPlan(env,ctx,command);return commitEventCommand(env,ctx,command as EventCommand,plan);}
 const plan=command.kind==='round-save'?await planSaveRound(env,state,user,{id:command.input.id,expectedVersion:command.input.expectedVersion,name:command.input.name,presetId:command.input.presetId,presetVersion:command.input.presetVersion,recordPolicy:command.input.recordPolicy,eventId}):await planChangeRound(env,state,user,command.input.roundId,command.kind==='round-policy'?'policy':command.kind==='round-open'?'open':'close',command.kind==='round-policy'?{expectedVersion:command.input.expectedVersion,policy:command.input.policy,reason:command.input.reason}:{expectedVersion:command.input.expectedVersion,reason:command.input.reason},true);
 if(plan.round.eventId!==eventId)fail('This round belongs to another event.',403);if(!required.includes(plan.action))fail('This round change requires current ruling authority.',403);
 const eventChange=plan.changes.find(change=>change.collection==='events'&&change.id===eventId),projectionContext=eventChange?{...ctx,event:{...ctx.event,body:eventChange.body as Event,version:ctx.event.version+1}}:ctx;
 return commitEventCommand(env,ctx,command as EventCommand,{...plan,audit:{...plan.audit,reason:command.input.reason},result:{round:roundView(plan.round,plan.version,projectionContext)}});
}
export function eventPreparationRoutes(app:Hono<AppEnv>){
 app.get('/api/event-management/:eventId/operations/preparation',async c=>{if(Object.keys(c.req.query()).length)fail('Preparation query fields are not supported.');return c.json(await settledRead(c,user=>readEventPreparation(c.env,user,c.req.param('eventId'))));});
 app.get('/api/event-management/:eventId/operations/preparation/accounts',async c=>c.json(await settledRead(c,user=>readEventPreparationAccounts(c.env,user,c.req.param('eventId'),c.req.query()))));
 app.post('/api/event-management/:eventId/operations/preparation',settledSave(async c=>c.json(await saveEventPreparation(c.env,c.get('user'),c.req.param('eventId')!,await readJson(c.req.raw,450_000)))));
}
