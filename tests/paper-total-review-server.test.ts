import {checkedReviewReceipt} from '../src/client/review-operations';
import {describe,expect,it} from 'vitest';
import {eventReviewFixture} from './event-review-fixture';
import {saveEventReview} from '../src/server/event-review';
import {get,site} from '../src/server/db';
import {validateScore} from '../src/domain/scoring';
import {scoreRecordKey,type Evidence,type Grant,type ScoreEnd,type ScoreOperation} from '../src/domain/types';
import {receive} from '../src/server/operations';
import {makeWrittenTotalRuling} from '../src/domain/paper-totals';

const command=(input:Record<string,unknown>,commandId=crypto.randomUUID())=>({commandId,eventId:'north',expectedGeneration:1,kind:'correction',input});
const accept=(scoreId='score-A',expectedVersion=1,commandId=crypto.randomUUID())=>command({scoreId,expectedVersion,marks:[{id:'arrow-A',symbol:'10'}],orderKnown:true,outOfOrder:false,laneVisitId:'visit',reason:'Original paper total was checked against the complete marks.',writtenTotalAction:'accept-calculated'},commandId);
const evidence:Evidence={id:'paper-A',name:'scorecard.pdf',mimeType:'application/pdf',bytes:100,hash:'a'.repeat(64),eventId:'north',roundId:'north',entryId:'entry',slot:'A',kind:'scorecard',pageCount:1,pages:[{page:1,status:'bound',entryId:'entry'}],createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:true,jobStatus:'complete',actorId:'manager'};
async function paperFixture(){
 const f=await eventReviewFixture(),stored=await get<ScoreEnd>(f.db,1,'scores','score-A');
 await f.seed([{collection:'evidence',id:evidence.id,before:null,body:evidence},{collection:'scores',id:'score-A',before:stored,body:{...stored!.body,source:'paper',writtenTotal:8,evidenceId:evidence.id,evidencePage:1}}]);
 return f;
}
async function storedScore(f:Awaited<ReturnType<typeof eventReviewFixture>>){return (await get<ScoreEnd>(f.db,1,'scores','score-A'))!.body;}

