import {z} from 'zod';
import {hash} from './db';
import {HostedEnrollmentError,hostedActorSchema,type HostedActor} from './hosted-contract';
import type {DirectoryContext} from './hosted-directory';
import type {HostedOwnershipReservation,HostedOwnershipReceipt,HostedOwnershipCancellation} from './hosted-member-lifecycle';

export const HOSTED_OWNERSHIP_LIMIT=16_384;
export const HOSTED_WORKSPACE_OWNERSHIP_LIMIT=1_024;
const key=z.string().min(1).max(200).refine(value=>value.trim()===value&&!/[\u0000-\u001f\u007f]/.test(value));
const integer=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),fingerprint=z.string().regex(/^[a-f0-9]{64}$/);
const requestSchema=z.object({commandId:z.uuid(),workspaceId:key,siteId:key,generation:integer.positive(),fromUserId:key,toSubject:key,toUserId:key,expectedOwnerEpoch:integer,expectedTargetEpoch:integer,expectedRevision:integer,reviewHash:fingerprint,reason:z.string().trim().min(1).max(2000)}).strict();
export type HostedOwnershipRequest=z.input<typeof requestSchema>;
const reservationSchema=requestSchema.extend({version:z.literal(1),id:z.uuid(),requestHash:fingerprint,issuer:z.string(),fromSubject:key,createdAt:z.iso.datetime()});
const receiptSchema=z.object({version:z.literal(1),reservationId:z.uuid(),workspaceId:key,siteId:key,generation:integer.positive(),fromUserId:key,toUserId:key,fromSubject:key,toSubject:key,revision:integer.positive(),transferredAt:z.iso.datetime()}).strict();
const cancellationSchema=z.object({version:z.literal(1),reservationId:z.uuid(),workspaceId:key,siteId:key,generation:integer.positive(),fromUserId:key,toUserId:key,cancelledAt:z.iso.datetime()}).strict();
export type HostedOwnershipOutcome={status:'transferred';receipt:HostedOwnershipReceipt}|{status:'cancelled';receipt:HostedOwnershipCancellation};
export type HostedOwnershipRecord={status:'reserved';reservation:HostedOwnershipReservation}|({reservation:HostedOwnershipReservation}&HostedOwnershipOutcome);
const outcomeSchema=z.discriminatedUnion('status',[z.object({status:z.literal('transferred'),receipt:receiptSchema}).strict(),z.object({status:z.literal('cancelled'),receipt:cancellationSchema}).strict()]);
const unavailable=()=>new HostedEnrollmentError(503,'unavailable','Workspace ownership is temporarily unavailable. Retry the original transfer.');
const conflict=()=>new HostedEnrollmentError(409,'command-conflict','Workspace ownership or this transfer changed. Review the original transfer.');
const denied=()=>new HostedEnrollmentError(403,'identity-required','The verified account that started this transfer is required.');
const invalid=()=>new HostedEnrollmentError(400,'invalid-request','The ownership transfer request is invalid.');
const capacity=()=>new HostedEnrollmentError(503,'capacity','Ownership transfer capacity is unavailable. Retry the same transfer after reviewing pending transfers.');
async function safe<T>(work:()=>Promise<T>):Promise<T>{try{return await work();}catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}}
function parse<T>(schema:z.ZodType<T>,input:unknown):T{const result=schema.safeParse(input);if(!result.success)throw invalid();return result.data;}
function actorFor(ctx:DirectoryContext,input:HostedActor){
 try{const url=new URL(ctx.issuer);if(url.origin!==ctx.issuer||url.username||url.password||!(url.protocol==='https:'||ctx.local&&url.protocol==='http:')||!Number.isSafeInteger(ctx.maxOwnedWorkspaces)||ctx.maxOwnedWorkspaces<1||ctx.maxOwnedWorkspaces>1000)throw unavailable();}catch{throw unavailable();}
 const actor=hostedActorSchema.safeParse(input);if(!actor.success||actor.data.issuer!==ctx.issuer)throw denied();return actor.data;
}

/** Indexed quota accounting. Initial reservations remain charged until their
 * activation trigger creates current ownership; incoming transfers are charged
 * until a real local transfer or cancellation receipt completes the saga. */
