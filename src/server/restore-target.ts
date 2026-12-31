import {HTTPException} from 'hono/http-exception';
import type {User} from '../domain/types';
import {finishAdminRead,type AdminSnapshot} from './admin-read';
import {now,type Env} from './db';
import {sessionExpiry} from './event-access';

// Recheck the conditions at the write itself. A new invitation or a personal
// practice need not move the site revision. An owner can also sign out mid-upload.
function emptyTarget(env:Env,user:User,target:AdminSnapshot){
 const session=(user as User&{sessionId?:string}).sessionId;
 const at=now();
 const sql=`EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND revision=?)
  AND EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=?)
  AND NOT EXISTS(SELECT 1 FROM aggregates WHERE generation=? AND (collection<>'identities' OR id<>?))
  AND NOT EXISTS(SELECT 1 FROM quick_practices)
  AND NOT EXISTS(SELECT 1 FROM personal_practice_cards)
  AND NOT EXISTS(SELECT 1 FROM members WHERE active=1 AND user_id<>?)
  AND NOT EXISTS(SELECT 1 FROM invites WHERE claimed_by IS NULL AND expires_at>?)
  ${env.HOSTED_WORKSPACE_ID?'AND NOT EXISTS(SELECT 1 FROM hosted_invitations WHERE generation=? AND revoked_at IS NULL AND accepted_at IS NULL AND expires_at>?)':''}
  ${session!==undefined?'AND EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND '+sessionExpiry+')':''}`;
 const args=[target.siteId,target.generation,target.revision,user.id,JSON.stringify(user.roles),target.generation,user.id,user.id,at,
  ...(env.HOSTED_WORKSPACE_ID?[target.generation,at]:[]),...(session!==undefined?[session,user.id]:[])];
 return {sql,args};
}
async function isEmpty(env:Env,{sql,args}:ReturnType<typeof emptyTarget>){
 return !!(await env.DB.prepare(`SELECT ${sql} AS allowed`).bind(...args).first<{allowed:number}>())?.allowed;
}
/** The same condition an import has to meet, so a club is only offered one that can work. */
export const canImport=(env:Env,user:User,target:AdminSnapshot)=>isEmpty(env,emptyTarget(env,user,target));

export async function restoreTarget(env:Env,user:User,target:AdminSnapshot){
 await finishAdminRead(env,user,target,'health');
 const guard=emptyTarget(env,user,target);
 if(!await isEmpty(env,guard))throw new HTTPException(409,{message:'Import needs an empty club with only its owner and no pending invitations. Nothing was changed.'});
 return guard;
}

/** Longer than any request can run, so an upload that was still writing has finished. */
const DISCARD_AFTER_MS=15*60_000;
export async function purgeExpiredRestores(env:Env){
 const db=env.DB,at=now();
 // Deleting an unfinished job queues its files. After that it can never commit.
 await db.batch([
  db.prepare('DELETE FROM restore_jobs WHERE expires_at<=?').bind(at),
  db.prepare('DELETE FROM club_exports WHERE expires_at<=?').bind(at),
  // A committed import keeps its job ID as its mutation ID. Never touch its files.
  db.prepare('DELETE FROM restore_discards WHERE job_id IN (SELECT id FROM mutations)'),
 ]);
 const before=new Date(Date.now()-DISCARD_AFTER_MS).toISOString();
 const {results}=await db.prepare(`SELECT object_key FROM restore_discards WHERE discarded_at<=?
  AND NOT EXISTS(SELECT 1 FROM mutations WHERE id=job_id) ORDER BY discarded_at LIMIT 500`)
  .bind(before).all<{object_key:string}>();
 if(!results.length)return;
 const keys=results.map(row=>row.object_key);
 // A failed deletion leaves the queue as it was for the next run. A file stored
 // again during this one was queued again too, so its newer row stays.
 await env.EVIDENCE.delete(keys);
 await db.prepare('DELETE FROM restore_discards WHERE discarded_at<=? AND object_key IN (SELECT value FROM json_each(?))').bind(before,JSON.stringify(keys)).run();
}
