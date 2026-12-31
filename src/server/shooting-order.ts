import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Entry,Event,Grant,Preset,Round,User} from '../domain/types';
import {grantAllows,roundIdOf} from '../domain/types';
import {canonicalOrderJSON,orderPreferenceKey,orderScopeKey,orderRecordSchema,orderSettingsCommandSchema,orderSettingsReceiptSchema,type OrderPreference,type OrderRecord,type OrderScope,type OrderSettingsCommand,type OrderSettingsReceipt} from '../domain/shooting-order';
import {commit,get,hash,now,site,type AuthorizationGuard,type Change,type Env,type Site} from './db';
import {validateScoringAccess} from './self-scoring';
import {currentScoringAssignment} from './access';
import {readJson} from './request';
import {settledSave} from './settled-read';

function deny(message:string,status:400|403|409|413|503=409):never{throw new HTTPException(status,{message});}
const source=(grant:Grant):OrderScope['source']=>grant.mode==='paper'?'paper':'digital';
const scopeOf=(grant:Grant,entryId:string):OrderScope=>({eventId:grant.eventId,roundId:roundIdOf(grant),entryId,keeperId:grant.keeperId,slot:grant.slot,source:source(grant)});
const prefId=async(keeperId:string,archerId:string)=>`order-preference:${await hash(orderPreferenceKey({keeperId,archerId}))}`;
const recordId=async(scope:OrderScope)=>`order-record:${await hash(orderScopeKey(scope))}`;
const sessionId=(user:User)=>(user as User&{sessionId?:string}).sessionId;

