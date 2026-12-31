import {HTTPException} from 'hono/http-exception';
import {isClubKey} from '../domain/clubs';
import {roundIdOf,scoreRecordKey,type Bootstrap,type ScoreEnd,type Evidence,type User} from '../domain/types';
import {roundPreset} from '../domain/rounds';
import {PAPER_CHECK_AUDIT_BYTES} from '../domain/paper-check';
import {originalPageMatches} from '../domain/paper-order';
import {canonicalPaperJSON} from '../domain/paper-card';
import {paperReferences} from './paper-card-scoring';
import {changePaperSource,distinctPaperPages,paperChangeLink,paperReopening,paperSourceChangeSchema,type PaperLink,type PaperSourceChange} from '../domain/paper-source-change';
import {activeGrant,canCorrectScore,canReviewEvidence,canSeeEvidence,rawBootstrap} from './access';
import {currentScoreHistory} from './score-history';
import {commit,hash,site,type Aggregate,type AuthorizationGuard,type Change,type Env,type Site} from './db';
import {sessionExpiry} from './event-access';
import {loadRound,roundGuards} from './rounds';
import {paperOriginWasUsed} from './evidence';

const kind='paper-source-change';
type StoredScore=ScoreEnd&{_version:number};
function reject(status:400|403|409|413|503,message:string):never{throw new HTTPException(status,{message});}
function stale():never{return reject(409,'The card or score changed. Review the current pages and try again.');}
function denied():never{return reject(403,'You need permission to correct these scores and review both pages.');}

/** Read only captures that mention either page. Replacing a card does not
 * replace all the scores on it. Each change explicitly names its ends. */
async function sourceLink(env:Env,data:Bootstrap,score:ScoreEnd,from:Evidence,to:Evidence,page:number){
 const {cards,captures}=await paperReferences(env,data.generation,score,[{item:from,page:score.evidencePage!},{item:to,page}]);
 try{return paperChangeLink(score,from,to,page,cards.values(),captures);}
 catch(error){return reject(409,error instanceof Error?error.message:'Review the paper card first.');}
}

// One read per distinct file, irrespective of the number of scored ends.
// A preview on a device can outlive a missing or damaged stored original.
export async function verifyFile(env:Env,file:Evidence,message='Couldn’t verify both scans. Check the files and try again.'){
 const key=(file as Evidence&{objectKey?:string}).objectKey;
 const unavailable=()=>reject(503,message);
 if(!key||file.bytes<1||file.bytes>10_000_000)return unavailable();
 try{
  const object=await env.EVIDENCE.get(key);
  if(object){
   const bytes=await object.arrayBuffer();
   if(bytes.byteLength===file.bytes&&await hash(bytes)===file.hash)return;
  }
 }catch{ /* Never include storage errors or object keys in a response. */ }
 unavailable();
}

function authorization(user:User,data:Bootstrap,score:ScoreEnd,now:number):AuthorizationGuard{
 const session=(user as User&{sessionId?:string}).sessionId;
 if(!isClubKey(session))denied();
 const conditions=[`EXISTS(SELECT 1 FROM members m JOIN "session" s ON s.userId=m.user_id
   WHERE s.id=? AND m.user_id=? AND m.active=1 AND m.roles=? AND ${sessionExpiry})`];
 const values:(string|number)[]=[session,user.id,JSON.stringify(user.roles)];
 // A grant can expire without moving the site's revision.
 const expiry=data.grants.filter(g=>g.userId===user.id&&g.eventId===score.eventId&&
  roundIdOf(g)===roundIdOf(score)&&activeGrant(g,now)).reduce((end,g)=>Math.min(end,Date.parse(g.expiresAt)),Infinity);
 if(Number.isFinite(expiry)){
  conditions.push("CAST((julianday('now')-2440587.5)*86400000 AS INTEGER)<?");values.push(expiry);
 }
 return {conditions,values};
}

function receipt(request:PaperSourceChange){
 return {id:request.id,changed:request.scores.map(({id,revision})=>({id,revision:revision+1}))};
}

/** A retry only acknowledges the same local command by the same authorized
 * actor. A restored audit is history, never permission for a new site. */
