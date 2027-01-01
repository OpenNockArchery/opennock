import {HTTPException} from 'hono/http-exception';
import {grantAllows,roundIdOf,type Grant,type GrantAction,type Group,type User} from '../domain/types';
import {oppositeRolesConflict,scoringAssignmentError} from '../domain/scoring-assignments';
import {earlierSave,type Aggregate,type AuthorizationGuard,type Env,type Site} from './db';
import {activeGrant} from './access';
import {hostedConfig} from './hosted-auth';
import {profileGuard,profileOwners} from './self-scoring';

function ended():never{
  throw new HTTPException(409,{message:'This assignment ended. Create a new one.'});
}

/** The receipt for a group or assignment this account already saved with the same values. The server fills in the scorer's name, round and policy. */
export async function earlierAssignment(db:D1Database,state:Site,user:User,collection:string,id:string,item:Grant|Group,expectedVersion:number):Promise<unknown>{
  const change={collection,id,expectedVersion},kind=collection+'-saved',same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
  if(collection==='groups'){
    const values=({name,eventId,laneId,entryIds}:Group)=>[name,eventId,laneId,entryIds];
    return earlierSave<Group>(db,state,user,kind,change,saved=>same(values(saved),values(item as Group)));
  }
  if(collection!=='grants')return null;
  const grant=item as Grant,values=(item:Grant)=>[item.userId,item.keeperId,item.eventId,item.entryIds,item.slot,item.expiresAt,item.mode??'digital',item.actions??['score'],!!item.selfScoring];
  // Scoring without a round means the event's first one. For other tasks it means every round.
  const capture=grantAllows(grant,'score')||grantAllows(grant,'correct'),sameRound=(saved:Grant)=>capture?roundIdOf(saved)===roundIdOf(grant):saved.roundId===grant.roundId;
  // Removing access keeps everything else as it was.
  return earlierSave<Grant>(db,state,user,kind,change,saved=>saved.revoked===grant.revoked&&(grant.revoked||same(values(saved),values(grant))&&sameRound(saved)));
}

/** A queued score names its assignment ID, not a later version. An ended ID
 * cannot be reused, even after restoring a site or re-enrolling an account. */
export function revokeAssignment(before:Aggregate<Grant>|null):Grant {
  if(!before)throw new HTTPException(400,{message:'Choose an existing assignment to revoke.'});
  return {...before.body,revoked:true};
}

export async function validateActiveAssignment(db:D1Database,state:Site,before:Aggregate<Grant>|null,
  next:Pick<Grant,'entryIds'|'actions'|'expiresAt'|'selfScoring'>){
  if(before&&!activeGrant(before.body))ended();
  if(before&&(before.body.selfScoring!==next.selfScoring||
    before.body.selfScoring&&(next.entryIds.length!==1||before.body.entryIds[0]!==next.entryIds[0]))){
    throw new HTTPException(409,{message:'Create a new assignment to change self-scoring or its entry.'});
  }
  if(!(Date.parse(next.expiresAt)>Date.now()))throw new HTTPException(400,{message:'Choose a future expiry for this assignment.'});
  if(!before||before.version===1)return;
  // Permit additions and reductions while active. Re-adding a removed entry
  // or task would silently make an old device's pending commands valid again.
  const entries=new Set(before.body.entryIds);
  const added=next.entryIds.filter(id=>!entries.has(id));
  const tasks:GrantAction[]=next.actions??['score'];
  const addedTasks=tasks.filter(task=>!grantAllows(before.body,task));
  if(!added.length&&!addedTasks.length)return;
  const restored=await db.prepare(`SELECT 1 FROM journal j WHERE generation=? AND collection='grants'
    AND entity_id=? AND version<? AND deleted=0 AND (
      EXISTS(SELECT 1 FROM json_each(j.body,'$.entryIds') WHERE value IN (SELECT value FROM json_each(?)))
      OR EXISTS(SELECT 1 FROM json_each(COALESCE(json_extract(j.body,'$.actions'),'["score"]'))
          WHERE value IN (SELECT value FROM json_each(?)))
    ) LIMIT 1`).bind(state.generation,before.id,before.version,JSON.stringify(added),JSON.stringify(addedTasks)).first();
  if(restored)throw new HTTPException(409,{message:'Create a new assignment to restore removed access.'});
}

export async function checkIndependentKeepers(db:D1Database,state:Site,item:Grant,grants:Grant[],
  prior:AuthorizationGuard={conditions:[],values:[]}):Promise<AuthorizationGuard>{
  const {issues,guard}=await independentKeepers(db,state,[item],grants,prior);
  if(issues.has(item.id))throw new HTTPException(400,{message:issues.get(item.id)});
  return guard;
}

