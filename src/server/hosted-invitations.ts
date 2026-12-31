import {z} from 'zod';
import type {User} from '../domain/types';
import {hash,id,now,site,type Env,type Site} from './db';
import {hostedConfig,type HostedConfig} from './hosted-auth';
import {HOSTED_PROVIDER_ID,HostedEnrollmentError,hostedActorSchema,type HostedActor} from './hosted-contract';

export const HOSTED_INVITATION_LIMIT=4096;
const rolesSchema=z.array(z.enum(['scorer','coach','participant','admin'])).min(1).max(4).refine(values=>new Set(values).size===values.length).transform(values=>values.sort());
const tokenSchema=z.string().regex(/^[a-f0-9]{64}$/);
export const hostedInvitationInputSchema=z.object({commandId:z.uuid(),token:tokenSchema,email:z.email().max(254).transform(value=>value.toLowerCase()),name:z.string().trim().min(1).max(200),roles:rolesSchema}).strict();
const revokeSchema=z.object({commandId:z.uuid(),invitationId:z.uuid()}).strict();
const reservationSchema=z.object({issuer:z.string(),subject:z.string().min(1).max(200),workspaceId:z.string(),siteId:z.string(),origin:z.string(),userId:z.string().min(1).max(200),invitationId:z.uuid(),generation:z.number().int().positive()}).strict();
export type HostedInvitationInput=z.input<typeof hostedInvitationInputSchema>;
export type HostedInvitationReservation=z.infer<typeof reservationSchema>;
export interface HostedInvitation {id:string;workspaceId:string;siteId:string;generation:number;email:string;name:string;roles:('scorer'|'coach'|'participant'|'admin')[];createdAt:string;expiresAt:string;status:'pending'|'accepted'|'revoked'|'expired';acceptedAt?:string}
export interface HostedMemberAdmissionReceipt {version:1;invitationId:string;workspaceId:string;siteId:string;generation:number;userId:string;issuer:string;subject:string;acceptedAt:string;revision:number}
const receiptSchema=z.object({version:z.literal(1),invitationId:z.uuid(),workspaceId:z.string(),siteId:z.string(),generation:z.number().int().positive(),userId:z.string().min(1).max(200),issuer:z.string(),subject:z.string(),acceptedAt:z.iso.datetime(),revision:z.number().int().positive()}).strict();
interface InvitationRow {id:string;token_hash:string;request_hash:string;workspace_id:string;site_id:string;generation:number;email:string;name:string;roles:string;created_by:string;created_at:string;expires_at:string;revoked_at:string|null;accepted_at:string|null;accepted_subject:string|null;accepted_user_id:string|null}
interface Binding {user_id:string;name:string;email:string;roles:string|null;active:number|null}
const unavailable=()=>new HostedEnrollmentError(503,'unavailable','Workspace invitations are temporarily unavailable. Retry the same request.');
const invalid=()=>new HostedEnrollmentError(400,'invalid-request','The invitation request is invalid.');
const denied=()=>new HostedEnrollmentError(403,'identity-required','This invitation is unavailable for this account.');
const conflict=(message='This invitation changed. Review its current state before retrying.')=>new HostedEnrollmentError(409,'command-conflict',message);
async function safe<T>(operation:()=>Promise<T>):Promise<T>{try{return await operation();}catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}}
function parse<T>(schema:z.ZodType<T>,input:unknown):T {const result=schema.safeParse(input);if(!result.success)throw invalid();return result.data;}
function dto(row:InvitationRow):HostedInvitation {
 return {id:row.id,workspaceId:row.workspace_id,siteId:row.site_id,generation:row.generation,email:row.email,name:row.name,roles:parse(rolesSchema,JSON.parse(row.roles)),createdAt:row.created_at,expiresAt:row.expires_at,status:row.revoked_at?'revoked':row.accepted_at?'accepted':row.expires_at<=now()?'expired':'pending',...(row.accepted_at?{acceptedAt:row.accepted_at}:{})};
}
async function context(env:Env){const config=hostedConfig(env),state=await site(env.DB);if(!config||!state.initialized||state.site_id!==config.siteId)throw denied();return {config,state};}
function actorFor(config:HostedConfig,input:HostedActor){const actor=hostedActorSchema.safeParse(input);if(!actor.success||actor.data.issuer!==config.issuer)throw denied();return actor.data;}
async function admin(env:Env,user:User){
 if(!user.roles.includes('admin'))throw denied();
 const guard=adminGate(user),row=await env.DB.prepare(`SELECT 1 WHERE ${guard.sql}`).bind(...guard.values).first();if(!row)throw denied();
}
function scopeMatches(row:InvitationRow,state:Site,config:HostedConfig){return row.site_id===state.site_id&&row.generation===state.generation&&row.workspace_id===config.workspaceId;}
const markerGate='EXISTS(SELECT 1 FROM mutations WHERE id=?)';
function marker(env:Env,state:Site,actorId:string,mutation:string,at:string,extra:string,values:(string|number|null)[]){return env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND revision=? AND initialized=1) AND ${extra}`).bind(mutation,state.generation,actorId,at,state.site_id,state.generation,state.revision,...values);}
function adminGate(user:User){const session=(user as User&{sessionId?:string}).sessionId;return {sql:"EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=? AND EXISTS(SELECT 1 FROM json_each(roles) WHERE value='admin'))"+(session?' AND EXISTS(SELECT 1 FROM "session" WHERE id=? AND userId=?)':''),values:[user.id,JSON.stringify(user.roles),...(session?[session,user.id]:[])]};}
function auditAndFinish(env:Env,state:Site,mutation:string,at:string,actorId:string,kind:string,after:unknown){return [
 env.DB.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,after_json) SELECT ?,?,?,?,?,?,? WHERE ${markerGate}`).bind(id(),mutation,state.generation,kind,actorId,at,JSON.stringify(after),mutation),
 env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'_commits',?,1,?,0,? WHERE ${markerGate}`).bind(mutation,state.generation,mutation,JSON.stringify({actorId,kind}),at,mutation),
 env.DB.prepare(`UPDATE site SET revision=(SELECT MAX(seq) FROM journal) WHERE id=1 AND ${markerGate}`).bind(mutation),
 ];}
async function batch(env:Env,statements:D1PreparedStatement[]){const results=await env.DB.batch(statements);if(results.length!==statements.length||results.some(result=>result.success!==true)||![0,1].includes(results[0].meta.changes))throw unavailable();return results[0].meta.changes===1;}
async function byId(env:Env,invitationId:string){return env.DB.prepare('SELECT * FROM hosted_invitations WHERE id=?').bind(invitationId).first<InvitationRow>();}
async function binding(env:Env,actor:HostedActor){return env.DB.prepare('SELECT h.user_id,u.name,u.email,m.roles,m.active FROM hosted_identities h JOIN "user" u ON u.id=h.user_id LEFT JOIN members m ON m.user_id=h.user_id WHERE h.issuer=? AND h.subject=?').bind(actor.issuer,actor.subject).first<Binding>();}

export async function createHostedInvitation(env:Env,user:User,input:unknown):Promise<HostedInvitation>{return safe(async()=>{
 const value=parse(hostedInvitationInputSchema,input),{config,state}=await context(env);await admin(env,user);
 const tokenHash=await hash(value.token),fingerprint=await hash(JSON.stringify({...value,token:tokenHash}));
 const previous=await byId(env,value.commandId);
 const verify=(row:InvitationRow)=>{if(row.request_hash!==fingerprint||row.created_by!==user.id||!scopeMatches(row,state,config))throw conflict();return dto(row);};
 if(previous)return verify(previous);
 if(await env.DB.prepare('SELECT 1 FROM hosted_invitation_commands WHERE command_id=?').bind(value.commandId).first())throw conflict();
 const at=now(),expiresAt=new Date(Date.now()+7*86400000).toISOString(),mutation=id(),guard=adminGate(user);
 const statements=[marker(env,state,user.id,mutation,at,`${guard.sql} AND NOT EXISTS(SELECT 1 FROM hosted_invitations WHERE id=? OR token_hash=?) AND NOT EXISTS(SELECT 1 FROM hosted_invitation_commands WHERE command_id=?) AND (SELECT COUNT(*) FROM hosted_invitations)<?`,[...guard.values,value.commandId,tokenHash,value.commandId,HOSTED_INVITATION_LIMIT]),
 env.DB.prepare(`INSERT INTO hosted_invitations(id,token_hash,request_hash,workspace_id,site_id,generation,email,name,roles,created_by,created_at,expires_at,mutation_id) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${markerGate}`).bind(value.commandId,tokenHash,fingerprint,config.workspaceId,state.site_id,state.generation,value.email,value.name,JSON.stringify(value.roles),user.id,at,expiresAt,mutation,mutation),
 ...auditAndFinish(env,state,mutation,at,user.id,'hosted-invitation-created',{invitationId:value.commandId,email:value.email,name:value.name,roles:value.roles,expiresAt})];
 await batch(env,statements);const saved=await byId(env,value.commandId);if(saved)return verify(saved);throw conflict('The workspace or administrator authority changed, or invitation capacity was reached. Retry after reviewing the workspace.');
});}

export async function listHostedInvitations(env:Env,user:User,input:{cursor?:string;limit?:number}={}):Promise<{invitations:HostedInvitation[];nextCursor?:string}>{return safe(async()=>{
 const options=parse(z.object({cursor:z.uuid().optional(),limit:z.number().int().min(1).max(100).optional()}).strict(),input),{state}=await context(env);await admin(env,user);
 if(options.cursor&&!await byId(env,options.cursor))throw invalid();
 const limit=options.limit??100,result=await env.DB.prepare(`SELECT * FROM hosted_invitations WHERE generation=? ${options.cursor?'AND rowid<(SELECT rowid FROM hosted_invitations WHERE id=?)':''} ORDER BY rowid DESC LIMIT ?`).bind(state.generation,...(options.cursor?[options.cursor]:[]),limit+1).all<InvitationRow>();if(result.success!==true)throw unavailable();
 return {invitations:result.results.slice(0,limit).map(dto),...(result.results.length>limit?{nextCursor:result.results[limit-1].id}:{})};
});}

export async function revokeHostedInvitation(env:Env,user:User,input:{commandId:string;invitationId:string}):Promise<HostedInvitation>{return safe(async()=>{
 const value=parse(revokeSchema,input),{state,config}=await context(env);await admin(env,user);const fingerprint=await hash(JSON.stringify(value));
 const read=()=>env.DB.prepare('SELECT actor_id,request_hash,receipt FROM hosted_invitation_commands WHERE command_id=?').bind(value.commandId).first<{actor_id:string;request_hash:string;receipt:string}>();
 const verify=(row:{actor_id:string;request_hash:string;receipt:string})=>{if(row.actor_id!==user.id||row.request_hash!==fingerprint)throw conflict();const result=JSON.parse(row.receipt) as HostedInvitation;if(result.generation!==state.generation||result.siteId!==state.site_id)throw conflict();return result;};
 const previous=await read();if(previous)return verify(previous);
 const invitation=await byId(env,value.invitationId);if(!invitation||!scopeMatches(invitation,state,config))throw denied();if(await byId(env,value.commandId))throw conflict();
 if(invitation.accepted_at)throw conflict('This invitation was already accepted. Use membership management to change current permissions.');
 if(invitation.revoked_at)return dto(invitation);if(invitation.expires_at<=now())throw conflict('This invitation has expired. Create a new invitation if access is still intended.');
 const at=now(),mutation=id(),guard=adminGate(user),receipt={...dto(invitation),status:'revoked' as const};
 const statements=[marker(env,state,user.id,mutation,at,`${guard.sql} AND NOT EXISTS(SELECT 1 FROM hosted_invitation_commands WHERE command_id=?) AND NOT EXISTS(SELECT 1 FROM hosted_invitations WHERE id=?) AND (SELECT COUNT(*) FROM hosted_invitation_commands)<? AND EXISTS(SELECT 1 FROM hosted_invitations WHERE id=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>MAX(?,strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,[...guard.values,value.commandId,value.commandId,HOSTED_INVITATION_LIMIT*2,value.invitationId,at]),
 env.DB.prepare(`UPDATE hosted_invitations SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND ${markerGate}`).bind(at,value.invitationId,mutation),
 ...auditAndFinish(env,state,mutation,at,user.id,'hosted-invitation-revoked',{invitationId:value.invitationId}),
 env.DB.prepare(`INSERT INTO hosted_invitation_commands(command_id,invitation_id,actor_id,request_hash,receipt,mutation_id) SELECT ?,?,?,?,?,? WHERE ${markerGate}`).bind(value.commandId,value.invitationId,user.id,fingerprint,JSON.stringify(receipt),mutation,mutation)];
 await batch(env,statements);const saved=await read();if(saved)return verify(saved);throw conflict();
});}

