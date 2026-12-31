import {describe,expect,it} from 'vitest';
import {publicEntryWithheld,publicStandings} from '../src/domain/public-results';
import {audienceSettings} from '../src/domain/audiences';
import {summarizePublicationStanding,type PublicationV2} from '../src/domain/publications';
import {standings} from '../src/domain/scoring';
import type {Grant,ScoreEnd} from '../src/domain/types';
import {readAudienceResponse} from '../src/server/audiences';
import {get,site} from '../src/server/db';
import {eventReviewFixture} from './event-review-fixture';

async function liveAudience(){
 const f=await eventReviewFixture();
 const event={...f.event,status:'active' as const,participantLive:true,spectatorLive:true,venueLive:true,publicToken:crypto.randomUUID(),venueToken:crypto.randomUUID()};
 await f.seed([{collection:'events',id:event.id,before:await get(f.db,1,'events',event.id),body:event}]);
 const feeds=[{selector:{eventId:event.id},user:f.owner},{selector:{token:event.publicToken},user:null},{selector:{token:event.venueToken},user:null}];
 return {...f,event,feeds};
}

describe('Independent records across audience refreshes',()=>{
 it.each(['A','B'] as const)('withdraws every derived value while record %s has an unresolved edit',async slot=>{
  const f=await liveAudience();
  const warm=[];
  for(const {selector,user} of f.feeds)warm.push(await readAudienceResponse(f.env,selector,user));
  for(const current of warm)expect(JSON.parse(current.body!).rows[0]).toMatchObject({total:10,completeEnds:1});
  // This is the server's held head. A competing edit keeps the previous revision and receipt.
  const original=(await get<ScoreEnd>(f.db,1,'scores','score-'+slot))!;
  const conflict={...original.body,conflict:true};
  await f.seed([{collection:'scores',id:original.id,before:original,body:conflict}]);
  for(const [index,{selector,user}] of f.feeds.entries()){
   const update=await readAudienceResponse(f.env,selector,user,warm[index].etag);
   expect(update.status).toBe(200);
   const view=JSON.parse(update.body!);
   expect(view.rows[0]).toMatchObject({total:null,rank:null,tied:false,gap:null,completeEnds:0,lastRecordedEnd:null,lastEndStatus:null,status:'awaiting'});
   expect(view.rows[0]).not.toHaveProperty('provisional');
   expect(view.lastReceivedAt).toBeNull();
   expect((await readAudienceResponse(f.env,selector,user,update.etag)).status).toBe(304);
  }
  const held=await get(f.db,1,'scores',original.id);
  await f.seed([{collection:'scores',id:original.id,before:held,body:{...original.body,revision:2,lastOperationId:'resolved',receivedAt:new Date().toISOString()}}]);
  for(const {selector,user} of f.feeds){
   const confirmed=await readAudienceResponse(f.env,selector,user);
   expect(JSON.parse(confirmed.body!).rows[0]).toMatchObject({total:10,status:'valid',completeEnds:1});
  }
 });

 it('does not reuse an older published visibility flag for an invalid withdrawn record',async()=>{
  const f=await liveAudience(),{entry,visit,score,preset,round,event}=f;
  const withdrawn={...entry,id:'withdrawn',archerId:'other-archer',archerNumber:'2',status:'withdrawn' as const};
  const secondVisit={...visit,id:'other-visit',entryId:withdrawn.id,setup:{...visit.setup!,archerNumber:'2'}};
  const records=[score('A'),score('B')];
  const other=records.map(head=>({...head,id:'other-'+head.id,entryId:withdrawn.id,laneVisitId:secondVisit.id,conflict:head.slot==='B'}));
  const rows=standings([entry,withdrawn],[...records,...other],preset,'double',round.id,[visit,secondVisit]);
  const results=rows.map(row=>summarizePublicationStanding(row,preset,round));
  // Evaluator 1 still computes the archived fields exactly, including its old flag.
  const prior=results.find(row=>row.entryId===withdrawn.id)!;
  expect(prior.status).toBe('invalid');
  expect(prior.visibility).toMatchObject({withheld:false,knownMarks:true,lastRecordedEnd:1,lastEndStatus:'invalid'});
  const publication:PublicationV2={schemaVersion:2,evaluatorVersion:1,id:'snapshot',eventId:event.id,roundId:round.id,at:new Date().toISOString(),actorId:f.owner.id,sourceRevision:(await site(f.db)).revision,
   round,preset,policyDeclarations:round.policyDeclarations,results,parts:results.map(({entryId})=>({id:'part-'+entryId,entryId,hash:'a'.repeat(64)}))};
  const audience={...audienceSettings(event),spectatorPublished:true,venuePublished:true,participantPublished:true};
  await f.seed([
   {collection:'publications',id:publication.id,before:null,body:publication},
   {collection:'events',id:event.id,before:await get(f.db,1,'events',event.id),body:{...event,audience}},
   {collection:'rounds',id:round.id,before:await get(f.db,1,'rounds',round.id),body:{...round,publication:{at:publication.at,actorId:f.owner.id,revision:publication.sourceRevision,snapshotId:publication.id}}},
  ]);
  for(const {selector,user} of f.feeds){
   const published=await readAudienceResponse(f.env,selector,user);
   expect(JSON.parse(published.body!)).toMatchObject({mode:'published',rows:[{total:10,rank:1},{total:null,status:'awaiting',lastRecordedEnd:null,lastEndStatus:null,completeEnds:0}]});
  }
 });

 it.each(['keeper','scribe'])('checks the paper %s even on warm links and conditional requests',async role=>{
  const f=await liveAudience();
  const [keeper,scribe]=role==='keeper'?[f.owner,f.manager]:[f.manager,f.owner];
  const participant=await readAudienceResponse(f.env,{eventId:f.event.id},f.owner);
  const grant:Grant={id:'paper',userId:scribe.id,keeperId:keeper.id,keeperName:keeper.name,eventId:f.event.id,roundId:f.round.id,slot:'A',entryIds:[f.entry.id],mode:'paper',actions:['score'],expiresAt:'2099-01-01T00:00:00Z',revoked:false};
  const a=(await get<ScoreEnd>(f.db,1,'scores','score-A'))!;
  const paper:ScoreEnd={...a.body,keeperId:keeper.id,keeperName:keeper.name,actorId:scribe.id,source:'paper',evidenceId:'original',evidencePage:1,writtenTotal:10};
  await f.seed([{collection:'grants',id:grant.id,before:null,body:grant},{collection:'scores',id:a.id,before:a,body:paper}]);
  for(const {selector,user} of f.feeds){
   const current=user?participant:await readAudienceResponse(f.env,selector);
   if(!user)expect(JSON.parse(current.body!).rows[0]).toMatchObject({total:10,provisional:true});
   await expect(readAudienceResponse(f.env,selector,f.owner,current.etag)).rejects.toMatchObject({status:403});
  }
  await f.seed([{collection:'grants',id:grant.id,before:await get(f.db,1,'grants',grant.id),body:{...grant,revoked:true}}]);
  for(const {selector} of f.feeds)expect((await readAudienceResponse(f.env,selector,f.owner)).status).toBe(200);
 });

 it('distinguishes retries and superseded history from invalid or ambiguous current pairs',async()=>{
  const {score,entry,preset}=await eventReviewFixture(),a=score('A'),b=score('B');
  const invalid:ScoreEnd[][]=[
   [a,{...b,receivedAt:'invalid'}],[a,{...b,revision:0}],[a,{...b,id:a.id}],
   [a,{...b,writtenTotal:8}],[a,{...b,source:'paper'}],
   [a,b,{...b,conflict:true}],[a,b,{...b,lastOperationId:'competing'}],
   [a,b,{...a,id:'extra',keeperId:'third'}],
  ];
  for(const policy of ['double','single'] as const){
   for(const records of invalid)expect(publicEntryWithheld(entry,records,preset,policy)).toBe(true);
   const clean=[a,{...b,conflict:true},{...b,revision:2,lastOperationId:'resolved'},{...a}];
   expect(publicStandings([entry],clean,preset,policy)[0].total).toBe(10);
  }
 });
});