/** The same check for several assignments in one event, with one read of each kind. */
export async function independentKeepers(db:D1Database,state:Site,candidates:readonly Grant[],grants:readonly Grant[],
  prior:AuthorizationGuard={conditions:[],values:[]}):Promise<{issues:Map<string,string>;guard:AuthorizationGuard}>{
  const issues=new Map<string,string>(),items=candidates.filter(item=>grantAllows(item,'score'));
  if(!items.length)return {issues,guard:prior};
  const flag=(item:Grant,message:string)=>{if(!issues.has(item.id))issues.set(item.id,message);};
  const {eventId}=items[0],sameRound=(item:Grant)=>(g:Grant)=>g.eventId===item.eventId&&roundIdOf(g)===roundIdOf(item);
  // A corrected card preserves the keeper and scribe without creating a
  // grant. A later assignment must respect those same independent records.
  const moved=await db.prepare(`SELECT DISTINCT json_extract(j.body,'$.keeperId') keeperId,
    json_extract(j.body,'$.actorId') userId,json_extract(j.body,'$.slot') slot,a.entry_id entryId,
    COALESCE(json_extract(j.body,'$.roundId'),json_extract(j.body,'$.eventId')) roundId
    FROM audit a JOIN journal j ON j.mutation_id=a.mutation_id AND j.generation=a.generation
    WHERE a.generation=? AND a.kind='paper-reassignment' AND j.collection='scores' AND j.deleted=0
      AND a.entry_id IN (SELECT value FROM json_each(?)) AND json_extract(j.body,'$.eventId')=?`)
    .bind(state.generation,JSON.stringify([...new Set(items.flatMap(item=>item.entryIds))]),eventId)
    .all<Pick<Grant,'keeperId'|'userId'|'slot'>&{entryId:string;roundId:string}>();
  if(!moved.success)throw new HTTPException(503,{message:'Couldn’t check the scorekeepers. Try again.'});
  const records=(item:Grant)=>moved.results.filter(record=>record.roundId===roundIdOf(item)&&item.entryIds.includes(record.entryId));
  const people=new Set(items.flatMap(item=>[...[item,...grants.filter(sameRound(item))].filter(g=>g.mode==='paper'),...records(item)].map(g=>g.keeperId)));
  const owners=await profileOwners(db,state,[...people]);
  // Keep the original record ID. Use account equivalence only when checking
  // independence between a digital account and a named paper keeper.
  const canonical=(g:Grant)=>g.mode==='paper'&&owners.has(g.keeperId)?{...g,keeperId:owners.get(g.keeperId)!}:g;
  const reserved:{item:Grant;opposite:string[]}[]=[];
  for(const item of items){
    const round=grants.filter(sameRound(item));
    for(const record of records(item)){
      if(record.slot===item.slot){
        if(item.mode!=='paper'||record.keeperId!==item.keeperId)flag(item,'This paper record already has a scorekeeper.');
      }else{
        const paper={...record,mode:'paper' as const};
        if(oppositeRolesConflict(item,paper)||oppositeRolesConflict(canonical(item),{...paper,keeperId:owners.get(paper.keeperId)??paper.keeperId}))
          flag(item,'Each record needs a different scorekeeper.');
      }
    }
    const conflict=scoringAssignmentError(item,round,'retained')??
      (owners.size?scoringAssignmentError(canonical(item),round.map(canonical),'retained'):undefined);
    if(conflict)flag(item,conflict);
    // Reducing an assignment must not erase its original keeper reservation.
    // Only look up that keeper's opposite slot on this round, never a scribe's
    // previous transcription work or a different round or entry.
    const keeper=canonical(item).keeperId;
    const opposite=round.filter(g=>g.slot!==item.slot&&(g.keeperId===item.keeperId||canonical(g).keeperId===keeper)).map(g=>g.id);
    if(opposite.length&&!issues.has(item.id))reserved.push({item,opposite});
  }
  if(reserved.length){
    const held=await db.prepare(`SELECT DISTINCT w.key AS n FROM json_each(?) w JOIN journal j ON j.generation=? AND j.collection='grants'
      AND j.entity_id IN (SELECT value FROM json_each(w.value,'$[0]')) AND j.deleted=0
      WHERE (json_extract(j.body,'$.actions') IS NULL OR EXISTS(SELECT 1 FROM json_each(j.body,'$.actions') WHERE value='score'))
      AND EXISTS(SELECT 1 FROM json_each(j.body,'$.entryIds') WHERE value IN (SELECT value FROM json_each(w.value,'$[1]')))`)
      .bind(JSON.stringify(reserved.map(({item,opposite})=>[opposite,item.entryIds])),state.generation).all<{n:number}>();
    for(const row of held.results)flag(reserved[row.n].item,'Each record needs a different scorekeeper.');
  }
  return {issues,guard:profileGuard(state,[...people],owners,prior)};
}

/** Recheck the old and new expiry and active accounts inside the same
 * transaction as the grant. A revocation never depends on a current grantee. */
export function assignmentGuard(env:Env,before:Aggregate<Grant>|null,item:Grant,keeperAccount:boolean,
  prior:AuthorizationGuard={conditions:[],values:[]}):AuthorizationGuard {
  if(item.revoked)return prior;
  const conditions=[...prior.conditions,"julianday(?)>julianday('now')"],values=[...prior.values,item.expiresAt];
  if(before){conditions.push("julianday(?)>julianday('now')");values.push(before.body.expiresAt);}
  for(const id of new Set(keeperAccount?[item.userId,item.keeperId]:[item.userId])){
    conditions.push(`EXISTS(SELECT 1 FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=? AND m.active=1${hostedConfig(env)?' AND u.emailVerified=1':''})`);
    values.push(id);
  }
  return {conditions,values};
}
