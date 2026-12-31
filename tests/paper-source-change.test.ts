import {describe,expect,it} from 'vitest';
import {scoreRecordKey,type Event,type Evidence,type Grant,type Round,type ScoreEnd} from '../src/domain/types';
import {currentTranscriptionPage} from '../src/domain/paper-order';
import {entryResult} from '../src/domain/scoring';
import {distinctPaperPages,paperChangeLink,paperReopening,type PaperSourceChange} from '../src/domain/paper-source-change';
import type {PaperCard,PaperCapture} from '../src/domain/paper-card';
import {get,hash,site,type Env} from '../src/server/db';
import {savePaperCheck} from '../src/server/paper-check';
import {previousPaperSource,savePaperSourceChange} from '../src/server/paper-source-change';
import {readScoreHistory} from '../src/server/score-history';
import {eventReviewFixture} from './event-review-fixture';

async function setup(){
 const f=await eventReviewFixture(),{db,owner,manager,other}=f;
 const files=new Map<string,Uint8Array>();
 const env:Env={...f.env,EVIDENCE:{get:async(key:string)=>{
  const body=files.get(key);return body?{arrayBuffer:async()=>body.slice().buffer}:null;
 }} as unknown as R2Bucket};
 const now=new Date().toISOString();
 async function original(id:string,page:number):Promise<Evidence&{objectKey:string}>{
  const objectKey='private/'+id,bytes=new TextEncoder().encode('scan '+id);
  files.set(objectKey,bytes);
  return {id,objectKey,name:'Original.pdf',eventId:f.event.id,roundId:f.round.id,entryId:f.entry.id,slot:'B',
   kind:'scorecard',mimeType:'application/pdf',bytes:bytes.byteLength,hash:await hash(bytes.buffer),
   pageCount:page,pages:Array.from({length:page},(_,i)=>({page:i+1,status:'bound',entryId:f.entry.id})),
   createdAt:now,expiresAt:null,hold:false,keep:true,jobStatus:'complete',actorId:other.id};
 }
 const from=await original('original',1),to=await original('rescan',2);
 const digital=f.score('A');digital.id=scoreRecordKey(digital);
 const paper:ScoreEnd={...f.score('B'),source:'paper',evidenceId:from.id,evidencePage:1,writtenTotal:10};
 paper.id=scoreRecordKey(paper);
 await f.seed([
  {collection:'people',id:f.entry.archerId,before:null,body:{id:f.entry.archerId,name:f.entry.name,bowTypes:['Recurve'],coachIds:[],guardianIds:[],fields:{}}},
  ...[from,to].map(body=>({collection:'evidence',id:body.id,before:null,body})),
  ...await Promise.all(['score-A','score-B'].map(async id=>({collection:'scores',id,before:await get(db,1,'scores',id),body:f.score(id==='score-A'?'A':'B'),deleted:true}))),
  ...[digital,paper].map(body=>({collection:'scores',id:body.id,before:null,body})),
 ]);
 const check=(paperRevision:number)=>savePaperCheck(env,owner,{id:crypto.randomUUID(),paperId:paper.id,paperRevision,
  otherId:digital.id,otherRevision:1,evidenceVersion:1});
 await check(1);
 const request:PaperSourceChange={id:crypto.randomUUID(),generation:1,siteId:(await site(db)).site_id,actorId:owner.id,
  from:{evidenceId:from.id,page:1,version:1},to:{evidenceId:to.id,page:2,version:1},
  scores:[{id:paper.id,revision:2}],reason:'The bottom row was cut off.'};
 const read=()=>get<ScoreEnd>(db,1,'scores',paper.id).then(value=>value!.body);
 const change=(patch:Partial<PaperSourceChange>={},user=owner)=>savePaperSourceChange(env,user,{...request,actorId:user.id,...patch});
 async function grant(actions:Grant['actions'],slot:'A'|'B'='B'){
  const identity=slot==='A'?manager:other;
  const item:Grant={id:crypto.randomUUID(),eventId:paper.eventId,roundId:paper.roundId,entryIds:[paper.entryId],slot,
   userId:manager.id,keeperId:identity.id,keeperName:identity.name,mode:slot==='B'?'paper':'digital',actions,
   revoked:false,expiresAt:new Date(Date.now()+3600_000).toISOString()};
  await f.seed([{collection:'grants',id:item.id,before:null,body:item}]);
  return item;
 }
 return {...f,files,env,paper,digital,from,to,check,request,read,change,grant,checked:await read()};
}

