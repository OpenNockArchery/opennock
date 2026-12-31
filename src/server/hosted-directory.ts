import {z} from 'zod';
import {hash} from './db';
import {hostedOwnershipUsageSql,hostedOwnershipUsageValues} from './hosted-ownership';
import {HOSTED_PROVIDER_ID,HostedEnrollmentError,hostedActorSchema,workspaceRequestSchema,workspaceReservationSchema,workspaceEnrollmentReceiptSchema,type HostedActor,type WorkspaceReservation,type WorkspaceEnrollmentReceipt,type DirectoryReservation} from './hosted-contract';

/** The caller establishes the account using hosted authentication, then passes
 * only that server identity. No method here is an HTTP identity/receipt endpoint. */
export interface DirectoryContext {db:D1Database;issuer:string;local:boolean;maxOwnedWorkspaces:number}
const slotSchema=z.object({id:z.string().min(1).max(200),origin:z.string().max(300),siteId:z.string().min(1).max(200),generation:z.number().int().positive()}).strict();
export type WorkspaceSlot=z.infer<typeof slotSchema>;
const unavailable=()=>new HostedEnrollmentError(503,'unavailable','Workspace enrollment is temporarily unavailable. Retry the original request.');
const conflict=()=>new HostedEnrollmentError(409,'command-conflict','This enrollment request changed. Review its original result before starting another.');
const invalid=()=>new HostedEnrollmentError(400,'invalid-request','The workspace request is invalid.');
const capacity=()=>new HostedEnrollmentError(503,'capacity','A workspace cannot be allocated right now. Retry the original request later.');
function trustedOrigin(value:string,local:boolean){
  try{
    const url=new URL(value);
    return url.origin===value&&!url.username&&!url.password&&(url.protocol==='https:'||local&&url.protocol==='http:');
  }catch{return false;}
}
function context(ctx:DirectoryContext){
  if(!trustedOrigin(ctx.issuer,ctx.local)||!Number.isSafeInteger(ctx.maxOwnedWorkspaces)||ctx.maxOwnedWorkspaces<1||ctx.maxOwnedWorkspaces>1000)throw unavailable();
}
function identity(ctx:DirectoryContext,input:HostedActor){
  context(ctx);const actor=hostedActorSchema.safeParse(input);
  if(!actor.success||actor.data.issuer!==ctx.issuer)throw new HostedEnrollmentError(403,'identity-required','A verified hosted account is required.');
  return actor.data;
}
async function batch(ctx:DirectoryContext,statements:D1PreparedStatement[]){
  try{const result=await ctx.db.batch(statements);if(result.length!==statements.length||result.some(value=>value.success!==true))throw unavailable();return result;}
  catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}
}

/** Operator-only registration of already-provisioned bindings. Immutable IDs,
 * origins and generations cannot be rebound under a pending or active customer.
 * Registration provisions no Cloudflare resource and activates no paid service. */
export async function registerWorkspaceSlot(ctx:DirectoryContext,input:WorkspaceSlot):Promise<void>{
  context(ctx);const parsed=slotSchema.safeParse(input);
  if(!parsed.success||!trustedOrigin(parsed.data.origin,ctx.local)||parsed.data.origin===ctx.issuer)throw invalid();
  const slot=parsed.data;
  const results=await batch(ctx,[ctx.db.prepare(`INSERT INTO directory_workspaces(id,origin,site_id,generation)
    SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM directory_workspaces WHERE id=?) OR (SELECT COUNT(*) FROM directory_workspaces)<1000
    ON CONFLICT(id) DO UPDATE SET origin=CASE WHEN directory_workspaces.origin=excluded.origin
      AND directory_workspaces.site_id=excluded.site_id AND directory_workspaces.generation=excluded.generation
      THEN directory_workspaces.origin ELSE NULL END RETURNING id`).bind(slot.id,slot.origin,slot.siteId,slot.generation,slot.id)]);
  if(!results[0].results.length)throw capacity();
}

interface StoredReservation {id:string;issuer:string;subject:string;command_id:string;request_hash:string;workspace_id:string;reservation:string;receipt:string|null;state:string;origin:string;site_id:string;generation:number;slot_reservation:string|null}
const selectReservation=`SELECT e.*,w.state,w.origin,w.site_id,w.generation,w.reservation_id AS slot_reservation
 FROM directory_enrollments e JOIN directory_workspaces w ON w.id=e.workspace_id
 WHERE e.issuer=? AND e.subject=? AND e.command_id=?`;
