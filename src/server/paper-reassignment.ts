import {HTTPException} from 'hono/http-exception';
import {isClubKey} from '../domain/clubs';
import {roundIdOf,grantAllows,type User,type Bootstrap,type Evidence,type Grant,type ScoreEnd} from '../domain/types';
import {PAPER_CHECK_AUDIT_BYTES} from '../domain/paper-check';
import {roundPreset} from '../domain/rounds';
import {oppositeRolesConflict} from '../domain/scoring-assignments';
import {paperReopening} from '../domain/paper-source-change';
import {canReassignPaperFile,canReassignPaperScore,paperReassignmentReceipt,paperReassignmentSchema,
 reassignPaperFile,reassignPaperScore,targetVisitId,type PaperReassignment} from '../domain/paper-reassignment';
import {rawBootstrap,unrestrictedEvidenceAdmin} from './access';
import {profileGuard,profileOwners} from './self-scoring';
import {commit,hash,site,type Aggregate,type AuthorizationGuard,type Change,type Env,type Site} from './db';
import {sessionExpiry} from './event-access';
import {verifyFile} from './paper-source-change';
import {loadRound,roundGuards} from './rounds';

const kind='paper-reassignment';
function reject(status:400|403|409|413,message:string):never{throw new HTTPException(status,{message});}
function stale():never{return reject(409,'The card or the entries changed. Review them again.');}
function denied():never{return reject(403,'Ask an administrator who isn’t scoring this round to change the archer.');}
function occupied():never{return reject(409,'The other archer already has scores or a different scorekeeper for this record.');}
function independent():never{return reject(409,'Choose an archer whose scores are kept independently of this card.');}

function stored<T extends ScoreEnd|Evidence>(value:T,collection:string,generation:number):Aggregate<T>{
 const body={...value} as T&{_version?:number};
 const _version=body._version;
 delete body._version;
 if(!_version||!Number.isSafeInteger(_version)||_version<1)stale();
 return {generation,collection,id:value.id,body,version:_version,deleted:0};
}

function authorization(user:User):AuthorizationGuard{
 const session=(user as User&{sessionId?:string}).sessionId;
 if(!isClubKey(session)||!user.roles.includes('admin'))denied();
 return {conditions:[`EXISTS(SELECT 1 FROM members m JOIN "session" s ON s.userId=m.user_id
  WHERE s.id=? AND m.user_id=? AND m.active=1 AND m.roles=? AND ${sessionExpiry})`],
  values:[session,user.id,JSON.stringify(user.roles)]};
}

/** No score IDs from the browser authorize a move. Read the entire card, including
 * links that have since been replaced or withdrawn. Never split a shared original. */
async function checkHistory(db:D1Database,state:Site,file:Evidence,request:PaperReassignment,scores:ScoreEnd[]){
 const shared=await db.prepare(`SELECT 1 FROM journal j WHERE j.generation=? AND (
  (j.collection='evidence' AND (
    (j.entity_id<>? AND (json_extract(j.body,'$.hash')=? OR json_extract(j.body,'$.extract.originalId')=?
      OR json_extract(j.body,'$.extract.originalHash')=?))
    OR EXISTS(SELECT 1 FROM json_each(j.body,'$.pages') p WHERE json_extract(p.value,'$.linkedPage.evidenceId')=?
      OR (j.entity_id=? AND (json_type(p.value,'$.linkedPage') IS NOT NULL OR json_type(p.value,'$.areas') IS NOT NULL
       OR json_extract(p.value,'$.entryId')<>?)))
    OR (j.entity_id=? AND json_extract(j.body,'$.entryId')<>?)))
  OR (j.collection='paperCaptures' AND EXISTS(SELECT 1 FROM json_each(j.body,'$.parts') p
    WHERE json_extract(p.value,'$.originalId')=? OR json_extract(p.value,'$.originalHash')=?))
 ) LIMIT 1`).bind(state.generation,file.id,file.hash,file.id,file.hash,file.id,file.id,request.fromEntryId,
  file.id,request.fromEntryId,file.id,file.hash).first();
 if(shared)reject(409,'This scan is linked to another card or page. Leave it in place for review.');

 const changed=await db.prepare(`WITH requested AS MATERIALIZED (
    SELECT json_extract(src.value,'$.id') AS id,json_extract(src.value,'$.page') AS page,
        COALESCE((SELECT MAX(j.version) FROM journal j WHERE j.generation=? AND j.collection='scores'
        AND j.entity_id=json_extract(src.value,'$.id') AND j.deleted=1),0) AS last_retirement FROM json_each(?) src
   )
   SELECT 1 FROM journal j LEFT JOIN requested s ON j.entity_id=s.id
   WHERE j.generation=? AND j.collection='scores' AND (
    (json_extract(j.body,'$.evidenceId')=? AND (s.id IS NULL OR j.deleted=1)) OR
    (s.id IS NOT NULL AND j.version>s.last_retirement AND (
     json_extract(j.body,'$.evidenceId') IS NOT ? OR json_extract(j.body,'$.entryId') IS NOT ?
     OR json_extract(j.body,'$.evidencePage') IS NOT s.page
     OR json_extract(j.body,'$.source') IS NOT 'paper' OR json_extract(j.body,'$.conflict')=1
     OR json_type(j.body,'$.contextReview') IS NOT NULL OR json_type(j.body,'$.paperCardOrder') IS NOT NULL
     OR json_type(j.body,'$.orderDeclaration') IS NOT NULL OR json_type(j.body,'$.writtenTotalRuling') IS NOT NULL
     OR json_extract(j.body,'$.sortedImport')=1)))
   LIMIT 1`).bind(state.generation,JSON.stringify(scores.map(s=>({id:s.id,page:s.evidencePage}))),state.generation,file.id,file.id,request.fromEntryId).first();
 if(changed)reject(409,'This card has an earlier correction or a disputed score. Leave it in place for review.');
}

