import {findRound,roundPreset} from '../domain/rounds';
import {validateMarks} from '../domain/scoring';
import {originalPageMatches} from '../domain/paper-order';
import {changedRecordReasons} from '../domain/score-rejections';
import {grantAllows,roundIdOf,scoreRecordKey,type Bootstrap,type ScoreEnd,type ScoreOperation} from '../domain/types';
import type {LocalScore,LocalState,QueuedOperation,Vault} from './persistence';
import {visitChoice} from './shooting-place';

type RecordContext=ScoreEnd|ScoreOperation;
const prefix='superseded-score:';
interface SavedBranch {
 actorId:string; savedAt:string; local:LocalScore; edits:QueuedOperation[]; acceptedRevision:number;
}
function sameEnd(a:RecordContext,b:RecordContext){
 return a.eventId===b.eventId&&roundIdOf(a)===roundIdOf(b)&&a.keeperId===b.keeperId&&a.entryId===b.entryId&&
  a.end===b.end&&a.slot===b.slot&&a.source===b.source&&a.sortedImport===b.sortedImport;
}
function samePage(a:RecordContext,b:RecordContext){
 return a.evidenceId===b.evidenceId&&a.evidencePage===b.evidencePage;
}
function activeAssignment(data:Bootstrap,op:ScoreOperation){
 if(op.siteId!==data.siteId||op.generation!==data.generation)return false;
 const grant=data.grants.find(g=>g.id===op.grantId);
 return grant&&!grant.revoked&&Date.parse(grant.expiresAt)>Date.now()&&grantAllows(grant,'score')&&
  grant.userId===data.user.id&&grant.eventId===op.eventId&&roundIdOf(grant)===roundIdOf(op)&&
  grant.keeperId===op.keeperId&&grant.slot===op.slot&&(grant.mode??'digital')===op.source&&
  grant.policyDeclarationId===op.policyDeclarationId&&grant.entryIds.includes(op.entryId);
}
function scan(data:Bootstrap,score:RecordContext){
 const item=data.evidence.find(file=>file.id===score.evidenceId);
 if(originalPageMatches(score,item)&&!item.withdrawal&&!item.sharingPaused)return item;
}
function description(data:Bootstrap,score:RecordContext,showSetup:boolean){
 const round=findRound(data,score),preset=round&&roundPreset(data,round);
 const values=preset&&validateMarks(score.marks,preset);
 const total=values?.valid&&values.complete?values.total:undefined;
 const file=score.source==='paper'?scan(data,score):undefined;
 const page=score.source==='paper'?(file?file.name+' · Page '+score.evidencePage:'Previous scan unavailable'):'';
 const place=showSetup&&data.laneVisits.find(v=>v.id===score.laneVisitId&&v.eventId===score.eventId&&
  roundIdOf(v)===roundIdOf(score)&&v.entryId===score.entryId);
 return {total,detail:[page,showSetup&&(place?visitChoice(data,place):'Setup unknown')].filter(Boolean).join(' · ')};
}

/** Only the terminal edit can resolve one linked chain. A changed scan/setup
 * increments the revision but can leave the operation ID unchanged. */