export const hostedOwnershipUsageSql=`((SELECT COUNT(*) FROM directory_enrollments WHERE issuer=? AND subject=? AND receipt IS NULL)
 +(SELECT COUNT(*) FROM directory_owners WHERE issuer=? AND subject=?)
 +(SELECT COUNT(*) FROM directory_ownership_transfers WHERE issuer=? AND to_subject=? AND status='reserved'))`;
export const hostedOwnershipUsageValues=(issuer:string,subject:string)=>[issuer,subject,issuer,subject,issuer,subject];
function canonical(actor:HostedActor,value:z.output<typeof requestSchema>){return {version:1 as const,commandId:value.commandId,workspaceId:value.workspaceId,siteId:value.siteId,generation:value.generation,issuer:actor.issuer,fromSubject:actor.subject,fromUserId:value.fromUserId,toSubject:value.toSubject,toUserId:value.toUserId,expectedOwnerEpoch:value.expectedOwnerEpoch,expectedTargetEpoch:value.expectedTargetEpoch,expectedRevision:value.expectedRevision,reviewHash:value.reviewHash,reason:value.reason};}
interface Stored {id:string;command_id:string;issuer:string;from_subject:string;from_user_id:string;to_subject:string;to_user_id:string;workspace_id:string;owner_version:number;request_hash:string;reservation:string;status:string;outcome:string|null;created_at:string;catalog_site:string|null;catalog_origin:string|null;catalog_state:string|null}
const select=`SELECT t.*,w.site_id AS catalog_site,w.origin AS catalog_origin,w.state AS catalog_state FROM directory_ownership_transfers t LEFT JOIN directory_workspaces w ON w.id=t.workspace_id WHERE t.issuer=? AND t.from_subject=?`;
function verifyOutcome(r:HostedOwnershipReservation,input:unknown):HostedOwnershipOutcome{
 const result=outcomeSchema.safeParse(input);if(!result.success)throw conflict();const outcome=result.data,receipt=outcome.receipt;
 if(receipt.reservationId!==r.id||receipt.workspaceId!==r.workspaceId||receipt.siteId!==r.siteId||receipt.generation!==r.generation||receipt.fromUserId!==r.fromUserId||receipt.toUserId!==r.toUserId||outcome.status==='transferred'&&(outcome.receipt.fromSubject!==r.fromSubject||outcome.receipt.toSubject!==r.toSubject||outcome.receipt.revision<=r.expectedRevision))throw conflict();return outcome;
}
async function decoded(ctx:DirectoryContext,actor:HostedActor,row:Stored):Promise<HostedOwnershipRecord>{
 try{
  const r=reservationSchema.parse(JSON.parse(row.reservation)),url=new URL(row.catalog_origin??'');
  if(r.issuer!==ctx.issuer||r.fromSubject!==actor.subject||r.id!==row.id||r.commandId!==row.command_id||r.requestHash!==row.request_hash||r.workspaceId!==row.workspace_id||r.fromUserId!==row.from_user_id||r.toUserId!==row.to_user_id||r.toSubject!==row.to_subject||r.issuer!==row.issuer||r.fromSubject!==row.from_subject||r.createdAt!==row.created_at||!Number.isSafeInteger(row.owner_version)||row.owner_version<1||r.siteId!==row.catalog_site||row.catalog_state!=='active'||url.origin!==row.catalog_origin||url.origin===ctx.issuer||!(url.protocol==='https:'||ctx.local&&url.protocol==='http:'))throw unavailable();
  if(await hash(JSON.stringify(canonical(actor,r)))!==r.requestHash)throw unavailable();
  if(row.status==='reserved'&&row.outcome===null)return {status:'reserved',reservation:r};
  const outcome=verifyOutcome(r,JSON.parse(row.outcome??''));if(row.status!==outcome.status)throw unavailable();return {...outcome,reservation:r};
 }catch{throw unavailable();}
}
async function stored(ctx:DirectoryContext,actor:HostedActor,field:'command_id'|'id',value:string){return ctx.db.prepare(select+` AND t.${field}=?`).bind(ctx.issuer,actor.subject,value).first<Stored>();}
async function batch(ctx:DirectoryContext,statements:D1PreparedStatement[]){const result=await ctx.db.batch(statements);if(result.length!==statements.length||result.some(row=>row.success!==true))throw unavailable();return result;}