function decoded(row:StoredReservation,actor:Pick<HostedActor,'issuer'|'subject'>):DirectoryReservation {
  try{
    const reservation=workspaceReservationSchema.parse(JSON.parse(row.reservation));
    if(reservation.id!==row.id||reservation.id!==row.slot_reservation||reservation.issuer!==actor.issuer||reservation.subject!==actor.subject||
      row.issuer!==actor.issuer||row.subject!==actor.subject||reservation.commandId!==row.command_id||reservation.requestHash!==row.request_hash||
      reservation.workspaceId!==row.workspace_id||reservation.origin!==row.origin||reservation.siteId!==row.site_id||reservation.generation!==row.generation)throw unavailable();
    if(row.state==='reserved'&&row.receipt===null)return {status:'reserved',reservation};
    if(row.state!=='active'||row.receipt===null)throw unavailable();
    const receipt=workspaceEnrollmentReceiptSchema.parse(JSON.parse(row.receipt));
    if(!matches(reservation,receipt))throw unavailable();
    return {status:'active',reservation,receipt};
  }catch{throw unavailable();}
}
function matches(reservation:WorkspaceReservation,receipt:WorkspaceEnrollmentReceipt){
  return receipt.reservationId===reservation.id&&receipt.workspaceId===reservation.workspaceId&&receipt.siteId===reservation.siteId&&receipt.generation===reservation.generation&&receipt.userId===reservation.userId;
}
async function read(ctx:DirectoryContext,actor:ReturnType<typeof identity>,commandId:string){
  try{
    const row=await ctx.db.prepare(selectReservation).bind(actor.issuer,actor.subject,commandId).first<StoredReservation>();
    return row?decoded(row,actor):null;
  }catch{throw unavailable();}
}

/** Private account navigation/recovery metadata, never a workspace grant. */
export async function listWorkspaceReservations(ctx:DirectoryContext,inputActor:HostedActor):Promise<DirectoryReservation[]>{
  const actor=identity(ctx,inputActor);
  return listWorkspaceReservationsForRevocation(ctx,actor);
}

/** Server-only revocation lookup. A live authenticated subject may sign out
 * after email verification is removed; this does not permit enrollment or
 * account navigation and never asserts that the email is verified. */
export async function listWorkspaceReservationsForRevocation(ctx:DirectoryContext,input:Pick<HostedActor,'issuer'|'subject'>):Promise<DirectoryReservation[]>{
  context(ctx);
  const parsed=hostedActorSchema.pick({issuer:true,subject:true}).safeParse({issuer:input.issuer,subject:input.subject});
  if(!parsed.success||parsed.data.issuer!==ctx.issuer)throw new HostedEnrollmentError(403,'identity-required','An authenticated hosted account is required.');
  const actor=parsed.data;
  try{
    const query=selectReservation.replace(' AND e.command_id=?','')+' ORDER BY e.created_at,e.id LIMIT 1001';
    const result=await ctx.db.prepare(query).bind(actor.issuer,actor.subject).all<StoredReservation>();
    if(result.success!==true||result.results.length>1000)throw unavailable();
    return result.results.map(row=>decoded(row,actor));
  }catch{throw unavailable();}
}

/** Reserve one operator-owned slot. A committed reservation never expires or
 * silently moves to another slot after an uncertain response. Recovery resumes
 * its original local user ID and site. Releasing it requires a future explicit
 * reconciliation workflow proving no customer workspace was committed. */
