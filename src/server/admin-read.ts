import {HTTPException} from 'hono/http-exception';
import type {Bootstrap,User} from '../domain/types';
import {now,site,type Env} from './db';
import {sessionExpiry} from './event-access';
import {hostedBinding,hostedConfig} from './hosted-auth';

export type AdminSnapshot=Pick<Bootstrap,'siteId'|'generation'|'revision'>;

const denied=()=>new HTTPException(403,{message:'Administrator access is required.'});

/** This account is still an active administrator with the roles it signed in
 * with, on a live session. */
async function currentAdmin(env:Env,user:User,offline=false){
 if(!user.roles.includes('admin'))throw denied();
 const session=(user as User&{sessionId?:string}).sessionId;
 const values:(string|number)[]=[user.id,JSON.stringify(user.roles)];
 let sql='EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=?)';
 // The HTTP principal carries its session as a non-enumerable property.
 // Offline service exports have no browser session lease.
 if(!offline&&session!==undefined){
  const hosted=hostedConfig(env);
  if(hosted&&!await hostedBinding(env,hosted,user.id,undefined,undefined,session))throw denied();
  sql+=` AND EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`;
  values.push(session,user.id);
 }
 return {sql,values};
}

/** This account is scoring in a round that has ever been double-scored, so it
 * mustn't see the other record. The full export asks the same question of the
 * whole club in blindAssignment(). Asking it here keeps one file read small, and
 * puts the answer in the same statement as the access check. An event without
 * a saved round uses its own policy, as findRound() does. */
const keepsHiddenScore=`EXISTS(SELECT 1 FROM aggregates g
 JOIN aggregates e ON e.generation=g.generation AND e.collection='events' AND e.id=json_extract(g.body,'$.eventId') AND e.deleted=0
 LEFT JOIN aggregates r ON r.generation=g.generation AND r.collection='rounds' AND r.id=COALESCE(json_extract(g.body,'$.roundId'),e.id) AND r.deleted=0
 WHERE g.rowid IN (SELECT rowid FROM aggregates WHERE generation=site.generation AND collection='grants' AND deleted=0 AND json_extract(body,'$.userId')=?
   UNION SELECT rowid FROM aggregates WHERE generation=site.generation AND collection='grants' AND deleted=0 AND json_extract(body,'$.keeperId')=?
   UNION SELECT rowid FROM aggregates WHERE generation=site.generation AND collection='grants' AND deleted=0 AND json_extract(body,'$.keeperId')=
    (SELECT person_id FROM archer_profiles WHERE generation=site.generation AND user_id=?))
  AND NOT COALESCE(json_extract(g.body,'$.revoked'),0) AND julianday(json_extract(g.body,'$.expiresAt'))>julianday(?)
  AND (json_type(g.body,'$.actions') IS NULL OR EXISTS(SELECT 1 FROM json_each(g.body,'$.actions') WHERE value='score'))
  AND CASE WHEN r.id IS NULL THEN COALESCE(json_extract(g.body,'$.roundId'),e.id)=e.id AND json_extract(e.body,'$.recordPolicy')='double'
   ELSE EXISTS(SELECT 1 FROM json_each(r.body,'$.policyDeclarations') d WHERE json_extract(d.value,'$.policy')='double') END)`;

/** Check that this administrator may still copy the whole club, whatever has
 * been saved since the snapshot. The check and `statements` run as one
 * transaction, so what they read or write belongs to the moment that was
 * allowed. Writes must repeat `allowed`: a refused batch still runs. */
export async function clubReader(env:Env,user:User,{siteId,generation}:Pick<AdminSnapshot,'siteId'|'generation'>,
 statements:(allowed:{sql:string;values:(string|number)[]})=>D1PreparedStatement[]=()=>[]):Promise<D1Result[]>{
 const access=await currentAdmin(env,user),hidden=[user.id,user.id,user.id,now()];
 const same='id=1 AND site_id=? AND generation=?',scope=[siteId,generation];
 const allowed={sql:`EXISTS(SELECT 1 FROM site WHERE ${same} AND ${access.sql} AND NOT ${keepsHiddenScore})`,values:[...scope,...access.values,...hidden]};
 const [check,...results]=await env.DB.batch([
  env.DB.prepare(`SELECT ${same} AS same,${access.sql} AS admin,${keepsHiddenScore} AS hidden FROM site WHERE id=1`)
   .bind(...scope,...access.values,...hidden),
  ...statements(allowed),
 ]);
 const answer=check?.results[0] as {same:number;admin:number;hidden:number}|undefined;
 if(!answer?.same)throw new HTTPException(409,{message:'This club was replaced during the export. Start it again.'});
 if(!answer.admin)throw denied();
 if(answer.hidden)throw new HTTPException(403,{message:'You’re scoring in a round with two records, so you can’t export the club right now.'});
 return results;
}

/** The scoring grants were checked against this exact projection. Membership
 * and sessions can change independently of the journal, including during R2
 * reads. Never mark an export successful before those checks pass together. */
export async function finishAdminRead(env:Env,user:User,snapshot:AdminSnapshot,kind:'audit'|'health'|'export'|'service-export'){
 const access=await currentAdmin(env,user,kind==='service-export');
 const conditions='id=1 AND site_id=? AND generation=? AND revision=? AND '+access.sql;
 const values=[snapshot.siteId,snapshot.generation,snapshot.revision,...access.values];
 const allowed=kind==='export'||kind==='service-export'
  ?await env.DB.prepare(`UPDATE site SET last_export_at=? WHERE ${conditions} RETURNING 1 AS ok`).bind(now(),...values).first()
  :await env.DB.prepare(`SELECT 1 AS ok FROM site WHERE ${conditions}`).bind(...values).first();
 if(allowed)return;
 const head=await site(env.DB);
 if(head.site_id!==snapshot.siteId||head.generation!==snapshot.generation||head.revision!==snapshot.revision)
  throw new HTTPException(409,{message:'Something changed in this club. Try again.'});
 throw denied();
}
