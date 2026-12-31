import {z} from 'zod';
import {cardExtractSchema,cardPartSchema} from './card-extract';
import {photoContextSchema} from './photo-evidence';

export const evidenceUploadSchema=z.object({
 id:z.string().min(1).max(100),siteId:z.string().min(1).max(100),generation:z.number().int().positive(),
 actorId:z.string().min(1).max(100),eventId:z.string().min(1).max(100),roundId:z.string().min(1).max(100),
 entryId:z.string().min(1).max(100).nullable(),slot:z.enum(['A','B']).nullable(),kind:z.enum(['scorecard','photo']),photoContext:photoContextSchema.optional(),extract:cardExtractSchema.optional(),cardPart:cardPartSchema.optional(),
 name:z.string().min(1).max(200).refine(value=>!/[\r\n]/.test(value)),bytes:z.number().int().min(1).max(10_000_000),hash:z.string().regex(/^[a-f0-9]{64}$/),
}).strict().refine(command=>!command.cardPart||command.kind==='scorecard'&&!!command.entryId&&!!command.slot&&!!command.extract&&!command.photoContext);
export type EvidenceUploadCommand=z.infer<typeof evidenceUploadSchema>;
export interface EvidenceUploadReceipt {commandId:string;siteId:string;generation:number;actorId:string;evidenceId:string;hash:string;bytes:number}
export async function evidenceDigest(bytes:Uint8Array):Promise<string>{
 const digest=await crypto.subtle.digest('SHA-256',new Uint8Array(bytes));
 return [...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,'0')).join('');
}
/** Explicit field order binds retries to the original identity, scope and bytes. */
export function evidenceUploadCanonical(command:EvidenceUploadCommand):string{
 const fields=[command.id,command.siteId,command.generation,command.actorId,command.eventId,command.roundId,command.entryId,command.slot,command.kind,command.name,command.bytes,command.hash];
 if(command.cardPart)return JSON.stringify([...fields,null,command.extract,command.cardPart]);
 return JSON.stringify(command.extract!==undefined?[...fields,command.photoContext??null,command.extract]:command.photoContext===undefined?fields:[...fields,command.photoContext]);
}
export function checkedUploadReceipt(value:unknown,command:EvidenceUploadCommand):EvidenceUploadReceipt{
 const receipt=(value as {receipt?:Partial<EvidenceUploadReceipt>}|null)?.receipt;
 if(!receipt||receipt.commandId!==command.id||receipt.siteId!==command.siteId||receipt.generation!==command.generation||receipt.actorId!==command.actorId||receipt.hash!==command.hash||receipt.bytes!==command.bytes||typeof receipt.evidenceId!=='string'||!receipt.evidenceId)
  throw Error('The upload receipt could not be verified. The original is retained for retry.');
 return receipt as EvidenceUploadReceipt;
}
