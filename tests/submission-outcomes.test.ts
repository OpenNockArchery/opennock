import 'fake-indexeddb/auto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {scoreOperationReady} from '../src/client/order-settings';
import {pendingWorkItem} from '../src/client/pending-work';
import {Vault,type QueuedOperation} from '../src/client/persistence';
import {buildSubmissionCommand,checkedReviewReceipt,checkedSubmissions} from '../src/client/review-operations';
import {checkedOutcomes,closeDecidedEnd,decidedCopies,decidedEnd,outcomesKey,readyToSend,receiveOutcomes,savedCards} from '../src/client/submission-outcomes';
import type {SubmissionOutcome} from '../src/domain/submission-review';
import {changedRecordReasons} from '../src/domain/score-rejections';
import {createSampleData} from '../src/domain/seed';
import {scoreKey,scoreRecordKey,type Bootstrap,type ScoreEnd} from '../src/domain/types';
import type {EventCommand} from '../src/server/event-command';

const ended='The scoring grant expired or was revoked. Work is retained for an official to review.',password='test-only-long-password';
/** Offline work on each end, one arrow per edit, after the scorer's access ended. */
async function phone(...arrows:string[][]){
 const userId=crypto.randomUUID(),data:Bootstrap={...createSampleData(userId),siteId:userId,generation:1,revision:4,scores:[],grants:[],user:{id:userId,email:userId+'@example.test',name:'Synthetic keeper',roles:['scorer']}};
 const entry=data.entries[0],vault=await Vault.unlock(data.user.email,password,data),ends:QueuedOperation['operation'][][]=[];
 for(const [n,symbols] of arrows.entries()){
  const end=n+1,context={siteId:userId,generation:1,deviceId:'phone',grantId:'ended-grant',eventId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:data.user.name,actorId:userId,slot:'A' as const,end,source:'digital' as const};
  const initial:ScoreEnd={id:scoreKey(entry.id,userId,end),eventId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:data.user.name,slot:'A',end,marks:[],revision:0,lastOperationId:'',orderKnown:false,outOfOrder:false,source:'digital',actorId:userId,clientAt:'',receivedAt:''};
  for(const [i,symbol] of symbols.entries())await vault.capture(context,initial,score=>({...score,marks:[...score.marks,{id:`${end}-${i}`,symbol}]}));
  ends.push(vault.state.outbox.filter(row=>row.operation.end===end).map(row=>row.operation));
 }
 const reject=(ids:string[],reason=ended)=>vault.receipt(ids.map(operationId=>({operationId,status:'rejected' as const,reason})));
 const outcome=(operationId:string,submissionId:string,value:'accepted'|'dismissed'='accepted'):SubmissionOutcome=>({operationId,submissionId,outcome:value,reason:'Checked with the scorer.',at:'2026-12-29T10:00:00.000Z'});
 return {data,entry,vault,ends,reject,outcome,ready:()=>readyToSend(vault.state).map(row=>row.operation.id)};
}
function answer(outcomes:SubmissionOutcome[]){
 const calls:string[][]=[];
 vi.stubGlobal('fetch',async(_url:string,init:RequestInit)=>{const ids=JSON.parse(String(init.body)).operationIds as string[];calls.push(ids);return Response.json({outcomes:outcomes.filter(row=>ids.includes(row.operationId))});});
 return calls;
}
const signal=()=>new AbortController().signal;
afterEach(()=>vi.unstubAllGlobals());