/** Internal only: root establishes current owner authority and an exact reviewed
 * active admitted administrator before calling. Never accept this input as a
 * browser's assertion of identity, membership, database or ownership. */
export async function reserveHostedOwnership(ctx:DirectoryContext,inputActor:HostedActor,input:HostedOwnershipRequest):Promise<HostedOwnershipRecord>{return safe(async()=>{
 const actor=actorFor(ctx,inputActor),value=parse(requestSchema,input);if(actor.subject===value.toSubject||value.fromUserId===value.toUserId)throw conflict();
 const body=canonical(actor,value),requestHash=await hash(JSON.stringify(body));
 const previous=await stored(ctx,actor,'command_id',value.commandId);if(previous){const record=await decoded(ctx,actor,previous);if(record.reservation.requestHash!==requestHash)throw conflict();return record;}
 const r:HostedOwnershipReservation={...body,id:crypto.randomUUID(),requestHash,createdAt:new Date().toISOString()};
 const result=await batch(ctx,[ctx.db.prepare(`INSERT INTO directory_ownership_transfers(id,command_id,issuer,from_subject,from_user_id,to_subject,to_user_id,workspace_id,owner_version,request_hash,reservation,status,created_at)
  SELECT ?,?,?,?,?,?,?,w.id,o.version,?,?,'reserved',? FROM directory_workspaces w JOIN directory_owners o ON o.workspace_id=w.id
  WHERE w.id=? AND w.site_id=? AND w.state='active' AND o.issuer=? AND o.subject=? AND o.user_id=? AND o.version<9007199254740991
   AND (EXISTS(SELECT 1 FROM directory_memberships m WHERE m.workspace_id=w.id AND m.site_id=w.site_id AND m.origin=w.origin AND m.issuer=? AND m.subject=? AND m.user_id=?)
    OR EXISTS(SELECT 1 FROM directory_enrollments e WHERE e.workspace_id=w.id AND e.issuer=? AND e.subject=? AND e.receipt IS NOT NULL AND json_extract(e.reservation,'$.userId')=?))
   AND NOT EXISTS(SELECT 1 FROM directory_ownership_transfers WHERE workspace_id=w.id AND status='reserved')
   AND (SELECT entries FROM directory_ownership_capacity WHERE scope='global' AND identity='')<?
   AND COALESCE((SELECT entries FROM directory_ownership_capacity WHERE scope='workspace' AND identity=w.id),0)<?
   AND ${hostedOwnershipUsageSql}<? ON CONFLICT DO NOTHING`).bind(r.id,r.commandId,r.issuer,r.fromSubject,r.fromUserId,r.toSubject,r.toUserId,r.requestHash,JSON.stringify(r),r.createdAt,r.workspaceId,r.siteId,r.issuer,r.fromSubject,r.fromUserId,r.issuer,r.toSubject,r.toUserId,r.issuer,r.toSubject,r.toUserId,HOSTED_OWNERSHIP_LIMIT,HOSTED_WORKSPACE_OWNERSHIP_LIMIT,...hostedOwnershipUsageValues(r.issuer,r.toSubject),ctx.maxOwnedWorkspaces),
  ctx.db.prepare(select+' AND t.command_id=?').bind(ctx.issuer,actor.subject,r.commandId)]);
 const rows=result[1].results as unknown as Stored[];if(rows.length!==1)throw capacity();const record=await decoded(ctx,actor,rows[0]);if(record.reservation.requestHash!==requestHash)throw conflict();return record;
});}

/** Only a trusted actual workspace outcome may finalize/release capacity. A
 * missing local receipt is never proof that an in-flight transfer cannot commit. */