async function member(db:D1Database,user:User){
 const sid=sessionId(user);if(!sid)deny('A current signed-in session is required.',403);
 const row=await db.prepare(`SELECT m.roles,s.expiresAt FROM members m JOIN "session" s ON s.userId=m.user_id
  WHERE m.user_id=? AND m.active=1 AND s.id=?`).bind(user.id,sid).first<{roles:string;expiresAt:string|number}>();
 const expiry=typeof row?.expiresAt==='number'?row.expiresAt:Date.parse(String(row?.expiresAt));
 if(!row||row.roles!==JSON.stringify(user.roles)||!Number.isFinite(expiry)||expiry<=Date.now())deny('A current signed-in membership is required.',403);
 return sid;
}
function memberGuard(user:User,sid:string):AuthorizationGuard{
 return {conditions:[`EXISTS(SELECT 1 FROM members m JOIN "session" s ON s.userId=m.user_id WHERE m.user_id=? AND m.active=1 AND m.roles=? AND s.id=? AND
  CASE WHEN typeof(s.expiresAt) IN ('integer','real') THEN s.expiresAt>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) ELSE julianday(s.expiresAt)>julianday('now') END)`],values:[user.id,JSON.stringify(user.roles),sid]};
}
function grantGuard(state:Site,grant:Grant):AuthorizationGuard{
 return {conditions:[`EXISTS(SELECT 1 FROM aggregates g WHERE g.generation=? AND g.collection='grants' AND g.id=? AND g.deleted=0
  AND json_extract(g.body,'$.userId')=? AND json_extract(g.body,'$.keeperId')=? AND json_extract(g.body,'$.eventId')=?
  AND COALESCE(json_extract(g.body,'$.roundId'),json_extract(g.body,'$.eventId'))=?
  AND json_extract(g.body,'$.slot')=? AND COALESCE(json_extract(g.body,'$.mode'),'digital')=?
  AND json_extract(g.body,'$.revoked')=0 AND julianday(json_extract(g.body,'$.expiresAt'))>julianday('now')
  AND (json_type(g.body,'$.actions') IS NULL OR EXISTS(SELECT 1 FROM json_each(g.body,'$.actions') WHERE value='score')))`],
 values:[state.generation,grant.id,grant.userId,grant.keeperId,grant.eventId,roundIdOf(grant),grant.slot,source(grant)]};
}
function mergeGuards(...parts:AuthorizationGuard[]):AuthorizationGuard{return {conditions:parts.flatMap(p=>p.conditions),values:parts.flatMap(p=>p.values)};}
async function owned(env:Env,state:Site,user:User,command:OrderSettingsCommand){
 const sid=await member(env.DB,user),grant=await get<Grant>(env.DB,state.generation,'grants',command.grantId);
 if(!grant||grant.body.userId!==user.id||grant.body.revoked||!Number.isFinite(Date.parse(grant.body.expiresAt))||Date.parse(grant.body.expiresAt)<=Date.now()||!grantAllows(grant.body,'score')||!grant.body.entryIds.includes(command.entryId))deny('Current owned scoring access is required.',403);
 if(source(grant.body)==='digital'&&grant.body.keeperId!==user.id)deny('The digital keeper must use their own signed-in account.',403);
 const allowed=await currentScoringAssignment(env.DB,state,grant.body);
 if(!allowed.entryIds.includes(command.entryId))deny('Current owned scoring access is required.',403);
 if(command.preference&&source(grant.body)!=='digital')deny('Only a digital keeper can save a future preference.',403);
 const [entry,event,round]=await Promise.all([
  get<Entry>(env.DB,state.generation,'entries',command.entryId),get<Event>(env.DB,state.generation,'events',grant.body.eventId),get<Round>(env.DB,state.generation,'rounds',roundIdOf(grant.body)),
 ]);
 if(!entry||entry.body.eventId!==grant.body.eventId||entry.body.status!=='accepted'||!event||['closed','published'].includes(event.body.status)||!round||round.body.eventId!==grant.body.eventId||round.body.status==='closed'||round.body.publication)deny('This pinned scoring round is no longer available.',403);
 const preset=await get<Preset>(env.DB,state.generation,'presets',`${round.body.presetId}@${round.body.presetVersion}`);
 if(!preset)deny('The pinned round rules are unavailable.');
 const guard=mergeGuards(memberGuard(user,sid),grantGuard(state,grant.body),{conditions:[`EXISTS(SELECT 1 FROM aggregates e WHERE e.generation=? AND e.collection='entries' AND e.id=? AND e.deleted=0 AND e.event_id=? AND json_extract(e.body,'$.status')='accepted')`,`EXISTS(SELECT 1 FROM aggregates e WHERE e.generation=? AND e.collection='events' AND e.id=? AND e.deleted=0 AND json_extract(e.body,'$.status') NOT IN ('closed','published'))`],values:[state.generation,entry.id,grant.body.eventId,state.generation,event.id]});
 const access=await validateScoringAccess(env,state,grant.body,[entry.body],guard);
 return {grant,allowed,entry,event,round,preset,guard:access};
}
async function lastReceived(db:D1Database,state:Site,scope:OrderScope){
 const row=await db.prepare(`SELECT MAX(CAST(json_extract(body,'$.end') AS INTEGER)) AS latest FROM aggregates
  WHERE generation=? AND collection='scores' AND deleted=0 AND event_id=? AND entry_id=? AND keeper_id=?
  AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=?
  AND json_extract(body,'$.slot')=? AND json_extract(body,'$.source')=?`)
  .bind(state.generation,scope.eventId,scope.entryId,scope.keeperId,scope.roundId,scope.slot,scope.source).first<{latest:number|null}>();
 return row?.latest??0;
}
async function localReceipt(env:Env,state:Site,user:User,command:OrderSettingsCommand):Promise<OrderSettingsReceipt|null>{
 const row=await env.DB.prepare(`SELECT a.body,j.mutation_id,m.actor_id,
  EXISTS(SELECT 1 FROM journal marker WHERE marker.generation=j.generation AND marker.mutation_id=j.mutation_id AND marker.collection='_commits' AND marker.entity_id=j.mutation_id) AS local_commit
  FROM aggregates a JOIN journal j ON j.generation=a.generation AND j.collection=a.collection AND j.entity_id=a.id AND j.version=a.version
  JOIN mutations m ON m.generation=j.generation AND m.id=j.mutation_id
  WHERE a.generation=? AND a.collection='orderChanges' AND a.id=? AND a.deleted=0 ORDER BY j.seq DESC LIMIT 1`)
  .bind(state.generation,command.commandId).first<{body:string;mutation_id:string;actor_id:string;local_commit:number}>();
 if(!row)return null;
 if(!orderSettingsCommandSchema.shape.commandId.safeParse(row.mutation_id).success||row.local_commit!==1)deny('This is retained historical evidence, not a current command.');
 if(row.actor_id!==user.id)deny('This command belongs to another actor.',403);
 let decoded:unknown;try{decoded=JSON.parse(row.body);}catch{deny('The saved command receipt is unavailable.',503);}
 const parsed=orderSettingsReceiptSchema.safeParse(decoded);if(!parsed.success)deny('The saved command receipt is unavailable.',503);
 const receipt=parsed.data;
 if(receipt.actorId!==user.id||receipt.siteId!==state.site_id||receipt.generation!==state.generation||receipt.id!==command.commandId||receipt.requestHash!==await hash(canonicalOrderJSON(command))||canonicalOrderJSON(receipt.submitted)!==canonicalOrderJSON(command))deny('This command ID already identifies different content.');
 return receipt;
}
async function currentReceipt(env:Env,user:User,command:OrderSettingsCommand,receipt:OrderSettingsReceipt):Promise<OrderSettingsReceipt>{
 const current=await site(env.DB);
 if(current.site_id!==receipt.siteId||current.generation!==receipt.generation)deny('This command belongs to another workspace generation.');
 const context=await owned(env,current,user,command),scope=scopeOf(context.grant.body,command.entryId);
 if(receipt.record&&orderScopeKey(receipt.record)!==orderScopeKey(scope)||receipt.preference&&(receipt.preference.keeperId!==scope.keeperId||receipt.preference.archerId!==context.entry.body.archerId))deny('This command no longer has its original keeper scope.',403);
 const final=await site(env.DB);
 if(final.site_id!==current.site_id||final.generation!==current.generation||final.revision!==current.revision)deny('Scoring access changed during receipt recovery. Retry the same command.',503);
 return receipt;
}