describe('changing the scan for received paper scores',()=>{
 it('stops a queued edit after the reviewed card, copy or selected version changes',async()=>{
  const {paper,from}=await setup();
  const viewed={...from,_version:2};
  expect(currentTranscriptionPage(paper,viewed,{...viewed})).toBe(true);
  for(const current of [
   undefined,{...viewed,sharingPaused:true as const},{...viewed,_version:3},{...viewed,id:'reissued'},{...viewed,slot:null},
   {...viewed,entryId:'other'},{...viewed,hash:'unrelated'},
   {...viewed,withdrawal:{reason:'wrong-archer' as const,actorId:'admin',originalVersion:1,at:viewed.createdAt}}
  ])expect(currentTranscriptionPage(paper,viewed,current)).toBe(false);
 });
 it('reopens a checked score without retyping marks or changing the original scorer, visit or digital score',async()=>{
  const f=await setup();
  expect(f.checked.paperCheck).toBeTruthy();
  const receipt=await f.change();
  expect(receipt).toEqual({id:f.request.id,changed:[{id:f.paper.id,revision:3}]});
  const updated=await f.read();
  expect(updated).toEqual({...f.paper,revision:3,evidenceId:f.to.id,evidencePage:2});
  expect((await get(f.db,1,'scores',f.digital.id))!.body).toEqual(f.digital);
  const result=(record:ScoreEnd)=>entryResult(f.entry,[record,f.digital],f.preset,'double',f.round.id);
  expect(result(f.checked).status).toBe('valid');
  expect(result(updated)).toMatchObject({status:'awaiting',total:10});
  await f.check(3);
  expect(result(await f.read()).status).toBe('valid');
  const history=await readScoreHistory(f.db,1,await f.read(),undefined,true,(file,page)=>file===f.from.id&&page===1);
  await expect(previousPaperSource(f.env,f.owner,f.paper.id,3)).resolves.toEqual({id:f.from.id,page:1});
  for(const revision of [1,2,4,5])
   await expect(previousPaperSource(f.env,f.owner,f.paper.id,revision)).rejects.toMatchObject({status:404});
  await expect(previousPaperSource(f.env,f.manager,f.paper.id,3)).rejects.toMatchObject({status:404});
  await expect(previousPaperSource(f.env,f.owner,f.digital.id,3)).rejects.toMatchObject({status:404});
  for(const permission of [undefined,()=>false]){
   const limited=(await readScoreHistory(f.db,1,await f.read(),undefined,true,permission)).rows[1];
   expect(limited).toMatchObject({actor:null,reason:null});
   expect(limited).not.toHaveProperty('previousPage');
  }
  expect(history.rows.map(row=>row.kind)).toEqual(['paper-check','paper-source-change','paper-check','score-received']);
  expect(history.rows[1]).toMatchObject({actor:f.owner.name,keeper:f.other.name,reason:f.request.reason,previousPage:1,evidencePage:2,symbols:['10']});
  const hidden=(await readScoreHistory(f.db,1,await f.read())).rows[1];
  expect(hidden).toMatchObject({actor:null,reason:null});
  expect(hidden).not.toHaveProperty('previousPage');
  expect(JSON.stringify(history)).not.toMatch(/private\/|objectKey|original\.pdf|actorId/i);
 });
 it('revokes the published result atomically and preserves the prior snapshot',async()=>{
  const f=await setup(),at=new Date().toISOString();
  const publication={at,actorId:f.owner.id,revision:1,snapshotId:'result'};
  await f.seed([
   {collection:'rounds',id:f.round.id,before:await get(f.db,1,'rounds',f.round.id),body:{...f.round,status:'closed',publication}},
   {collection:'events',id:f.event.id,before:await get(f.db,1,'events',f.event.id),body:{...f.event,status:'published',publication}},
  ]);
  const before=f.counts();
  await expect(f.change()).rejects.toMatchObject({status:409});
  const reopen=paperReopening((await get<Event>(f.db,1,'events',f.event.id))!.body,(await get<Round>(f.db,1,'rounds',f.round.id))!.body);
  await expect(f.change({reopen:reopen+'!'})).rejects.toMatchObject({status:409});
  f.fail(4);await expect(f.change({reopen})).rejects.toThrow('synthetic SQL failure');
  expect(f.counts()).toEqual(before);expect(await f.read()).toEqual(f.checked);
  await f.change({reopen});
  expect((await get<Round>(f.db,1,'rounds',f.round.id))!.body).toEqual({...f.round,status:'open'});
  expect((await get<Event>(f.db,1,'events',f.event.id))!.body).toEqual({...f.event,status:'review'});
  expect(f.sql.prepare("SELECT count(*) AS n FROM journal WHERE collection='rounds' AND json_extract(body,'$.publication.snapshotId')='result'").get()).toMatchObject({n:1});
 });
 it('acknowledges an exact retry after a lost response once, only while the same reviewer still has access',async()=>{
  const f=await setup();await f.grant(['correct']);
  f.lose();await expect(f.change({},f.manager)).rejects.toThrow('lost committed response');
  const counts=f.counts();
  expect(await f.change({},f.manager)).toEqual({id:f.request.id,changed:[{id:f.paper.id,revision:3}]});
  await expect(f.change({reason:'Changed reason'},f.manager)).rejects.toMatchObject({status:409});
  await expect(f.change({},f.owner)).rejects.toMatchObject({status:409});
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.manager.id);
  await expect(f.change({},f.manager)).rejects.toThrow();
  expect(f.counts()).toEqual(counts);
 });
 it('refuses event rights alone, scoring alone and a correction grant paired with independent scoring of the opposite record',async()=>{
  const f=await setup();
  await expect(f.change({},f.manager)).rejects.toMatchObject({status:403});
  await f.grant(['score'],'A');
  await expect(f.change({},f.manager)).rejects.toMatchObject({status:403});
  await f.grant(['correct']);
  await expect(f.change({},f.manager)).rejects.toMatchObject({status:403});
  expect(await f.read()).toEqual(f.checked);
 });
 it('rejects stale pages and scores, wrong site, forged reviewer, digital scores and changes without a reason',async()=>{
  const f=await setup(),before=f.counts(),{from,to,scores}=f.request;
  for(const patch of [{actorId:'another'},{siteId:'elsewhere'},{generation:2},{to:{...to,page:3}},
   {from:{...from,version:2}},{to:{...to,version:2}},{to:from},{scores:[]},{scores:[...scores,...scores]},
   {scores:[{id:f.paper.id,revision:1}]},{scores:[{id:f.digital.id,revision:1}]},{reason:'  '},{reason:'x'.repeat(501)}]){
   await expect(f.change(patch)).rejects.toThrow();
  }
  expect(f.counts()).toEqual(before);expect(await f.read()).toEqual(f.checked);
 });
 it.each(['from','to'] as const)('requires the actual %s file with the original contents',async side=>{
  const f=await setup(),file=f[side],before=f.counts();
  f.files.get(file.objectKey)![0]^=1;
  await expect(f.change()).rejects.toMatchObject({status:503});
  f.files.delete(file.objectKey);
  await expect(f.change()).rejects.toMatchObject({status:503});
  expect(f.counts()).toEqual(before);
 });
 it.each(['membership','session','score','page'])('fences a concurrent change to the %s',async what=>{
  const f=await setup();
  f.before(async()=>{
   if(what==='membership')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.owner.id);
   if(what==='session')f.sql.prepare('UPDATE "session" SET expiresAt=0 WHERE userId=?').run(f.owner.id);
   if(what==='page')await f.seed([{collection:'evidence',id:f.to.id,before:await get(f.db,1,'evidence',f.to.id),body:{...f.to,hold:true}}]);
   if(what==='score')await f.seed([{collection:'scores',id:f.paper.id,before:await get(f.db,1,'scores',f.paper.id),body:{...f.checked,revision:3,conflict:true}}]);
  });
  await expect(f.change()).rejects.toMatchObject({status:409});
  expect((await f.read()).evidenceId).toBe(f.from.id);
  expect(f.sql.prepare("SELECT count(*) AS n FROM audit WHERE kind='paper-source-change'").get()).toMatchObject({n:0});
 });
});