export function changedScore(state:LocalState,row:QueuedOperation){
 const op=row.operation,data=state.bootstrap,key=scoreRecordKey(op),local=state.records[key];
 if(!local||local.score.conflict||local.score.contextReview||!['rejected','blocked'].includes(local.status)||local.score.lastOperationId!==op.id||
    local.score.actorId!==data.user.id||local.score.revision!==op.baseRevision+1||
    !sameEnd(local.score,op)||!samePage(local.score,op)||local.score.laneVisitId!==op.laneVisitId||
    local.score.writtenTotal!==op.writtenTotal||local.score.orderKnown!==op.orderKnown||local.score.outOfOrder!==op.outOfOrder||
    JSON.stringify(local.score.marks)!==JSON.stringify(op.marks)||
    !activeAssignment(data,op))return;
 const edits=state.outbox.filter(q=>scoreRecordKey(q.operation)===key);
 const first=edits[0];
 if(!first||first.status!=='rejected'||!Number.isSafeInteger(first.operation.baseRevision)||first.operation.baseRevision<0||edits.at(-1)?.operation.id!==op.id)return;
 const scores=data.scores.filter(s=>scoreRecordKey(s)===key),current=scores[0];
 if(scores.length!==1||current.id!==local.score.id||!sameEnd(current,op)||current.conflict||current.contextReview||
    !Number.isSafeInteger(current.revision)||current.revision<=first.operation.baseRevision||
    !current.lastOperationId||!Number.isFinite(Date.parse(current.receivedAt))||
    current.source==='paper'&&!scan(data,current))return;
 const scanChanged=op.source==='paper'&&!samePage(op,current),setupChanged=op.laneVisitId!==current.laneVisitId;
 if(!scanChanged&&!setupChanged)return;
 const reason=scanChanged?changedRecordReasons.scan:changedRecordReasons.setup;
 let blocked=false;
 for(const [i,edit] of edits.entries()){
  const other=edit.operation,previous=edits[i-1]?.operation;
  if(!sameEnd(other,op)||!samePage(other,op)||other.laneVisitId!==op.laneVisitId||other.id===current.lastOperationId||
     other.siteId!==op.siteId||other.generation!==op.generation||other.grantId!==op.grantId||
     other.policyDeclarationId!==op.policyDeclarationId||other.deviceId!==op.deviceId||
     previous&&(other.predecessorId!==previous.id||other.baseRevision!==previous.baseRevision+1))return;
  // A batch boundary can leave later edits unsubmitted. Never pass those off
  // as received. Keep the exact edits and statuses in the encrypted copy.
  if(i>0&&edit.status==='blocked'&&edit.reason==='An earlier operation needs reconciliation.')blocked=true;
  else if(blocked||edit.status!=='rejected'||edit.reason!==reason)return;
 }
 const before=description(data,op,setupChanged),after=description(data,current,setupChanged);
 return {current,before,after,scanChanged,setupChanged,blocked,
  signature:JSON.stringify([data.user.id,edits,current,before,after])};
}

export function savedBranches(state:LocalState){
 return Object.entries(state.drafts??{}).flatMap(([id,value])=>{
  if(!id.startsWith(prefix))return [];
  const copy=value as SavedBranch,op=copy.edits.at(-1)?.operation;
  if(!op||copy.actorId!==state.bootstrap.user.id||!activeAssignment(state.bootstrap,op)||
     state.bootstrap.retiredScores?.some(m=>m.id===scoreRecordKey(op)&&m.revision>=copy.acceptedRevision)||
     !state.bootstrap.scores.some(s=>sameEnd(s,op)&&s.id===copy.local.score.id&&s.revision>=copy.acceptedRevision))return [];
  return [copy];
 });
}

/** A fresh authenticated refresh checks account, generation and access. Check
 * the exact comparison again under the vault's serialized write lock. */
export async function acceptCurrentScore(vault:Vault,id:string,signature:string,refresh:()=>Promise<void>){
 try{await refresh();}
 catch{throw Error('Reconnect and try again. Your edits are still on this device.');}
 await vault.mutate(state=>{
  const row=state.outbox.find(q=>q.operation.id===id);
  const decision=row&&changedScore(state,row);
  if(!decision||decision.signature!==signature)throw Error('The score or your access changed. Review this end again.');
  const {current}=decision,key=scoreRecordKey(current);
  const copy:SavedBranch={actorId:state.bootstrap.user.id,savedAt:new Date().toISOString(),acceptedRevision:current.revision,
   local:state.records[key],edits:state.outbox.filter(q=>scoreRecordKey(q.operation)===key)};
  const drafts=(state.drafts??={});
  if(drafts[prefix+id])throw Error('A copy of this end already exists. Review this end again.');
  drafts[prefix+id]=JSON.parse(JSON.stringify(copy));
  state.records[key]={score:current,status:'received',history:[]};
  state.outbox=state.outbox.filter(q=>scoreRecordKey(q.operation)!==key);
 });
}