async function reviewed(env:Env,inputActor:HostedActor,token:string){
 parse(tokenSchema,token);const {config,state}=await context(env),actor=actorFor(config,inputActor),row=await env.DB.prepare('SELECT * FROM hosted_invitations WHERE token_hash=?').bind(await hash(token)).first<InvitationRow>();
 if(!row||!scopeMatches(row,state,config)||row.revoked_at||!row.accepted_at&&row.expires_at<=now()||actor.email!==row.email||row.accepted_subject&&row.accepted_subject!==actor.subject)throw denied();
 const existing=await binding(env,actor);
 if(!row.accepted_at&&existing&&existing.active!==1)throw conflict('Membership restoration requires a separate review of previous permissions. This invitation cannot reactivate them.');
 if(!row.accepted_at&&existing&&JSON.stringify(parse(rolesSchema,JSON.parse(existing.roles??'[]')))!==row.roles)throw conflict('An invitation cannot change an active member’s roles. Ask an administrator to review membership permissions.');
 return {config,state,actor,row,existing};
}
export async function reviewHostedInvitation(env:Env,actor:HostedActor,token:string):Promise<{invitation:HostedInvitation;alreadyAccepted:boolean;existingUserId?:string}>{return safe(async()=>{
 const {row,existing}=await reviewed(env,actor,token);return {invitation:dto(row),alreadyAccepted:!!row.accepted_at,...(existing?{existingUserId:existing.user_id}:{})};
});}