/** Moving a score never assigns a scorer. Check the people behind both records
 * even if a previous grant was shortened, revoked, or used a linked profile. */
async function checkKeepers(db:D1Database,state:Site,data:Bootstrap,request:PaperReassignment,
 scores:ScoreEnd[],targetArcher:string,guard:AuthorizationGuard){
 const first=scores[0],sameRound=(row:ScoreEnd|Grant)=>row.eventId===first.eventId&&roundIdOf(row)===roundIdOf(first);
 const grants=data.grants.filter(g=>sameRound(g)&&grantAllows(g,'score')&&g.entryIds.includes(request.toEntryId)&&
  !g.revoked&&Date.parse(g.expiresAt)>Date.now());
 const destination=data.scores.filter(s=>sameRound(s)&&s.entryId===request.toEntryId);
 const ends=new Set(scores.map(s=>s.end));
 if(destination.some(s=>s.slot===first.slot&&ends.has(s.end))||
  grants.some(g=>g.slot===first.slot&&(g.keeperId!==first.keeperId||g.mode!=='paper')))occupied();
 const history=await db.prepare(`SELECT DISTINCT json_extract(j.body,'$.keeperId') AS keeper,
  json_extract(j.body,'$.mode') AS mode FROM journal j
  WHERE j.generation=? AND j.collection='grants' AND json_extract(j.body,'$.eventId')=?
   AND COALESCE(json_extract(j.body,'$.roundId'),json_extract(j.body,'$.eventId'))=?
   AND json_extract(j.body,'$.slot')<>? AND EXISTS (SELECT 1 FROM json_each(j.body,'$.entryIds') WHERE value=?)
   AND (json_type(j.body,'$.actions') IS NULL OR EXISTS (SELECT 1 FROM json_each(j.body,'$.actions') WHERE value='score'))`)
   .bind(state.generation,first.eventId,roundIdOf(first),first.slot,request.toEntryId).all<{keeper:string;mode:string|null}>();
 if(!history.success)stale();
 const opposite=[...grants.filter(g=>g.slot!==first.slot),
  ...destination.filter(s=>s.slot!==first.slot).map(s=>({userId:s.actorId,keeperId:s.keeperId,mode:s.source}))];
 const people=[targetArcher,first.keeperId,...opposite.filter(g=>g.mode==='paper').map(g=>g.keeperId),
  ...history.results.filter(g=>g.mode==='paper').map(g=>g.keeper)];
 const owners=await profileOwners(db,state,people);
 const canonical=(keeper:string,mode?:string|null)=>mode==='paper'?owners.get(keeper)??keeper:keeper;
 const keeper=canonical(first.keeperId,'paper'),archer=owners.get(targetArcher);
 if(first.keeperId===targetArcher||keeper===archer||history.results.some(g=>g.keeper===first.keeperId||canonical(g.keeper,g.mode)===keeper))independent();
 for(const {actorId:userId} of scores){
  if(userId===archer||opposite.some(g=>oppositeRolesConflict({userId,keeperId:first.keeperId,mode:'paper'},g)||
   oppositeRolesConflict({userId,keeperId:keeper,mode:'paper'},{...g,keeperId:canonical(g.keeperId,g.mode)})))independent();
 }
 return profileGuard(state,people,owners,guard);
}

/** A lost response can only replay for the same authorized organizer and the
 * same command. Neither the operation ID nor an imported audit grants access. */
async function replay(db:D1Database,state:Site,request:PaperReassignment,body:string,guard:AuthorizationGuard){
 const prior=await db.prepare(`SELECT o.actor_id,o.status,o.body,o.receipt FROM operations o JOIN site current
    ON current.id=1 AND current.generation=o.generation AND current.revision=?
   WHERE o.generation=? AND o.id=? AND ${guard.conditions.join(' AND ')}`)
  .bind(state.revision,state.generation,request.id,...guard.values).first<{actor_id:string;status:string;body:string;receipt:string}>();
 if(!prior)return;
 if(prior.status!=='received'||prior.actor_id!==request.actorId||prior.body!==body)stale();
 return paperReassignmentReceipt(request,JSON.parse(prior.receipt).ends);
}

