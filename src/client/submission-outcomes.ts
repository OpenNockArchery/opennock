import {z} from 'zod';
import {OUTCOME_BATCH,submissionOutcomeSchema,type SubmissionOutcome} from '../domain/submission-review';
import {scoreRecordKey} from '../domain/types';
import {post} from './api';
import {scoreOperationReady} from './order-settings';
import type {LocalScore,LocalState,QueuedOperation,Vault} from './persistence';

export const blockedByEarlier='An earlier operation needs reconciliation.';
const prefix='decided-score:';
interface DecidedCopy {actorId:string;siteId:string;savedAt:string;local?:LocalScore;edits:QueuedOperation[]}
const here=(state:LocalState,{operation:op}:QueuedOperation)=>op.siteId===state.bootstrap.siteId&&op.generation===state.bootstrap.generation;

/** Ordinary pending work, and edits stopped behind one the server kept. Those
 * must arrive too, or an official would decide from half an end. The server
 * keeps them with their parent and never applies them by itself. */
export function readyToSend(state:LocalState):QueuedOperation[]{
 const kept=new Map<string,boolean>();
 return state.outbox.filter(row=>{
  const key=scoreRecordKey(row.operation),before=kept.get(key);
  const held=row.status==='blocked'&&row.reason===blockedByEarlier&&before===true&&here(state,row);
  kept.set(key,held||before!==false&&row.status==='rejected');
  return held||row.status==='pending'&&scoreOperationReady(state,row.operation);
 });
}

const undecided=(state:LocalState)=>state.outbox.filter(row=>row.status==='rejected'&&!row.decision&&here(state,row)).map(row=>row.operation.id);
/** Changes only when the site or the waiting work does, so an idle phone does not poll. */
export const outcomesKey=(state:LocalState)=>{const ids=undecided(state);return ids.length?JSON.stringify([state.bootstrap.generation,state.bootstrap.revision,ids]):'';};
export function checkedOutcomes(payload:unknown,ids:readonly string[]):SubmissionOutcome[]{
 const value=z.object({outcomes:z.array(submissionOutcomeSchema).max(OUTCOME_BATCH)}).strict().safeParse(payload),asked=new Set(ids);
 if(!value.success||value.data.outcomes.some(row=>!asked.delete(row.operationId)))throw Error('The review result could not be checked. Your saved scores are still on this device.');
 return value.data.outcomes;
}
export async function receiveOutcomes(vault:Vault,signal:AbortSignal){
 const ids=undecided(vault.state);
 for(let i=0;i<ids.length;i+=OUTCOME_BATCH){
  const batch=ids.slice(i,i+OUTCOME_BATCH);
  const outcomes=new Map(checkedOutcomes(await post('/submission-outcomes',{operationIds:batch},{signal,timeoutMs:15000}),batch).map(row=>[row.operationId,row]));
  if(signal.aborted)return;
  if(outcomes.size)await vault.mutate(state=>{
   for(const row of state.outbox){
    const found=outcomes.get(row.operation.id);if(!found||row.status!=='rejected'||row.decision)continue;
    const {submissionId,outcome,reason,at}=found;row.decision={submissionId,outcome,reason,at};
   }
  });
 }
}

/** An end can close only when every saved edit to it has a decision. */
export function decidedEnd(state:LocalState,row:QueuedOperation){
 if(!row.decision||!here(state,row))return;
 const key=scoreRecordKey(row.operation),edits=state.outbox.filter(other=>scoreRecordKey(other.operation)===key);
 return {edits,ready:edits.every(other=>!!other.decision),unsent:edits.some(other=>['blocked','pending'].includes(other.status)),decisions:edits.filter(other=>other.decision?.submissionId===other.operation.id),signature:JSON.stringify([state.bootstrap.user.id,edits])};
}
/** Show one card for an end once it is decided, not one for every arrow. */
export function savedCards(state:LocalState):QueuedOperation[]{
 return state.outbox.filter(row=>{
  const end=decidedEnd(state,row);
  return !end||(end.ready?end.edits.at(-1)===row:row.decision!.submissionId===row.operation.id);
 });
}
export function decidedCopies(state:LocalState):DecidedCopy[]{
 return Object.entries(state.drafts??{}).flatMap(([id,value])=>{
  const copy=value as DecidedCopy;
  return id.startsWith(prefix)&&copy.actorId===state.bootstrap.user.id&&copy.siteId===state.bootstrap.siteId?[copy]:[];
 });
}
/** Keep the exact edits, statuses and decisions, then release this end. The
 * current score comes only from what this account may still read. */
export async function closeDecidedEnd(vault:Vault,id:string,signature:string,refresh:()=>Promise<void>){
 try{await refresh();}
 catch{throw Error('Reconnect and try again. Your score is still on this device.');}
 await vault.mutate(state=>{
  const row=state.outbox.find(item=>item.operation.id===id),end=row&&decidedEnd(state,row);
  if(!end?.ready||end.signature!==signature)throw Error('This score changed. Review this end again.');
  const key=scoreRecordKey(row!.operation),drafts=(state.drafts??={}),name=prefix+id;
  if(drafts[name])throw Error('A copy of this end already exists. Review this end again.');
  const copy:DecidedCopy={actorId:state.bootstrap.user.id,siteId:state.bootstrap.siteId,savedAt:new Date().toISOString(),...(state.records[key]?{local:state.records[key]}:{}),edits:end.edits};
  drafts[name]=JSON.parse(JSON.stringify(copy));
  const score=state.bootstrap.scores.find(item=>scoreRecordKey(item)===key);
  if(score)state.records[key]={score,status:score.conflict||score.contextReview?'conflict':'received',history:[],
   ...(score.contextReview?{reason:score.contextReview.reason}:score.conflict?{reason:'Another version was received. Review this record with an administrator.'}:{})};
  else delete state.records[key];
  state.outbox=state.outbox.filter(item=>scoreRecordKey(item.operation)!==key);
 });
}