function part(file:Evidence,page:number){
 return {originalId:file.id,originalVersion:1,originalHash:file.hash,page,rotation:0 as const,
  x:0,y:0,width:100,height:120,sourceWidth:100,sourceHeight:120};
}

describe('matching scans to a paper card',()=>{
 it('recognizes repeated pages, original images and cropped copies while allowing a different page in the same PDF',async()=>{
  const {from,to}=await setup();
  const crop={...to,id:'crop',hash:'a'.repeat(64),extract:part(from,1)};
  expect(distinctPaperPages(from,1,{...from,id:'alias'},1)).toBe(false);
  expect(distinctPaperPages(from,1,crop,1)).toBe(false);
  expect(distinctPaperPages(crop,1,{...crop,id:'export',extract:undefined},1)).toBe(false);
  expect(distinctPaperPages(to,1,to,2)).toBe(true);
  expect(distinctPaperPages(crop,1,to,1)).toBe(true);
 });
 it('requires the readable current capture for the right archer, original scorer and record',async()=>{
  const {from,to,paper,owner}=await setup();
  const base={eventId:paper.eventId,roundId:paper.roundId!,actorId:owner.id,createdAt:from.createdAt};
  const old:PaperCapture={...base,id:'first',cardId:'card',parts:[part(from,1)]};
  const next:PaperCapture={...base,id:'second',cardId:'card',parts:[part(to,2)],replacesCaptureId:old.id};
  const card:PaperCard={...base,id:'card',entryId:paper.entryId,slot:paper.slot,keeperId:paper.keeperId,
   revision:2,status:'readable',captureId:next.id,updatedBy:owner.id,updatedAt:to.createdAt};
  const link=(patch:Partial<PaperCard>,captures=[old,next])=>paperChangeLink(paper,from,to,2,[{...card,...patch}],captures);
  const expected={cardId:card.id,revision:card.revision,captureId:next.id};
  expect(link({})).toEqual(expected);
  expect(link({},[next])).toEqual(expected);
  expect(link({entryId:'other'})).toBeUndefined();
  for(const patch of [{slot:'A' as const},{keeperId:paper.keeperId+'-different'},{captureId:old.id},{status:'duplicate' as const},
    {status:'unreadable' as const},{status:'excluded' as const},{status:'pending' as const}])
   expect(()=>link(patch)).toThrow();
  expect(()=>link({},[old])).toThrow();
  expect(()=>link({},[{...old,parts:[part({...from,id:'alias'},1)]}])).toThrow();
  expect(()=>paperChangeLink(paper,from,to,2,[card,{...card,id:'conflict',captureId:'alt'}],
   [old,next,{...next,id:'alt',cardId:'conflict'}])).toThrow();
  const copy={...card,id:'duplicate',captureId:'copy',status:'duplicate' as const,duplicateOf:{cardId:card.id,revision:2}};
  const duplicateCapture={...next,id:copy.captureId,cardId:copy.id};
  expect(paperChangeLink(paper,from,to,2,[card,copy],[old,next,duplicateCapture])).toEqual(expected);
  expect(()=>paperChangeLink(paper,from,to,2,[card,{...copy,duplicateOf:{cardId:'elsewhere',revision:1}}],
   [old,next,duplicateCapture])).toThrow(/duplicate/);
 });
 it.each(['session','membership','page'])('withholds the previous scan when the %s becomes unavailable',async what=>{
  const f=await setup();await f.change();
  const preview=()=>previousPaperSource(f.env,f.owner,f.paper.id,3);
  await expect(preview()).resolves.toEqual({id:f.from.id,page:1});
  if(what==='session')f.sql.prepare('UPDATE "session" SET expiresAt=0 WHERE userId=?').run(f.owner.id);
  if(what==='membership')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.owner.id);
  if(what==='page')await f.seed([{collection:'evidence',id:f.from.id,before:await get(f.db,1,'evidence',f.from.id),
    body:{...f.from,pages:[{page:1,status:'excluded'}]}}]);
  await expect(preview()).rejects.toMatchObject({status:404});
 });
});
