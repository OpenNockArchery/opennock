import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {isClubKey} from '../domain/clubs';
import {grantAllows,type Entry,type Event,type Grant,type User} from '../domain/types';
import {get,site,type AuthorizationGuard,type Env,type Site} from './db';
import {sessionExpiry} from './event-access';
import {hostedConfig} from './hosted-auth';

const empty:AuthorizationGuard={conditions:[],values:[]};

/** Profile identity is independent of permission. An inactive link can still
 * identify two aliases for the same keeper, but can never grant access. */
export async function profileOwners(db:D1Database,state:Site,personIds:readonly string[]):Promise<Map<string,string>>{
  if(!personIds.length)return new Map();
  const rows=await db.prepare(`SELECT person_id,user_id FROM archer_profiles WHERE generation=?
    AND person_id IN (SELECT value FROM json_each(?))`).bind(state.generation,JSON.stringify([...new Set(personIds)]))
    .all<{person_id:string;user_id:string}>();
  return new Map(rows.results.map(row=>[row.person_id,row.user_id]));
}

// Profile enrollment can occur outside the event journal's revision fence.
export function profileGuard(state:Site,people:readonly string[],owners:Map<string,string>,prior:AuthorizationGuard):AuthorizationGuard {
  if(!people.length)return prior;
  const expected=[...new Set(people)].map(id=>[id,owners.get(id)??null]);
  return {conditions:[...prior.conditions,`NOT EXISTS(SELECT 1 FROM json_each(?) expected
    LEFT JOIN archer_profiles p ON p.person_id=json_extract(expected.value,'$[0]') AND p.generation=?
    WHERE p.user_id IS NOT json_extract(expected.value,'$[1]'))`],
    values:[...prior.values,JSON.stringify(expected),state.generation]};
}

// Only the archer's own linked profile can score their entry. Other guardians,
// matching names and even an account with the same email give no such right.
const ownProfile=`EXISTS(SELECT 1 FROM json_each(person.body,'$.guardianIds') WHERE value=p.user_id)`;
const eligible=(env:Env)=>`SELECT e.id AS entry_id,p.user_id FROM aggregates e
  JOIN archer_profiles p ON p.generation=e.generation AND p.person_id=json_extract(e.body,'$.archerId')
  JOIN aggregates person ON person.generation=e.generation AND person.collection='people' AND person.id=p.person_id AND person.deleted=0
  JOIN members m ON m.user_id=p.user_id AND m.active=1
  JOIN "user" u ON u.id=p.user_id${hostedConfig(env)?' AND u.emailVerified=1':''}
  WHERE e.generation=? AND e.collection='entries' AND e.deleted=0 AND json_extract(e.body,'$.status')='accepted'
    AND ${ownProfile}`;

const validId=(id:string)=>isClubKey(id)&&!['__proto__','constructor','prototype'].includes(id)&&!/[\ud800-\udfff]/u.test(id);
const identifier=z.string().refine(validId);
const distinct=(ids:string[])=>new Set(ids).size===ids.length;
const practiceSelection=z.object({
  siteId:identifier,generation:z.int().positive(),actor:identifier,
  personIds:z.array(identifier).min(1).max(100).refine(distinct),
  scorerIds:z.array(identifier).max(3).refine(distinct),
}).strict();

/** Before practice entries exist, check just the selected people and scorers in
 * one snapshot. Assignment creation still rechecks the actual event and entry. */
