import {describe,expect,it} from 'vitest';
import {eventReviewFixture} from './event-review-fixture';
import {startPublicationReview,readPublicationReview,advancePublicationReview,publishReviewedRound} from '../src/server/publication-reviews';
import {get,site,type Env,type Change} from '../src/server/db';
import {scoreRecordKey,type Entry,type Grant,type LaneVisit,type Round,type ScoreEnd} from '../src/domain/types';
import {standings} from '../src/domain/scoring';
import {summarizePublicationStanding,type PublicationV2} from '../src/domain/publications';
import type {PublicationReviewView} from '../src/domain/publication-review';

type Fixture=Awaited<ReturnType<typeof eventReviewFixture>>;
const encoder=new TextEncoder();
function instrument(f:Fixture){
 const reads:{query:string;values:unknown[];rows:number;bytes:number}[]=[],writes:{statements:number;maxBindings:number;maxValueBytes:number}[]=[];
 class Wrapped {
  constructor(readonly query:string,readonly values:unknown[]=[],readonly statement=f.db.prepare(query)){}
  bind(...values:unknown[]){return new Wrapped(this.query,values,this.statement.bind(...values));}
  async first(){const value=await this.statement.first();reads.push({query:this.query,values:this.values,rows:value?1:0,bytes:encoder.encode(JSON.stringify(value)).byteLength});return value;}
  async all(){const value=await this.statement.all();reads.push({query:this.query,values:this.values,rows:value.results.length,bytes:encoder.encode(JSON.stringify(value.results)).byteLength});return value;}
 }
 const db={prepare:(query:string)=>new Wrapped(query),batch:async(statements:Wrapped[])=>{writes.push({statements:statements.length,maxBindings:Math.max(...statements.map(statement=>statement.values.length)),maxValueBytes:Math.max(...statements.flatMap(statement=>statement.values.map(value=>encoder.encode(typeof value==='string'?value:JSON.stringify(value)).byteLength)))});return f.db.batch(statements.map(statement=>statement.statement));}} as unknown as D1Database;
 return {env:{...f.env,DB:db} as Env,reads,writes};
}
async function start(f:Fixture,env=f.env){return startPublicationReview(env,f.manager,'north',{reviewId:crypto.randomUUID(),expectedGeneration:1,roundId:'north',expectedVersion:(await get(f.db,1,'rounds','north'))!.version});}
async function finish(f:Fixture,current:PublicationReviewView,env=f.env){let steps=0;while(current.status==='building'||current.status==='checking-access'){if(++steps>250)throw Error('Publication review failed to advance');current=await advancePublicationReview(env,f.manager,'north',current.reviewId,{expectedGeneration:1,after:current.after});}return current;}
const publishCommand=(view:PublicationReviewView)=>({commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:1,kind:'publish-reviewed',input:{reviewId:view.reviewId,roundId:'north',expectedVersion:view.preview!.roundVersion,sourceRevision:view.preview!.sourceRevision,digest:view.preview!.digest,reason:'Reviewed complete independent records.'}});
async function prepared(f:Fixture){return finish(f,await start(f));}
async function change(f:Fixture,collection:string,id:string,edit:(body:any)=>any){const before=await get<any>(f.db,1,collection,id);await f.seed([{collection,id,before,body:edit(before!.body)}]);}
async function grant(f:Fixture,entryIds=['entry']){const body:Grant={id:'manager-keeper',eventId:'north',roundId:'north',userId:f.manager.id,keeperId:'new-independent-keeper',keeperName:'New independent keeper',entryIds,slot:'A',actions:['score'],expiresAt:new Date(Date.now()+3600000).toISOString(),revoked:false};await f.seed([{collection:'grants',id:body.id,before:null,body}]);}
async function expand(f:Fixture,count:number,ends=1){
 const preset={...f.preset,ends},entries:Entry[]=[],scores:ScoreEnd[]=[],visits:LaneVisit[]=[];
 const changes:Change[]=[{collection:'presets',id:'rules@1',before:await get(f.db,1,'presets','rules@1'),body:preset}];
 for(const [collection,id] of [['entries','entry'],['laneVisits','visit'],['scores','score-A'],['scores','score-B']])changes.push({collection,id,before:await get(f.db,1,collection,id),body:(await get(f.db,1,collection,id))!.body,deleted:true});
 for(let i=0;i<count;i++){
  const entry:Entry={...f.entry,id:'entry-'+String(i).padStart(3,'0'),archerNumber:String(i+1)},visit:LaneVisit={...f.visit,id:'visit-'+i,entryId:entry.id,setup:{...f.visit.setup!,archerNumber:entry.archerNumber}};
  entries.push(entry);visits.push(visit);changes.push({collection:'entries',id:entry.id,before:null,body:entry},{collection:'laneVisits',id:visit.id,before:null,body:visit});
  for(let end=1;end<=ends;end++)for(const slot of ['A','B'] as const){const body={...f.score(slot),entryId:entry.id,keeperId:`keeper-${i%25}-${slot}`,keeperName:`Synthetic keeper ${i%25}-${slot}`,end,laneVisitId:visit.id,marks:[{id:`mark-${i}-${end}-${slot}`,symbol:i%3?'9':'10'}],lastOperationId:`initial-${i}-${end}-${slot}`},score={...body,id:scoreRecordKey(body)};scores.push(score);changes.push({collection:'scores',id:score.id,before:null,body:score});}
 }
 for(let i=0;i<25;i++)for(const slot of ['A','B']){const id=`keeper-${i}-${slot}`;f.sql.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(id,id,id+'@example.test',1,0,0);f.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(id,JSON.stringify(['scorer']));}
 await f.seed(changes);return {preset,entries,scores,visits};
}
const activePublications=(f:Fixture)=>Number(f.sql.prepare("SELECT COUNT(*) n FROM aggregates WHERE collection='publications' AND deleted=0").get()!.n);

