import 'fake-indexeddb/auto';
import {describe,expect,it} from 'vitest';
import {eventReviewFixture} from './event-review-fixture';
import {accountBootstrap,filterBootstrap,rawBootstrap} from '../src/server/access';
import {get,hash,site,type Env} from '../src/server/db';
import {receive} from '../src/server/operations';
import {savePaperReassignment} from '../src/server/paper-reassignment';
import {readScoreHistory} from '../src/server/score-history';
import {readConflicts} from '../src/server/score-conflicts';
import {Vault} from '../src/client/persistence';
import {hasRetiredEdits} from '../src/client/retired-scores';
import {scoreRecordKey,type Evidence,type Grant,type ScoreEnd,type ScoreOperation} from '../src/domain/types';

async function setup(){
 const f=await eventReviewFixture(),{db,owner,manager,entry,event,round}=f;
 const other:typeof f.other={...f.other,id:crypto.randomUUID(),email:crypto.randomUUID()+'@example.test'};
 f.sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,0,0)').run(other.id,other.name,other.email);
 f.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(other.id,JSON.stringify(other.roles));
 const siteId=(await site(db)).site_id;
 const files=new Map<string,Uint8Array>();
 const env:Env={...f.env,EVIDENCE:{get:async(key:string)=>{
  const bytes=files.get(key);
  return bytes?{size:bytes.length,arrayBuffer:async()=>bytes.slice().buffer}:null;
 }} as unknown as R2Bucket};
 const from={...entry,id:'original-entry',archerId:'first-archer',name:'First archer'};
 const to={...entry,id:'correct-entry',archerId:'other-archer',name:'Other archer'};
 const grant:Grant={id:'paper-task',keeperId:other.id,keeperName:other.name,userId:other.id,policyDeclarationId:'initial',
  eventId:event.id,roundId:round.id,entryIds:[from.id],mode:'paper',slot:'B',revoked:false,expiresAt:'2099-04-15T10:00:00.000Z'};
 const addScan=async(id:string,content=id)=>{
  const bytes=new TextEncoder().encode(content),objectKey='originals/'+id;
  files.set(objectKey,bytes);
  const file:Evidence&{objectKey:string}={id,objectKey,name:id+'.png',bytes:bytes.length,hash:await hash(bytes.buffer),
   eventId:event.id,roundId:round.id,entryId:from.id,slot:'B',kind:'scorecard',mimeType:'image/png',pageCount:1,
   pages:[{page:1,status:'bound',entryId:from.id}],jobStatus:'complete',keep:false,hold:false,expiresAt:null,
   actorId:owner.id,createdAt:new Date().toISOString()};
  await f.seed([{collection:'evidence',id,before:null,body:file}]);
 };
 await f.seed([...[from,to].flatMap(item=>[
  {collection:'entries',id:item.id,before:null,body:item},
  {collection:'people',id:item.archerId,before:null,body:{id:item.archerId,name:item.name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]}},
 ]),{collection:'grants',id:grant.id,before:null,body:grant}]);
 await addScan('old');await addScan('new');
 const op:ScoreOperation={id:crypto.randomUUID(),siteId,generation:1,grantId:grant.id,deviceId:'device',eventId:event.id,
  roundId:round.id,policyDeclarationId:'initial',entryId:from.id,keeperId:other.id,slot:'B',end:1,source:'paper',
  evidenceId:'old',evidencePage:1,marks:[{id:'first',symbol:'10'}],writtenTotal:10,orderKnown:true,outOfOrder:false,
  kind:'marks',baseRevision:0,predecessorId:null,clientAt:new Date().toISOString()};
 const original=scoreRecordKey(op),destination=scoreRecordKey({...op,entryId:to.id});
 expect(await receive(env,other,op)).toMatchObject({status:'received',revision:1});
 const request={id:crypto.randomUUID(),siteId,generation:1,actorId:owner.id,fromEntryId:from.id,toEntryId:to.id,
  evidenceId:'old',evidenceVersion:1,scores:[{id:original,revision:1,laneVisitId:null}],reason:'Names transposed'};
 const move=()=>savePaperReassignment(env,owner,request);
 const view=async(user=other)=>{
  const current=await site(db),view=filterBootstrap(await accountBootstrap(db,current,user),user);
  expect(view).toEqual(filterBootstrap(await rawBootstrap(db,current,user),user));
  return view;
 };
 const fresh=(patch:Partial<ScoreOperation>={}):ScoreOperation=>({...op,id:crypto.randomUUID(),baseRevision:2,predecessorId:request.id,
  evidenceId:'new',orderKnown:false,writtenTotal:8,marks:[{id:'second',symbol:'8'}],...patch});
 const current=()=>get<ScoreEnd>(db,1,'scores',original);
 const competitor={...grant,id:'other-task',userId:manager.id,keeperId:manager.id,keeperName:manager.name,mode:'digital' as const,entryIds:[to.id]};
 const enter=async()=>{
  const command={...op,source:'digital',keeperId:manager.id,entryId:to.id,id:crypto.randomUUID(),grantId:competitor.id,
   evidenceId:undefined,evidencePage:undefined};
  return receive(env,manager,command);
 };
 return {...f,env,other,op,move,view,current,original,destination,request,fresh,addScan,grant,competitor,enter};
}

