import type {ClubAuthority} from '../domain/clubs';
import {clubAuthoritySchema} from './clubs-schema';
import type {EventAuthority} from '../domain/event-management';
import {eventAuthoritySchema} from './event-management-schema';
import {z} from 'zod';
import type {Cohort,CohortRevision,Grant,Person,Role,User} from '../domain/types';
import {hash,id,now,site,type Env,type Site} from './db';
import {hostedConfig,type HostedConfig} from './hosted-auth';
import {HOSTED_PROVIDER_ID,HostedEnrollmentError} from './hosted-contract';
import {cohortSchema} from './cohort-metadata-schema';

const key=z.string().min(1).max(200).refine(value=>value.trim()===value),integer=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const roles=z.array(z.enum(['admin','coach','participant','scorer'])).min(1).max(4).refine(value=>new Set(value).size===value.length).transform(value=>value.sort());
export const hostedMemberChangeSchema=z.object({commandId:z.uuid(),userId:key,action:z.enum(['roles','remove','restore']),roles:roles.optional(),expectedGeneration:integer.refine(value=>value>0),expectedRevision:integer,expectedMemberEpoch:integer,reviewHash:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().trim().min(1).max(2000)}).strict().superRefine((value,ctx)=>{
 if(value.action==='remove'?value.roles!==undefined:value.roles===undefined)ctx.addIssue({code:'custom',message:'Choose roles for a role change or restoration only.'});
});
export type HostedMemberChange=z.input<typeof hostedMemberChangeSchema>;
export interface HostedMember {userId:string;name:string;email:string;roles:Role[];active:boolean;owner:boolean;epoch:number}
export interface HostedMemberImpact {activeGrantIds:string[];coachPersonIds:string[];guardianPersonIds:string[];cohortIds:string[];clubAuthorityIds:string[];eventAuthorityIds:string[]}
export interface HostedMemberScope {workspaceId:string;siteId:string;generation:number;revision:number;ownerId:string}
export interface HostedMemberReview extends HostedMemberScope {member:HostedMember;impact:HostedMemberImpact;reviewHash:string}
export interface HostedMemberReceipt extends HostedMemberScope {version:1;commandId:string;action:'roles'|'remove'|'restore';member:HostedMember;impact:HostedMemberImpact;at:string}
export const HOSTED_MEMBER_COMMAND_LIMIT=16384;
// Refuse an oversized review atomically; never silently clear only its first page.
const MAX_SCOPE_ROWS=2048,MAX_CHANGE_BYTES=1_800_000;
interface MemberRow {user_id:string;name:string;email:string;roles:string;active:number;hosted_epoch:number;issuer:string;subject:string;device_login_identifier:string}
interface ScopeRow {collection:'people'|'grants'|'cohorts'|'identities'|'clubAuthorities'|'eventAuthorities';id:string;version:number;body:string}
interface CommandRow {actor_id:string;target_id:string;action:string;generation:number;request_hash:string;receipt:string}
const unavailable=()=>new HostedEnrollmentError(503,'unavailable','Workspace membership is temporarily unavailable. Retry the same request.');
const denied=()=>new HostedEnrollmentError(403,'identity-required','Current workspace owner access is required.');
const conflict=(message='Membership or workspace permissions changed. Review the current state before retrying.')=>new HostedEnrollmentError(409,'command-conflict',message);
function parse<T>(schema:z.ZodType<T>,input:unknown):T {const result=schema.safeParse(input);if(!result.success)throw new HostedEnrollmentError(400,'invalid-request','The membership request is invalid.');return result.data;}
async function safe<T>(work:()=>Promise<T>):Promise<T>{try{return await work();}catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}}
const markerGate='EXISTS(SELECT 1 FROM mutations WHERE id=?)';
function scope(config:HostedConfig,state:Site,ownerId:string):HostedMemberScope{return {workspaceId:config.workspaceId,siteId:state.site_id,generation:state.generation,revision:state.revision,ownerId};}
function member(row:MemberRow,ownerId:string):HostedMember{return {userId:row.user_id,name:row.name,email:row.email,roles:parse(roles,JSON.parse(row.roles)),active:row.active===1,owner:row.user_id===ownerId,epoch:parse(integer,row.hosted_epoch)};}

