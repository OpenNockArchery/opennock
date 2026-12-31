import {z} from 'zod';

/** Server-established identity. Never construct this from an HTTP request body.
 * Email verification does not establish any archer/profile relationship. */
export interface HostedActor {issuer:string;subject:string;name:string;email:string;emailVerified:boolean}
export const HOSTED_PROVIDER_ID='opennock-hosted';
const key=z.string().min(1).max(200);
const origin=z.string().max(300).refine(value=>{
  try{const url=new URL(value);return url.origin===value&&!url.username&&!url.password&&['https:','http:'].includes(url.protocol);}catch{return false;}
});
export const hostedActorSchema=z.object({issuer:origin,subject:key,name:z.string().trim().min(1).max(200),email:z.email().max(254).transform(value=>value.toLowerCase()),emailVerified:z.literal(true)}).strict();
export const workspaceRequestSchema=z.object({commandId:z.uuid(),name:z.string().trim().min(1).max(100)}).strict();

/** Immutable server-side reservation, loaded from the identity directory.
 * An HTTP caller's copy is not authorization to allocate or initialize a site.
 * The operator's catalog, not these strings alone, selects a D1/R2 binding. */
export const workspaceReservationSchema=z.object({
  version:z.literal(1),id:z.uuid(),commandId:z.uuid(),requestHash:z.string().regex(/^[a-f0-9]{64}$/),
  workspaceId:key,origin,siteId:key,generation:z.number().int().positive(),userId:z.uuid(),
  issuer:origin,subject:key,workspaceName:z.string().trim().min(1).max(100),
  ownerName:z.string().trim().min(1).max(200),ownerEmail:z.email().max(254),
  providerId:z.literal(HOSTED_PROVIDER_ID),createdAt:z.iso.datetime(),
}).strict();
export type WorkspaceReservation=z.infer<typeof workspaceReservationSchema>;
export const workspaceEnrollmentReceiptSchema=z.object({
  version:z.literal(1),reservationId:z.uuid(),workspaceId:key,siteId:key,
  generation:z.number().int().positive(),userId:z.uuid(),activatedAt:z.iso.datetime(),revision:z.number().int().positive(),
}).strict();
export type WorkspaceEnrollmentReceipt=z.infer<typeof workspaceEnrollmentReceiptSchema>;
export type DirectoryReservation={status:'reserved'|'active';reservation:WorkspaceReservation;receipt?:WorkspaceEnrollmentReceipt};
export class HostedEnrollmentError extends Error {
  constructor(readonly status:400|403|409|503,readonly reason:'invalid-request'|'identity-required'|'command-conflict'|'capacity'|'workspace-conflict'|'unavailable',message:string){super(message);}
}
