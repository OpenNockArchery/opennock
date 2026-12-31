import {HTTPException} from 'hono/http-exception';
import type {Event,User} from '../domain/types';
import {EVENT_ACTIONS,activeEventAuthority,type EventAction,type EventAuthority} from '../domain/event-management';
import {isClubKey} from '../domain/clubs';
import {eventAuthoritySchema} from './event-management-schema';
import {get,site,type Aggregate,type AuthorizationGuard,type Site} from './db';

export interface EventAccessContext {
 readonly state:Site; readonly user:User; readonly event:Aggregate<Event>;
 readonly actions:readonly EventAction[]; readonly required:readonly EventAction[];
 readonly guard:AuthorizationGuard;
}
/** Better Auth D1 stores canonical ISO dates; retained local numeric epochs are
 * also supported. Malformed or absent expiry is never an active session. */
export const sessionExpiry=`CASE WHEN typeof(s.expiresAt) IN ('integer','real') THEN s.expiresAt>CAST((julianday('now')-2440587.5)*86400000 AS INTEGER) WHEN typeof(s.expiresAt)='text' THEN julianday(s.expiresAt)>julianday('now') ELSE 0 END`;
function denied():never{throw new HTTPException(403,{message:'Current permission is required for this event action.'});}
function changed():never{throw new HTTPException(409,{message:'The event or permissions changed. Refresh and review before continuing.'});}
const sameState=(a:Site,b:Site)=>a.site_id===b.site_id&&a.generation===b.generation&&a.revision===b.revision;

/** This does not authorize any private record projection. Callers additionally
 * apply keeper, field, evidence and other resource-specific privacy checks. */
export async function authorizeEventAction(db:D1Database,state:Site,user:User,eventId:string,required:EventAction|readonly EventAction[]):Promise<EventAccessContext>{
 const wanted=typeof required==='string'?[required]:[...required];
 if(!isClubKey(eventId)||!wanted.length||wanted.length>EVENT_ACTIONS.length||wanted.some(action=>!EVENT_ACTIONS.includes(action))||new Set(wanted).size!==wanted.length)denied();
 if(!sameState(state,await site(db)))changed();
 const session=(user as User&{sessionId?:string}).sessionId;
 const conditions=[`EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=?)`,`EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1 AND roles=?)`];
 const values:(string|number)[]=[state.site_id,state.generation,user.id,JSON.stringify(user.roles)];
 if(session!==undefined){if(!isClubKey(session))denied();conditions.push(`EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`);values.push(session,user.id);}
 const principal=await db.prepare(`SELECT 1 AS ok WHERE ${conditions.join(' AND ')}`).bind(...values).first();if(!principal)denied();
 const event=await get<Event>(db,state.generation,'events',eventId);if(!event||event.body.id!==eventId)denied();
 conditions.push(`EXISTS(SELECT 1 FROM aggregates WHERE generation=? AND collection='events' AND id=? AND version=? AND deleted=0)`);values.push(state.generation,eventId,event.version);
 let actions:readonly EventAction[]=EVENT_ACTIONS;
 if(!user.roles.includes('admin')){
  const rows=await db.prepare(`SELECT a.id,a.version,a.body,x.authority_version FROM aggregates a JOIN event_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version WHERE a.generation=? AND a.collection='eventAuthorities' AND a.deleted=0 AND json_extract(a.body,'$.eventId')=? AND json_extract(a.body,'$.userId')=? LIMIT 2`).bind(state.generation,eventId,user.id).all<{id:string;version:number;body:string;authority_version:number}>();
  if(rows.results.length!==1)denied();const row=rows.results[0];let authority:EventAuthority;
  try{authority=eventAuthoritySchema.parse(JSON.parse(row.body));}catch{denied();}
  if(authority.id!==row.id||authority.revision!==row.version||wanted.some(action=>!activeEventAuthority(authority,{siteId:state.site_id,generation:state.generation,eventId,userId:user.id,action,at:new Date().toISOString()},{generation:state.generation,authorityId:row.id,authorityVersion:row.authority_version})))denied();
  actions=Object.freeze([...authority.actions]);
  conditions.push(`EXISTS(SELECT 1 FROM aggregates a JOIN event_authority_activations x ON x.generation=a.generation AND x.authority_id=a.id AND x.authority_version=a.version WHERE a.generation=? AND a.collection='eventAuthorities' AND a.id=? AND a.version=? AND a.deleted=0 AND json_extract(a.body,'$.eventId')=? AND json_extract(a.body,'$.userId')=? AND json_extract(a.body,'$.revoked')=0 AND json_extract(a.body,'$.issuedSiteId')=? AND json_extract(a.body,'$.issuedGeneration')=? AND (json_extract(a.body,'$.expiresAt') IS NULL OR json_extract(a.body,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')) AND NOT EXISTS(SELECT 1 FROM json_each(?) r WHERE NOT EXISTS(SELECT 1 FROM json_each(a.body,'$.actions') p WHERE p.value=r.value)))`);
  values.push(state.generation,row.id,row.version,eventId,user.id,state.site_id,state.generation,JSON.stringify(wanted));
 }
 // One final SQL snapshot checks both authority and the watermark. A separate
 // last site read could otherwise follow a session revocation without a domain
 // journal change and return an already stale permission decision.
 const final=await db.prepare(`SELECT site_id,generation,revision,CASE WHEN ${conditions.join(' AND ')} THEN 1 ELSE 0 END AS allowed FROM site WHERE id=1`).bind(...values).first<Site&{allowed:number}>();
 if(!final||!sameState(state,final))changed();if(final.allowed!==1)denied();
 return {state,user,event,actions,required:Object.freeze(wanted),guard:{conditions:Object.freeze(conditions),values:Object.freeze(values)}};
}