async function replay(env:Env,state:Site,input:PaperSourceChange,guard:AuthorizationGuard){
 const previous=await env.DB.prepare(`SELECT a.actor_id,json_extract(a.after_json,'$.request') AS request
  FROM audit a JOIN site s0 ON s0.id=1 AND s0.generation=a.generation AND s0.revision=?
  WHERE a.generation=? AND a.kind='paper-source-change' AND json_extract(a.after_json,'$.request.id')=?
  AND EXISTS(SELECT 1 FROM journal marker WHERE marker.generation=a.generation AND marker.mutation_id=a.mutation_id
   AND marker.collection='_commits' AND marker.entity_id=a.mutation_id)
  AND ${guard.conditions.join(' AND ')}`)
  .bind(state.revision,state.generation,input.id,...guard.values).first<{actor_id:string;request:string}>();
 if(!previous)return;
 if(previous.actor_id!==input.actorId||canonicalPaperJSON(JSON.parse(previous.request))!==canonicalPaperJSON(input))stale();
 return receipt(input);
}

function stored(score:StoredScore,generation:number):Aggregate<ScoreEnd>{
 const {_version,...body}=score;
 return {generation,collection:'scores',id:body.id,body,version:_version,deleted:0};
}

export async function savePaperSourceChange(env:Env,user:User,input:unknown){
 const parsed=paperSourceChangeSchema.safeParse(input);
 if(!parsed.success)reject(400,'Choose the two pages, the ends to change and a reason.');
 const request=parsed.data,{from,to}=request;
 if(request.actorId!==user.id)denied();
 const head=await site(env.DB);
 if(head.site_id!==request.siteId||head.generation!==request.generation)stale();
 const data=await rawBootstrap(env.DB,head,user),state={...head,revision:data.revision};
 const asOf=Date.now(),original=data.evidence.find(file=>file.id===from.evidenceId),replacement=data.evidence.find(file=>file.id===to.evidenceId);
 if(!original||!replacement||![original,replacement].every(file=>canSeeEvidence(user,file,data)&&canReviewEvidence(user,file,data)))denied();
 const scores=new Map(data.scores.map(score=>[score.id,score as StoredScore]));
 const selected=request.scores.map(ref=>{
  const score=scores.get(ref.id);
  if(!score||score.source!=='paper'||!canCorrectScore(user,score,data))denied();
  return score;
 });
 const first=selected[0],access=authorization(user,data,first,asOf);
 const prior=await replay(env,state,request,access);
 if(prior)return prior;
 if(!distinctPaperPages(original,from.page,replacement,to.page))reject(400,'Choose a different scan or page.');
 if((original as {_version?:number})._version!==from.version||(replacement as {_version?:number})._version!==to.version)stale();
 const context=await loadRound(env.DB,state,first);
 if(!context||context.round.status==='draft'||context.round.legacyCaptureAmbiguous||
  !data.entries.some(entry=>entry.id===first.entryId&&entry.eventId===first.eventId&&entry.status==='accepted'))stale();
 if(request.reopen!==paperReopening(context.event.body,context.round))stale();
 const preset=roundPreset(data,context.round);
 const changes=selected.map((score,index)=>{
  if(!preset||!score.receivedAt||score.conflict||score.contextReview||score.end>preset.ends||scoreRecordKey(score)!==score.id||
    score.revision!==request.scores[index].revision||score.revision>=Number.MAX_SAFE_INTEGER||
    score.entryId!==first.entryId||score.keeperId!==first.keeperId||score.slot!==first.slot||
    score.evidenceId!==from.evidenceId||score.evidencePage!==from.page||!originalPageMatches(score,original)||
    index>0&&score.end<=selected[index-1].end)stale();
  const before=stored(score,state.generation),body=changePaperSource(before.body,to);
  if(replacement?.withdrawal||!originalPageMatches(body,replacement))reject(400,'Choose a page for the same archer, round and record.');
  return {collection:'scores',id:score.id,before,body};
 });
 if(await paperOriginWasUsed(env.DB,state.generation,replacement,[{entryId:first.entryId,page:to.page}],first.slot))
  reject(409,'The other record already uses this page.');
 const link:PaperLink|undefined=await sourceLink(env,data,first,original,replacement,to.page);
 const before=changes.map(c=>c.before.body),after={request,scores:changes.map(c=>c.body),...(link?{link}:{})};
 if(new TextEncoder().encode(JSON.stringify([before,after])).byteLength>PAPER_CHECK_AUDIT_BYTES)
  reject(413,'Select fewer ends and change the rest separately.');
 await verifyFile(env,original);
 if(original.id!==replacement.id)await verifyFile(env,replacement);
 const writes:Change[]=[...changes],{round,event}=context;
 if(round.publication||round.status==='closed'){
  const opened={...round,status:'open' as const};
  delete opened.publication;delete opened.closedAt;
  writes.push({collection:'rounds',id:round.id,before:context.stored,body:opened});
 }
 if(event.body.status==='published'||event.body.status==='closed'){
  const review={...event.body,status:'review' as const};delete review.publication;
  writes.push({collection:'events',id:event.id,before:event,body:review});
 }
 const guards=[...roundGuards(context),...[from,to].map(page=>({collection:'evidence',id:page.evidenceId,version:page.version}))];
 const unique={
  conditions:[...access.conditions,"NOT EXISTS(SELECT 1 FROM audit WHERE generation=? AND kind='paper-source-change' AND json_extract(after_json,'$.request.id')=?)"],
  values:[...access.values,state.generation,request.id]
 };
 const saved=await commit(env.DB,state,user,writes,{kind,entryId:first.entryId,before,after,reason:request.reason},
  guards,undefined,state.revision,[],unique);
 if(!saved)stale();
 return receipt(request);
}

