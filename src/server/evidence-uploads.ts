import {HTTPException} from 'hono/http-exception';
import type {Evidence,User} from '../domain/types';
import {evidenceUploadCanonical,type EvidenceUploadCommand,type EvidenceUploadReceipt} from '../domain/evidence-upload';
import {checkedUploadReceipt} from '../domain/evidence-upload';
import {samePart} from '../domain/card-parts';
import {hash,id,type Env} from './db';
import {acquireOptionalWorkSlot} from './optional-work-admission';

export type StoredUploadEvidence=Evidence&{objectKey:string};
export interface EvidenceUploadReservation{
 commandId:string;siteId:string;generation:number;actorId:string;requestHash:string;
 evidenceId:string;objectKey:string;evidenceBody:string;status:'pending'|'received';receipt:string|null;
}
export class EvidenceUploadConflict extends HTTPException{
 constructor(){super(409,{message:'This upload command already identifies different content or scope.'});}
}
export class EvidenceUploadBusy extends HTTPException{
 readonly reason='evidence-upload';
 constructor(){super(503,{message:'The original upload is still being confirmed. Keep it saved and retry the same command.'});}
}
export class EvidenceUploadUnavailable extends EvidenceUploadBusy{}

/** Share the isolate's heavy-work slot with exports and restores. */
export function acquireEvidenceUploadSlot():()=>void{
 return acquireOptionalWorkSlot();
}

export async function uploadRequestHash(command:EvidenceUploadCommand){return hash(evidenceUploadCanonical(command));}

/** Insert is a durable reservation; the UNIQUE command ID serializes retries.
 * A different client command ID is intentionally a new upload operation; exact
 * retries must preserve the original ID and canonical request body.
 */
export async function reserveEvidenceUpload(env:Env,command:EvidenceUploadCommand,evidence:StoredUploadEvidence):Promise<EvidenceUploadReservation>{
 const requestHash=await uploadRequestHash(command),createdAt=evidence.createdAt;
 try{
  await env.DB.prepare(`INSERT INTO evidence_uploads(command_id,site_id,generation,actor_id,request_hash,evidence_id,object_key,evidence_body,status,receipt,created_at)
   VALUES(?,?,?,?,?,?,?,?, 'pending',NULL,?) ON CONFLICT(command_id) DO NOTHING`)
   .bind(command.id,command.siteId,command.generation,command.actorId,requestHash,evidence.id,evidence.objectKey,JSON.stringify(evidence),createdAt).run();
  const row=await env.DB.prepare('SELECT command_id AS commandId,site_id AS siteId,generation,actor_id AS actorId,request_hash AS requestHash,evidence_id AS evidenceId,object_key AS objectKey,evidence_body AS evidenceBody,status,receipt FROM evidence_uploads WHERE command_id=?')
   .bind(command.id).first<EvidenceUploadReservation>();
  if(!row)throw new Error('Evidence reservation was not returned.');
  if(row.siteId!==command.siteId||row.generation!==command.generation||row.actorId!==command.actorId||row.requestHash!==requestHash)throw new EvidenceUploadConflict();
  if(row.status!=='pending'&&row.status!=='received')throw new Error('Invalid evidence reservation state.');
  const saved=JSON.parse(row.evidenceBody) as StoredUploadEvidence;
  if(!samePart(saved.cardPart,command.cardPart)||saved.id!==row.evidenceId||saved.objectKey!==row.objectKey||saved.hash!==command.hash||saved.bytes!==command.bytes||saved.actorId!==command.actorId||saved.eventId!==command.eventId||saved.roundId!==command.roundId)throw new Error('Evidence reservation body is inconsistent.');
  return row;
 }catch(error){if(error instanceof EvidenceUploadConflict)throw error;throw new EvidenceUploadUnavailable();}
}

export async function getEvidenceUpload(env:Env,commandId:string):Promise<EvidenceUploadReservation|null>{
 try{return await env.DB.prepare('SELECT command_id AS commandId,site_id AS siteId,generation,actor_id AS actorId,request_hash AS requestHash,evidence_id AS evidenceId,object_key AS objectKey,evidence_body AS evidenceBody,status,receipt FROM evidence_uploads WHERE command_id=?').bind(commandId).first<EvidenceUploadReservation>();}
 catch{throw new EvidenceUploadUnavailable();}
}

export function receivedEvidenceUploadStatement(env:Env,reservation:EvidenceUploadReservation,receipt:EvidenceUploadReceipt,marker:string){
 return env.DB.prepare(`UPDATE evidence_uploads SET status='received',receipt=? WHERE command_id=? AND request_hash=? AND status='pending' AND EXISTS(SELECT 1 FROM mutations WHERE id=?)`)
  .bind(JSON.stringify(receipt),reservation.commandId,reservation.requestHash,marker);
}

export function reservationAuthorization(reservation:EvidenceUploadReservation){
 return {conditions:['EXISTS(SELECT 1 FROM evidence_uploads WHERE command_id=? AND request_hash=? AND status=\'pending\')'],values:[reservation.commandId,reservation.requestHash] as (string|number)[]};
}

export function parseUploadReceipt(reservation:EvidenceUploadReservation,command:EvidenceUploadCommand):EvidenceUploadReceipt{
 if(reservation.status!=='received'||!reservation.receipt)throw new EvidenceUploadUnavailable();
 try{
  const value=checkedUploadReceipt({receipt:JSON.parse(reservation.receipt)},command);
  if(value.evidenceId!==reservation.evidenceId)throw new Error('Receipt identity mismatch.');
  return value;
 }catch{throw new EvidenceUploadUnavailable();}
}

export function newEvidenceIdentity(){return id();}

export function uploadCommandBelongsTo(command:EvidenceUploadCommand,user:User,siteId:string,generation:number){
 return command.actorId===user.id&&command.siteId===siteId&&command.generation===generation;
}