function ownerGate(user:User,config:HostedConfig){
 const sessionId=(user as User&{sessionId?:string}).sessionId;if(!sessionId||!user.roles.includes('admin'))throw denied();
 // The session, local membership, issuer fence and current owner singleton are
 // checked in the same statement as every lifecycle mutation, not just routing.
 return {sql:`EXISTS(SELECT 1 FROM workspace_owners o JOIN members m ON m.user_id=o.user_id AND m.active=1
  JOIN hosted_identities h ON h.user_id=o.user_id AND h.issuer=? JOIN "user" u ON u.id=h.user_id AND u.emailVerified=1
  JOIN account a ON a.userId=h.user_id AND a.providerId=? AND a.accountId=h.subject
  LEFT JOIN hosted_logout_fences f ON f.issuer=h.issuer AND f.subject=h.subject
  JOIN "session" ss ON ss.userId=m.user_id AND ss.id=?
  JOIN site s ON s.id=1 AND s.initialized=1 AND s.site_id=?
  WHERE o.id=1 AND o.user_id=? AND m.roles=? AND EXISTS(SELECT 1 FROM json_each(m.roles) WHERE value='admin')
   AND ss.hostedMembershipEpoch=m.hosted_epoch AND ss.hostedGeneration=s.generation
   AND ss.hostedLogoutVersion>=COALESCE(f.minimum_version,0)
   AND ((typeof(ss.expiresAt) IN ('integer','real') AND ss.expiresAt>MAX(?,unixepoch('now')*1000))
    OR (typeof(ss.expiresAt)='text' AND julianday(ss.expiresAt)>julianday(MAX(?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))))))`,
 values:[config.issuer,HOSTED_PROVIDER_ID,sessionId,config.siteId,user.id,JSON.stringify(user.roles),Date.now(),now()]};
}
async function context(env:Env,user:User){const config=hostedConfig(env),state=await site(env.DB);if(!config||!state.initialized||state.site_id!==config.siteId)throw denied();const guard=ownerGate(user,config);if(!await env.DB.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.values).first())throw denied();return {config,state,ownerId:user.id};}
const memberSelect=`SELECT h.user_id,u.name,u.email,m.roles,m.active,m.hosted_epoch,h.issuer,h.subject,h.device_login_identifier
 FROM hosted_identities h JOIN "user" u ON u.id=h.user_id AND u.emailVerified=1 JOIN members m ON m.user_id=h.user_id
 JOIN account a ON a.userId=h.user_id AND a.providerId='opennock-hosted' AND a.accountId=h.subject`;
function proofSql(){return `(EXISTS(SELECT 1 FROM hosted_enrollments e WHERE e.user_id=h.user_id AND e.workspace_id=? AND e.site_id=? AND e.generation<=?)
 OR EXISTS(SELECT 1 FROM hosted_member_admissions e WHERE e.user_id=h.user_id AND e.issuer=h.issuer AND e.subject=h.subject AND e.workspace_id=? AND e.site_id=? AND e.generation<=?))`;}