/** Prepare only assigned entries. The caller commits these changes with the grant and a site revision fence. */
export async function prepareOrderRecords(db:D1Database,state:Site,grant:Grant,actor:User):Promise<Change[]>{
 if(grant.revoked||!grantAllows(grant,'score'))return [];
 if(grant.entryIds.length>1000||new Set(grant.entryIds).size!==grant.entryIds.length)deny('The assignment exceeds the bounded record limit.',413);
 const previous=await get<Grant>(db,state.generation,'grants',grant.id),changes:Change[]=[],keys=[] as {entryId:string;scope:OrderScope;id:string}[];
 for(const entryId of grant.entryIds){const scope=scopeOf(grant,entryId);keys.push({entryId,scope,id:await recordId(scope)});}
 const entryIds=JSON.stringify(grant.entryIds),recordIds=JSON.stringify(keys.map(k=>k.id));
 const [entries,records,olderGrants,scores]=await Promise.all([
  db.prepare(`SELECT id,body FROM aggregates WHERE generation=? AND collection='entries' AND deleted=0 AND event_id=? AND id IN (SELECT value FROM json_each(?))`).bind(state.generation,grant.eventId,entryIds).all<{id:string;body:string}>(),
  db.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='orderRecords' AND deleted=0 AND id IN (SELECT value FROM json_each(?))`).bind(state.generation,recordIds).all<{id:string}>(),
  db.prepare(`SELECT DISTINCT j.value AS entryId FROM aggregates g JOIN json_each(g.body,'$.entryIds') j WHERE g.generation=? AND g.collection='grants' AND g.deleted=0 AND g.event_id=? AND g.keeper_id=? AND g.id<>?
   AND COALESCE(json_extract(g.body,'$.roundId'),json_extract(g.body,'$.eventId'))=? AND json_extract(g.body,'$.slot')=? AND COALESCE(json_extract(g.body,'$.mode'),'digital')=?
   AND j.value IN (SELECT value FROM json_each(?))`).bind(state.generation,grant.eventId,grant.keeperId,grant.id,roundIdOf(grant),grant.slot,source(grant),entryIds).all<{entryId:string}>(),
  db.prepare(`SELECT DISTINCT entry_id AS entryId FROM aggregates WHERE generation=? AND collection='scores' AND deleted=0 AND event_id=? AND keeper_id=?
   AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=? AND json_extract(body,'$.slot')=? AND json_extract(body,'$.source')=?
   AND entry_id IN (SELECT value FROM json_each(?))`).bind(state.generation,grant.eventId,grant.keeperId,roundIdOf(grant),grant.slot,source(grant),entryIds).all<{entryId:string}>(),
 ]);
 const byEntry=new Map(entries.results.map(row=>[row.id,JSON.parse(row.body) as Entry]));
 const existing=new Set(records.results.map(row=>row.id)),priorScope=new Set(olderGrants.results.map(row=>row.entryId)),historical=new Set(scores.results.map(row=>row.entryId));
 if(byEntry.size!==grant.entryIds.length)deny('The assigned entry is unavailable.',403);
 const candidates=keys.filter(k=>!existing.has(k.id));
 const preferenceIds=new Map<string,string>(),eligibleEntries=new Set<string>();
 if(source(grant)==='digital')for(const {entryId,scope} of candidates){
  if(previous?.body.entryIds.includes(entryId)||priorScope.has(entryId)||historical.has(entryId))continue;
  eligibleEntries.add(entryId);
  const archerId=byEntry.get(entryId)!.archerId;preferenceIds.set(archerId,await prefId(scope.keeperId,archerId));
 }
 const preferences=preferenceIds.size?(await db.prepare(`SELECT id,body FROM aggregates WHERE generation=? AND collection='orderPreferences' AND deleted=0 AND id IN (SELECT value FROM json_each(?))`).bind(state.generation,JSON.stringify([...preferenceIds.values()])).all<{id:string;body:string}>()).results:[];
 const byPreference=new Map(preferences.map(row=>[row.id,JSON.parse(row.body) as OrderPreference]));
 for(const {entryId,scope,id} of candidates){
  const preferenceId=eligibleEntries.has(entryId)?preferenceIds.get(byEntry.get(entryId)!.archerId):undefined,pref=preferenceId?byPreference.get(preferenceId):undefined;
  const initial={id:crypto.randomUUID(),revision:1,firstEnd:1,enabled:pref?.enabled??false,actorId:actor.id,at:now(),kind:'initial' as const,...(pref?{preference:{id:pref.id,revision:pref.revision,enabled:pref.enabled}}:{})};
  const body=orderRecordSchema.parse({...scope,id,revision:1,history:[initial]});
  changes.push({collection:'orderRecords',id,before:null,body});
 }
 return changes;
}

export async function saveOrderSettings(env:Env,user:User,input:unknown):Promise<OrderSettingsReceipt>{
 const parsed=orderSettingsCommandSchema.safeParse(input);if(!parsed.success)deny('Invalid shooting order settings command.',400);
 const command=parsed.data,state=await site(env.DB);
 if(command.siteId!==state.site_id||command.generation!==state.generation)deny('This command belongs to another workspace generation.',409);
 const context=await owned(env,state,user,command),prior=await localReceipt(env,state,user,command);
 if(prior)return currentReceipt(env,user,command,prior);
 const at=now(),scope=scopeOf(context.grant.body,command.entryId),changes:Change[]=[];
 let preference:OrderPreference|undefined,record:OrderRecord|undefined;
 if(command.preference){
  const id=await prefId(scope.keeperId,context.entry.body.archerId),before=await get<OrderPreference>(env.DB,state.generation,'orderPreferences',id);
  if((before?.version??0)!==command.preference.expectedVersion)deny('The future preference changed. Reload its current version.');
  preference={id,keeperId:scope.keeperId,archerId:context.entry.body.archerId,revision:(before?.body.revision??0)+1,enabled:command.preference.enabled,actorId:user.id,at,commandId:command.commandId};
  changes.push({collection:'orderPreferences',id,before,body:preference});
 }
 if(command.round){
  const id=await recordId(scope),before=await get<OrderRecord>(env.DB,state.generation,'orderRecords',id);
  if(!before)deny('This older assignment needs its order record prepared before changing the round. Ask the event organizer to review the assignment.');
  if((before?.version??0)!==command.round.expectedVersion)deny('The round declaration changed. Reload its current version.');
  if(command.round.firstEnd>context.preset.body.ends)deny('The affected end exceeds the pinned round.');
  const highest=await lastReceived(env.DB,state,scope);
  if(command.round.firstEnd<=highest)deny('Received ends require an explicit historical correction; choose a future end.');
  const initial=before.body.history;
  if(command.round.firstEnd<initial.at(-1)!.firstEnd)deny('A round change cannot precede the last declaration.');
  if(initial.length>=1000)deny('This round has reached its declaration limit.',413);
  const history=[...initial,{id:command.commandId,revision:initial.length+1,firstEnd:command.round.firstEnd,enabled:command.round.enabled,actorId:user.id,at,kind:'change' as const,commandId:command.commandId}];
  record=orderRecordSchema.parse({...scope,id,revision:history.length,history});
  changes.push({collection:'orderRecords',id,before,body:record});
 }
 const receipt=orderSettingsReceiptSchema.parse({id:command.commandId,siteId:state.site_id,generation:state.generation,actorId:user.id,at,requestHash:await hash(canonicalOrderJSON(command)),submitted:command,...(preference?{preference}:{}),...(record?{record}:{})});
 changes.push({collection:'orderChanges',id:receipt.id,before:null,body:receipt});
 const guard=mergeGuards(context.guard,{conditions:[`EXISTS(SELECT 1 FROM aggregates g WHERE g.generation=? AND g.collection='grants' AND g.id=? AND g.deleted=0 AND EXISTS(SELECT 1 FROM json_each(g.body,'$.entryIds') WHERE value=?))`,`NOT EXISTS(SELECT 1 FROM aggregates c WHERE c.generation=? AND c.collection='orderChanges' AND c.id=?)`],values:[state.generation,context.grant.id,command.entryId,state.generation,command.commandId]});
 let committed=false,failed=false;
 try{committed=await commit(env.DB,state,user,changes,{kind:'order-settings',entryId:command.entryId},[{collection:'grants',id:context.grant.id,version:context.grant.version},{collection:'entries',id:context.entry.id,version:context.entry.version},{collection:'events',id:context.event.id,version:context.event.version},{collection:'rounds',id:context.round.id,version:context.round.version},{collection:'presets',id:context.preset.id,version:context.preset.version}],undefined,state.revision,[],guard);}catch{failed=true;}
 const fresh=await site(env.DB);
 if(fresh.site_id!==state.site_id||fresh.generation!==state.generation)deny('The workspace generation changed.');
 await owned(env,fresh,user,command);
 const saved=await localReceipt(env,fresh,user,command);if(saved)return currentReceipt(env,user,command,saved);
 if(failed||committed)deny('The command response could not be confirmed. Retry the same command.',503);
 deny('The scoring assignment or site changed. Reload and review before retrying.');
}

const prepareInput=z.object({siteId:z.string().min(1).max(200),generation:z.number().int().positive(),grantId:z.string().min(1).max(200),entryId:z.string().min(1).max(200)}).strict();
const PREPARE_RECORD_LIMIT=100;
/** Idempotent, bounded repair for an older active assignment whose initial
 * records were never prepared. Each request includes its requested entry and
 * at most 99 more missing scopes under the original grant and site fences. */
export async function prepareOwnedOrderRecords(env:Env,user:User,input:unknown):Promise<{record:OrderRecord;remaining:boolean;remainingCount:number}>{
 const parsed=prepareInput.safeParse(input);if(!parsed.success)deny('Invalid shooting-order preparation request.',400);
 const request=parsed.data;
 for(let attempt=0;attempt<3;attempt++){
  const state=await site(env.DB);
  if(request.siteId!==state.site_id||request.generation!==state.generation)deny('This request belongs to another workspace generation.');
  const context=await owned(env,state,user,{...request,commandId:crypto.randomUUID(),round:{expectedVersion:0,firstEnd:1,enabled:false}});
  const grant=context.allowed;
  if(grant.entryIds.length>1000||new Set(grant.entryIds).size!==grant.entryIds.length)deny('The assignment exceeds the bounded record limit.',413);
  if(!grant.entryIds.includes(request.entryId))deny('Current owned scoring access is required.',403);
  const keys=await Promise.all(grant.entryIds.map(async entryId=>({entryId,id:await recordId(scopeOf(grant,entryId))})));
  const known=(await env.DB.prepare(`SELECT id FROM aggregates WHERE generation=? AND collection='orderRecords' AND deleted=0 AND id IN (SELECT value FROM json_each(?))`)
   .bind(state.generation,JSON.stringify(keys.map(key=>key.id))).all<{id:string}>()).results;
  const existing=new Set(known.map(row=>row.id));
  const missing=keys.filter(key=>!existing.has(key.id));
  const selected=missing.filter(key=>key.entryId===request.entryId).slice(0,1);
  for(const key of missing){if(selected.length>=PREPARE_RECORD_LIMIT)break;if(key.entryId!==request.entryId)selected.push(key);}
  const changes=selected.length?await prepareOrderRecords(env.DB,state,{...grant,entryIds:selected.map(key=>key.entryId)},user):[];
  if(changes.length){
   const guard=mergeGuards(context.guard,{conditions:[`EXISTS(SELECT 1 FROM aggregates g WHERE g.generation=? AND g.collection='grants' AND g.id=? AND g.deleted=0 AND json_extract(g.body,'$.entryIds')=?)`],values:[state.generation,context.grant.id,JSON.stringify(context.grant.body.entryIds)]});
   const saved=await commit(env.DB,state,user,changes,{kind:'order-initial-prepared',entryId:request.entryId},[{collection:'grants',id:context.grant.id,version:context.grant.version},{collection:'events',id:context.event.id,version:context.event.version},{collection:'rounds',id:context.round.id,version:context.round.version},{collection:'presets',id:context.preset.id,version:context.preset.version}],undefined,state.revision,[],guard);
   if(!saved)continue;
  }
  const latest=await site(env.DB);
  if(latest.site_id!==state.site_id||latest.generation!==state.generation)deny('The workspace generation changed.');
  const fresh=await owned(env,latest,user,{...request,commandId:crypto.randomUUID(),round:{expectedVersion:0,firstEnd:1,enabled:false}});
  if(fresh.grant.version!==context.grant.version||JSON.stringify(fresh.allowed.entryIds)!==JSON.stringify(grant.entryIds))continue;
  if(orderScopeKey(scopeOf(fresh.grant.body,request.entryId))!==orderScopeKey(scopeOf(context.grant.body,request.entryId)))deny('The assigned keeper scope changed.',403);
  const row=await get<OrderRecord>(env.DB,latest.generation,'orderRecords',await recordId(scopeOf(fresh.grant.body,request.entryId)));
  const remainingCountRow=await env.DB.prepare(`SELECT COUNT(*) AS n FROM json_each(?) requested WHERE NOT EXISTS(
    SELECT 1 FROM aggregates r WHERE r.generation=? AND r.collection='orderRecords' AND r.deleted=0 AND r.id=requested.value)`)
   .bind(JSON.stringify(keys.map(key=>key.id)),latest.generation).first<{n:number}>();
  const final=await site(env.DB);
  if(final.site_id!==latest.site_id||final.generation!==latest.generation||final.revision!==latest.revision)continue;
  if(row)return {record:orderRecordSchema.parse(row.body),remaining:(remainingCountRow?.n??0)>0,remainingCount:remainingCountRow?.n??0};
 }
 deny('The assignment changed while preparing its order record. Retry.',503);
}

export function orderSettingsRoutes(app:Hono<AppEnv>){
 app.post('/api/scoring/order-settings',settledSave(async c=>c.json(await saveOrderSettings(c.env,c.get('user'),await readJson(c.req.raw,16_384)))));
 app.post('/api/scoring/order-records/prepare',settledSave(async c=>c.json(await prepareOwnedOrderRecords(c.env,c.get('user'),await readJson(c.req.raw,16_384)))));
}