/** Resolve only the earlier page of one particular change. Its file must
 * still be visible independently of permission to read the current score.
 * Never accept an evidence ID or page supplied by the browser. */
export async function previousPaperSource(env:Env,user:User,scoreId:string,revision:number){
 const unavailable=()=>new HTTPException(404,{message:'This earlier scan is unavailable.'});
 const data=await rawBootstrap(env.DB,await site(env.DB),user),now=Date.now();
 const score=data.scores.find(value=>value.id===scoreId);
 if(!score||score.source!=='paper'||revision>score.revision||!canCorrectScore(user,score,data))throw unavailable();
 const current=data.evidence.find(file=>file.id===score.evidenceId);
 if(!originalPageMatches(score,current)||!canSeeEvidence(user,current,data)||!canReviewEvidence(user,current,data))throw unavailable();
 const auth=authorization(user,data,score,now);
 const row=await env.DB.prepare(`SELECT json_extract(a.after_json,'$.request.from.evidenceId') AS file,
   json_extract(a.after_json,'$.request.from.page') AS page
  FROM journal j JOIN audit a ON a.mutation_id=j.mutation_id AND a.generation=j.generation
   AND a.kind='paper-source-change' AND a.entry_id=? AND a.actor_id=json_extract(a.after_json,'$.request.actorId')
  JOIN site current ON current.id=1 AND current.generation=j.generation AND current.revision=?
  WHERE j.generation=? AND j.collection='scores' AND j.entity_id=? AND j.deleted=0
   AND ${currentScoreHistory}
   AND json_extract(j.body,'$.revision')=? AND json_extract(j.body,'$.keeperId')=?
   AND json_extract(j.body,'$.entryId')=? AND json_extract(j.body,'$.slot')=?
   AND ${auth.conditions.join(' AND ')} LIMIT 1`)
  .bind(score.entryId,data.revision,data.generation,scoreId,revision,score.keeperId,score.entryId,score.slot,...auth.values)
  .first<{file:string;page:number}>();
 if(!row)throw unavailable();
 const prior=data.evidence.find(file=>file.id===row.file);
 if(!originalPageMatches({...score,evidenceId:row.file,evidencePage:row.page},prior)||
   !canSeeEvidence(user,prior,data)||!canReviewEvidence(user,prior,data))throw unavailable();
 return {id:prior.id,page:row.page};
}
