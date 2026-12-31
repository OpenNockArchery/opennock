import {originalPageMatches} from '../domain/paper-order';
import {grantAllows,roundIdOf,scoreRecordKey,type Bootstrap,type ScoreEnd,type ScoreOperation} from '../domain/types';
import type {LocalState,QueuedOperation} from './persistence';

type Barrier=NonNullable<Bootstrap['retiredScores']>[number];
type Capture=Pick<ScoreOperation,'siteId'|'generation'|'grantId'|'eventId'|'roundId'|'entryId'|'keeperId'|'slot'|'end'|'source'|'evidenceId'|'evidencePage'>;
const prefix='retired-paper-edits:';

function matches(marker:Barrier,score:Capture|ScoreEnd){
 return score.source==='paper'&&marker.id===scoreRecordKey(score)&&marker.eventId===score.eventId&&
  roundIdOf(marker)===roundIdOf(score)&&marker.entryId===score.entryId&&marker.keeperId===score.keeperId&&
  marker.slot===score.slot&&marker.end===score.end;
}

/** A retired score is neither an empty score nor a valid Undo target. Keep
 * unreceived work in this account's encrypted vault, outside the active
 * record and delivery queue. Never render its marks under the new entry. */
export function detachRetiredScores(state:LocalState){
 const data=state.bootstrap;
 if(!data.retiredScores?.length)return;
 const markers=new Map(data.retiredScores.map(m=>[m.id,m]));
 const branches=new Map<string,QueuedOperation[]>();
 for(const queued of state.outbox){
  const op=queued.operation,key=scoreRecordKey(op),marker=markers.get(key);
  if(!marker||!matches(marker,op)||op.siteId!==data.siteId||op.generation!==data.generation)continue;
  const branch=branches.get(key);
  if(branch)branch.push(queued);
  else if(op.baseRevision<marker.revision||op.baseRevision===marker.revision&&op.predecessorId!==marker.lastOperationId)
   branches.set(key,[queued]);
 }
 const detached=new Set<string>();
 for(const [key,marker] of markers){
  const local=state.records[key],edits=branches.get(key);
  if(edits){
   const id=prefix+edits[0].operation.id,drafts=state.drafts??={};
   if(Object.hasOwn(drafts,id))throw Error('These paper edits are already saved. Refresh before continuing.');
   drafts[id]=JSON.parse(JSON.stringify({actorId:data.user.id,siteId:data.siteId,generation:data.generation,
    savedAt:new Date().toISOString(),marker,local,edits}));
   for(const edit of edits)detached.add(edit.operation.id);
  }
  if(local&&matches(marker,local.score)&&(edits||local.score.revision<=marker.revision))delete state.records[key];
 }
 if(detached.size)state.outbox=state.outbox.filter(q=>!detached.has(q.operation.id));
}

export function hasRetiredEdits(state:LocalState){
 const data=state.bootstrap;
 if(!data.retiredScores?.length)return false;
 return Object.entries(state.drafts??{}).some(([id,value])=>{
  if(!id.startsWith(prefix))return false;
  const copy=value as {actorId:string;siteId:string;generation:number;marker:Barrier};
  return copy.actorId===data.user.id&&copy.siteId===data.siteId&&copy.generation===data.generation&&
   data.retiredScores?.some(m=>m.id===copy.marker.id&&m.lastOperationId===copy.marker.lastOperationId);
 });
}

/** Seed the operation only. The displayed score and its first undo state
 * remain genuinely empty, with no inherited arrow order, total or evidence. */
export function recaptureBase(data:Bootstrap,context:Capture,initial:ScoreEnd,kind:ScoreOperation['kind']){
 const marker=data.retiredScores?.find(m=>m.id===scoreRecordKey(context));
 if(!marker)return;
 const file=data.evidence.find(f=>f.id===context.evidenceId),grant=data.grants.find(g=>g.id===context.grantId);
 if(!matches(marker,context)||!grant||grant.userId!==data.user.id||grant.mode!=='paper'||grant.revoked||
   grant.eventId!==marker.eventId||roundIdOf(grant)!==roundIdOf(marker)||grant.keeperId!==marker.keeperId||
   grant.slot!==marker.slot||!grant.entryIds.includes(marker.entryId)||!grantAllows(grant,'score')||!(Date.parse(grant.expiresAt)>Date.now())||
   context.siteId!==data.siteId||context.generation!==data.generation||kind!=='marks'||
   initial.revision!==0||initial.lastOperationId||initial.marks.length||initial.evidenceId!==context.evidenceId||initial.evidencePage!==context.evidencePage||
   !originalPageMatches(context,file)||file.withdrawal||file.sharingPaused||file.pauseSharing)
  throw Error('This scorecard changed. Choose the new scan before entering arrows.');
 return marker;
}