export async function practiceScorers(env:Env,user:User,input:unknown){
  const parsed=practiceSelection.safeParse(input);
  if(!parsed.success)throw new HTTPException(400,{message:'Check the selected archers and scorers.'});
  const {siteId,generation,actor,personIds,scorerIds}=parsed.data;
  const session=(user as User&{sessionId?:string}).sessionId;
  const denied=()=>new HTTPException(403,{message:'Sign in again as an administrator.'});
  const changed=()=>new HTTPException(409,{message:'Refresh and choose your archers and scorers again.'});
  if(actor!==user.id||!user.roles.includes('admin')||!isClubKey(session))throw denied();
  const hosted=hostedConfig(env);
  if(hosted&&hosted.siteId!==siteId)throw changed();
  const rows=await env.DB.prepare(`
    WITH regular AS (
      SELECT u.id FROM json_each(?) choice
      JOIN members m ON m.user_id=choice.value AND m.active=1
      JOIN "user" u ON u.id=m.user_id${hosted?' AND u.emailVerified=1':''}
      WHERE EXISTS(SELECT 1 FROM json_each(m.roles) WHERE value IN ('admin','scorer'))
    )
    SELECT person.id AS personId, (SELECT COUNT(*) FROM regular) AS scorerCount,
      CASE WHEN u.id IS NOT NULL AND ${ownProfile} THEN u.id END AS selfScorerId,
      regular.id AS chosenId
    FROM site workspace
    JOIN members principal ON principal.user_id=? AND principal.active=1 AND principal.roles=?
    JOIN "user" admin ON admin.id=principal.user_id${hosted?' AND admin.emailVerified=1':''}
    JOIN "session" s ON s.userId=admin.id AND s.id=? AND ${sessionExpiry}
    CROSS JOIN json_each(?) requested
    LEFT JOIN aggregates person ON person.generation=workspace.generation AND person.collection='people'
      AND person.deleted=0 AND person.id=requested.value
    LEFT JOIN archer_profiles p ON p.generation=workspace.generation AND p.person_id=person.id
    LEFT JOIN members owner ON owner.user_id=p.user_id AND owner.active=1
    LEFT JOIN "user" u ON u.id=owner.user_id${hosted?' AND u.emailVerified=1':''}
    LEFT JOIN regular ON regular.id=p.user_id
    WHERE workspace.id=1 AND workspace.site_id=? AND workspace.generation=?
    ORDER BY requested.key`).bind(JSON.stringify(scorerIds),actor,JSON.stringify(user.roles),session,
      JSON.stringify(personIds),siteId,generation)
    .all<{personId:string|null;scorerCount:number;selfScorerId:string|null;chosenId:string|null}>();
  if(!rows.results.length){
    const current=await site(env.DB);
    if(current.site_id!==siteId||current.generation!==generation)throw changed();
    throw denied();
  }
  if(rows.results.length!==personIds.length)throw changed();
  const people=personIds.map((personId,i)=>{
    const row=rows.results[i];
    if(row.personId!==personId||row.scorerCount!==scorerIds.length)throw changed();
    if(row.selfScorerId!==null){
      if(!validId(row.selfScorerId))throw changed();
      return {personId,selfScorerId:row.selfScorerId};
    }
    return row.chosenId?{personId,blockedScorerId:row.chosenId}:{personId};
  });
  return {siteId,generation,actor,people,scorerIds};
}

export async function eligibleSelfScorers(env:Env,state:Site,entryIds:readonly string[]):Promise<Map<string,string>>{
  if(!entryIds.length)return new Map();
  const rows=await env.DB.prepare(eligible(env)+' AND e.id IN (SELECT value FROM json_each(?))')
    .bind(state.generation,JSON.stringify(entryIds)).all<{entry_id:string;user_id:string}>();
  return new Map(rows.results.map(row=>[row.entry_id,row.user_id]));
}

export function selfOnly(item:Grant){
  return item.selfScoring===true&&item.mode==='digital'&&item.keeperId===item.userId&&item.entryIds.length===1&&
    item.actions?.length===1&&item.actions[0]==='score';
}

export function selfScoringGuard(env:Env,state:Site,item:Grant,prior:AuthorizationGuard=empty):AuthorizationGuard {
  if(!item.selfScoring)return prior;
  if(!selfOnly(item))return {conditions:[...prior.conditions,'0'],values:prior.values};
  return {conditions:[...prior.conditions,`EXISTS(${eligible(env)}
    AND e.id=? AND e.event_id=? AND p.user_id=?
    AND EXISTS(SELECT 1 FROM aggregates event WHERE event.generation=e.generation AND event.collection='events'
      AND event.id=e.event_id AND event.deleted=0 AND json_extract(event.body,'$.allowSelfScoring')=1))`],
    values:[...prior.values,state.generation,item.entryIds[0],item.eventId,item.userId]};
}

const scoresOwnEntry=(item:Grant,people:readonly string[],owners:Map<string,string>)=>
  people.some(id=>owners.get(id)===item.userId||owners.get(id)===item.keeperId||item.mode==='paper'&&item.keeperId===id);