describe('formal end total ruling',()=>{
 it('accepts the calculated total without replacing the written source fact and replays exactly once',async()=>{
  const f=await paperFixture(),input=accept(),before=await storedScore(f);f.lose();
  const receipt=await saveEventReview(f.env,f.manager,'north',input),after=await storedScore(f);
  expect(after.writtenTotal).toBe(8);expect(after.writtenTotalRuling).toMatchObject({actorId:f.manager.id,reason:(input.input as any).reason,scoreId:after.id,scoreRevision:after.revision,presetId:'rules',presetVersion:1,writtenTotal:8,calculatedTotal:10,evidenceId:evidence.id,evidencePage:1,marks:after.marks});
  expect(validateScore(after,f.preset)).toMatchObject({valid:true,complete:true});
  expect(receipt.result).toMatchObject({writtenTotal:8,writtenTotalRuling:after.writtenTotalRuling,writtenTotalRulingActive:true,calculatedTotal:10});
  const counts=f.counts();expect(await saveEventReview(f.env,f.manager,'north',input)).toEqual(receipt);expect(f.counts()).toEqual(counts);
  const audit=f.sql.prepare("SELECT before_json,after_json,reason FROM audit WHERE kind='score-correction' ORDER BY rowid DESC LIMIT 1").get() as {before_json:string;after_json:string;reason:string}|undefined;
  // Audit representation is allowed to use the shared mutation event kind, but must retain both states and reason.
  expect(audit).toBeDefined();expect(audit!.before_json).toContain('"writtenTotal":8');expect(audit!.after_json).toContain('"writtenTotalRuling"');expect(audit!.reason).toBe((input.input as any).reason);
  expect(before.writtenTotal).toBe(8);
 });

 it('verifies a digital receipt without a paper reference and reopens review after reversal',async()=>{
  const f=await eventReviewFixture(),stored=await get<ScoreEnd>(f.db,1,'scores','score-A');
  await f.seed([{collection:'scores',id:'score-A',before:stored,body:{...stored!.body,writtenTotal:8}}]);
  const scope={siteId:(await site(f.db)).site_id,generation:1};
  const input=accept();
  input.input.reason='Recounted the arrows with the scorer.';
  const receipt=await saveEventReview(f.env,f.manager,'north',input);
  expect(checkedReviewReceipt(receipt,scope,input).result).toMatchObject({source:'digital',writtenTotal:8,
    writtenTotalRuling:{source:'digital',calculatedTotal:10,reason:input.input.reason},writtenTotalRulingActive:true});
  const decision=await storedScore(f);
  expect(validateScore(decision,f.preset).valid).toBe(true);
  const reverse=command({...input.input,expectedVersion:decision.revision,writtenTotalAction:'clear-ruling',reason:'Check the arrow values again.'});
  const cleared=await saveEventReview(f.env,f.manager,'north',reverse);
  expect(checkedReviewReceipt(cleared,scope,reverse).result).toMatchObject({writtenTotal:8,calculatedTotal:10});
  const reopened=await storedScore(f);
  expect(reopened.writtenTotalRuling).toBeUndefined();
  expect(validateScore(reopened,f.preset).valid).toBe(false);
  expect(reopened.marks).toEqual(stored!.body.marks);
 });

 it('rejects stale versions and changed command content without a second mutation',async()=>{
  const f=await paperFixture(),input=accept();await saveEventReview(f.env,f.manager,'north',input);const counts=f.counts();
  await expect(saveEventReview(f.env,f.manager,'north',accept('score-A',1))).rejects.toMatchObject({status:409});
  await expect(saveEventReview(f.env,f.manager,'north',{...input,input:{...(input.input as object),reason:'Different finding'}})).rejects.toMatchObject({status:409});
  expect(f.counts()).toEqual(counts);
 });

 it('rejects digital records with paper references, missing-page, equal-total, and incomplete records without mutation',async()=>{
  const scenarios:[string,(score:ScoreEnd)=>ScoreEnd][]=[
   ['digital',score=>({...score,source:'digital',writtenTotal:8})],
   ['missing evidence',score=>({...score,evidenceId:undefined,evidencePage:undefined})],
   ['no mismatch',score=>({...score,writtenTotal:10})],
   ['incomplete marks',score=>({...score,marks:[]})],
  ];
  for(const [name,change] of scenarios){const f=await paperFixture(),before=await get<ScoreEnd>(f.db,1,'scores','score-A');await f.seed([{collection:'scores',id:'score-A',before,body:change(before!.body)}]);const counts=f.counts(),invalid=accept();if(name==='incomplete marks')invalid.input={...(invalid.input as object),marks:[]};await expect(saveEventReview(f.env,f.manager,'north',invalid),name).rejects.toBeDefined();expect(f.counts()).toEqual(counts);}
 });

 it('rejects evidence whose page is rebound to another entry and guards evidence version at commit',async()=>{
  const f=await paperFixture(),beforeEvidence=await get<Evidence>(f.db,1,'evidence',evidence.id);
  await f.seed([{collection:'evidence',id:evidence.id,before:beforeEvidence,body:{...beforeEvidence!.body,entryId:null,pages:[{page:1,status:'bound',entryId:'another-entry'}]}}]);
  const scoreBefore=await storedScore(f),counts=f.counts();
  await expect(saveEventReview(f.env,f.manager,'north',accept())).rejects.toBeDefined();expect(f.counts()).toEqual(counts);expect(await storedScore(f)).toEqual(scoreBefore);

  const g=await paperFixture(),stable=await storedScore(g),before=g.counts();
  g.before(async()=>{g.sql.prepare("UPDATE aggregates SET version=version+1,body=json_set(body,'$.pages[0].note','changed concurrently') WHERE collection='evidence' AND id=?").run(evidence.id);});
  await expect(saveEventReview(g.env,g.manager,'north',accept())).rejects.toBeDefined();expect(await storedScore(g)).toEqual(stable);expect(g.counts()).toEqual(before);
 });

 it('makes a ruling inactive after marks change while preserving the ruling and source total',async()=>{
  const f=await paperFixture(),input=accept();await saveEventReview(f.env,f.manager,'north',input);const ruled=await storedScore(f);
  const edit=command({scoreId:'score-A',expectedVersion:ruled.revision,marks:[{id:'arrow-A',symbol:'9'}],orderKnown:true,outOfOrder:false,laneVisitId:'visit',reason:'Corrected the transcription after reviewing the page.'});
  const receipt=await saveEventReview(f.env,f.manager,'north',edit),corrected=await storedScore(f);
  expect(corrected.writtenTotal).toBe(8);expect(corrected.writtenTotalRuling).toEqual(ruled.writtenTotalRuling);expect(receipt.result).toMatchObject({writtenTotalRulingActive:false});expect(corrected.revision).toBe(ruled.revision+1);
 });

 it('keeps ruling active when only declared arrow-order metadata changes',async()=>{
  const f=await paperFixture();await saveEventReview(f.env,f.manager,'north',accept());const ruled=await storedScore(f);
  const edit=command({scoreId:'score-A',expectedVersion:ruled.revision,marks:ruled.marks,orderKnown:false,outOfOrder:true,laneVisitId:'visit',reason:'Order was not recoverable from the card.'});
  const receipt=await saveEventReview(f.env,f.manager,'north',edit);expect(receipt.result).toMatchObject({writtenTotalRulingActive:true});expect((await storedScore(f)).writtenTotal).toBe(8);
 });

 it('retains a ruling across ordinary order-only receipt and makes it stale when marks change',async()=>{
  const f=await paperFixture();
  const grant:Grant={id:'paper-score-grant',userId:f.manager.id,keeperId:f.manager.id,keeperName:f.manager.name,eventId:'north',roundId:'north',policyDeclarationId:'initial',entryIds:['entry'],slot:'A',expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false,mode:'paper',actions:['score']};
  await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
  const state=await site(f.db);
  const operation=(id:string,baseRevision:number,predecessorId:string|null,patch:Partial<ScoreOperation>):ScoreOperation=>({id,siteId:state.site_id,generation:state.generation,deviceId:'paper-device',grantId:grant.id,eventId:'north',roundId:'north',policyDeclarationId:'initial',entryId:'entry',keeperId:f.manager.id,slot:'A',end:1,baseRevision,predecessorId,marks:[{id:'arrow-A',symbol:'10'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'paper',clientAt:new Date().toISOString(),writtenTotal:8,laneVisitId:'visit',evidenceId:evidence.id,evidencePage:1,...patch});
  const original=operation('paper-original-operation',0,null,{});
  expect(await receive(f.env,f.manager,original)).toMatchObject({status:'received',revision:1});
  const key=scoreRecordKey(original),stored=(await get<ScoreEnd>(f.db,state.generation,'scores',key))!.body,ruling=makeWrittenTotalRuling(stored,f.preset,{id:'seeded-ruling',actorId:f.manager.id,at:new Date().toISOString(),reason:'Original paper total reviewed.'})!;
  await f.seed([{collection:'scores',id:key,before:await get<ScoreEnd>(f.db,state.generation,'scores',key),body:{...stored,writtenTotalRuling:ruling}}]);
  const ruled=(await get<ScoreEnd>(f.db,state.generation,'scores',key))!.body;
  const current=async()=> (await get<ScoreEnd>(f.db,state.generation,'scores',key))!.body;
  const order=operation('offline-order-update',ruled.revision,ruled.lastOperationId,{kind:'order',orderKnown:false,outOfOrder:true});
  expect(await receive(f.env,f.manager,order)).toMatchObject({status:'received',revision:ruled.revision+1});
  const reordered=await current();expect(reordered.writtenTotalRuling).toEqual(ruled.writtenTotalRuling);expect(validateScore(reordered,f.preset)).toMatchObject({valid:true,complete:true});
  const edit=operation('offline-mark-update',reordered.revision,order.id,{kind:'marks',marks:[{id:'arrow-A',symbol:'9'}]});
  expect(await receive(f.env,f.manager,edit)).toMatchObject({status:'received',revision:reordered.revision+1});
  const changed=await current(),validation=validateScore(changed,f.preset);expect(changed.writtenTotal).toBe(8);expect(changed.writtenTotalRuling).toEqual(ruled.writtenTotalRuling);expect(validation.valid).toBe(false);expect(validation.errors).toContain('Written total does not match the marks.');
 });

 it('does not let an independently assigned keeper adjudicate a paper record',async()=>{
  const f=await paperFixture(),score=await get<ScoreEnd>(f.db,1,'scores','score-A'),counts=f.counts();
  await expect(saveEventReview(f.env,f.other,'north',accept())).rejects.toMatchObject({status:403});expect(f.counts()).toEqual(counts);expect((await get<ScoreEnd>(f.db,1,'scores','score-A'))!.body.writtenTotalRuling).toBeUndefined();expect(score!.body.writtenTotal).toBe(8);
 });

});