function proofValues(config:HostedConfig,state:Site){return [config.workspaceId,state.site_id,state.generation,config.workspaceId,state.site_id,state.generation];}
async function readMember(env:Env,config:HostedConfig,state:Site,userId:string){return env.DB.prepare(`${memberSelect} WHERE h.issuer=? AND h.user_id=? AND h.device_login_identifier<>'' AND ${proofSql()}`).bind(config.issuer,userId,...proofValues(config,state)).first<MemberRow>();}
async function scopes(env:Env,state:Site,userId:string){
 const result=await env.DB.prepare(`SELECT collection,id,version,body FROM aggregates WHERE generation=? AND deleted=0 AND (
  (collection='grants' AND json_extract(body,'$.userId')=? AND json_extract(body,'$.revoked')=0)
  OR (collection='people' AND (EXISTS(SELECT 1 FROM json_each(body,'$.coachIds') WHERE value=?) OR EXISTS(SELECT 1 FROM json_each(body,'$.guardianIds') WHERE value=?)))
  OR (collection='cohorts' AND EXISTS(SELECT 1 FROM json_each(body,'$.coachIds') WHERE value=?))
  OR (collection IN ('clubAuthorities','eventAuthorities') AND json_extract(body,'$.userId')=? AND json_extract(body,'$.revoked')=0)
  OR (collection='identities' AND id=?)) ORDER BY collection,id LIMIT ?`).bind(state.generation,userId,userId,userId,userId,userId,userId,MAX_SCOPE_ROWS+1).all<ScopeRow>();
 if(result.success!==true)throw unavailable();if(result.results.length>MAX_SCOPE_ROWS)throw conflict('This member has too many access links for one bounded review. No changes were made.');return result.results;
}
function impact(rows:ScopeRow[],userId:string):HostedMemberImpact{
 const result:HostedMemberImpact={activeGrantIds:[],coachPersonIds:[],guardianPersonIds:[],cohortIds:[],clubAuthorityIds:[],eventAuthorityIds:[]};
 for(const row of rows){const body=JSON.parse(row.body);if(row.collection==='grants')result.activeGrantIds.push(row.id);if(row.collection==='clubAuthorities')result.clubAuthorityIds.push(row.id);if(row.collection==='eventAuthorities')result.eventAuthorityIds.push(row.id);if(row.collection==='cohorts')result.cohortIds.push(row.id);if(row.collection==='people'){if(body.coachIds.includes(userId))result.coachPersonIds.push(row.id);if(body.guardianIds.includes(userId))result.guardianPersonIds.push(row.id);}}
 return result;
}
async function review(env:Env,user:User,userId:string){
 parse(key,userId);const {config,state,ownerId}=await context(env,user),row=await readMember(env,config,state,userId);if(!row)throw new HostedEnrollmentError(403,'identity-required','This workspace member is unavailable.');
 const links=await scopes(env,state,userId),value={...scope(config,state,ownerId),member:member(row,ownerId),impact:impact(links,userId)};
 const reviewHash=await hash(JSON.stringify({value,links}));return {config,state,row,links,value:{...value,reviewHash}};
}
export async function listHostedMembers(env:Env,user:User,input:{cursor?:string;limit?:number}={}):Promise<HostedMemberScope&{members:HostedMember[];nextCursor?:string}>{return safe(async()=>{
 const options=parse(z.object({cursor:key.optional(),limit:z.number().int().min(1).max(100).optional()}).strict(),input),{config,state,ownerId}=await context(env,user),limit=options.limit??100;
 const result=await env.DB.prepare(`${memberSelect} WHERE h.issuer=? AND h.device_login_identifier<>'' AND ${proofSql()} ${options.cursor?'AND h.user_id>?':''} ORDER BY h.user_id LIMIT ?`).bind(config.issuer,...proofValues(config,state),...(options.cursor?[options.cursor]:[]),limit+1).all<MemberRow>();if(result.success!==true)throw unavailable();
 const current=await context(env,user);if(current.state.generation!==state.generation||current.state.revision!==state.revision)throw conflict();
 return {...scope(config,state,ownerId),members:result.results.slice(0,limit).map(row=>member(row,ownerId)),...(result.results.length>limit?{nextCursor:result.results[limit-1].user_id}:{})};
});}
export async function reviewHostedMember(env:Env,user:User,userId:string):Promise<HostedMemberReview>{return safe(async()=>{
 const result=await review(env,user,userId),current=await context(env,user);if(current.state.generation!==result.state.generation||current.state.revision!==result.state.revision)throw conflict();return result.value;
});}

async function changes(rows:ScopeRow[],target:HostedMember,commandId:string,actor:User,at:string,reason:string,requestHash:string){
 const result:{collection:string;id:string;version:number;body:unknown;eventId:string|null;entryId:string|null;keeperId:string|null}[]=[];
 for(const row of rows){let body=JSON.parse(row.body) as Person|Grant|Cohort|User|ClubAuthority|EventAuthority;
  if(row.collection==='grants')body={...body,revoked:true} as Grant;
  if(row.collection==='people'){const person=body as Person;body={...person,coachIds:person.coachIds.filter(value=>value!==target.userId),guardianIds:person.guardianIds.filter(value=>value!==target.userId)};}
  if(row.collection==='cohorts'){
   const cohort=body as Cohort,definition={name:cohort.name,archerIds:cohort.archerIds,coachIds:cohort.coachIds.filter(value=>value!==target.userId)};
   const history:CohortRevision[]=cohort.history??[{id:`legacy:${await hash(row.id)}`,version:row.version,at:null,actorId:null,reason:'Original scope retained; its earlier author and date were not captured.',requestHash:'legacy',definition:{name:cohort.name,archerIds:cohort.archerIds,coachIds:cohort.coachIds},legacy:true}];
   if(history.length>=200)throw conflict('A coaching team has reached its revision limit. No membership or access changes were made.');
   body={...cohort,...definition,revision:row.version+1,history:[...history,{id:commandId,version:row.version+1,at,actorId:actor.id,reason,requestHash,definition}]};
   if(!cohortSchema.safeParse(body).success)throw conflict('A coaching team history needs review before changing this membership.');
  }
  if(row.collection==='clubAuthorities'||row.collection==='eventAuthorities'){
   const authority=body as ClubAuthority|EventAuthority,schema=row.collection==='clubAuthorities'?clubAuthoritySchema:eventAuthoritySchema,label=row.collection==='clubAuthorities'?'club':'event';
   if(authority.revision!==row.version||!schema.safeParse(authority).success)throw conflict(`A ${label} authority history needs review before changing this membership.`);
   const {id:authorityId,revision:_revision,history,...current}=authority;
   const definition={...current,revoked:true},version=row.version+1;
   const next={id:authorityId,...definition,revision:version,history:[...history,{id:id(),version,previousId:history.at(-1)?.id,at,actorId:actor.id,actorName:actor.name,reason,commandId,requestHash,definition}]},validated=schema.safeParse(next);
   if(!validated.success)throw conflict(`A ${label} authority history needs review before changing this membership.`);
   body=validated.data;
  }
  if(row.collection==='identities')body={...body,id:target.userId,name:target.name,email:target.email,roles:target.roles};
  const indexed=body as unknown as {eventId?:string;entryId?:string;keeperId?:string};result.push({collection:row.collection,id:row.id,version:row.version+1,body,eventId:indexed.eventId??null,entryId:indexed.entryId??null,keeperId:indexed.keeperId??null});
 }
 if(!rows.some(row=>row.collection==='identities'))result.push({collection:'identities',id:target.userId,version:1,body:{id:target.userId,name:target.name,email:target.email,roles:target.roles},eventId:null,entryId:null,keeperId:null});
 const encoded=JSON.stringify(result);if(new TextEncoder().encode(encoded).byteLength>MAX_CHANGE_BYTES)throw conflict('This access review exceeds the transaction size limit. No changes were made.');return encoded;
}

