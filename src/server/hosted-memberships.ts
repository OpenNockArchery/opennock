import {z} from 'zod';
import {HostedEnrollmentError,hostedActorSchema,type HostedActor} from './hosted-contract';
import type {DirectoryContext} from './hosted-directory';

export const HOSTED_MEMBERSHIP_LIMIT=16_384;
export const HOSTED_WORKSPACE_MEMBERSHIP_LIMIT=4_096;
export const HOSTED_SUBJECT_MEMBERSHIP_LIMIT=1_000;
/** Trusted server index only. This object is never an HTTP proof of membership. */
export interface HostedMembership {issuer:string;subject:string;workspaceId:string;siteId:string;origin:string;userId:string}
const key=z.string().min(1).max(200);
const requestSchema=z.object({workspaceId:key,existingUserId:key.optional()}).strict();
const unavailable=()=>new HostedEnrollmentError(503,'unavailable','Workspace membership is temporarily unavailable. Retry the original invitation.');
const conflict=()=>new HostedEnrollmentError(409,'command-conflict','This workspace account binding changed. Review the original invitation result.');
const denied=()=>new HostedEnrollmentError(403,'identity-required','A verified hosted account is required.');
const invalid=()=>new HostedEnrollmentError(400,'invalid-request','The workspace membership request is invalid.');
const capacity=()=>new HostedEnrollmentError(503,'capacity','Workspace membership cannot be reserved right now. Retry the original invitation later.');
function origin(value:unknown,local:boolean):value is string{
 if(typeof value!=='string')return false;
 try{const url=new URL(value);return url.origin===value&&!url.username&&!url.password&&(url.protocol==='https:'||local&&url.protocol==='http:');}catch{return false;}
}
function context(ctx:DirectoryContext){if(!origin(ctx.issuer,ctx.local))throw unavailable();}
interface StoredMembership {issuer:string;subject:string;workspace_id:string;site_id:string;origin:string;user_id:string;created_at:string;catalog_id:string|null;catalog_site:string|null;catalog_origin:string|null;catalog_state:string|null}
const select=`SELECT m.*,w.id AS catalog_id,w.site_id AS catalog_site,w.origin AS catalog_origin,w.state AS catalog_state
 FROM directory_memberships m LEFT JOIN directory_workspaces w ON w.id=m.workspace_id
 WHERE m.issuer=? AND m.subject=?`;
function decoded(ctx:DirectoryContext,row:StoredMembership,subject:string):HostedMembership{
 if(row.issuer!==ctx.issuer||row.subject!==subject||!key.safeParse(row.subject).success||!key.safeParse(row.workspace_id).success||!key.safeParse(row.site_id).success||!key.safeParse(row.user_id).success||!z.iso.datetime().safeParse(row.created_at).success||!origin(row.origin,ctx.local)||row.origin===ctx.issuer||row.catalog_id!==row.workspace_id||row.catalog_site!==row.site_id||row.catalog_origin!==row.origin||row.catalog_state!=='active')throw unavailable();
 return {issuer:row.issuer,subject:row.subject,workspaceId:row.workspace_id,siteId:row.site_id,origin:row.origin,userId:row.user_id};
}

/** Root orchestration validates the invitation and any existing local identity
 * first. It then durably reserves this index BEFORE committing local admission.
 * Pending entries participate in logout sweeps; listing always rechecks local
 * authority separately. Never pass a browser-supplied actor or existing user ID. */
export async function reserveHostedMembership(ctx:DirectoryContext,inputActor:HostedActor,input:{workspaceId:string;existingUserId?:string}):Promise<HostedMembership>{
 try{
  context(ctx);const parsedActor=hostedActorSchema.safeParse(inputActor);if(!parsedActor.success||parsedActor.data.issuer!==ctx.issuer)throw denied();
  const parsed=requestSchema.safeParse(input);if(!parsed.success)throw invalid();const actor=parsedActor.data,{workspaceId,existingUserId}=parsed.data;
  const userId=existingUserId??crypto.randomUUID(),at=new Date().toISOString();
  const results=await ctx.db.batch([
   ctx.db.prepare(`INSERT INTO directory_memberships(issuer,subject,workspace_id,site_id,origin,user_id,created_at)
    SELECT ?,?,w.id,w.site_id,w.origin,?,? FROM directory_workspaces w WHERE w.id=? AND w.state='active'
    AND NOT EXISTS(SELECT 1 FROM directory_memberships WHERE issuer=? AND subject=? AND workspace_id=w.id)
    AND (SELECT entries FROM directory_membership_capacity WHERE scope='global' AND identity='')<?
    AND COALESCE((SELECT entries FROM directory_membership_capacity WHERE scope='workspace' AND identity=w.id),0)<?
    AND COALESCE((SELECT entries FROM directory_membership_capacity WHERE scope='subject' AND identity=json_array(?,?)),0)<?
    ON CONFLICT DO NOTHING`).bind(actor.issuer,actor.subject,userId,at,workspaceId,actor.issuer,actor.subject,HOSTED_MEMBERSHIP_LIMIT,HOSTED_WORKSPACE_MEMBERSHIP_LIMIT,actor.issuer,actor.subject,HOSTED_SUBJECT_MEMBERSHIP_LIMIT),
   ctx.db.prepare(select+' AND m.workspace_id=?').bind(actor.issuer,actor.subject,workspaceId),
  ]);
  if(results.length!==2||results.some(result=>result.success!==true))throw unavailable();
  const rows=results[1].results as unknown as StoredMembership[];if(rows.length!==1)throw capacity();
  const result=decoded(ctx,rows[0],actor.subject);if(existingUserId!==undefined&&result.userId!==existingUserId)throw conflict();return result;
 }catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}
}

/** Subject-only server lookup also supports logout after verification is removed.
 * Includes every historical/pending index. It grants no navigation or authority. */
export async function listHostedMembershipsForSubject(ctx:DirectoryContext,input:Pick<HostedActor,'issuer'|'subject'>):Promise<HostedMembership[]>{
 try{
  context(ctx);const parsed=hostedActorSchema.pick({issuer:true,subject:true}).safeParse({issuer:input.issuer,subject:input.subject});if(!parsed.success||parsed.data.issuer!==ctx.issuer)throw denied();
  const rows=await ctx.db.prepare(select+' ORDER BY m.workspace_id LIMIT ?').bind(ctx.issuer,parsed.data.subject,HOSTED_SUBJECT_MEMBERSHIP_LIMIT+1).all<StoredMembership>();
  if(rows.success!==true||rows.results.length>HOSTED_SUBJECT_MEMBERSHIP_LIMIT)throw unavailable();return rows.results.map(row=>decoded(ctx,row,parsed.data.subject));
 }catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}
}