describe('resumable bounded publication server',()=>{
 it('publishes the 8,000-record round through bounded pages and one compact activation',async()=>{
  const f=await eventReviewFixture(),large=await expand(f,200,20),probe=instrument(f),state=await site(f.db);let view=await start(f,probe.env),steps=0;
  const startingRevision=(await site(f.db)).revision;expect(startingRevision).toBe(state.revision);
  while(view.status==='building'){const count=Number(f.sql.prepare('SELECT COUNT(*) n FROM publication_review_parts WHERE review_id=?').get(view.reviewId)!.n);view=await advancePublicationReview(probe.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:view.after});const next=Number(f.sql.prepare('SELECT COUNT(*) n FROM publication_review_parts WHERE review_id=?').get(view.reviewId)!.n);expect(next-count).toBeGreaterThan(0);expect(next-count).toBeLessThanOrEqual(5);expect((await site(f.db)).revision).toBe(startingRevision);expect(activePublications(f)).toBe(0);if(++steps>40)throw Error('Exceeded expected page bound');}
  expect(steps).toBe(40);expect(view.preview).toMatchObject({ready:true,accepted:200,unresolved:0});
  const command=publishCommand(view),receipt=await publishReviewedRound(probe.env,f.manager,'north',command),publication=(await get<PublicationV2>(f.db,1,'publications',(receipt.result as {snapshotId:string}).snapshotId))!.body;
  expect(publication.results).toEqual(standings(large.entries,large.scores,large.preset,'double','north',large.visits).map(row=>summarizePublicationStanding(row,large.preset,f.round)));
  expect(activePublications(f)).toBe(1);expect(f.sql.prepare("SELECT COUNT(*) n FROM aggregates WHERE collection='publicationParts'").get()).toEqual({n:200});expect(f.sql.prepare('SELECT COUNT(*) n FROM publication_review_parts').get()).toEqual({n:0});
  expect(f.sql.prepare('SELECT COUNT(*) n FROM members WHERE user_id LIKE ?').get('keeper-%')).toEqual({n:50});
  const scoreReads=probe.reads.filter(read=>read.values.includes('scores'));expect(scoreReads.length).toBe(200);expect(Math.max(...scoreReads.map(read=>read.rows))).toBe(40);expect(Math.max(...probe.reads.map(read=>read.bytes))).toBeLessThan(768*1024);expect(Math.max(...probe.writes.map(write=>write.maxBindings))).toBeLessThanOrEqual(100);expect(Math.max(...probe.writes.map(write=>write.maxValueBytes))).toBeLessThan(2_000_000);expect(probe.writes.at(-1)!.statements).toBeLessThan(30);
  const plan=f.sql.prepare("EXPLAIN QUERY PLAN SELECT id FROM aggregates WHERE generation=1 AND collection='entries' AND event_id='north' AND deleted=0 AND id>'entry-001' ORDER BY id LIMIT 6").all();expect(JSON.stringify(plan)).toMatch(/INDEX/);
 },30_000);
 it('does not invalidate long work when an unrelated club changes between pages',async()=>{
  const f=await eventReviewFixture();await expand(f,6);let view=await start(f);view=await advancePublicationReview(f.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:null});expect(view.status).toBe('building');expect(view.preview).toBeNull();await change(f,'events','south',body=>({...body,name:'South changed'}));view=await finish(f,view);expect(view.preview?.ready).toBe(true);await publishReviewedRound(f.env,f.manager,'north',publishCommand(view));expect(activePublications(f)).toBe(1);
 });
 it('advances every page while another club writes during each page transaction',async()=>{
  const f=await eventReviewFixture();await expand(f,16);let view=await start(f),pages=0;
  while(view.status==='building'){
   f.before(async()=>{await change(f,'events','south',body=>({...body,name:'South change '+pages}));});
   const previous=view.after;view=await advancePublicationReview(f.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:previous});expect(view.after).not.toBe(previous);if(++pages>4)throw Error('Unrelated club starved publication progress');
  }
  expect(pages).toBe(4);expect(view.preview).toMatchObject({ready:true,accepted:16});await publishReviewedRound(f.env,f.manager,'north',publishCommand(view));expect(activePublications(f)).toBe(1);
 });
 it('rejects in-place staged evidence edits and missing parts before activation',async()=>{
  const f=await eventReviewFixture(),view=await prepared(f);expect(()=>f.sql.prepare("UPDATE publication_review_parts SET body=json_set(body,'$.entry.name','Changed name')").run()).toThrow(/immutable/);
  f.sql.prepare('DELETE FROM publication_review_parts WHERE review_id=?').run(view.reviewId);await expect(publishReviewedRound(f.env,f.manager,'north',publishCommand(view))).rejects.toMatchObject({status:409});expect(activePublications(f)).toBe(0);
 });
 it('replays a lost start response and rejects reuse for a different round version',async()=>{
  const f=await eventReviewFixture(),request={reviewId:crypto.randomUUID(),expectedGeneration:1,roundId:'north',expectedVersion:1};f.lose();await expect(startPublicationReview(f.env,f.manager,'north',request)).rejects.toMatchObject({status:503});const resumed=await startPublicationReview(f.env,f.manager,'north',request);expect(resumed).toMatchObject({reviewId:request.reviewId,status:'building',after:null,preview:null});expect(f.sql.prepare('SELECT COUNT(*) n FROM publication_reviews').get()).toEqual({n:1});await expect(startPublicationReview(f.env,f.manager,'north',{...request,expectedVersion:2})).rejects.toMatchObject({status:409});
 });
 it.each(['events','rounds','presets','entries','scores','laneVisits'] as const)('invalidates review when %s changes',async collection=>{
  const f=await eventReviewFixture(),view=await start(f),ids={events:'north',rounds:'north',presets:'rules@1',entries:'entry',scores:'score-A',laneVisits:'visit'};
  await change(f,collection,ids[collection],body=>({...body,...(collection==='scores'?{revision:2}:collection==='laneVisits'?{reason:'Changed assignment'}:{name:'Changed input'})}));
  expect(await readPublicationReview(f.env,f.manager,'north',view.reviewId)).toMatchObject({status:'stale',preview:null});await expect(advancePublicationReview(f.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:null})).rejects.toMatchObject({status:409});expect(activePublications(f)).toBe(0);
 });
 it.each(['delete','move'] as const)('catches a physical %s from the original event scope',async mode=>{const f=await eventReviewFixture(),view=await start(f);if(mode==='delete')f.sql.prepare("DELETE FROM aggregates WHERE collection='scores' AND id='score-A'").run();else f.sql.prepare("UPDATE aggregates SET event_id='south',body=json_set(body,'$.eventId','south') WHERE collection='scores' AND id='score-A'").run();expect(await readPublicationReview(f.env,f.manager,'north',view.reviewId)).toMatchObject({status:'stale',preview:null});});
 it('resumes the same committed page after its response is lost without duplicate parts',async()=>{
  const f=await eventReviewFixture();await expand(f,6);const view=await start(f),request={expectedGeneration:1,after:null};f.lose();await expect(advancePublicationReview(f.env,f.manager,'north',view.reviewId,request)).rejects.toMatchObject({status:503});
  const count=f.sql.prepare('SELECT COUNT(*) n FROM publication_review_parts').get();expect(count).toEqual({n:5});const resumed=await advancePublicationReview(f.env,f.manager,'north',view.reviewId,request);expect(resumed.status).toBe('building');expect(resumed.after).toBe('entry-004');expect(f.sql.prepare('SELECT COUNT(*) n FROM publication_review_parts').get()).toEqual(count);expect((await finish(f,resumed)).preview?.ready).toBe(true);
 });
 it('rolls back a failed page and keeps its original resume cursor',async()=>{const f=await eventReviewFixture();await expand(f,6);const view=await start(f);f.fail(2);await expect(advancePublicationReview(f.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:null})).rejects.toMatchObject({status:503});expect(f.sql.prepare('SELECT COUNT(*) n FROM publication_review_parts').get()).toEqual({n:0});expect(await readPublicationReview(f.env,f.manager,'north',view.reviewId)).toMatchObject({status:'building',after:null,preview:null});expect((await finish(f,view)).preview?.ready).toBe(true);});
 it('returns the exact original receipt after a lost activation response',async()=>{const f=await eventReviewFixture(),view=await prepared(f),command=publishCommand(view);f.lose();const receipt=await publishReviewedRound(f.env,f.manager,'north',command),counts=f.counts();expect(await publishReviewedRound(f.env,f.manager,'north',command)).toEqual(receipt);expect(f.counts()).toEqual(counts);expect(activePublications(f)).toBe(1);});
 it('rolls back a failed final statement across manifest, parts, round, audit and receipt',async()=>{const f=await eventReviewFixture(),view=await prepared(f),command=publishCommand(view),counts=f.counts();f.fail(10);await expect(publishReviewedRound(f.env,f.manager,'north',command)).rejects.toMatchObject({status:503});expect(f.counts()).toEqual(counts);expect(activePublications(f)).toBe(0);expect((await get<Round>(f.db,1,'rounds','north'))!.body.publication).toBeUndefined();expect((await readPublicationReview(f.env,f.manager,'north',view.reviewId)).status).toBe('ready');await publishReviewedRound(f.env,f.manager,'north',command);expect(activePublications(f)).toBe(1);});
 it.each(['session','authority','activation'] as const)('rechecks current %s at activation',async mode=>{const f=await eventReviewFixture(),view=await prepared(f);f.before(async()=>{if(mode==='session')f.sql.prepare('UPDATE session SET expiresAt=? WHERE userId=?').run('2000-01-01T00:00:00.000Z',f.manager.id);else if(mode==='activation')f.sql.exec('DELETE FROM event_authority_activations');else f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.revoked',json('true')) WHERE collection='eventAuthorities'").run();});await expect(publishReviewedRound(f.env,f.manager,'north',publishCommand(view))).rejects.toMatchObject({status:403});expect(activePublications(f)).toBe(0);});
 it('withholds every readiness count when keeper blindness is found on the last page',async()=>{const f=await eventReviewFixture();await expand(f,6);await grant(f,['entry-005']);const view=await start(f),page=await advancePublicationReview(f.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:null});expect(page).toMatchObject({status:'building',preview:null});await expect(advancePublicationReview(f.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:page.after})).rejects.toMatchObject({status:403});expect((await readPublicationReview(f.env,f.manager,'north',view.reviewId)).preview).toBeNull();expect(activePublications(f)).toBe(0);});
 it('requires a complete new access pass before replaying a published receipt after new keeper assignment',async()=>{const f=await eventReviewFixture();await expand(f,6);const view=await prepared(f),command=publishCommand(view),receipt=await publishReviewedRound(f.env,f.manager,'north',command);await grant(f,['entry-005']);let read=await readPublicationReview(f.env,f.manager,'north',view.reviewId);expect(read).toMatchObject({status:'checking-access',preview:null});await expect(publishReviewedRound(f.env,f.manager,'north',command)).rejects.toMatchObject({status:503});read=await advancePublicationReview(f.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:read.after});expect(read).toMatchObject({status:'checking-access',preview:null});await expect(advancePublicationReview(f.env,f.manager,'north',view.reviewId,{expectedGeneration:1,after:read.after})).rejects.toMatchObject({status:403});expect(activePublications(f)).toBe(1);expect(receipt.commandId).toBe(command.commandId);});
 it('does not expose another actor review or accept cross-event and changed command content',async()=>{const f=await eventReviewFixture(),view=await prepared(f);await expect(readPublicationReview(f.env,f.owner,'north',view.reviewId)).rejects.toMatchObject({status:404});await expect(readPublicationReview(f.env,f.manager,'south',view.reviewId)).rejects.toMatchObject({status:403});const command=publishCommand(view);await publishReviewedRound(f.env,f.manager,'north',command);await expect(publishReviewedRound(f.env,f.manager,'north',{...command,input:{...command.input,reason:'Changed reason'}})).rejects.toMatchObject({status:409});expect(activePublications(f)).toBe(1);});
});