export async function savePaperReassignment(env:Env,user:User,input:unknown){
 const guard=authorization(user),parsed=paperReassignmentSchema.safeParse(input);
 if(!parsed.success)reject(400,'Choose the correct archer and give a reason.');
 const request=parsed.data,{fromEntryId,toEntryId,evidenceId,evidenceVersion}=request;
 if(request.actorId!==user.id)denied();
 const head=await site(env.DB);
 if(head.site_id!==request.siteId||head.generation!==request.generation)stale();
 const data=await rawBootstrap(env.DB,head,user),state={...head,revision:data.revision};
 const file=data.evidence.find(item=>item.id===evidenceId);
 if(!file||!unrestrictedEvidenceAdmin(user,file,data))denied();
 const body=JSON.stringify({kind,...request});
 const previous=await replay(env.DB,state,request,body,guard);
 if(previous)return previous;
 const original=stored(file,'evidence',state.generation);
 if(original.version!==evidenceVersion||!canReassignPaperFile(file,fromEntryId))stale();
 const context=await loadRound(env.DB,state,file);
 if(!context||context.round.status==='draft'||context.round.legacyCaptureAmbiguous||
    request.reopen!==paperReopening(context.event.body,context.round))stale();
 const {event,round}=context,preset=roundPreset(data,round);
 const entry=(id:string)=>data.entries.find(e=>e.id===id&&e.eventId===event.id&&e.status==='accepted');
 const from=entry(fromEntryId),to=entry(toEntryId);
 if(!preset||!from||!to||from.archerId===to.archerId)stale();
 const source=data.scores.filter(s=>s.evidenceId===file.id).sort((a,b)=>a.end-b.end);
 if(source.length!==request.scores.length)stale();
 const retire:Change[]=[],replace:Change[]=[];
 source.forEach((score,i)=>{
  const ref=request.scores[i];
  if(!canReassignPaperScore(score,file)||score.entryId!==from.id||score.keeperId!==source[0].keeperId||
     score.end>preset.ends||ref.id!==score.id||ref.revision!==score.revision||
     i>0&&source[i-1].end>=score.end||targetVisitId(data.laneVisits,score,to.id)!==ref.laneVisitId)stale();
  const before=stored(score,'scores',state.generation);
  const {retired,moved}=reassignPaperScore(before.body,request);
  if(moved.id.length>200||moved.id===score.id)stale();
  retire.push({collection:'scores',id:score.id,body:retired,before,deleted:true});
  replace.push({collection:'scores',id:moved.id,body:moved,before:null});
 });
 await checkHistory(env.DB,state,file,request,source);
 const access=await checkKeepers(env.DB,state,data,request,source,to.archerId,guard);
 const changes:Change[]=[...retire,
  {collection:'evidence',id:file.id,before:original,body:reassignPaperFile(original.body,request)},...replace];
 if(round.publication||round.status==='closed'){
  const opened={...round,status:'open' as const};
  delete opened.publication;delete opened.closedAt;
  changes.push({collection:'rounds',id:round.id,before:context.stored,body:opened});
 }
 if(event.body.status==='published'||event.body.status==='closed'){
  const review={...event.body,status:'review' as const};delete review.publication;
  changes.push({collection:'events',id:event.id,before:event,body:review});
 }
 const before={evidenceId,entryId:fromEntryId,version:evidenceVersion,scores:request.scores.map(({id,revision})=>({id,revision}))};
 const after={request};
 if(new TextEncoder().encode(JSON.stringify([before,after])).byteLength>PAPER_CHECK_AUDIT_BYTES)
  reject(413,'This card is too large to change in one step.');
 await verifyFile(env,original.body,'Couldn’t verify this scan. Check the original and try again.');
 const receipt=paperReassignmentReceipt(request,source.map(score=>score.end)),fingerprint=await hash(body);
 const unique={conditions:[...access.conditions,'NOT EXISTS(SELECT 1 FROM operations WHERE generation=? AND id=?)'],
  values:[...access.values,state.generation,request.id]};
 const changed=await commit(env.DB,state,user,changes,{kind,entryId:to.id,before,after,reason:request.reason},roundGuards(context),
  marker=>[env.DB.prepare(`INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at,mutation_id)
   SELECT generation,?,?,?,?,'received',?,actor_id,at,id FROM mutations WHERE id=?`)
   .bind(request.id,fingerprint,body,JSON.stringify(receipt),to.id,marker)],state.revision,[],unique);
 if(!changed)stale();
 return receipt;
}