/** validateScoringAccess() for several saved assignments, with one read and one guard of each kind. */
export async function savedScoringAccess(env:Env,state:Site,event:Event,items:readonly Grant[],entries:readonly Entry[],prior:AuthorizationGuard=empty):Promise<{refused:Set<string>;guard:AuthorizationGuard}>{
  const refused=new Set<string>(),archers=new Map(entries.map(entry=>[entry.id,entry.archerId]));
  const self=items.filter(item=>item.selfScoring),others=items.filter(item=>!item.selfScoring&&grantAllows(item,'score'));
  const linked=await eligibleSelfScorers(env,state,self.flatMap(item=>item.entryIds));
  for(const item of self)if(!selfOnly(item)||!event.allowSelfScoring||linked.get(item.entryIds[0])!==item.userId)refused.add(item.id);
  const people=(item:Grant)=>item.entryIds.flatMap(id=>archers.get(id)??[]),everyone=[...new Set(others.flatMap(people))];
  const owners=await profileOwners(env.DB,state,everyone);
  for(const item of others)if(people(item).length!==item.entryIds.length||scoresOwnEntry(item,people(item),owners))refused.add(item.id);
  const guard=profileGuard(state,everyone,owners,prior),pairs=self.filter(item=>!refused.has(item.id)).map(item=>[item.entryIds[0],item.userId]);
  return {refused,guard:!pairs.length?guard:{conditions:[...guard.conditions,`NOT EXISTS(SELECT 1 FROM json_each(?) chosen WHERE NOT EXISTS(${eligible(env)}
    AND e.id=json_extract(chosen.value,'$[0]') AND p.user_id=json_extract(chosen.value,'$[1]')))`],values:[...guard.values,JSON.stringify(pairs),state.generation]}};
}

export async function validateScoringAccess(env:Env,state:Site,item:Grant,entries:readonly Entry[],prior:AuthorizationGuard=empty):Promise<AuthorizationGuard>{
  if(!item.selfScoring&&!grantAllows(item,'score'))return prior;
  const ids=new Set(item.entryIds),people=entries.filter(entry=>entry.eventId===item.eventId&&ids.has(entry.id)).map(entry=>entry.archerId);
  if(!people.length)throw new HTTPException(403,{message:'Choose an entry in this event.'});
  if(item.selfScoring){
    if(!selfOnly(item))throw new HTTPException(400,{message:'Self-scoring is for one archer, one entry and digital scoring only.'});
    const event=await get<Event>(env.DB,state.generation,'events',item.eventId);
    if(!event?.body.allowSelfScoring)throw new HTTPException(409,{message:'Turn on self-scoring in Event details first.'});
    const owners=await eligibleSelfScorers(env,state,item.entryIds);
    if(owners.get(item.entryIds[0])!==item.userId)throw new HTTPException(403,{message:'Choose the linked archer for this entry.'});
    return selfScoringGuard(env,state,item,prior);
  }
  const owners=await profileOwners(env.DB,state,people);
  if(scoresOwnEntry(item,people,owners)){
    throw new HTTPException(400,{message:item.mode==='paper'?'The scorekeeper and the person entering the paper scores must be different people.':'Use a separate self-scoring assignment for the archer’s own entry.'});
  }
  return profileGuard(state,people,owners,prior);
}

const activeSelf=`SELECT 1 FROM aggregates g WHERE g.generation=? AND g.collection='grants' AND g.deleted=0
  AND json_extract(g.body,'$.selfScoring')=1 AND json_extract(g.body,'$.revoked')=0
  AND julianday(json_extract(g.body,'$.expiresAt'))>julianday(?)`;

export async function assertCanDisableSelfScoring(db:D1Database,state:Site,eventId:string):Promise<void>{
  if(await db.prepare(activeSelf+' AND g.event_id=? LIMIT 1').bind(state.generation,new Date().toISOString(),eventId).first()){
    throw new HTTPException(409,{message:'Remove active self-scoring assignments before turning off self-scoring.'});
  }
}

export async function assertCanUnlinkSelfScorer(db:D1Database,state:Site,personId:string,removed:string[]):Promise<void>{
  if(!removed.length)return;
  const live=await db.prepare(activeSelf+` AND json_extract(g.body,'$.userId') IN (SELECT value FROM json_each(?))
    AND EXISTS(SELECT 1 FROM aggregates e WHERE e.generation=g.generation AND e.collection='entries' AND e.deleted=0
      AND e.event_id=g.event_id AND e.id=json_extract(g.body,'$.entryIds[0]') AND json_extract(e.body,'$.archerId')=?) LIMIT 1`)
    .bind(state.generation,new Date().toISOString(),JSON.stringify(removed),personId).first();
  if(live)throw new HTTPException(409,{message:'Remove this archer’s self-scoring assignments before unlinking their account.'});
}
