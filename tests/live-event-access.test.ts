import {describe,expect,it} from 'vitest';
import {Hono} from 'hono';
import type {EventAction} from '../src/domain/event-management';
import type {Evidence,Grant,ScoreEnd,User} from '../src/domain/types';
import type {LiveField} from '../src/domain/live-event';
import type {AppEnv} from '../src/server/index';
import {get,site} from '../src/server/db';
import {saveEventAuthority} from '../src/server/event-management';
import {readEventPreparation,saveEventPreparation} from '../src/server/event-preparation';
import {readEventReview,saveEventReview} from '../src/server/event-review';
import {liveEventRoutes} from '../src/server/live-event';
import {savePaperCheck} from '../src/server/paper-check';
import {eventReviewFixture} from './event-review-fixture';

type Fixture=Awaited<ReturnType<typeof eventReviewFixture>>;
const selected={roundId:'north',entryId:'entry'};
const history=(slot:'A'|'B')=>({...selected,scoreId:'score-'+slot});
function request(f:Fixture,user:User=f.manager){
 const app=new Hono<AppEnv>();
 app.use('*',async(c,next)=>{c.set('user',user);await next();});
 liveEventRoutes(app);
 return (query:Record<string,string>={},eventId=f.event.id)=>app.request(
  '/api/event-management/'+eventId+'/live?'+new URLSearchParams(query),{},f.env
 );
}
async function authorize(f:Fixture,actions:EventAction[]=['monitor'],revoked=false){
 const before=await get(f.db,1,'eventAuthorities',f.authority.id);
 await saveEventAuthority(f.env,f.owner,{
  commandId:crypto.randomUUID(),id:f.authority.id,expectedGeneration:1,expectedVersion:before!.version,
  definition:{eventId:f.event.id,userId:f.manager.id,actions,revoked,expiresAt:null},reason:'Review live event access.'
 });
}
async function changeScore(f:Fixture,slot:'A'|'B',patch:Partial<ScoreEnd>){
 const id='score-'+slot,before=await get<ScoreEnd>(f.db,1,'scores',id);
 await f.seed([{collection:'scores',id,before,body:{...before!.body,...patch,revision:before!.version+1}}]);
}
async function assignKeeper(f:Fixture,user:User,slot:'A'|'B'){
 const grant:Grant={id:'scoring',eventId:f.event.id,roundId:f.round.id,userId:user.id,keeperId:user.id,keeperName:user.name,
  entryIds:[f.entry.id],slot,actions:['score'],mode:'digital',expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false};
 await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
 await changeScore(f,slot,{keeperId:user.id,keeperName:user.name,actorId:user.id});
}