export async function changeHostedMember(env:Env,user:User,input:unknown):Promise<HostedMemberReceipt>{return safe(async()=>{
 const value=parse(hostedMemberChangeSchema,input),fingerprint=await hash(JSON.stringify(value)),initial=await context(env,user);
 const readReceipt=()=>env.DB.prepare('SELECT * FROM hosted_member_commands WHERE command_id=?').bind(value.commandId).first<CommandRow>();
 const verify=async(stored:CommandRow)=>{const current=await context(env,user);if(stored.actor_id!==user.id||stored.target_id!==value.userId||stored.action!==value.action||stored.request_hash!==fingerprint||stored.generation!==current.state.generation)throw conflict();const receipt=JSON.parse(stored.receipt) as HostedMemberReceipt;if(receipt.commandId!==value.commandId||receipt.generation!==current.state.generation||receipt.siteId!==current.state.site_id||receipt.workspaceId!==current.config.workspaceId)throw unavailable();return receipt;};
 const prior=await readReceipt();if(prior)return verify(prior);
 const reviewed=await review(env,user,value.userId),{state,config,row,links}=reviewed;
 if(initial.state.generation!==state.generation||value.expectedGeneration!==state.generation||value.expectedRevision!==state.revision||value.expectedMemberEpoch!==row.hosted_epoch||value.reviewHash!==reviewed.value.reviewHash)throw conflict();
 if(value.userId===user.id)throw conflict('The current owner cannot be removed or have roles changed here. Transfer ownership first.');
 if(value.action==='restore'?row.active===1:row.active!==1)throw conflict(value.action==='restore'?'This member is already active.':'This member is inactive. Use an explicit restoration review.');
 const nextRoles=value.roles??reviewed.value.member.roles;if(value.action==='roles'&&JSON.stringify(nextRoles)===JSON.stringify(reviewed.value.member.roles))throw conflict('Choose different roles before submitting a role change.');
 const clock=await env.DB.prepare('SELECT epoch FROM hosted_membership_clock WHERE id=1').first<{epoch:number}>();if(!clock||!Number.isSafeInteger(clock.epoch)||clock.epoch>=Number.MAX_SAFE_INTEGER)throw unavailable();
 const at=now(),mutation=id(),target:HostedMember={...reviewed.value.member,roles:nextRoles,active:value.action!=='remove',epoch:clock.epoch+1},payload=await changes(links,target,value.commandId,user,at,value.reason,fingerprint),guard=ownerGate(user,config);
 const receipt:HostedMemberReceipt={version:1,...scope(config,state,user.id),commandId:value.commandId,action:value.action,member:target,impact:reviewed.value.impact,at};
 const conditions=`EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND revision=? AND initialized=1) AND ${guard.sql}
  AND EXISTS(SELECT 1 FROM members m JOIN hosted_identities h ON h.user_id=m.user_id JOIN "user" u ON u.id=m.user_id AND u.emailVerified=1
   JOIN account a ON a.userId=h.user_id AND a.providerId='opennock-hosted' AND a.accountId=h.subject
   WHERE m.user_id=? AND m.active=? AND m.roles=? AND m.hosted_epoch=? AND h.issuer=? AND h.subject=? AND h.device_login_identifier=? AND u.name=? AND u.email=? AND ${proofSql()})
  AND NOT EXISTS(SELECT 1 FROM workspace_owners WHERE user_id=?) AND EXISTS(SELECT 1 FROM hosted_membership_clock WHERE id=1 AND epoch=?)
  AND NOT EXISTS(SELECT 1 FROM hosted_member_commands WHERE command_id=?) AND (SELECT COUNT(*) FROM hosted_member_commands)<?
  AND NOT EXISTS(SELECT 1 FROM json_each(?) e WHERE COALESCE((SELECT version FROM aggregates WHERE generation=? AND collection=json_extract(e.value,'$.collection') AND id=json_extract(e.value,'$.id')),0)<>json_extract(e.value,'$.version'))`;
 const expected=links.map(link=>({collection:link.collection,id:link.id,version:link.version}));if(!links.some(link=>link.collection==='identities'))expected.push({collection:'identities',id:target.userId,version:0});
 const statements=[env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE ${conditions}`).bind(mutation,state.generation,user.id,at,state.site_id,state.generation,state.revision,...guard.values,row.user_id,row.active,row.roles,row.hosted_epoch,row.issuer,row.subject,row.device_login_identifier,row.name,row.email,...proofValues(config,state),row.user_id,clock.epoch,value.commandId,HOSTED_MEMBER_COMMAND_LIMIT,JSON.stringify(expected),state.generation),
  env.DB.prepare(`UPDATE hosted_membership_clock SET epoch=epoch+1 WHERE id=1 AND ${markerGate}`).bind(mutation),
  env.DB.prepare(`UPDATE members SET active=?,roles=?,hosted_epoch=(SELECT epoch FROM hosted_membership_clock WHERE id=1) WHERE user_id=? AND ${markerGate}`).bind(target.active?1:0,JSON.stringify(nextRoles),target.userId,mutation),
  env.DB.prepare(`DELETE FROM "session" WHERE userId=? AND ${markerGate}`).bind(target.userId,mutation),
  env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted)
   SELECT ?,json_extract(e.value,'$.collection'),json_extract(e.value,'$.id'),json_extract(e.value,'$.version'),json_extract(e.value,'$.eventId'),json_extract(e.value,'$.entryId'),json_extract(e.value,'$.keeperId'),json_extract(e.value,'$.body'),0 FROM json_each(?) e WHERE ${markerGate}
   ON CONFLICT(generation,collection,id) DO UPDATE SET version=excluded.version,event_id=excluded.event_id,entry_id=excluded.entry_id,keeper_id=excluded.keeper_id,body=excluded.body,deleted=0`).bind(state.generation,payload,mutation),
  env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at)
   SELECT ?,?,json_extract(e.value,'$.collection'),json_extract(e.value,'$.id'),json_extract(e.value,'$.version'),json_extract(e.value,'$.body'),0,? FROM json_each(?) e WHERE ${markerGate}`).bind(mutation,state.generation,at,payload,mutation),
  env.DB.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,before_json,after_json,reason) SELECT ?,?,?,?,?,?,?,?,? WHERE ${markerGate}`).bind(id(),mutation,state.generation,'hosted-member-'+value.action,user.id,at,JSON.stringify(reviewed.value.member),JSON.stringify({member:target,clearedAccess:receipt.impact}),value.reason,mutation),
  env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'_commits',?,1,?,0,? WHERE ${markerGate}`).bind(mutation,state.generation,mutation,JSON.stringify({actorId:user.id,kind:'hosted-member-'+value.action}),at,mutation),
  env.DB.prepare(`UPDATE site SET revision=(SELECT MAX(seq) FROM journal) WHERE id=1 AND ${markerGate}`).bind(mutation),
  env.DB.prepare(`INSERT INTO hosted_member_commands(command_id,actor_id,target_id,action,generation,request_hash,receipt,mutation_id,created_at) SELECT ?,?,?,?,?,?,json_set(?,'$.revision',(SELECT revision FROM site WHERE id=1)),?,? WHERE ${markerGate}`).bind(value.commandId,user.id,target.userId,value.action,state.generation,fingerprint,JSON.stringify(receipt),mutation,at,mutation)];
 const results=await env.DB.batch(statements);if(results.length!==statements.length||results.some(result=>result.success!==true)||![0,1].includes(results[0].meta.changes))throw unavailable();
 const saved=await readReceipt();if(saved)return verify(saved);throw conflict('The owner, member, workspace, or command capacity changed. Review membership before retrying.');
});}

export interface HostedOwnershipReservation {version:1;id:string;commandId:string;requestHash:string;workspaceId:string;siteId:string;generation:number;issuer:string;fromSubject:string;fromUserId:string;toSubject:string;toUserId:string;expectedOwnerEpoch:number;expectedTargetEpoch:number;expectedRevision:number;reviewHash:string;reason:string;createdAt:string}
export interface HostedOwnershipReceipt {version:1;reservationId:string;workspaceId:string;siteId:string;generation:number;fromUserId:string;toUserId:string;fromSubject:string;toSubject:string;revision:number;transferredAt:string}
export interface HostedOwnershipCancellation {version:1;reservationId:string;workspaceId:string;siteId:string;generation:number;fromUserId:string;toUserId:string;cancelledAt:string}
export type HostedOwnershipOutcome={status:'transferred';receipt:HostedOwnershipReceipt}|{status:'cancelled';receipt:HostedOwnershipCancellation};
const sha=z.string().regex(/^[a-f0-9]{64}$/);
const ownershipReservationSchema=z.object({version:z.literal(1),id:z.uuid(),commandId:z.uuid(),requestHash:sha,workspaceId:key,siteId:key,generation:integer.refine(value=>value>0),issuer:z.string().url(),fromSubject:key,fromUserId:key,toSubject:key,toUserId:key,expectedOwnerEpoch:integer,expectedTargetEpoch:integer,expectedRevision:integer,reviewHash:sha,reason:z.string().trim().min(1).max(2000),createdAt:z.iso.datetime()}).strict();
async function transferContext(env:Env,input:HostedOwnershipReservation){
 const reservation=parse(ownershipReservationSchema,input),config=hostedConfig(env),state=await site(env.DB);
 if(!config||!state.initialized||state.site_id!==config.siteId||reservation.workspaceId!==config.workspaceId||reservation.siteId!==state.site_id||reservation.issuer!==config.issuer||reservation.fromUserId===reservation.toUserId||reservation.fromSubject===reservation.toSubject)throw conflict('Ownership reservation does not match this workspace.');
 const {version,commandId,workspaceId,siteId,generation,issuer,fromSubject,fromUserId,toSubject,toUserId,expectedOwnerEpoch,expectedTargetEpoch,expectedRevision,reviewHash,reason}=reservation;
 const requestHash=await hash(JSON.stringify({version,commandId,workspaceId,siteId,generation,issuer,fromSubject,fromUserId,toSubject,toUserId,expectedOwnerEpoch,expectedTargetEpoch,expectedRevision,reviewHash,reason}));if(requestHash!==reservation.requestHash)throw conflict('Ownership reservation content changed.');
 return {reservation,config,state,fingerprint:await hash(JSON.stringify(reservation))};
}
async function ownershipOutcome(env:Env,reservation:HostedOwnershipReservation,fingerprint:string):Promise<HostedOwnershipOutcome|null>{
 const row=await env.DB.prepare('SELECT * FROM hosted_owner_transfers WHERE reservation_id=? OR command_id=?').bind(reservation.id,reservation.commandId).first<{reservation_id:string;command_id:string;reservation_hash:string;workspace_id:string;site_id:string;generation:number;from_user_id:string;to_user_id:string;outcome:string;receipt:string}>();if(!row)return null;
 if(row.reservation_id!==reservation.id||row.command_id!==reservation.commandId||row.reservation_hash!==fingerprint||row.workspace_id!==reservation.workspaceId||row.site_id!==reservation.siteId||row.generation!==reservation.generation||row.from_user_id!==reservation.fromUserId||row.to_user_id!==reservation.toUserId)throw conflict('This ownership command already identifies different content.');
 const common=z.object({version:z.literal(1),reservationId:z.uuid(),workspaceId:key,siteId:key,generation:integer.refine(value=>value>0),fromUserId:key,toUserId:key});
 const receipt=row.outcome==='transferred'?parse(common.extend({fromSubject:key,toSubject:key,revision:integer.refine(value=>value>0),transferredAt:z.iso.datetime()}).strict(),JSON.parse(row.receipt)):row.outcome==='cancelled'?parse(common.extend({cancelledAt:z.iso.datetime()}).strict(),JSON.parse(row.receipt)):null;
 if(!receipt||receipt.reservationId!==reservation.id||receipt.workspaceId!==reservation.workspaceId||receipt.siteId!==reservation.siteId||receipt.generation!==reservation.generation||receipt.fromUserId!==reservation.fromUserId||receipt.toUserId!==reservation.toUserId)throw unavailable();
 if(row.outcome==='transferred'){const transferred=receipt as HostedOwnershipReceipt;if(transferred.fromSubject!==reservation.fromSubject||transferred.toSubject!==reservation.toSubject)throw unavailable();return {status:'transferred',receipt:transferred};}
 return {status:'cancelled',receipt:receipt as HostedOwnershipCancellation};
}
/** Server-only recovery. The identity service authenticates the initiating
 * issuer subject and supplies its retained reservation, never browser fields. */
export async function readHostedOwnershipOutcome(env:Env,input:HostedOwnershipReservation):Promise<HostedOwnershipOutcome|null>{return safe(async()=>{const {reservation,fingerprint}=await transferContext(env,input);return ownershipOutcome(env,reservation,fingerprint);});}
export async function reviewHostedOwnership(env:Env,user:User,targetId:string){return safe(async()=>{
 const result=await review(env,user,targetId),from=await readMember(env,result.config,result.state,user.id),to=result.row;if(!from||to.active!==1||!parse(roles,JSON.parse(to.roles)).includes('admin')||to.user_id===user.id)throw conflict('Choose a different active workspace administrator as the next owner.');
 const current=await context(env,user);if(current.state.generation!==result.state.generation||current.state.revision!==result.state.revision)throw conflict();
 return {review:result.value,from:{userId:from.user_id,issuer:from.issuer,subject:from.subject,epoch:from.hosted_epoch},to:{userId:to.user_id,issuer:to.issuer,subject:to.subject,epoch:to.hosted_epoch}};
});}
function finishOwnership(env:Env,state:Site,mutation:string,at:string,reservation:HostedOwnershipReservation,fingerprint:string,outcome:HostedOwnershipOutcome){return [
 env.DB.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,before_json,after_json,reason) SELECT ?,?,?,?,?,?,?,?,? WHERE ${markerGate}`).bind(id(),mutation,state.generation,'hosted-ownership-'+outcome.status,reservation.fromUserId,at,JSON.stringify({ownerId:reservation.fromUserId}),JSON.stringify({reservationId:reservation.id,ownerId:outcome.status==='transferred'?reservation.toUserId:reservation.fromUserId}),reservation.reason,mutation),
 env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'_commits',?,1,?,0,? WHERE ${markerGate}`).bind(mutation,state.generation,mutation,JSON.stringify({actorId:reservation.fromUserId,kind:'hosted-ownership-'+outcome.status}),at,mutation),
 env.DB.prepare(`UPDATE site SET revision=(SELECT MAX(seq) FROM journal) WHERE id=1 AND ${markerGate}`).bind(mutation),
 env.DB.prepare(`INSERT INTO hosted_owner_transfers(reservation_id,command_id,reservation_hash,workspace_id,site_id,generation,from_user_id,to_user_id,outcome,receipt,mutation_id,created_at)
 SELECT ?,?,?,?,?,?,?,?,?,${outcome.status==='transferred'?"json_set(?,'$.revision',(SELECT revision FROM site WHERE id=1))":'?'},?,? WHERE ${markerGate}`).bind(reservation.id,reservation.commandId,fingerprint,reservation.workspaceId,reservation.siteId,reservation.generation,reservation.fromUserId,reservation.toUserId,outcome.status,JSON.stringify(outcome.receipt),mutation,at,mutation),
 ];}
async function strictBatch(env:Env,statements:D1PreparedStatement[]){const result=await env.DB.batch(statements);if(result.length!==statements.length||result.some(row=>row.success!==true)||![0,1].includes(result[0].meta.changes))throw unavailable();}

/** Ownership itself changes no roles or profile/grant relationships. Both
 * parties renew sessions so no already-authorized owner action survives it. */
export async function transferHostedOwner(env:Env,user:User,input:HostedOwnershipReservation):Promise<HostedOwnershipReceipt>{return safe(async()=>{
 const {reservation,config,state,fingerprint}=await transferContext(env,input);if(user.id!==reservation.fromUserId)throw denied();const prior=await ownershipOutcome(env,reservation,fingerprint);if(prior){if(prior.status==='cancelled')throw conflict('This ownership transfer was cancelled.');return prior.receipt;}
 const reviewed=await reviewHostedOwnership(env,user,reservation.toUserId);
 if(state.generation!==reservation.generation||state.revision!==reservation.expectedRevision||reviewed.review.generation!==state.generation||reviewed.review.revision!==state.revision||reviewed.review.reviewHash!==reservation.reviewHash||reviewed.from.subject!==reservation.fromSubject||reviewed.to.subject!==reservation.toSubject||reviewed.from.epoch!==reservation.expectedOwnerEpoch||reviewed.to.epoch!==reservation.expectedTargetEpoch)throw conflict();
 const clock=await env.DB.prepare('SELECT epoch FROM hosted_membership_clock WHERE id=1').first<{epoch:number}>();if(!clock||!Number.isSafeInteger(clock.epoch)||clock.epoch>=Number.MAX_SAFE_INTEGER)throw unavailable();
 const at=now(),mutation=id(),guard=ownerGate(user,config),outcome:HostedOwnershipOutcome={status:'transferred',receipt:{version:1,reservationId:reservation.id,workspaceId:reservation.workspaceId,siteId:reservation.siteId,generation:reservation.generation,fromUserId:reservation.fromUserId,toUserId:reservation.toUserId,fromSubject:reservation.fromSubject,toSubject:reservation.toSubject,revision:0,transferredAt:at}};
 const statements=[env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND revision=? AND initialized=1) AND ${guard.sql}
  AND EXISTS(SELECT 1 FROM members m JOIN hosted_identities h ON h.user_id=m.user_id WHERE m.user_id=? AND m.hosted_epoch=? AND h.issuer=? AND h.subject=?)
  AND EXISTS(SELECT 1 FROM members m JOIN hosted_identities h ON h.user_id=m.user_id JOIN "user" u ON u.id=m.user_id AND u.emailVerified=1 JOIN account a ON a.userId=h.user_id AND a.providerId=? AND a.accountId=h.subject
   WHERE m.user_id=? AND m.active=1 AND m.hosted_epoch=? AND m.roles=? AND h.issuer=? AND h.subject=? AND h.device_login_identifier<>'' AND ${proofSql()})
  AND EXISTS(SELECT 1 FROM hosted_membership_clock WHERE id=1 AND epoch=?) AND NOT EXISTS(SELECT 1 FROM hosted_owner_transfers WHERE reservation_id=? OR command_id=?) AND (SELECT COUNT(*) FROM hosted_owner_transfers)<?`)
  .bind(mutation,state.generation,user.id,at,state.site_id,state.generation,state.revision,...guard.values,user.id,reservation.expectedOwnerEpoch,config.issuer,reservation.fromSubject,HOSTED_PROVIDER_ID,reservation.toUserId,reservation.expectedTargetEpoch,JSON.stringify(reviewed.review.member.roles),config.issuer,reservation.toSubject,...proofValues(config,state),clock.epoch,reservation.id,reservation.commandId,HOSTED_MEMBER_COMMAND_LIMIT),
  env.DB.prepare(`UPDATE hosted_membership_clock SET epoch=epoch+1 WHERE id=1 AND ${markerGate}`).bind(mutation),
  env.DB.prepare(`UPDATE members SET hosted_epoch=(SELECT epoch FROM hosted_membership_clock WHERE id=1) WHERE user_id IN (?,?) AND ${markerGate}`).bind(reservation.fromUserId,reservation.toUserId,mutation),
  env.DB.prepare(`DELETE FROM "session" WHERE userId IN (?,?) AND ${markerGate}`).bind(reservation.fromUserId,reservation.toUserId,mutation),
  env.DB.prepare(`UPDATE workspace_owners SET user_id=?,established_at=? WHERE id=1 AND ${markerGate}`).bind(reservation.toUserId,at,mutation),
  ...finishOwnership(env,state,mutation,at,reservation,fingerprint,outcome)];
 await strictBatch(env,statements);const saved=await ownershipOutcome(env,reservation,fingerprint);if(saved?.status==='transferred')return saved.receipt;throw conflict(saved?.status==='cancelled'?'This ownership transfer was cancelled.':undefined);
});}