describe('sending offline work whose scoring access ended',()=>{
 it('sends edits held behind a kept one, without touching other ends',async()=>{
  const f=await phone(['10','9','8'],['7']),[first,second,third]=f.ends[0];
  expect(f.ready()).toEqual([first,second,third,f.ends[1][0]].map(op=>op.id));
  await f.reject([first.id]);
  expect(f.vault.state.outbox.map(row=>row.status)).toEqual(['rejected','blocked','blocked','pending']);
  expect(f.ready()).toEqual([second.id,third.id,f.ends[1][0].id]);
  const bytes=JSON.stringify(f.vault.state.outbox.map(row=>row.operation));
  await f.reject([second.id,third.id]);
  expect(f.vault.state.outbox.map(row=>row.status)).toEqual(['rejected','rejected','rejected','pending']);
  expect(JSON.stringify(f.vault.state.outbox.map(row=>row.operation))).toBe(bytes);
  expect(f.ready()).toEqual([f.ends[1][0].id]);await f.vault.lock();
 });
 it.each([changedRecordReasons.scan,changedRecordReasons.setup])('sends the rest of an end with a changed record, so nobody decides from half of it: %s',async reason=>{
  const f=await phone(['10','9','8']),[first,second,third]=f.ends[0];await f.reject([first.id],reason);
  expect(f.vault.state.outbox.map(row=>row.status)).toEqual(['rejected','blocked','blocked']);
  expect(f.ready()).toEqual([second.id,third.id]);await f.vault.lock();
 });
 it('never sends past a conflict or from another site copy',async()=>{
  const f=await phone(['10','9']);
  await f.vault.receipt([{operationId:f.ends[0][0].id,status:'conflict',reason:'Review required'}]);expect(f.ready()).toEqual([]);
  const other=await phone(['10','9']);await other.reject([other.ends[0][0].id]);
  expect(readyToSend({...other.vault.state,bootstrap:{...other.vault.state.bootstrap,generation:2}})).toEqual([]);
  await f.vault.lock();await other.vault.lock();
 });
 it('sends a score whose access ended even if its order setting never synced',async()=>{
  const f=await phone(['10']),op={...f.ends[0][0],grantId:'gone'};
  expect(scoreOperationReady(f.vault.state,op)).toBe(true);await f.vault.lock();
 });
});

