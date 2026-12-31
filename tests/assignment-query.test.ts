import type {SQLInputValue} from 'node:sqlite';
import {describe,expect,it} from 'vitest';
import {scoreRecordKey,type Grant,type LaneVisit,type ScoreEnd,type ScoreOperation} from '../src/domain/types';
import {get,site} from '../src/server/db';
import {receive} from '../src/server/operations';
import {eventReviewFixture} from './event-review-fixture';

async function assigned(roundId?:string){
 const f=await eventReviewFixture(),state=await site(f.db),entry={...f.entry,id:'target',archerId:'target-person'};
 const visit={...f.visit,id:'assigned',entryId:entry.id,roundId};
 const grant:Grant={id:'task',userId:f.manager.id,keeperId:f.manager.id,keeperName:f.manager.name,
  eventId:entry.eventId,roundId,policyDeclarationId:'initial',slot:'A',mode:'digital',entryIds:[entry.id],
  expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false};
 if(roundId)await f.seed([{collection:'rounds',id:roundId,before:null,body:{...f.round,id:roundId,ordinal:2}}]);
 await f.seed([{collection:'entries',id:entry.id,before:null,body:entry},
  {collection:'grants',id:grant.id,before:null,body:grant},{collection:'laneVisits',id:visit.id,before:null,body:visit}]);
 const op:ScoreOperation={id:crypto.randomUUID(),siteId:state.site_id,generation:state.generation,deviceId:'device',
  grantId:grant.id,eventId:entry.eventId,roundId,entryId:entry.id,keeperId:grant.keeperId,slot:'A',source:'digital',
  kind:'marks',end:1,baseRevision:0,predecessorId:null,marks:[{id:'arrow',symbol:'9'}],clientAt:new Date().toISOString(),
  orderKnown:false,outOfOrder:false,laneVisitId:visit.id,policyDeclarationId:grant.policyDeclarationId};
 function insert(row:LaneVisit){
  f.sql.prepare("INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,body) VALUES(1,'laneVisits',?,1,?,?,?)")
   .run(row.id,entry.eventId,row.entryId,JSON.stringify(row));
 }
 return {...f,visit,op,insert};
}

describe('assignment lookup and commit guard',()=>{
 it.each([undefined,'second'])('seeks the round and entry for both checks (round %s)',async roundId=>{
  const f=await assigned(roundId);
  for(let i=0;i<198;i++)f.insert({...f.visit,id:'visit-'+i,entryId:'other-'+i});
  expect(await receive(f.env,f.manager,f.op)).toMatchObject({status:'received',revision:1});

  // Inspect the actual edit SQL, where no new-score slot check can mask a scan in the visit guard.
  const plans:string[][]=[],prepare=f.db.prepare.bind(f.db);
  f.db.prepare=query=>{
   const statement=prepare(query);
   if(query.includes("collection='laneVisits'")){
    const bind=statement.bind.bind(statement);
    statement.bind=(...values:unknown[])=>{
     const rows=f.sql.prepare('EXPLAIN QUERY PLAN '+query).all(...values as SQLInputValue[]);
     plans.push(rows.map(row=>String(row.detail)));
     return bind(...values);
    };
   }
   return statement;
  };
  const edit={...f.op,id:crypto.randomUUID(),predecessorId:f.op.id,baseRevision:1,marks:[{id:'arrow',symbol:'10'}]};
  expect(await receive(f.env,f.manager,edit)).toMatchObject({status:'received',revision:2});
  expect(plans).toHaveLength(2);
  for(const plan of plans)expect(plan).toContainEqual(expect.stringMatching(/aggregate_publication_entry_inputs.*<expr>=\? AND entry_id=\?/));
  const before=f.counts();
  expect(await receive(f.env,f.manager,edit)).toMatchObject({status:'duplicate',revision:2});
  expect(f.counts()).toEqual(before);
 });

 it('blocks an appended visit, then retains ambiguous work for review on retry',async()=>{
  const f=await assigned();
  f.before(async()=>f.insert({...f.visit,id:'competing',roundId:f.op.eventId}));
  expect(await receive(f.env,f.manager,f.op)).toMatchObject({status:'blocked',retry:'concurrent-change'});
  expect(await get(f.db,1,'scores',scoreRecordKey(f.op))).toBeNull();
  expect(await receive(f.env,f.manager,f.op)).toMatchObject({status:'received',revision:1});
  const score=await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(f.op));
  expect(score?.body).toMatchObject({actorId:f.manager.id,keeperId:f.manager.id,laneVisitId:f.visit.id,contextReview:{expectedVisitId:null}});
 });

 it('uses the event in the original body for visits without a round, even if the column disagrees',async()=>{
  const f=await assigned();
  f.insert({...f.visit,id:'damaged',eventId:'south'});
  const wrong={...f.op,id:crypto.randomUUID(),laneVisitId:'damaged'};
  expect(await receive(f.env,f.manager,wrong)).toMatchObject({status:'rejected',reason:'Lane history does not match the round and entry.'});
  f.before(async()=>f.insert({...f.visit,id:'another',eventId:'south'}));
  expect(await receive(f.env,f.manager,f.op)).toMatchObject({status:'received'});
 });

 it('guards the implicit event key as well as the explicit round when an old body maps to that round',async()=>{
  const f=await assigned('second');
  f.before(async()=>f.insert({...f.visit,id:'damaged',eventId:'second',roundId:undefined}));
  expect(await receive(f.env,f.manager,f.op)).toMatchObject({status:'blocked',retry:'concurrent-change'});
  expect(await receive(f.env,f.manager,f.op)).toMatchObject({status:'received'});
 });
});