export async function completeHostedOwnership(ctx:DirectoryContext,inputActor:HostedActor,reservationId:string,inputOutcome:HostedOwnershipOutcome):Promise<HostedOwnershipRecord>{return safe(async()=>{
 const actor=actorFor(ctx,inputActor);parse(z.uuid(),reservationId);const row=await stored(ctx,actor,'id',reservationId);if(!row)throw denied();const current=await decoded(ctx,actor,row),outcome=verifyOutcome(current.reservation,inputOutcome),encoded=JSON.stringify(outcome),r=current.reservation;
 if(current.status!=='reserved'){if(JSON.stringify({status:current.status,receipt:current.receipt})!==encoded)throw conflict();return current;}
 const at=outcome.status==='transferred'?outcome.receipt.transferredAt:outcome.receipt.cancelledAt;
 const result=await batch(ctx,[
  ctx.db.prepare(`UPDATE directory_owners SET subject=?,user_id=?,version=version+1,updated_at=? WHERE workspace_id=? AND issuer=? AND subject=? AND user_id=? AND version=? AND ?='transferred'
   AND EXISTS(SELECT 1 FROM directory_ownership_transfers WHERE id=? AND status='reserved')`).bind(r.toSubject,r.toUserId,at,r.workspaceId,r.issuer,r.fromSubject,r.fromUserId,row.owner_version,outcome.status,r.id),
  ctx.db.prepare(`UPDATE directory_ownership_transfers SET status=?,outcome=? WHERE id=? AND status='reserved' AND EXISTS(
   SELECT 1 FROM directory_owners WHERE workspace_id=? AND issuer=? AND subject=? AND user_id=? AND version=?)`).bind(outcome.status,encoded,r.id,r.workspaceId,r.issuer,outcome.status==='transferred'?r.toSubject:r.fromSubject,outcome.status==='transferred'?r.toUserId:r.fromUserId,row.owner_version+(outcome.status==='transferred'?1:0)),
  ctx.db.prepare(select+' AND t.id=?').bind(ctx.issuer,actor.subject,r.id),
 ]);
 const rows=result[2].results as unknown as Stored[];if(rows.length!==1)throw unavailable();const record=await decoded(ctx,actor,rows[0]);if(record.status==='reserved'||JSON.stringify({status:record.status,receipt:record.receipt})!==encoded)throw conflict();return record;
});}
export async function readHostedOwnership(ctx:DirectoryContext,inputActor:HostedActor,commandId:string):Promise<HostedOwnershipRecord|null>{return safe(async()=>{
 const actor=actorFor(ctx,inputActor);parse(z.uuid(),commandId);const row=await stored(ctx,actor,'command_id',commandId);return row?decoded(ctx,actor,row):null;
});}
/** At most one pending transfer per catalog workspace (catalog cap 1,000).
 * Completed history has a separate bounded recovery listing. */
export async function listHostedOwnership(ctx:DirectoryContext,inputActor:HostedActor):Promise<HostedOwnershipRecord[]>{return safe(async()=>{
 const actor=actorFor(ctx,inputActor),rows=await ctx.db.prepare(select+" AND t.status='reserved' ORDER BY t.created_at,t.id LIMIT 1001").bind(ctx.issuer,actor.subject).all<Stored>();
 if(rows.success!==true||rows.results.length>1000)throw unavailable();return Promise.all(rows.results.map(row=>decoded(ctx,actor,row)));
});}
/** Retained terminal outcomes let the initiating account recover a lost reply
 * after a reload without relying on a browser-held command ID. The existing
 * outgoing index supports the stable reverse order and bounded result. */
export async function listRecentHostedOwnership(ctx:DirectoryContext,inputActor:HostedActor):Promise<HostedOwnershipRecord[]>{return safe(async()=>{
 const actor=actorFor(ctx,inputActor),rows=await ctx.db.prepare(select+" AND t.status IN ('transferred','cancelled') ORDER BY t.created_at DESC,t.id DESC LIMIT 50").bind(ctx.issuer,actor.subject).all<Stored>();
 if(rows.success!==true||rows.results.length>50)throw unavailable();
 const records=await Promise.all(rows.results.map(row=>decoded(ctx,actor,row)));if(records.some(record=>record.status==='reserved'))throw unavailable();return records;
});}