describe('learning and closing a decision',()=>{
 it('asks only about undecided kept edits, and again only when the site changes',async()=>{
  const f=await phone(['10','9'],['7']);expect(outcomesKey(f.vault.state)).toBe('');
  const [first,second]=f.ends[0];await f.reject([first.id]);await f.reject([second.id]);
  const key=outcomesKey(f.vault.state);expect(key).not.toBe('');
  const calls=answer([]);await receiveOutcomes(f.vault,signal());
  expect(calls).toEqual([[first.id,second.id]]);expect(outcomesKey(f.vault.state)).toBe(key);
  await f.vault.refresh({...f.data,revision:5});expect(outcomesKey(f.vault.state)).not.toBe(key);
  answer([first,second].map(op=>f.outcome(op.id,second.id)));await receiveOutcomes(f.vault,signal());
  expect(outcomesKey(f.vault.state)).toBe('');expect(f.vault.state.outbox).toHaveLength(3);
  expect(f.vault.state.outbox.map(row=>row.decision?.submissionId)).toEqual([second.id,second.id,undefined]);
  expect(f.vault.state.outbox[0].decision).toEqual({submissionId:second.id,outcome:'accepted',reason:'Checked with the scorer.',at:'2026-12-29T10:00:00.000Z'});
  await f.vault.lock();
 });
 it('rejects malformed, unrequested or repeated outcomes and records nothing',async()=>{
  const f=await phone(['10']),id=f.ends[0][0].id,good=f.outcome(id,id);await f.reject([id]);
  expect(checkedOutcomes({outcomes:[good]},[id])).toEqual([good]);
  for(const payload of [null,{},{outcomes:[good,good]},{outcomes:[f.outcome('other','other')]},{outcomes:[{...good,outcome:'maybe'}]},{outcomes:[{...good,archer:'Private'}]},{outcomes:[],extra:true}])
   expect(()=>checkedOutcomes(payload,[id])).toThrow(/could not be checked/);
  vi.stubGlobal('fetch',async()=>Response.json({outcomes:[good,good]}));
  await expect(receiveOutcomes(f.vault,signal())).rejects.toThrow(/could not be checked/);
  expect(f.vault.state.outbox[0].decision).toBeUndefined();
  const stopped=new AbortController();answer([good]);stopped.abort();await receiveOutcomes(f.vault,stopped.signal).catch(()=>undefined);
  expect(f.vault.state.outbox[0].decision).toBeUndefined();await f.vault.lock();
 });
 it('keeps an end until every edit has a decision, then closes it with an exact encrypted copy',async()=>{
  const f=await phone(['10','9'],['7']),[first,second]=f.ends[0];await f.reject([first.id]);
  answer([f.outcome(first.id,first.id,'dismissed')]);await receiveOutcomes(f.vault,signal());
  let end=decidedEnd(f.vault.state,f.vault.state.outbox[0])!;
  expect(end.ready).toBe(false);expect(savedCards(f.vault.state)).toHaveLength(3);
  const refresh=async()=>{};
  await expect(closeDecidedEnd(f.vault,first.id,end.signature,refresh)).rejects.toThrow(/changed/);
  await f.reject([second.id]);answer([f.outcome(second.id,second.id)]);await receiveOutcomes(f.vault,signal());
  await f.vault.lock();const vault=await Vault.unlock(f.data.user.email,password);
  end=decidedEnd(vault.state,vault.state.outbox[1])!;
  expect(end.ready).toBe(true);expect(end.decisions.map(row=>row.decision!.outcome)).toEqual(['dismissed','accepted']);
  expect(savedCards(vault.state).map(row=>row.operation.id)).toEqual([second.id,f.ends[1][0].id]);
  const edits=structuredClone(end.edits),key=scoreRecordKey(second),local=structuredClone(vault.state.records[key]);
  await expect(closeDecidedEnd(vault,second.id,'stale',refresh)).rejects.toThrow(/changed/);
  await expect(closeDecidedEnd(vault,second.id,end.signature,async()=>{throw Error('offline');})).rejects.toThrow(/Reconnect/);
  expect(vault.state.outbox).toHaveLength(3);
  await closeDecidedEnd(vault,second.id,end.signature,refresh);
  expect(vault.state.outbox.map(row=>row.operation.id)).toEqual([f.ends[1][0].id]);
  expect(vault.state.records[key]).toBeUndefined();
  await vault.lock();const reopened=await Vault.unlock(f.data.user.email,password);
  expect(decidedCopies(reopened.state)).toEqual([expect.objectContaining({local,edits})]);
  expect(decidedCopies({...reopened.state,bootstrap:{...reopened.state.bootstrap,siteId:'other'}})).toEqual([]);
  await expect(closeDecidedEnd(reopened,second.id,end.signature,refresh)).rejects.toThrow(/changed/);
  expect(decidedCopies(reopened.state)).toHaveLength(1);await reopened.lock();
 });
 it.each([changedRecordReasons.scan,changedRecordReasons.setup])('finishes an end whose first edit was decided before the other 41 were sent: %s',async reason=>{
  const f=await phone(Array(42).fill('9')),edits=f.ends[0],[first]=edits,last=edits.at(-1)!,original=JSON.stringify(edits);
  // One edit got through. An official decided it, then the scorer's access ended.
  await f.reject([first.id],reason);
  answer([f.outcome(first.id,first.id,'dismissed')]);await receiveOutcomes(f.vault,signal());
  const card=()=>decidedEnd(f.vault.state,f.vault.state.outbox[0])!;
  expect(card()).toMatchObject({ready:false,unsent:true});
  await expect(closeDecidedEnd(f.vault,first.id,card().signature,async()=>{})).rejects.toThrow(/changed/);
  // The usual sync loop delivers the rest, forty at a time.
  const batches:number[]=[];
  while(f.ready().length){const batch=f.ready().slice(0,40);batches.push(batch.length);await f.reject(batch);if(batches.length>3)break;}
  expect(batches).toEqual([40,1]);expect(card()).toMatchObject({ready:false,unsent:false});
  answer(edits.slice(1).map(op=>f.outcome(op.id,last.id)));await receiveOutcomes(f.vault,signal());
  const end=card();expect(end.ready).toBe(true);expect(end.decisions.map(row=>row.operation.id)).toEqual([first.id,last.id]);
  await closeDecidedEnd(f.vault,last.id,end.signature,async()=>{});
  expect(f.vault.state.outbox).toEqual([]);
  expect(JSON.stringify(decidedCopies(f.vault.state)[0].edits.map(row=>row.operation))).toBe(original);await f.vault.lock();
 });
 it('shows the official score afterwards only if this account can still read it',async()=>{
  const f=await phone(['10']),op=f.ends[0][0],key=scoreRecordKey(op);await f.reject([op.id]);
  answer([f.outcome(op.id,op.id)]);await receiveOutcomes(f.vault,signal());
  const score:ScoreEnd={...f.vault.state.records[key].score,revision:1,lastOperationId:'decision',receivedAt:'2026-12-29T10:00:00.000Z'};
  const end=decidedEnd(f.vault.state,f.vault.state.outbox[0])!;
  await closeDecidedEnd(f.vault,op.id,end.signature,()=>f.vault.refresh({...f.data,scores:[score],revision:5}));
  expect(f.vault.state.records[key]).toEqual({score,status:'received',history:[]});
  expect(f.vault.state.outbox).toEqual([]);await f.vault.lock();
 });
 it('exports the decision with the original operation',async()=>{
  const f=await phone(['10']),op=f.ends[0][0];await f.reject([op.id]);answer([f.outcome(op.id,op.id)]);await receiveOutcomes(f.vault,signal());
  const {evidence}=pendingWorkItem(f.vault.state,f.vault.state.outbox[0]);
  expect(evidence).toMatchObject({operation:op,decision:{outcome:'accepted',submissionId:op.id}});await f.vault.lock();
 });
});