/** Internal only: the verified issuer actor and stable local ID reservation come
 * from the identity service, never the browser body. Email only checks the
 * invitation addressee; it never chooses or links a local user or person. */
export async function acceptHostedInvitation(env:Env,inputActor:HostedActor,token:string,inputReservation:HostedInvitationReservation):Promise<HostedMemberAdmissionReceipt>{return safe(async()=>{
 const reservation=parse(reservationSchema,inputReservation),{config,state,actor,row,existing}=await reviewed(env,inputActor,token);
 if(reservation.issuer!==actor.issuer||reservation.subject!==actor.subject||reservation.workspaceId!==config.workspaceId||reservation.siteId!==state.site_id||reservation.origin!==config.origin||reservation.invitationId!==row.id||reservation.generation!==state.generation||existing&&reservation.userId!==existing.user_id)throw conflict();
 type StoredAdmission={receipt:string;invitation_id:string;issuer:string;subject:string;workspace_id:string;site_id:string;generation:number;user_id:string;accepted_at:string;current_site_id:string;current_generation:number;current_initialized:number;revoked_at:string|null;accepted_subject:string|null;accepted_user_id:string|null};
 const readReceipt=()=>env.DB.prepare(`SELECT a.*,s.site_id AS current_site_id,s.generation AS current_generation,s.initialized AS current_initialized,i.revoked_at,i.accepted_subject,i.accepted_user_id
  FROM hosted_member_admissions a JOIN hosted_invitations i ON i.id=a.invitation_id JOIN site s ON s.id=1 WHERE a.invitation_id=?`).bind(row.id).first<StoredAdmission>();
 const verify=(stored:StoredAdmission)=>{
  if(stored.current_site_id!==state.site_id||stored.current_generation!==state.generation||stored.current_initialized!==1||stored.revoked_at)throw denied();
  const receipt=parse(receiptSchema,JSON.parse(stored.receipt));if(receipt.invitationId!==row.id||receipt.issuer!==actor.issuer||receipt.subject!==actor.subject||receipt.userId!==reservation.userId||receipt.siteId!==state.site_id||receipt.workspaceId!==config.workspaceId||receipt.generation!==state.generation)throw conflict();
  if(stored.invitation_id!==receipt.invitationId||stored.issuer!==receipt.issuer||stored.subject!==receipt.subject||stored.workspace_id!==receipt.workspaceId||stored.site_id!==receipt.siteId||stored.generation!==receipt.generation||stored.user_id!==receipt.userId||stored.accepted_at!==receipt.acceptedAt||stored.accepted_subject!==receipt.subject||stored.accepted_user_id!==receipt.userId)throw unavailable();
  return receipt;
 };
 if(row.accepted_at){const stored=await readReceipt();if(!stored)throw unavailable();return verify(stored);}
 const local=await env.DB.prepare('SELECT id FROM "user" WHERE id=? OR lower(email)=?').bind(reservation.userId,actor.email).all<{id:string}>();if(local.success!==true)throw unavailable();if(!existing&&local.results.length||existing&&local.results.some(value=>value.id!==existing.user_id))throw conflict('An existing local account requires explicit identity review. Email never links accounts.');
 const prior=await env.DB.prepare("SELECT version,body,deleted FROM aggregates WHERE generation=? AND collection='identities' AND id=?").bind(state.generation,reservation.userId).first<{version:number;body:string;deleted:number}>();
 if(!existing&&prior)throw conflict();
 const at=now(),mutation=id(),roles=JSON.parse(row.roles) as HostedInvitation['roles'],identity={id:reservation.userId,name:existing?.name??actor.name,email:existing?.email??actor.email,roles},version=(prior?.version??0)+1;
 const authority="EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND EXISTS(SELECT 1 FROM json_each(roles) WHERE value='admin'))";
 const bindingGate=existing?'EXISTS(SELECT 1 FROM hosted_identities h JOIN members m ON m.user_id=h.user_id JOIN "user" u ON u.id=h.user_id JOIN account a ON a.userId=h.user_id AND a.providerId=? AND a.accountId=h.subject WHERE h.issuer=? AND h.subject=? AND h.user_id=? AND m.active=1 AND m.roles=? AND u.name=? AND u.email=?)':'NOT EXISTS(SELECT 1 FROM hosted_identities WHERE issuer=? AND subject=? OR user_id=?) AND NOT EXISTS(SELECT 1 FROM "user" WHERE id=? OR lower(email)=?) AND NOT EXISTS(SELECT 1 FROM account WHERE providerId=? AND accountId=?)';
 const bindingValues=existing?[HOSTED_PROVIDER_ID,actor.issuer,actor.subject,reservation.userId,existing.roles!,existing.name,existing.email]:[actor.issuer,actor.subject,reservation.userId,reservation.userId,actor.email,HOSTED_PROVIDER_ID,actor.subject];
 const statements=[marker(env,state,reservation.userId,mutation,at,`${authority} AND EXISTS(SELECT 1 FROM hosted_invitations WHERE id=? AND generation=? AND revoked_at IS NULL AND accepted_at IS NULL AND expires_at>MAX(?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))) AND ${bindingGate} AND COALESCE((SELECT version FROM aggregates WHERE generation=? AND collection='identities' AND id=?),0)=?`,[row.created_by,row.id,state.generation,at,...bindingValues,state.generation,reservation.userId,prior?.version??0])];
 if(!existing)statements.push(
 env.DB.prepare(`INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) SELECT ?,?,?,1,?,? WHERE ${markerGate}`).bind(reservation.userId,actor.name,actor.email,at,at,mutation),
 env.DB.prepare(`INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) SELECT ?,?,?,?,?,? WHERE ${markerGate}`).bind(id(),actor.subject,HOSTED_PROVIDER_ID,reservation.userId,at,at,mutation),
 env.DB.prepare(`INSERT INTO hosted_identities(issuer,subject,user_id,linked_at) SELECT ?,?,?,? WHERE ${markerGate}`).bind(actor.issuer,actor.subject,reservation.userId,at,mutation),
 env.DB.prepare(`INSERT INTO members(user_id,roles,active) SELECT ?,?,1 WHERE ${markerGate}`).bind(reservation.userId,row.roles,mutation));
 statements.push(
 env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,body) SELECT ?,'identities',?,?,? WHERE ${markerGate} ON CONFLICT(generation,collection,id) DO UPDATE SET version=excluded.version,body=excluded.body,deleted=0`).bind(state.generation,reservation.userId,version,JSON.stringify(identity),mutation),
 env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'identities',?,?,?,0,? WHERE ${markerGate}`).bind(mutation,state.generation,reservation.userId,version,JSON.stringify(identity),at,mutation),
 env.DB.prepare(`UPDATE hosted_invitations SET accepted_at=?,accepted_subject=?,accepted_user_id=? WHERE id=? AND ${markerGate}`).bind(at,actor.subject,reservation.userId,row.id,mutation),
 ...auditAndFinish(env,state,mutation,at,reservation.userId,'hosted-invitation-accepted',{invitationId:row.id,userId:reservation.userId,roles}),
 env.DB.prepare(`INSERT INTO hosted_member_admissions(invitation_id,issuer,subject,workspace_id,site_id,generation,user_id,mutation_id,receipt,accepted_at) SELECT ?,?,?,?,?,?,?,?,json_set(?,'$.revision',(SELECT revision FROM site WHERE id=1)),? WHERE ${markerGate}`).bind(row.id,actor.issuer,actor.subject,config.workspaceId,state.site_id,state.generation,reservation.userId,mutation,JSON.stringify({version:1,invitationId:row.id,workspaceId:config.workspaceId,siteId:state.site_id,generation:state.generation,userId:reservation.userId,issuer:actor.issuer,subject:actor.subject,acceptedAt:at}),at,mutation));
 await batch(env,statements);const stored=await readReceipt();if(stored)return verify(stored);throw conflict('The invitation, workspace, or administrator authority changed. Review the invitation before retrying.');
});}