/** A durable cancellation wins the same local CAS as transfer. It grants no
 * access and may retire a stale-generation reservation after a restore. */
export async function cancelHostedOwnership(env:Env,input:HostedOwnershipReservation):Promise<HostedOwnershipOutcome>{return safe(async()=>{
 const {reservation,state,fingerprint}=await transferContext(env,input),prior=await ownershipOutcome(env,reservation,fingerprint);if(prior)return prior;
 const at=now(),mutation=id(),outcome:HostedOwnershipOutcome={status:'cancelled',receipt:{version:1,reservationId:reservation.id,workspaceId:reservation.workspaceId,siteId:reservation.siteId,generation:reservation.generation,fromUserId:reservation.fromUserId,toUserId:reservation.toUserId,cancelledAt:at}};
 const statements=[env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND revision=? AND initialized=1)
  AND EXISTS(SELECT 1 FROM hosted_identities WHERE issuer=? AND subject=? AND user_id=?) AND EXISTS(SELECT 1 FROM hosted_identities WHERE issuer=? AND subject=? AND user_id=?)
  AND NOT EXISTS(SELECT 1 FROM hosted_owner_transfers WHERE reservation_id=? OR command_id=?) AND (SELECT COUNT(*) FROM hosted_owner_transfers)<?`)
  .bind(mutation,state.generation,reservation.fromUserId,at,state.site_id,state.generation,state.revision,reservation.issuer,reservation.fromSubject,reservation.fromUserId,reservation.issuer,reservation.toSubject,reservation.toUserId,reservation.id,reservation.commandId,HOSTED_MEMBER_COMMAND_LIMIT),...finishOwnership(env,state,mutation,at,reservation,fingerprint,outcome)];
 await strictBatch(env,statements);const saved=await ownershipOutcome(env,reservation,fingerprint);if(saved)return saved;throw conflict();
});}