describe('receiving fresh paper scores after an archer correction',()=>{
 it.each([false,true])('keeps stale edits private across offline restart, including when another device already recaptured (%s)',async alreadyReceived=>{
  const f=await setup();
  const email=f.other.email,password='synthetic-device-test-password';
  const snapshot=f.view;
  const initial=await snapshot(),previous=initial.scores.find(s=>s.id===f.original)!;
  const vault=await Vault.unlock(email,password,initial);
  const context={siteId:f.op.siteId,generation:1,deviceId:'device',grantId:f.grant.id,eventId:f.event.id,roundId:f.round.id,
   policyDeclarationId:f.op.policyDeclarationId,entryId:f.op.entryId,keeperId:f.other.id,keeperName:f.other.name,
   actorId:f.other.id,slot:'B' as const,end:1,source:'paper' as const,evidenceId:'old',evidencePage:1};
  const change=(symbol:string)=>(s:ScoreEnd)=>({...s,marks:[{id:crypto.randomUUID(),symbol}]});
  await vault.capture(context,previous,change('9'));
  await vault.capture(context,previous,change('7'));
  const originalEdits=structuredClone(vault.state.outbox);
  await f.move();
  if(alreadyReceived)expect((await receive(f.env,f.other,f.fresh())).status).toBe('received');
  const after=await snapshot();
  await vault.refresh(after);
  expect(vault.state.outbox).toEqual([]);
  expect(vault.state.records[f.original]).toBeUndefined();
  expect(hasRetiredEdits(vault.state)).toBe(true);
  expect(Object.values(vault.state.drafts!)).toContainEqual(expect.objectContaining({edits:originalEdits}));
  await vault.lock();
  const reopened=await Vault.unlock(email,password);
  expect(reopened.state.outbox).toEqual([]);
  expect(reopened.state.records[f.original]).toBeUndefined();
  expect(hasRetiredEdits(reopened.state)).toBe(true);
  // A delayed snapshot or rejection from the old branch cannot reinstate it.
  await reopened.refresh(initial);
  await reopened.receipt(originalEdits.map(q=>({operationId:q.operation.id,status:'rejected' as const,reason:'Late'})));
  expect(reopened.state.records[f.original]).toBeUndefined();
  await expect(reopened.capture(context,previous,change('6'),'marks',previous)).rejects.toThrow(/changed/);
  const blank:ScoreEnd={id:f.original,entryId:f.op.entryId,eventId:f.event.id,roundId:f.round.id,keeperId:f.other.id,
   keeperName:f.other.name,actorId:f.other.id,slot:'B',end:1,marks:[],source:'paper',evidenceId:'new',evidencePage:1,
   revision:0,lastOperationId:'',clientAt:'',receivedAt:'',orderKnown:false,outOfOrder:false};
  const start=after.scores.find(s=>s.id===f.original)??blank;
  const current=await reopened.capture({...context,evidenceId:'new'},start,change('6'),'marks',start);
  const pending=reopened.state.outbox[0].operation;
  expect(pending).toMatchObject({evidenceId:'new',baseRevision:alreadyReceived?3:2,
   predecessorId:alreadyReceived?start.lastOperationId:f.request.id});
  expect(current.revision).toBe(pending.baseRevision+1);
  expect(reopened.state.records[f.original].history.map(h=>h.marks)).toEqual([start.marks]);
  await reopened.refresh(after);
  expect(reopened.state.outbox.map(q=>q.operation.id)).toEqual([pending.id]);
  const result=await receive(f.env,f.other,pending);
  expect(result.status).toBe('received');await reopened.receipt([result]);
  await reopened.refresh(await snapshot());
  expect(reopened.state.records[f.original].score.marks.map(m=>m.symbol)).toEqual(['6']);
  expect(reopened.state.outbox).toEqual([]);
  expect((await readScoreHistory(f.db,1,(await f.current())!.body)).rows.flatMap(r=>r.symbols)).not.toContain('10');
  await reopened.lock();
 });
 it('requires the retired predecessor, fences source history and leaves the correct entry and unrelated records alone',async()=>{
  const f=await setup(),{db,owner,other,env,request,original,destination}=f;
  await f.move();
  const view=await f.view();
  expect(view.scores.some(s=>s.id===original||s.id===destination)).toBe(false);
  expect(view.retiredScores).toEqual([{id:original,eventId:f.event.id,roundId:f.round.id,slot:'B',entryId:f.op.entryId,
   keeperId:other.id,end:1,revision:2,lastOperationId:request.id}]);
  expect((await f.view(owner)).retiredScores).toBeUndefined();
  expect((await f.view(f.manager)).retiredScores).toBeUndefined();
  expect(await f.current()).toBeNull();
  await f.addScan('renamed','old');
  for(const patch of [{baseRevision:0,predecessorId:null},{baseRevision:1,predecessorId:f.op.id},
    {baseRevision:2,predecessorId:f.op.id},{baseRevision:3},{evidenceId:'old'},{evidenceId:'renamed'},{kind:'order' as const}]){
   expect(await receive(env,other,f.fresh(patch))).toMatchObject({status:'rejected'});
   expect(await f.current()).toBeNull();
  }
  expect(await receive(env,other,f.op)).toMatchObject({status:'duplicate',revision:1});
  const fresh=f.fresh();
  expect(await receive(env,other,fresh)).toMatchObject({status:'received',revision:3});
  expect(await receive(env,other,fresh)).toMatchObject({status:'duplicate',revision:3});
  const current=(await f.current())!;
  expect(current.version).toBe(3);
  expect(current.body).toMatchObject({marks:fresh.marks,revision:3,lastOperationId:fresh.id,evidenceId:'new',writtenTotal:8});
  expect((await get<ScoreEnd>(db,1,'scores',destination))!.body).toMatchObject({revision:1,lastOperationId:request.id,marks:f.op.marks});
  expect((await f.view()).retiredScores).toEqual(view.retiredScores);
  const history=await readScoreHistory(db,1,current.body);
  expect(history.rows.map(r=>r.symbols)).toEqual([['8']]);
  const retirement=f.sql.prepare("SELECT seq,body FROM journal WHERE collection='scores' AND entity_id=? AND deleted=1").get(original)!;
  expect((await readScoreHistory(db,1,current.body,Number(retirement.seq))).rows).toEqual([]);
  const received=f.sql.prepare("SELECT a.before_json FROM audit a JOIN operations o ON o.mutation_id=a.mutation_id WHERE o.id=?").get(fresh.id)!;
  expect(received.before_json).toBe(retirement.body);
  const stale=f.fresh({baseRevision:1,predecessorId:f.op.id});
  expect(await receive(env,other,stale)).toMatchObject({status:'rejected'});
  expect(await receive(env,other,f.fresh({baseRevision:3,predecessorId:stale.id}))).toMatchObject({status:'rejected'});
  expect(await f.current()).toEqual(current);
  expect((await readConflicts(db,1,current.body,current.version)).alternatives).toEqual([]);
  // Two independent edits on the new card still need conflict resolution.
  expect(await receive(env,other,f.fresh())).toMatchObject({status:'conflict',conflictingRevision:3});
  expect((await f.current())?.body.conflict).toBe(true);
 });
 it('accepts a sorted first import only on a fresh, exact predecessor',async()=>{
  const f=await setup();await f.move();
  expect(await receive(f.env,f.other,f.fresh({sortedImport:true,orderKnown:true}))).toMatchObject({status:'rejected'});
  expect(await receive(f.env,f.other,f.fresh({sortedImport:true}))).toMatchObject({status:'received',revision:3});
  expect((await f.current())?.body.sortedImport).toBe(true);
 });
 it('does not let an existing destination assignment dispute the transferred score with a stale first entry',async()=>{
  const f=await setup(),grant={...f.grant,id:'target',entryIds:[f.request.toEntryId]};
  await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
  await f.move();
  const stale={...f.op,id:crypto.randomUUID(),entryId:f.request.toEntryId,grantId:grant.id};
  expect(await receive(f.env,f.other,stale)).toMatchObject({status:'rejected'});
  const received=(await get<ScoreEnd>(f.db,1,'scores',f.destination))!;
  expect(received.version).toBe(1);
  expect(received.body.conflict).toBeFalsy();
  expect((await readScoreHistory(f.db,1,received.body)).rows.map(r=>r.symbols)).toEqual([['10']]);
  const archived=(await get<Grant>(f.db,1,'grants',f.grant.id))!;
  await f.seed([{collection:'grants',id:archived.id,before:archived,body:{...archived.body,revoked:true}}]);
  const view=await f.view();
  expect(view.scores.some(s=>s.id===f.destination)).toBe(true);
  expect(view.retiredScores).toBeUndefined();
  expect(view.evidence.some(file=>file.id==='old')).toBe(false);
 });
 it.each([false,true])('protects an occupied slot from another key at commit even during a simultaneous move (%s)',async race=>{
  const f=await setup();
  const attach=async()=>{
   await f.move();
   await f.seed([{collection:'grants',id:f.competitor.id,before:null,body:f.competitor}]);
  };
  if(race){
   await f.seed([{collection:'grants',id:f.competitor.id,before:null,body:f.competitor}]);
   f.before(async()=>{
    const active=(await get<Grant>(f.db,1,'grants',f.competitor.id))!;
    await f.seed([{collection:'grants',id:active.id,before:active,body:{...active.body,revoked:true}}]);
    await f.move();
   });
  }else await attach();
  expect(await f.enter()).toMatchObject({status:'rejected',reason:expect.stringContaining('check this end')});
  expect((await get<ScoreEnd>(f.db,1,'scores',f.destination))!.body.marks).toEqual(f.op.marks);
  expect(await get(f.db,1,'scores',scoreRecordKey({...f.op,keeperId:f.manager.id,entryId:f.request.toEntryId}))).toBeNull();
 });
});