export async function reserveWorkspace(ctx:DirectoryContext,inputActor:HostedActor,input:{commandId:string;name:string}):Promise<DirectoryReservation>{
  const actor=identity(ctx,inputActor),request=workspaceRequestSchema.safeParse(input);if(!request.success)throw invalid();
  const {commandId,name}=request.data,requestHash=await hash(JSON.stringify({version:1,name}));
  const reservationId=crypto.randomUUID(),userId=crypto.randomUUID(),createdAt=new Date().toISOString();
  // The transaction selects, reserves and reads. Both the account quota and the
  // available-slot decision are guarded at write time, including racing calls.
  const result=await batch(ctx,[
    ctx.db.prepare(`INSERT INTO directory_enrollments(id,issuer,subject,command_id,request_hash,workspace_id,reservation,created_at)
      SELECT ?,?,?,?,?,w.id,json_object('version',1,'id',?,'commandId',?,'requestHash',?,
        'workspaceId',w.id,'origin',w.origin,'siteId',w.site_id,'generation',w.generation,'userId',?,
        'issuer',?,'subject',?,'workspaceName',?,'ownerName',?,'ownerEmail',?,'providerId',?,'createdAt',?),?
      FROM directory_workspaces w WHERE w.state='available'
        AND NOT EXISTS(SELECT 1 FROM directory_enrollments WHERE issuer=? AND subject=? AND command_id=?)
        AND ${hostedOwnershipUsageSql}<?
      ORDER BY w.id LIMIT 1 ON CONFLICT DO NOTHING`)
      .bind(reservationId,actor.issuer,actor.subject,commandId,requestHash,reservationId,commandId,requestHash,userId,actor.issuer,actor.subject,name,actor.name,actor.email,HOSTED_PROVIDER_ID,createdAt,createdAt,actor.issuer,actor.subject,commandId,...hostedOwnershipUsageValues(actor.issuer,actor.subject),ctx.maxOwnedWorkspaces),
    ctx.db.prepare(`UPDATE directory_workspaces SET state='reserved',reservation_id=?
      WHERE state='available' AND id=(SELECT workspace_id FROM directory_enrollments WHERE id=?)`).bind(reservationId,reservationId),
    ctx.db.prepare(selectReservation).bind(actor.issuer,actor.subject,commandId),
  ]);
  const row=result[2].results[0] as StoredReservation|undefined;
  if(!row)throw capacity();
  const record=decoded(row,actor);
  if(record.reservation.requestHash!==requestHash)throw conflict();
  return record;
}

/** Only the server orchestration may supply the actual bound workspace's
 * durable receipt. This API does not accept a customer assertion of completion.
 * An active directory entry is navigation metadata, never workspace authority. */
export async function completeWorkspaceReservation(ctx:DirectoryContext,inputActor:HostedActor,commandId:string,inputReceipt:WorkspaceEnrollmentReceipt):Promise<DirectoryReservation>{
  const actor=identity(ctx,inputActor);if(!z.uuid().safeParse(commandId).success)throw invalid();
  const parsed=workspaceEnrollmentReceiptSchema.safeParse(inputReceipt);if(!parsed.success)throw invalid();
  const current=await read(ctx,actor,commandId);if(!current||!matches(current.reservation,parsed.data))throw conflict();
  const receipt=JSON.stringify(parsed.data);
  if(current.status==='active'){
    if(JSON.stringify(current.receipt)!==receipt)throw conflict();
    return current;
  }
  const r=current.reservation;
  const result=await batch(ctx,[
    ctx.db.prepare(`UPDATE directory_enrollments SET receipt=? WHERE id=? AND issuer=? AND subject=? AND command_id=?
      AND request_hash=? AND receipt IS NULL AND EXISTS(SELECT 1 FROM directory_workspaces WHERE id=? AND state='reserved' AND reservation_id=?)`)
      .bind(receipt,r.id,actor.issuer,actor.subject,commandId,r.requestHash,r.workspaceId,r.id),
    ctx.db.prepare(`UPDATE directory_workspaces SET state='active' WHERE id=? AND state='reserved' AND reservation_id=?
      AND EXISTS(SELECT 1 FROM directory_enrollments WHERE id=? AND receipt=?)`).bind(r.workspaceId,r.id,r.id,receipt),
    ctx.db.prepare(selectReservation).bind(actor.issuer,actor.subject,commandId),
  ]);
  const row=result[2].results[0] as StoredReservation|undefined;if(!row)throw unavailable();
  const record=decoded(row,actor);
  if(record.status!=='active'||JSON.stringify(record.receipt)!==receipt)throw conflict();
  return record;
}

/** Recoverable two-database workflow. No cross-D1 atomicity is assumed. A lost
 * workspace response or directory activation failure leaves the exact durable
 * reservation available for replay, without another allocation or owner. */
export async function provisionWorkspace(ctx:DirectoryContext,actor:HostedActor,input:{commandId:string;name:string},activate:(reservation:WorkspaceReservation)=>Promise<WorkspaceEnrollmentReceipt>):Promise<DirectoryReservation>{
  const record=await reserveWorkspace(ctx,actor,input);if(record.status==='active')return record;
  let receipt:WorkspaceEnrollmentReceipt;
  try{receipt=await activate(record.reservation);}catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}
  return completeWorkspaceReservation(ctx,actor,input.commandId,receipt);
}