describe('live event access',()=>{
 it('allows a monitor to read the selected field and history without correction or assignment privileges',async()=>{
  const f=await eventReviewFixture();await authorize(f);
  const read=request(f),counts=f.counts(),response=await read(selected);
  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  const field=await response.json() as LiveField;
  expect(field.rows).toMatchObject([{id:'entry',state:'matched',total:10}]);
  expect(field.selected?.records).toMatchObject([
   {slot:'A',canInspect:true,canCorrect:false},{slot:'B',canInspect:true,canCorrect:false}
  ]);
  const details=await read(history('B'));expect(details.status).toBe(200);
  const page=await details.json();
  expect(page).toMatchObject({history:{rows:[{slot:'B',keeper:f.other.name,symbols:['10']}],next:null}});
  expect(JSON.stringify({field,page})).not.toMatch(/private-public-token|email|actorId|keeperId|lastOperationId|original-A|original-B|arrow-A|arrow-B/);
  const poll=await read({since:String(field.revision)});
  expect(await poll.json()).toEqual({siteId:field.siteId,eventId:'north',generation:1,revision:field.revision,unchanged:true});
  await expect(readEventReview(f.env,f.manager,'north',{...selected,kind:'correction'})).rejects.toMatchObject({status:403});
  await expect(readEventPreparation(f.env,f.manager,'north')).rejects.toMatchObject({status:403});
  const command={commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:1};
  await expect(saveEventReview(f.env,f.manager,'north',{...command,kind:'correction',input:{
   scoreId:'score-A',expectedVersion:1,marks:[{id:'arrow-A',symbol:'9'}],orderKnown:true,outOfOrder:false,laneVisitId:'visit',reason:'Test correction.'
  }})).rejects.toMatchObject({status:403});
  await expect(saveEventPreparation(f.env,f.manager,'north',{...command,kind:'task-save',input:{
   id:'task',expectedVersion:0,roundId:'north',userId:f.other.id,keeperId:f.other.id,entryIds:['entry'],slot:'A',mode:'digital',actions:['score'],
   expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false,reason:'Test assignment.'
  }})).rejects.toMatchObject({status:403});
  expect(f.counts()).toEqual(counts);
 });

 it('requires explicit active monitor access before even an unchanged poll and rechecks it after revocation',async()=>{
  const f=await eventReviewFixture(),read=request(f),other=request(f,f.other);
  await authorize(f,['correct','assign-tasks']);
  const poll=async()=>({since:String((await site(f.db)).revision)});
  expect((await read(selected)).status).toBe(403);
  expect((await read(await poll())).status).toBe(403);
  expect((await other(await poll())).status).toBe(403);
  await authorize(f);
  expect((await read(selected)).status).toBe(200);
  expect((await read(await poll(),'south')).status).toBe(403);
  await authorize(f,['monitor'],true);
  for(const query of [selected,history('B'),await poll()])expect((await read(query)).status).toBe(403);
 });

 it.each(['session','activation'] as const)('denies a record read if the %s ends during the query, even without a change in revision',async mode=>{
  const f=await eventReviewFixture();await authorize(f);
  const read=request(f),revision=(await site(f.db)).revision;
  // Let the first permission check finish successfully. Only a final recheck can stop the response.
  f.afterRead(query=>query.startsWith('SELECT site_id,generation,revision,CASE WHEN'),async()=>{
   if(mode==='session')f.sql.prepare('DELETE FROM "session" WHERE userId=?').run(f.manager.id);
   else f.sql.prepare('DELETE FROM event_authority_activations WHERE authority_id=?').run(f.authority.id);
  });
  expect((await read(history('B'))).status).toBe(403);
  expect((await site(f.db)).revision).toBe(revision);
  expect((await read({since:String(revision)})).status).toBe(403);
 });

 it.each(['monitor','monitor-and-correct','admin'] as const)('keeps the partner blind for an overlapping scorer and %s, including guessed history IDs',async role=>{
  const f=await eventReviewFixture(),user=role==='admin'?f.owner:f.manager;
  if(role!=='admin')await authorize(f,role==='monitor'?['monitor']:['monitor','correct']);
  await assignKeeper(f,user,'A');
  const ownAt='2026-11-22T10:00:00.000Z',partnerAt='2026-11-22T10:04:00.000Z';
  await changeScore(f,'A',{marks:[],receivedAt:ownAt});
  await changeScore(f,'B',{keeperName:'Private partner',marks:[{id:'secret-arrow',symbol:'7'}],receivedAt:partnerAt});
  const read=request(f,user),response=await read(selected);expect(response.status).toBe(200);
  const restricted=await response.json() as LiveField;
  expect(restricted.rows).toMatchObject([{total:null,complete:0,receivedAt:ownAt}]);
  expect(restricted.selected?.records).toMatchObject([{id:'score-A',slot:'A',canInspect:true,canCorrect:role!=='monitor'}]);
  expect(JSON.stringify(restricted)).not.toContain(partnerAt);
  expect(JSON.stringify(restricted)).not.toMatch(/score-B|Private partner|secret-arrow/);
  const hidden=await read(history('B')),unknown=await read({...selected,scoreId:'not-a-score'});
  expect(hidden.status).toBe(404);expect(unknown.status).toBe(404);expect(await hidden.text()).toBe(await unknown.text());
  expect((await read({...history('B'),before:'100000'})).status).toBe(404);
  expect((await read(history('A'))).status).toBe(200);
  await changeScore(f,'A',{marks:[{id:'arrow-A',symbol:'10'}]});
  const compared=await (await read(selected)).json() as LiveField;
  expect(compared.rows).toMatchObject([{state:'mismatch'}]);
  expect(compared.selected?.records).toMatchObject([{slot:'A'},{slot:'B',symbols:['7'],canInspect:false,canCorrect:false}]);
  expect((await read(history('B'))).status).toBe(404);
 });

 it.each(['digital','delegated paper'])('limits a pre-existing opposite transcription when the monitor is the %s keeper',async mode=>{
  const f=await eventReviewFixture(),read=request(f);
  const paper:Grant={id:'old-paper',eventId:f.event.id,roundId:f.round.id,userId:f.manager.id,keeperId:f.other.id,
   keeperName:f.other.name,slot:'B',entryIds:[f.entry.id],actions:['score','correct'],mode:'paper',expiresAt:'2099-01-01T00:00:00Z',revoked:false};
  const own:Grant={...paper,id:'original',keeperId:f.manager.id,keeperName:f.manager.name,slot:'A',
   mode:mode==='digital'?'digital':'paper',userId:mode==='digital'?f.manager.id:f.owner.id};
  await f.seed([paper,own].map(body=>({collection:'grants',id:body.id,before:null,body})));
  await changeScore(f,'B',{source:'paper',evidenceId:'private-page',evidencePage:1,marks:[{id:'private-arrow',symbol:'7'}]});
  await changeScore(f,'A',{source:own.mode,marks:[]});
  const correction=()=>readEventReview(f.env,f.manager,f.event.id,{kind:'correction',...selected});
  const hidden=await (await read(selected)).json() as LiveField;
  const allowed=mode==='digital'?['A']:[];
  expect(hidden.selected?.records.map(s=>s.slot)).toEqual(allowed);
  const view=await correction();
  expect(view.kind==='correction'&&view.records.map(s=>s.slot)).toEqual(allowed);
  expect(JSON.stringify([hidden,view])).not.toMatch(/score-B|private-page|private-arrow/);
  expect((await read(history('B'))).status).toBe(404);
  await changeScore(f,'A',{marks:f.score('A').marks});
  const current=await (await read(selected)).json() as LiveField;
  if(mode==='digital'){
   expect(current.selected?.records).toMatchObject([{slot:'A',canInspect:true,canCorrect:true},{slot:'B',canInspect:false,canCorrect:false}]);
   expect((await read(history('A'))).status).toBe(200);
  }else expect(current.selected?.records).toEqual([]);
  expect((await read(history('B'))).status).toBe(404);
  await expect(saveEventReview(f.env,f.manager,f.event.id,{commandId:crypto.randomUUID(),eventId:f.event.id,expectedGeneration:1,kind:'correction',
   input:{scoreId:'score-B',expectedVersion:2,marks:f.score('B').marks,orderKnown:true,outOfOrder:false,laneVisitId:'visit',reason:'Update score.'}
  })).rejects.toMatchObject({status:403});
 });

 it('hides an unfinished first record from the second keeper and excludes undelivered records',async()=>{
  const f=await eventReviewFixture();await authorize(f);await assignKeeper(f,f.manager,'B');
  await changeScore(f,'A',{marks:[],keeperName:'Unfinished partner'});
  const read=request(f);
  const partial=await (await read(selected)).json() as LiveField;
  expect(partial.selected?.records).toMatchObject([{slot:'B',symbols:['10']}]);
  expect(JSON.stringify(partial)).not.toContain('Unfinished partner');
  expect((await read(history('A'))).status).toBe(404);
  await changeScore(f,'A',{marks:[{id:'arrow-A',symbol:'9'}],receivedAt:''});
  const pending=await (await read(selected)).json() as LiveField;
  expect(pending.selected?.records).toMatchObject([{slot:'B'}]);
  expect((await read(history('A'))).status).toBe(404);
 });

 it('shows a received score without handing monitors or partner keepers the original paper upload',async()=>{
  const f=await eventReviewFixture();await authorize(f);
  const at='2026-11-22T09:15:00.000Z',evidence:Evidence={
   id:'original-page',eventId:f.event.id,...selected,slot:'B',kind:'scorecard',name:'private.png',mimeType:'image/png',bytes:42,hash:'f'.repeat(64),
   pageCount:1,pages:[{page:1,status:'bound',entryId:f.entry.id}],createdAt:at,expiresAt:null,hold:false,keep:true,jobStatus:'complete',actorId:f.other.id
  };
  await f.seed([{collection:'evidence',id:evidence.id,before:null,body:{...evidence,objectKey:'private-blob'}}]);
  await changeScore(f,'B',{source:'paper',evidenceId:evidence.id,evidencePage:1,paperCardOrder:{
   marks:f.score('B').marks,scoreId:'score-B',scoreRevision:2,actorId:f.other.id,at,evidenceId:evidence.id,evidencePage:1,evidenceVersion:1
  }});
  const owner=await (await request(f,f.owner)(selected)).json() as LiveField;
  expect(owner.selected?.records[1]).toMatchObject({evidence:{id:evidence.id,page:1},card:{symbols:['10'],at}});
  expect(owner.selected?.records[1]).toMatchObject({paperPending:true,compare:'awaiting'});
  await f.seed([{collection:'people',id:f.entry.archerId,before:null,body:{
   id:f.entry.archerId,name:f.entry.name,bowTypes:[f.entry.bow],fields:{},coachIds:[],guardianIds:[]
  }}]);
  const {check}=await savePaperCheck(f.env,f.owner,{id:crypto.randomUUID(),paperId:'score-B',paperRevision:2,otherId:'score-A',otherRevision:1,evidenceVersion:1});
  const checked=await (await request(f,f.owner)(history('B'))).json() as {history:{rows:unknown[]}};
  expect(checked.history.rows[0]).toMatchObject({kind:'paper-check',checker:f.owner.name,checkedAt:check.at});
  const limited=await (await request(f)(history('B'))).json() as {history:{rows:unknown[]}};
  expect(limited.history.rows[0]).toMatchObject({kind:'paper-check'});
  expect(JSON.stringify(limited)).not.toMatch(/checker|checkedAt|original-page|private-blob/);
  for(const scoring of [false,true]){
   if(scoring)await assignKeeper(f,f.manager,'A');
   const field=await (await request(f)(selected)).json() as LiveField;
   expect(field.selected?.records[1]?.compare).toBe(scoring?'awaiting':'agreed');
   expect(field.selected?.records[1]).toMatchObject({source:'paper',slot:'B',symbols:['10'],canInspect:!scoring});
   expect(field.selected?.records[1]).not.toHaveProperty('evidence');
   expect(field.selected?.records[1]).not.toHaveProperty('card');
   expect(JSON.stringify(field)).not.toMatch(/private-blob|private.png|original-page/);
  }
 });

 it('withdraws original and card-order links in live and correction views when an assigned source is split',async()=>{
  const f=await eventReviewFixture();await authorize(f,['monitor','correct']);await assignKeeper(f,f.manager,'B');
  const at='2026-11-22T09:15:00.000Z',source:Evidence={
   id:'shared-page',eventId:f.event.id,...selected,slot:'B',kind:'scorecard',name:'shared.png',mimeType:'image/png',bytes:42,hash:'a'.repeat(64),
   pageCount:1,pages:[{page:1,status:'bound',entryId:f.entry.id}],createdAt:at,expiresAt:null,hold:false,keep:true,jobStatus:'complete',actorId:f.owner.id
  };
  await f.seed([{collection:'evidence',id:source.id,before:null,body:{...source,objectKey:'shared-blob'}}]);
  await changeScore(f,'B',{source:'paper',evidenceId:source.id,evidencePage:1,paperCardOrder:{
   marks:f.score('B').marks,scoreId:'score-B',scoreRevision:3,actorId:f.owner.id,at,evidenceId:source.id,evidencePage:1,evidenceVersion:1
  }});
  const live=async()=>(await (await request(f)(selected)).json() as LiveField).selected?.records.find(row=>row.slot==='B');
  const correction=async()=>{
   const view=await readEventReview(f.env,f.manager,f.event.id,{kind:'correction',...selected});
   return view.kind==='correction'?view.records.find(row=>row.id==='score-B'):undefined;
  };
  expect(await live()).toMatchObject({evidence:{id:source.id,page:1},card:{symbols:['10']}});
  expect(await correction()).toMatchObject({evidenceId:source.id,evidencePage:1});
  await f.seed([{collection:'evidence',id:'copy',before:null,body:{...source,id:'copy',hash:'b'.repeat(64),objectKey:'copy-blob',
   extract:{originalId:source.id,originalHash:source.hash,originalVersion:1,page:1,rotation:0,sourceWidth:2,sourceHeight:1,x:0,y:0,width:1,height:1}}}]);
  const record=await live(),review=await correction();
  expect(record).toMatchObject({source:'paper',symbols:['10']});expect(record).not.toHaveProperty('evidence');expect(record).not.toHaveProperty('card');
  expect(review).toMatchObject({source:'paper',marks:f.score('B').marks});expect(review).not.toHaveProperty('evidenceId');expect(review).not.toHaveProperty('evidencePage');
  expect((await get<ScoreEnd>(f.db,1,'scores','score-B'))?.body).toMatchObject({evidenceId:source.id,evidencePage:1});
 });

 it('rejects unscoped record lookups and an unrelated round before reading score history',async()=>{
  const f=await eventReviewFixture();await authorize(f);const read=request(f);
  expect((await read({scoreId:'score-A'})).status).toBe(400);
  expect((await read({...selected,before:'1'})).status).toBe(400);
  expect((await read({...history('A'),roundId:'south'})).status).toBe(404);
 });
});