describe('official review responses',()=>{
 const scope={siteId:'site',generation:3,user:{id:'official'}} as unknown as Bootstrap,commandId='20000000-0000-4000-8000-000000000001';
 const input={submissionId:'kept',outcome:'accepted' as const,current:[{scoreId:'score',revision:4,version:9}],reason:'Checked.'};
 const command=buildSubmissionCommand(scope,'event',commandId,input) as unknown as EventCommand;
 const view={siteId:'site',generation:3,revision:1,eventId:'event',kind:'submissions',items:[],total:0,offset:0,more:false,scoring:false};
 it('requires a reason and binds the list to this site and event',()=>{
  expect(()=>buildSubmissionCommand(scope,'event',commandId,{...input,reason:' '})).toThrow(/reason/);
  expect(checkedSubmissions(view,scope,'event')).toEqual(view);
  for(const change of [{siteId:'other'},{generation:2},{eventId:'other'},{kind:'correction'},{privateNote:'x'}])expect(()=>checkedSubmissions({...view,...change},scope,'event')).toThrow(/could not be verified/);
 });
 it('accepts only the receipt for this exact decision',()=>{
  const receipt={commandId,siteId:'site',generation:3,eventId:'event',kind:'submission',revision:12,submitted:command,result:{submissionId:'kept',outcome:'accepted',score:{id:'score',revision:5}}};
  expect(checkedReviewReceipt(receipt,scope,command).result).toEqual(receipt.result);
  for(const result of [{...receipt.result,submissionId:'other'},{...receipt.result,outcome:'dismissed'},{...receipt.result,score:null},{...receipt.result,score:{id:'other',revision:5}},{...receipt.result,score:{id:'score',revision:6}}])
   expect(()=>checkedReviewReceipt({...receipt,result},scope,command)).toThrow(/could not be verified/);
 });
});
