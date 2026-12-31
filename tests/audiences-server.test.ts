import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {Entry,Event,Person,Preset,Round,ScoreEnd,LaneVisit,User,Grant} from '../src/domain/types';
import {audienceSettings} from '../src/domain/audiences';
import {standings} from '../src/domain/scoring';
import {PUBLICATION_MANIFEST_MAX_BYTES,summarizePublicationStanding,type PublicationV2} from '../src/domain/publications';
import {createSampleData} from '../src/domain/seed';
import {audienceSnapshot,readAudienceResults,readAudienceResponse,changeAudienceLink,updateAudienceSettings,type AudienceProjectionCache} from '../src/server/audiences';
import {commit,get,site,type Change,type Env} from '../src/server/db';
import {schemas} from '../src/server/validation';
import * as authentication from '../src/server/auth';
import {app} from '../src/server/index';
import {ProjectionResources} from '../src/server/projection-resources';
import {ProjectionBusy} from '../src/server/backpressure';

const databases:DatabaseSync[]=[];
afterEach(()=>{vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 const queries:{query:string;values:SQLInputValue[];results?:Record<string,unknown>[]}[]=[];let beforeBatch:(()=>Promise<void>)|undefined,beforeSnapshot:(()=>Promise<void>)|undefined,afterSnapshot:(()=>Promise<void>)|undefined,beforeGate:(()=>Promise<void>)|undefined,beforePublication:(()=>Promise<void>)|undefined,afterPublication:(()=>Promise<void>)|undefined;
 class Statement{
  results?:Record<string,unknown>[];
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter bound');return new Statement(this.query,values);}
  async first(){queries.push(this);return sql.prepare(this.query).get(...this.values)??null;}
  async all(){if(this.query.startsWith('WITH audience_gate')){const run=beforeGate;beforeGate=undefined;if(run)await run();}if(this.query.startsWith('WITH chosen')){const run=beforeSnapshot;beforeSnapshot=undefined;if(run)await run();}if(this.query.startsWith('WITH publication_candidate')){const run=beforePublication;beforePublication=undefined;if(run)await run();}queries.push(this);const results=sql.prepare(this.query).all(...this.values);this.results=results;if(this.query.startsWith('WITH chosen')){const run=afterSnapshot;afterSnapshot=undefined;if(run)await run();}if(this.query.startsWith('WITH publication_candidate')){const run=afterPublication;afterPublication=undefined;if(run)await run();}return {results};}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const run=beforeBatch;beforeBatch=undefined;if(run)await run();sql.exec('BEGIN');try{const result=statements.map(statement=>({meta:{changes:Number(sql.prepare(statement.query).run(...statement.values).changes)}}));sql.exec('COMMIT');return result;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},guardian:User={id:'guardian',name:'Guardian',email:'guardian@example.test',roles:['participant']},stranger:User={id:'stranger',name:'Stranger',email:'stranger@example.test',roles:['participant']};
 for(const user of [owner,guardian,stranger])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 const env:Env={DB:db,APP_ORIGIN:'https://club.example',EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-audience-test-secret'.repeat(3)},sample=createSampleData('audience');
 const event:Event={...sample.events[0],id:'private-event-id-Alice',name:'Club practice',status:'active',recordPolicy:'single',publicToken:'spectator-token',venueToken:'venue-token',participantLive:false,spectatorLive:true,venueLive:true,spectatorIdentity:'numbers',venueIdentity:'names',audience:{spectatorSharing:true,venueSharing:true,participantPublished:false,spectatorPublished:false,venuePublished:false,pageSize:8,dwellSeconds:10,reducedMotion:false}};
 const preset:Preset={...sample.presets[0],id:'private-preset-id-Alice',name:'Two-end practice',ends:2,arrowsPerEnd:1,recordPolicy:'single'};event.presetId=preset.id;event.presetVersion=preset.version;
 const round:Round={id:event.id,eventId:event.id,name:'Round one',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',sealedAt:'2026-11-21T10:00:00.000Z',policyDeclarations:[{id:'private-policy-Alice',policy:'single',kind:'initial',scope:'whole-round',actorId:owner.id,effectiveAt:'2026-11-21T10:00:00.000Z'}]};
 const entries:Entry[]=['Alice Secret','Bob Secret'].map((name,index)=>({...sample.entries[0],id:`private-entry-${name}`,eventId:event.id,archerId:`private-person-${name}`,name,archerNumber:String(index+1),bow:'Recurve',division:'Open',groupId:null,laneId:null,unit:'m',distance:18,face:'40 cm',status:'accepted',checkIn:{arrived:true,ready:true,arrowsBrought:3,notes:'Private medical note',actorId:owner.id,at:'2026-11-21T10:00:00.000Z'}}));
 const people:Person[]=entries.map((entry,index)=>({id:entry.archerId,name:entry.name,bowTypes:['Recurve'],fields:{private:'Private profile'},coachIds:[],guardianIds:index===0?[guardian.id]:[]}));
 const visits:LaneVisit[]=entries.map(entry=>({id:'visit-'+entry.id,eventId:event.id,roundId:round.id,entryId:entry.id,groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber},actorId:owner.id,at:'2026-11-21T10:00:00.000Z'}));
 const scores:ScoreEnd[]=entries.flatMap((entry,index)=>[1,2].map(end=>({id:`score-${index}-${end}`,eventId:event.id,roundId:round.id,entryId:entry.id,keeperId:'private-keeper',keeperName:'Private keeper name',slot:'A',end,marks:[{id:'private-mark',symbol:String(index===0?(end===1?10:8):(end===1?9:6))}],revision:1,lastOperationId:'private-operation',orderKnown:false,outOfOrder:false,source:'digital',actorId:'private-actor',clientAt:'2026-11-21T10:00:00.000Z',receivedAt:`2026-11-21T10:00:0${end}.000Z`,laneVisitId:visits[index].id})));
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await save([{collection:'events',id:event.id,before:null,body:event},{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},{collection:'rounds',id:round.id,before:null,body:round},...entries.map(body=>({collection:'entries',id:body.id,before:null,body})),...people.map(body=>({collection:'people',id:body.id,before:null,body})),...visits.map(body=>({collection:'laneVisits',id:body.id,before:null,body})),...scores.map(body=>({collection:'scores',id:body.id,before:null,body}))]);
 const changeEvent=async(patch:Partial<Event>)=>{const before=(await get<Event>(db,1,'events',event.id))!;await save([{collection:'events',id:event.id,before,body:{...before.body,...patch}}]);};
 const settings=async(patch:Record<string,unknown>={})=>{const current=(await get<Event>(db,1,'events',event.id))!;return {commandId:crypto.randomUUID(),expectedVersion:current.version,reason:'Adjust declared audience visibility.',participantLive:current.body.participantLive,spectatorLive:current.body.spectatorLive,venueLive:current.body.venueLive,spectatorIdentity:current.body.spectatorIdentity,venueIdentity:current.body.venueIdentity,settings:audienceSettings(current.body),...patch};};
 return {sql,db,env,owner,guardian,stranger,event,preset,round,entries,people,visits,scores,queries,save,changeEvent,settings,beforeNextCommit:(run:()=>Promise<void>)=>{beforeBatch=run;},beforeNextSnapshot:(run:()=>Promise<void>)=>{beforeSnapshot=run;},afterNextSnapshot:(run:()=>Promise<void>)=>{afterSnapshot=run;},beforeNextGate:(run:()=>Promise<void>)=>{beforeGate=run;},beforeNextPublication:(run:()=>Promise<void>)=>{beforePublication=run;},afterNextPublication:(run:()=>Promise<void>)=>{afterPublication=run;}};
}

describe('audience results boundary',()=>{
 it('reuses immutable public projections across independent handles through the Cache API without sharing workspace or secret namespaces',async()=>{
  const f=await fixture(),stored=new Map<string,Response>(),requests:string[]=[],cache:AudienceProjectionCache={async match(request){requests.push(request.url);return stored.get(request.url)?.clone();},async put(request,response){stored.set(request.url,response.clone());}};
  const options={sharedCache:cache},freshEnv=()=>({...f.env,DB:{prepare:f.db.prepare.bind(f.db),batch:f.db.batch.bind(f.db)} as D1Database});
  const first=await readAudienceResponse(f.env,{token:'spectator-token'},undefined,undefined,options);
  const otherHandle=await readAudienceResponse(freshEnv(),{token:'spectator-token'},undefined,undefined,options);
  expect(first.projection).toBe('built');expect(otherHandle.projection).toBe('edge-hit');expect(otherHandle.body).toBe(first.body);expect(f.queries.filter(query=>query.query.startsWith('WITH chosen'))).toHaveLength(1);
  expect(stored.size).toBe(1);expect([...stored.values()][0].headers.get('Cache-Control')).toBe('public, max-age=120');
  expect(requests.every(url=>/^https:\/\/opennock-audience\.invalid\/v2\/[0-9a-f]{64}$/.test(url))).toBe(true);
  const another=await fixture(),differentSite=await readAudienceResponse(another.env,{token:'spectator-token'},undefined,undefined,options);expect(differentSite.projection).toBe('built');expect(differentSite.etag).not.toBe(first.etag);
  const rotated=await readAudienceResponse({...freshEnv(),BETTER_AUTH_SECRET:'another-synthetic-secret'.repeat(3)},{token:'spectator-token'},undefined,undefined,options);expect(rotated.projection).toBe('built');expect(rotated.etag).not.toBe(first.etag);
  const built=await readAudienceResponse({...freshEnv(),BUILD_ID:'next-release'},{token:'spectator-token'},undefined,undefined,options);expect(built.projection).toBe('built');expect(built.etag).not.toBe(first.etag);
  await f.changeEvent({participantLive:true});const count=stored.size,lookups=requests.length;
  await readAudienceResponse(freshEnv(),{eventId:f.event.id},f.guardian,undefined,options);expect(stored.size).toBe(count);expect(requests).toHaveLength(lookups);
 });
 it('falls back on unavailable or malformed shared caches and reauthorizes after asynchronous cache retrieval',async()=>{
  const f=await fixture(),selector={token:'spectator-token'},failed:AudienceProjectionCache={async match(){throw Error('Cache unavailable');},async put(){throw Error('Cache unavailable');}};
  expect((await readAudienceResponse(f.env,selector,undefined,undefined,{sharedCache:failed})).projection).toBe('built');
  const freshEnv=()=>({...f.env,DB:{prepare:f.db.prepare.bind(f.db),batch:f.db.batch.bind(f.db)} as D1Database});
  let stored:Response|undefined;const cache:AudienceProjectionCache={async match(){return stored?.clone();},async put(_request,response){stored=response.clone();}};
  const result=await readAudienceResponse(freshEnv(),selector,undefined,undefined,{sharedCache:cache});expect(result.status).toBe(200);
  stored=new Response('{"broken":true}',{headers:{'Content-Type':'application/json',ETag:result.etag}});
  expect((await readAudienceResponse(freshEnv(),selector,undefined,undefined,{sharedCache:cache})).projection).toBe('built');
  const raced:AudienceProjectionCache={async match(){await f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}});return stored!.clone();},async put(){throw Error('Should not build');}};
  await expect(readAudienceResponse(freshEnv(),selector,undefined,undefined,{sharedCache:raced})).rejects.toMatchObject({status:404});
 });
 it('bounds native cached response bytes before parsing and falls back after cancelling oversize data',async()=>{
  const f=await fixture(),selector={token:'spectator-token'},first=await readAudienceResponse(f.env,selector,undefined,undefined,{sharedCache:null});
  let cancelled=false,pulls=0;
  const cache:AudienceProjectionCache={async match(){return new Response(new ReadableStream<Uint8Array>({pull(controller){pulls++;controller.enqueue(new Uint8Array(600_000));},cancel(){cancelled=true;}}),{headers:{ETag:first.etag,'Content-Type':'application/json'}});},async put(){}};
  const result=await readAudienceResponse(f.env,selector,undefined,undefined,{resources:new ProjectionResources(),sharedCache:cache});
  expect(result).toMatchObject({status:200,projection:'built',body:first.body});expect(cancelled).toBe(true);expect(pulls).toBeLessThanOrEqual(3);
 });
 it('evicts old local representations at the entry bound and rebuilds safely',async()=>{
  const f=await fixture(),rounds=Array.from({length:33},(_,index)=>({...f.round,id:'round-'+index,ordinal:index+2,name:'Round '+index}));
  await f.save(rounds.map(body=>({collection:'rounds',id:body.id,before:null,body})));
  const options={sharedCache:null},first=await readAudienceResponse(f.env,{token:'spectator-token'},undefined,undefined,options);
  for(const round of rounds)await readAudienceResponse(f.env,{token:'spectator-token',round:round.id},undefined,undefined,options);
  const again=await readAudienceResponse(f.env,{token:'spectator-token'},undefined,undefined,options);expect(again.projection).toBe('built');expect(again.body).toBe(first.body);
 });
 it('bounds local cached bytes and declines oversized shared-cache writes',async()=>{
  const f=await fixture(),entries=Array.from({length:600},(_,index)=>({...f.entries[0],id:'size-'+index,archerNumber:String(index+3),name:'弓'.repeat(180)})),rounds=Array.from({length:18},(_,index)=>({...f.round,id:'size-round-'+index,ordinal:index+2}));
  await f.save([...entries.map(body=>({collection:'entries',id:body.id,before:null,body})),...rounds.map(body=>({collection:'rounds',id:body.id,before:null,body}))]);
  const options={sharedCache:null},selector={token:'venue-token'},first=await readAudienceResponse(f.env,selector,undefined,undefined,options),bytes=new TextEncoder().encode(first.body!).byteLength;
  expect(bytes).toBeLessThanOrEqual(1024*1024);expect(bytes*(rounds.length+1)).toBeGreaterThan(8*1024*1024);
  for(const round of rounds)await readAudienceResponse(f.env,{...selector,round:round.id},undefined,undefined,options);
  expect((await readAudienceResponse(f.env,selector,undefined,undefined,options)).projection).toBe('built');
  const more=entries.map(entry=>({...entry,id:entry.id+'-extra',archerNumber:entry.archerNumber+'0'}));await f.save(more.map(body=>({collection:'entries',id:body.id,before:null,body})));
  let puts=0;const cache:AudienceProjectionCache={async match(){return undefined;},async put(){puts++;}};
  const large=await readAudienceResponse(f.env,selector,undefined,undefined,{sharedCache:cache});expect(new TextEncoder().encode(large.body!).byteLength).toBeGreaterThan(1024*1024);expect(puts).toBe(0);
  expect((await readAudienceResponse(f.env,selector,undefined,undefined,{sharedCache:cache})).projection).toBe('built');
 });
 it('keeps the 500-viewer update off the wait queue and rechecks each reader before delivery',async()=>{
  const f=await fixture(),resources=new ProjectionResources(),selector={token:'spectator-token'};
  const options={resources,sharedCache:null},first=await readAudienceResponse(f.env,selector,undefined,undefined,options);
  const before=(await get<ScoreEnd>(f.db,1,'scores',f.scores[0].id))!;
  await f.save([{collection:'scores',id:before.id,before,body:{...before.body,revision:2,marks:[{id:'latest',symbol:'1'}]}}]);
  const active={...options,respondAsync:true,accessTag:first.accessTag};
  let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
  f.beforeNextSnapshot(()=>held);
  const leader=readAudienceResponse(f.env,selector,undefined,first.etag,active);
  try{
   await vi.waitFor(()=>expect(resources.stats().builds).toBe(1));
   const delayed=await Promise.all(Array.from({length:499},()=>readAudienceResponse(f.env,selector,undefined,first.etag,active)));
   expect(delayed).toHaveLength(499);
   for(const response of delayed)expect(response).toStrictEqual({status:202,body:null,accessTag:first.accessTag,projection:'preparing'});
   expect(resources.stats()).toMatchObject({builds:1,waiters:0});
   await expect(readAudienceResponse(f.env,{token:'venue-token'},undefined,first.etag,active)).rejects.toMatchObject({status:503,reason:'workspace-builds'});
  }finally{release();}
  const current=await leader;expect(current.status).toBe(200);
  if(current.status!==200)throw Error('Missing result');
  expect(current.etag).not.toBe(first.etag);
  const delivered=await Promise.all(Array.from({length:499},()=>readAudienceResponse(f.env,selector,undefined,first.etag,active)));
  expect(delivered.every(response=>response.status===200&&response.body===current.body&&response.etag===current.etag)).toBe(true);
  expect(resources.stats()).toMatchObject({builds:0,waiters:0});
  expect(f.queries.filter(item=>item.query.startsWith('WITH chosen'))).toHaveLength(2);
 });
 it('sends an empty 202 only during the matching build, denies a revoked link and never revalidates stale data',async()=>{
  const f=await fixture(),url='https://club.example/api/public/spectator-token';
  const first=await app.fetch(new Request(url),f.env),etag=first.headers.get('ETag')!,tag=first.headers.get('X-OpenNock-Audience-Access')!;
  const headers={'If-None-Match':etag,'X-OpenNock-Audience-Access':tag,Prefer:'respond-async'};
  const check=()=>app.fetch(new Request(url,{headers}),f.env);
  expect((await check()).status).toBe(304);
  const before=(await get<ScoreEnd>(f.db,1,'scores',f.scores[0].id))!;
  await f.save([{collection:'scores',id:before.id,before,body:{...before.body,revision:2}}]);
  let release!:()=>void,started!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;}),building=new Promise<void>(resolve=>{started=resolve;});
  f.beforeNextSnapshot(()=>{started();return held;});
  const leader=check();
  try{
   await building;
   const pending=await check();
   expect(pending.status).toBe(202);expect(await pending.text()).toBe('');
   expect(pending.headers.get('Cache-Control')).toBe('no-store');
   expect(pending.headers.has('ETag')).toBe(false);
   expect(pending.headers.get('Preference-Applied')).toBe('respond-async');
   expect(pending.headers.get('X-OpenNock-Projection')).toBe('preparing');
   expect(pending.headers.get('X-OpenNock-Audience-Access')).toBe(tag);
   await f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}});
   expect((await check()).status).toBe(404);
  }finally{release();}
  expect((await leader).status).toBe(404);
 });
 it('retains the ordinary waiting limit when there is no confirmed previous policy',async()=>{
  const f=await fixture(),resources=new ProjectionResources({workspaceWaiters:1}),selector={token:'spectator-token'};
  const options={resources,sharedCache:null},first=await readAudienceResponse(f.env,selector,undefined,undefined,options);
  await f.changeEvent({spectatorIdentity:'names'});
  let release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  f.beforeNextSnapshot(()=>held);
  const leader=readAudienceResponse(f.env,selector,undefined,first.etag,options);
  await vi.waitFor(()=>expect(resources.stats().builds).toBe(1));
  const follower=readAudienceResponse(f.env,selector,undefined,first.etag,options);
  try{
   await vi.waitFor(()=>expect(resources.stats().waiters).toBe(1));
   for(const etag of [undefined,'*',first.etag]){
    await expect(readAudienceResponse(f.env,selector,undefined,etag,{...options,respondAsync:true,accessTag:first.accessTag}))
     .rejects.toMatchObject({status:503,reason:'workspace-waiters'});
   }
  }finally{release();await Promise.all([leader,follower]);}
  expect(resources.stats()).toMatchObject({builds:0,waiters:0});
 });
 it('bounds 500 cold callers, retries excess readers and validates unchanged responses without loading score evidence',async()=>{
  const f=await fixture(),selector={token:'spectator-token'},resources=new ProjectionResources(),options={resources,sharedCache:null};
  let release!:()=>void,settledBusy=0;const held=new Promise<void>(resolve=>{release=resolve;});
  f.beforeNextSnapshot(()=>held);
  const pending=Promise.allSettled(Array.from({length:500},()=>readAudienceResponse(f.env,selector,undefined,undefined,options).catch(error=>{settledBusy++;throw error;})));
  try{await vi.waitFor(()=>{expect(resources.stats()).toMatchObject({builds:1,waiters:64,entries:0});expect(settledBusy).toBe(435);});}finally{release();await pending;}
  const attempts=await pending;
  const accepted=attempts.flatMap(result=>result.status==='fulfilled'?[result.value]:[]),denied=attempts.flatMap(result=>result.status==='rejected'?[result.reason]:[]);
  expect(accepted).toHaveLength(65);expect(denied).toHaveLength(435);
  for(const error of denied){expect(error).toBeInstanceOf(ProjectionBusy);expect(error).toMatchObject({status:503,retryAfterSeconds:2,reason:'workspace-waiters'});}
  const retried=await Promise.all(denied.map(()=>readAudienceResponse(f.env,selector,undefined,undefined,options))),results=[...accepted,...retried];
  expect(results).toHaveLength(500);expect(results.every(result=>result.status===200)).toBe(true);expect(new Set(results.map(result=>result.etag)).size).toBe(1);expect(new Set(results.map(result=>result.body)).size).toBe(1);
  expect(results.filter(result=>result.projection==='built')).toHaveLength(1);expect(f.queries.filter(query=>query.query.startsWith('WITH chosen'))).toHaveLength(1);
  expect(resources.stats()).toMatchObject({builds:0,waiters:0,entries:1});
  const start=f.queries.length;const unchanged=await Promise.all(Array.from({length:50},()=>readAudienceResponse(f.env,selector,undefined,results[0].etag,options)));
  expect(unchanged.every(result=>result.status===304&&result.body===null&&result.projection==='unchanged')).toBe(true);
  expect(f.queries.slice(start).every(query=>query.query.startsWith('WITH audience_gate')&&!query.query.includes("collection='scores'"))).toBe(true);
 });
 it('keeps ready and other-workspace views available while a native cache write owns its build permit',async()=>{
  const a=await fixture(),b=await fixture(),resources=new ProjectionResources({builds:2}),options={resources,sharedCache:null};
  const warm=await readAudienceResponse(a.env,{token:'venue-token'},undefined,undefined,options);
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;}),writing=new Promise<void>(resolve=>{entered=resolve;});
  const cache:AudienceProjectionCache={async match(){return undefined;},async put(){entered();await held;}};
  const leader=readAudienceResponse(a.env,{token:'spectator-token'},undefined,undefined,{resources,sharedCache:cache});
  try{
   await writing;expect(resources.stats(a.db).builds).toBe(1);
   expect(await readAudienceResponse(a.env,{token:'spectator-token'},undefined,undefined,options)).toMatchObject({status:200,projection:'hit'});
   expect(await readAudienceResponse(a.env,{token:'venue-token'},undefined,warm.etag,options)).toMatchObject({status:304});
   expect(await readAudienceResponse(b.env,{token:'spectator-token'},undefined,undefined,options)).toMatchObject({status:200,projection:'built'});
   await expect(readAudienceResponse({...a.env,BETTER_AUTH_SECRET:'rotated-test-secret'.repeat(3)},{token:'spectator-token'},undefined,undefined,options)).rejects.toMatchObject({status:503,reason:'workspace-builds'});
   await a.changeEvent({audience:{...a.event.audience!,spectatorSharing:false}});
   await expect(readAudienceResponse(a.env,{token:'spectator-token'},undefined,undefined,options)).rejects.toMatchObject({status:404});
  }finally{release();}
  await expect(leader).rejects.toMatchObject({status:404});expect(resources.stats()).toMatchObject({builds:0,waiters:0});
 });
 it('does not retain an evicted projection while a follower reauthorizes and keeps the owner permit until its cache write finishes',async()=>{
  const a=await fixture(),b=await fixture(),resources=new ProjectionResources({entries:1}),selector={token:'spectator-token'};
  const hold=()=>{let release!:()=>void;const promise=new Promise<void>(resolve=>{release=resolve;});return {promise,release};};
  const match=hold(),put=hold(),gate=hold();let matching=false,writing=false,checking=false,publishedEtag='';
  const cache:AudienceProjectionCache={
   async match(){matching=true;await match.promise;return undefined;},
   async put(_request,response){publishedEtag=response.headers.get('ETag')!;writing=true;await put.promise;},
  };
  const owner=readAudienceResponse(a.env,selector,undefined,undefined,{resources,sharedCache:cache});
  let follower:ReturnType<typeof readAudienceResponse>|undefined;
  try{
   await vi.waitFor(()=>expect(matching).toBe(true));
   follower=readAudienceResponse(a.env,selector,undefined,undefined,{resources,sharedCache:cache});
   const outcome=follower.then(value=>({value}),error=>({error}));
   await vi.waitFor(()=>expect(resources.stats(a.db)).toMatchObject({builds:1,waiters:1,entries:0}));
   a.beforeNextGate(async()=>{checking=true;await gate.promise;});
   match.release();
   await vi.waitFor(()=>expect(writing&&checking).toBe(true));
   expect(resources.get(a.db,publishedEtag)).toBeDefined();
   expect(resources.stats()).toMatchObject({builds:1,waiters:1,entries:1});
   // A different workspace evicts the sole ready value while the follower's
   // fresh authorization read is held and the original owner's put is pending.
   expect(await readAudienceResponse(b.env,selector,undefined,undefined,{resources,sharedCache:null})).toMatchObject({status:200,projection:'built'});
   expect(resources.get(a.db,publishedEtag)).toBeUndefined();
   expect(resources.stats(a.db)).toEqual({entries:0,bytes:0,builds:1,waiters:1});
   gate.release();
   expect(await outcome).toMatchObject({error:{status:503,retryAfterSeconds:2,reason:'wait-timeout'}});
   expect(resources.stats(a.db)).toEqual({entries:0,bytes:0,builds:1,waiters:0});
  }finally{
   match.release();gate.release();put.release();
   await Promise.allSettled([owner,...(follower?[follower]:[])]);
  }
  expect(await owner).toMatchObject({status:200,projection:'built'});
  expect(resources.stats(a.db)).toEqual({entries:0,bytes:0,builds:0,waiters:0});
  expect(resources.stats()).toMatchObject({entries:1,builds:0,waiters:0});
 });
 it('clears retained views when policy changes during overload, while score-only changes keep the same policy validator',async()=>{
  const f=await fixture(),resources=new ProjectionResources(),options={resources,sharedCache:null},selector={token:'venue-token'};
  const first=await readAudienceResponse(f.env,selector,undefined,undefined,options);
  const before=(await get<ScoreEnd>(f.db,1,'scores',f.scores[0].id))!;
  await f.save([{collection:'scores',id:before.id,before,body:{...before.body,revision:2,marks:[{id:'corrected',symbol:'1'}]}}]);
  const scored=await readAudienceResponse(f.env,selector,undefined,first.etag,options);
  expect(scored.accessTag).toBe(first.accessTag);expect(scored.etag).not.toBe(first.etag);
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;}),reading=new Promise<void>(resolve=>{entered=resolve;});
  f.beforeNextSnapshot(async()=>{entered();await held;});
  const leader=readAudienceResponse(f.env,{token:'spectator-token'},undefined,undefined,options);
  try{
   await reading;
   // A new score revision creates a cold key while the policy stays unchanged.
   const changed=(await get<ScoreEnd>(f.db,1,'scores',f.scores[0].id))!;
   await f.save([{collection:'scores',id:changed.id,before:changed,body:{...changed.body,revision:3}}]);
   await expect(readAudienceResponse(f.env,selector,undefined,scored.etag,{...options,accessTag:scored.accessTag})).rejects.toMatchObject({status:503,clearAudience:false,accessTag:scored.accessTag});
   await f.changeEvent({venueIdentity:'numbers',venueLive:false});
   await expect(readAudienceResponse(f.env,selector,undefined,scored.etag,{...options,accessTag:scored.accessTag})).rejects.toMatchObject({status:503,clearAudience:true});
   await expect(readAudienceResponse(f.env,selector,undefined,scored.etag,options)).rejects.toMatchObject({status:503,clearAudience:true});
  }finally{release();}
  expect((await leader).status).toBe(200);
  const changed=await readAudienceResponse(f.env,selector,undefined,scored.etag,{...options,accessTag:scored.accessTag});
  expect(changed.accessTag).not.toBe(scored.accessTag);expect(JSON.parse(changed.body!)).toMatchObject({identity:'numbers',mode:'information',rows:[]});
 });
 it('releases cancelled and timed-out followers without releasing a still-running owner',async()=>{
  const f=await fixture(),resources=new ProjectionResources(),options={resources,sharedCache:null},selector={token:'spectator-token'};
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;}),reading=new Promise<void>(resolve=>{entered=resolve;});
  f.beforeNextSnapshot(async()=>{entered();await held;});
  const leader=readAudienceResponse(f.env,selector,undefined,undefined,options);
  try{
   await reading;
   const controller=new AbortController(),cancelled=readAudienceResponse(f.env,selector,undefined,undefined,{...options,signal:controller.signal});
   const cancelledResult=expect(cancelled).rejects.toMatchObject({name:'AbortError'});
   await vi.waitFor(()=>expect(resources.stats().waiters).toBe(1));controller.abort();await cancelledResult;
   expect(resources.stats()).toMatchObject({builds:1,waiters:0});
   await expect(readAudienceResponse(f.env,selector,undefined,undefined,options)).rejects.toMatchObject({status:503,reason:'wait-timeout'});
   expect(resources.stats()).toMatchObject({builds:1,waiters:0});
   await f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}});
  }finally{release();}
  await expect(leader).rejects.toMatchObject({status:404});expect(resources.stats()).toMatchObject({builds:0,waiters:0});
 });
 it('returns a redacted retryable HTTP response without metric writes when projection admission is full',async()=>{
  const f=await fixture();vi.spyOn(authentication,'currentUser').mockResolvedValue(null);
  let release!:()=>void,entered!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;}),reading=new Promise<void>(resolve=>{entered=resolve;});
  f.beforeNextSnapshot(async()=>{entered();await held;});
  const leader=readAudienceResponse(f.env,{token:'spectator-token'},undefined,undefined,{sharedCache:null});
  const logged=vi.spyOn(console,'info').mockImplementation(()=>{});
  try{
   await reading;const start=f.queries.length;
   const response=await app.fetch(new Request('https://club.example/api/public/venue-token'),f.env);
   expect(response.status).toBe(503);expect(response.headers.get('Retry-After')).toBe('2');expect(response.headers.get('Cache-Control')).toBe('no-store');
   expect(response.headers.get('X-OpenNock-Backpressure')).toBe('workspace-builds');expect(response.headers.get('X-OpenNock-Projection-Reset')).toBe('1');expect(response.headers.get('X-OpenNock-Audience-Access')).toMatch(/^[0-9a-f]{64}$/);expect(response.headers.get('X-Request-ID')).toBeTruthy();
   const body=await response.text();for(const secret of ['Alice','Bob','venue-token','spectator-token',f.env.BETTER_AUTH_SECRET])expect(body).not.toContain(secret);
   expect(f.queries.slice(start).some(query=>query.query.startsWith('WITH chosen')||query.query.includes('INSERT INTO metrics'))).toBe(false);
   expect(logged.mock.calls.map(([line])=>JSON.parse(line)).some(line=>line.status===503&&line.backpressure==='workspace-builds'&&line.sampleRate===1)).toBe(true);
  }finally{release();}
  expect((await leader).status).toBe(200);
 });
 it('invalidates on score-only commits and scopes validators to the selected round and audience',async()=>{
  const f=await fixture(),second={...f.round,id:'second-round',ordinal:2,name:'Second round'};
  await f.save([{collection:'rounds',id:second.id,before:null,body:second}]);
  const first=await readAudienceResponse(f.env,{token:'spectator-token'}),other=await readAudienceResponse(f.env,{token:'spectator-token',round:second.id},undefined,first.etag),venue=await readAudienceResponse(f.env,{token:'venue-token'},undefined,first.etag);
  expect(other.status).toBe(200);expect(other.etag).not.toBe(first.etag);expect(venue.status).toBe(200);expect(venue.etag).not.toBe(first.etag);
  const before=(await get<ScoreEnd>(f.db,1,'scores',f.scores[0].id))!;await f.save([{collection:'scores',id:before.id,before,body:{...before.body,revision:2,marks:[{id:'corrected',symbol:'1'}]}}]);
  expect((await get<Event>(f.db,1,'events',f.event.id))!.version).toBe(1);
  const changed=await readAudienceResponse(f.env,{token:'spectator-token'},undefined,first.etag);expect(changed.status).toBe(200);expect(changed.etag).not.toBe(first.etag);expect(JSON.parse(changed.body!).rows.find((row:{archerNumber:string})=>row.archerNumber==='1').total).toBe(9);
 });
 it('reauthorizes denied links and member/session state before cached or unchanged responses',async()=>{
  const f=await fixture(),first=await readAudienceResponse(f.env,{token:'spectator-token'});
  await f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}});
  await expect(readAudienceResponse(f.env,{token:'spectator-token'},undefined,first.etag)).rejects.toMatchObject({status:404});
  await f.changeEvent({participantLive:true});const participant=await readAudienceResponse(f.env,{eventId:f.event.id},f.guardian);
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.guardian.id);
  await expect(readAudienceResponse(f.env,{eventId:f.event.id},f.guardian,participant.etag)).rejects.toMatchObject({status:403});
  f.sql.prepare('UPDATE members SET active=1 WHERE user_id=?').run(f.guardian.id);
  f.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(f.guardian.id,f.guardian.name,f.guardian.email,0,0);
  f.sql.prepare('INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run('session',Date.now()+100000,'test-session-token',0,0,f.guardian.id);
  Object.defineProperty(f.guardian,'sessionId',{value:'session'});
  expect((await readAudienceResponse(f.env,{eventId:f.event.id},f.guardian,participant.etag)).status).toBe(304);
  f.sql.prepare('UPDATE session SET expiresAt=0 WHERE id=?').run('session');
  await expect(readAudienceResponse(f.env,{eventId:f.event.id},f.guardian,participant.etag)).rejects.toMatchObject({status:403});
 });
 it('separates participant ownership and denies a newly assigned blind keeper on an otherwise warm public cache',async()=>{
  const f=await fixture(),person=(await get<Person>(f.db,1,'people',f.people[1].id))!;
  await f.save([{collection:'people',id:person.id,before:person,body:{...person.body,guardianIds:[f.stranger.id]}}]);await f.changeEvent({participantLive:true});
  const first=await readAudienceResponse(f.env,{eventId:f.event.id},f.guardian),second=await readAudienceResponse(f.env,{eventId:f.event.id},f.stranger,first.etag);
  expect(second.status).toBe(200);expect(second.etag).not.toBe(first.etag);expect(JSON.parse(first.body!).rows.map((row:{myEntry:boolean})=>row.myEntry)).toEqual([true,false]);expect(JSON.parse(second.body!).rows.map((row:{myEntry:boolean})=>row.myEntry)).toEqual([false,true]);
  const round=(await get<Round>(f.db,1,'rounds',f.round.id))!,grant:Grant={id:'blind',userId:f.guardian.id,keeperId:f.guardian.id,keeperName:f.guardian.name,eventId:f.event.id,roundId:f.round.id,entryIds:[f.entries[0].id],slot:'A',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
  await f.save([{collection:'rounds',id:round.id,before:round,body:{...round.body,policyDeclarations:[{...round.body.policyDeclarations[0],policy:'double'}]}},{collection:'grants',id:grant.id,before:null,body:grant}]);
  const anonymous=await readAudienceResponse(f.env,{token:'spectator-token'});
  await expect(readAudienceResponse(f.env,{token:'spectator-token'},f.guardian,anonymous.etag)).rejects.toMatchObject({status:403});
 });
 it('skips obsolete score bodies before a build and reads the event only once on retry',async()=>{
  const f=await fixture();
  await f.changeEvent({spectatorIdentity:'names'});
  const start=f.queries.length;
  f.beforeNextSnapshot(()=>f.changeEvent({spectatorIdentity:'numbers'}));
  const result=await readAudienceResponse(f.env,{token:'spectator-token'},undefined,undefined,{sharedCache:null});
  expect(result.status).toBe(200);
  expect(JSON.parse(result.body!).identity).toBe('numbers');
  expect(result.body).not.toContain('Alice');
  const attempts=f.queries.slice(start).filter(row=>row.query.startsWith('WITH chosen'));
  expect(attempts).toHaveLength(2);
  expect(attempts[0].results).toEqual([]);
  const rows=attempts[1].results!;
  expect(rows.filter(row=>row.event_body)).toHaveLength(1);
  expect(rows.filter(row=>row.collection==='scores')).toHaveLength(f.scores.length);
  expect(JSON.stringify(rows).split('spectator-token')).toHaveLength(2);
 });
 it('defers an overtaken build only for an authorized, returning viewer and never confirms the old view',async()=>{
  const f=await fixture(),selector={token:'spectator-token'},resources=new ProjectionResources();
  const options={resources,sharedCache:null},first=await readAudienceResponse(f.env,selector,undefined,undefined,options);
  const refresh={...options,respondAsync:true,accessTag:first.accessTag};
  const change=async()=>{
   const before=(await get<ScoreEnd>(f.db,1,'scores',f.scores[0].id))!;
   await f.save([{collection:'scores',id:before.id,before,body:{...before.body,revision:before.body.revision+1}}]);
  };
  await change();
  f.beforeNextSnapshot(change);
  const pending=await readAudienceResponse(f.env,selector,undefined,first.etag,refresh);
  expect(pending).toStrictEqual({status:202,body:null,accessTag:first.accessTag,projection:'preparing'});
  expect(resources.stats()).toMatchObject({builds:0,waiters:0});
  const current=await readAudienceResponse(f.env,selector,undefined,first.etag,refresh);
  expect(current.status).toBe(200);
  expect(JSON.parse(current.body!).revision).toBe((await site(f.db)).revision);
  await change();
  f.beforeNextSnapshot(()=>f.changeEvent({spectatorIdentity:'names'}));
  const changed=await readAudienceResponse(f.env,selector,undefined,first.etag,refresh);
  expect(changed.status).toBe(200);
  expect(changed.accessTag).not.toBe(first.accessTag);
  await change();
  f.beforeNextSnapshot(()=>f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}}));
  await expect(readAudienceResponse(f.env,selector,undefined,first.etag,{...refresh,accessTag:changed.accessTag})).rejects.toMatchObject({status:404});
 });
 it('uses the final access check for a replacement snapshot only until the next asynchronous read',async()=>{
  const f=await fixture(),selector={token:'spectator-token'},resources=new ProjectionResources();
  const read=()=>readAudienceResponse(f.env,selector,undefined,undefined,{resources,sharedCache:null});
  const count=()=>f.queries.filter(r=>r.query.startsWith('WITH audience_gate')).length;
  const before=count();
  f.afterNextSnapshot(()=>f.changeEvent({spectatorIdentity:'numbers'}));
  const view=await read();
  expect(view.status).toBe(200);
  expect(view.body).not.toContain('Alice');
  expect(JSON.parse(view.body!).revision).toBe((await site(f.db)).revision);
  // First gate, reauthorization with the new policy, final reauthorization.
  expect(count()-before).toBe(3);
  await f.changeEvent({spectatorIdentity:'names'});
  f.afterNextSnapshot(async()=>{
   await f.changeEvent({spectatorIdentity:'numbers'});
   f.beforeNextSnapshot(()=>f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}}));
  });
  await expect(read()).rejects.toMatchObject({status:404});
  expect(resources.stats()).toMatchObject({builds:0,waiters:0});
 });
 it('reauthorizes a waiting viewer after the score changes, including when sharing ends',async()=>{
  const f=await fixture(),selector={token:'spectator-token'},resources=new ProjectionResources();
  const read=()=>readAudienceResponse(f.env,selector,undefined,undefined,{resources,sharedCache:null});
  const change=async()=>{
   const prior=(await get<ScoreEnd>(f.db,1,'scores',f.scores[0].id))!;
   await f.save([{collection:'scores',id:prior.id,before:prior,body:{...prior.body,revision:prior.body.revision+1}}]);
  };
  for(const revoke of [false,true]){
   await change();
   let release!:()=>void;
   const hold=new Promise<void>(resolve=>{release=resolve;});
   f.beforeNextSnapshot(()=>hold);
   const leader=read(),follower=read();
   const outcomes=Promise.allSettled([leader,follower]);
   try{
    await vi.waitFor(()=>expect(resources.stats()).toMatchObject({builds:1,waiters:1}));
    if(revoke)await f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}});
    else await change();
   }finally{release();}
   const expected=(await site(f.db)).revision;
   for(const result of await outcomes){
    if(revoke)expect(result).toMatchObject({status:'rejected',reason:{status:404}});
    else{
     if(result.status==='rejected')throw result.reason;
     expect(result.value.status).toBe(200);
     expect(JSON.parse(result.value.body!).revision).toBe(expected);
    }
   }
   expect(resources.stats()).toMatchObject({builds:0,waiters:0});
  }
 });
 it('rechecks a revoked link when the workspace changed before score retrieval',async()=>{
  const f=await fixture(),start=f.queries.length;
  f.beforeNextSnapshot(()=>f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}}));
  await expect(readAudienceResponse(f.env,{token:'spectator-token'},undefined,undefined,{sharedCache:null})).rejects.toMatchObject({status:404});
  const attempts=f.queries.slice(start).filter(row=>row.query.startsWith('WITH chosen'));
  expect(attempts).toHaveLength(1);
  expect(attempts[0].results).toEqual([]);
 });
 it('discards a completed calculation when identity settings change during its build',async()=>{
  const f=await fixture();await f.changeEvent({spectatorIdentity:'names'});
  f.afterNextSnapshot(()=>f.changeEvent({spectatorIdentity:'numbers'}));
  const result=await readAudienceResponse(f.env,{token:'spectator-token'});expect(result.status).toBe(200);expect(result.body).not.toContain('Alice');expect(JSON.parse(result.body!).identity).toBe('numbers');expect(f.queries.filter(query=>query.query.startsWith('WITH chosen'))).toHaveLength(2);
  await f.changeEvent({spectatorIdentity:'names'});f.afterNextSnapshot(()=>f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false}}));
  await expect(readAudienceResponse(f.env,{token:'spectator-token'})).rejects.toMatchObject({status:404});
 });
 it('never reuses pre-restore validators or identifiers in a new generation',async()=>{
  const f=await fixture(),before=await readAudienceResponse(f.env,{token:'spectator-token'});
  f.sql.exec('INSERT INTO aggregates SELECT 2,collection,id,version,event_id,entry_id,keeper_id,body,deleted FROM aggregates WHERE generation=1; UPDATE site SET generation=2');
  const after=await readAudienceResponse(f.env,{token:'spectator-token'},undefined,before.etag);expect(after.status).toBe(200);expect(after.etag).not.toBe(before.etag);expect(JSON.parse(after.body!).generation).toBe(2);expect(JSON.parse(after.body!).rows[0].key).not.toBe(JSON.parse(before.body!).rows[0].key);
 });
 it('checks public access on every anonymous request without building a login or fetching member records',async()=>{
  const f=await fixture(),lookup=vi.spyOn(authentication,'currentUser').mockResolvedValue(f.guardian);
  const url='https://club.example/api/public/spectator-token';
  const first=await app.fetch(new Request(url),f.env);
  expect(first.status).toBe(200);
  const etag=first.headers.get('ETag')!,tag=first.headers.get('X-OpenNock-Audience-Access')!;
  const body=await first.text();
  expect(body).not.toContain('Alice');
  expect(lookup).not.toHaveBeenCalled();
  const start=f.queries.length,headers={'If-None-Match':etag,'X-OpenNock-Audience-Access':tag};
  const unchanged=await app.fetch(new Request(url,{headers}),f.env);
  expect(unchanged.status).toBe(304);
  expect(unchanged.headers.get('X-OpenNock-Audience-Access')).toBe(tag);
  expect(await unchanged.text()).toBe('');
  expect(lookup).not.toHaveBeenCalled();
  const gates=f.queries.slice(start).filter(x=>x.query.startsWith('WITH audience_gate'));
  expect(gates).toHaveLength(1);
  expect(gates[0].query).not.toMatch(/grant_meta|members|auth_session|collection='(?:scores|entries|people|grants)'/);
  expect(gates[0].query).toContain('round_meta');
  const signedIn=await app.fetch(new Request(url,{headers:{Cookie:'session=test'}}),f.env);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(signedIn.headers.get('ETag')).toBe(etag);
  expect(signedIn.headers.get('X-OpenNock-Audience-Access')).not.toBe(tag);
  expect(await signedIn.text()).toBe(body);
  await f.changeEvent({publicToken:'replacement-token'});
  expect((await app.fetch(new Request(url,{headers}),f.env)).status).toBe(404);
  expect(lookup).toHaveBeenCalledTimes(1);
 });
 it('keeps credentialed viewers on the keeper check even after an anonymous warm hit',async()=>{
  const f=await fixture(),lookup=vi.spyOn(authentication,'currentUser').mockResolvedValue(f.guardian);
  const round=(await get<Round>(f.db,1,'rounds',f.round.id))!,grant:Grant={id:'blind-http',userId:f.guardian.id,keeperId:f.guardian.id,keeperName:f.guardian.name,eventId:f.event.id,roundId:f.round.id,entryIds:[f.entries[0].id],slot:'A',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
  await f.save([{collection:'rounds',id:round.id,before:round,body:{...round.body,policyDeclarations:[{...round.body.policyDeclarations[0],policy:'double'}]}},{collection:'grants',id:grant.id,before:null,body:grant}]);
  const url='https://club.example/api/public/venue-token';
  const first=await app.fetch(new Request(url),f.env);
  expect(first.status).toBe(200);
  const headers={'If-None-Match':first.headers.get('ETag')!};
  expect(lookup).not.toHaveBeenCalled();
  for(const [name,value] of [['Cookie','session=test'],['Authorization','Bearer synthetic'],['X-OpenNock-User',f.guardian.id]]){
   const response=await app.fetch(new Request(url,{headers:{...headers,[name]:value}}),f.env);
   expect(response.status).toBe(403);
   expect(await response.text()).not.toContain('Alice');
  }
  expect(lookup).toHaveBeenCalledTimes(3);
 });
 it('rejects ambiguous links and a misconfigured workspace before serving a retained public view',async()=>{
  const f=await fixture();
  const url='https://club.example/api/public/spectator-token',first=await app.fetch(new Request(url),f.env);
  expect(first.status).toBe(200);
  const request=()=>new Request(url,{headers:{'If-None-Match':first.headers.get('ETag')!}});
  for(const invalid of [{WORKSPACE_SITE_ID:'other-site'},{BETTER_AUTH_SECRET:''},{HOSTED_ISSUER:'https://issuer.example'},{APP_ORIGIN:undefined}]){
   const result=await app.fetch(request(),{...f.env,...invalid});
   expect(result.status).toBeGreaterThanOrEqual(500);
   expect(await result.text()).not.toContain('Alice');
  }
  const other={...f.event,id:'other',venueToken:f.event.publicToken,publicToken:'another-token'};
  await f.save([{collection:'events',id:other.id,before:null,body:other}]);
  expect((await app.fetch(request(),f.env)).status).toBe(404);
 });
 it('serves HTTP 304 with no body and no-store only for an exact current opaque validator',async()=>{
  const f=await fixture();vi.spyOn(authentication,'currentUser').mockResolvedValue(null);
  const first=await app.request('/api/public/spectator-token',undefined,f.env);expect(first.status).toBe(200);const etag=first.headers.get('ETag')!;expect(etag).toMatch(/^"[0-9a-f]{64}"$/);expect(first.headers.get('X-OpenNock-Projection')).toBe('built');
  const unchanged=await app.request('/api/public/spectator-token',{headers:{'If-None-Match':etag}},f.env);expect(unchanged.status).toBe(304);expect(await unchanged.text()).toBe('');expect(unchanged.headers.get('Cache-Control')).toBe('no-store');expect(unchanged.headers.get('ETag')).toBe(etag);expect(unchanged.headers.get('X-OpenNock-Projection')).toBe('unchanged');
  const wildcard=await app.request('/api/public/spectator-token',{headers:{'If-None-Match':'*'}},f.env);expect(wildcard.status).toBe(200);
 });
 it('rejects all existing audience changes through generic event editing while permitting creation and ordinary event edits',async()=>{
  const f=await fixture();vi.spyOn(authentication,'currentUser').mockResolvedValue(f.owner);
  const post=(item:unknown)=>app.request('/api/admin/events',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://app.test'},body:JSON.stringify({item})},{...f.env,APP_ORIGIN:'https://app.test'});
  const before=(await get<Event>(f.db,1,'events',f.event.id))!;
  for(const [field,value] of Object.entries({participantLive:true,spectatorLive:false,venueLive:false,spectatorIdentity:'names',venueIdentity:'numbers'})){
   const response=await post({...before.body,_version:before.version,[field]:value});expect(response.status).toBe(409);expect(await response.json()).toMatchObject({error:expect.stringContaining('Audience settings')});
   expect((await get<Event>(f.db,1,'events',f.event.id))!.version).toBe(before.version);
  }
  const renamed=await post({...before.body,_version:before.version,name:'Renamed ordinary event'});expect(renamed.status).toBe(200);
  const created=await post({...before.body,id:'new-event',name:'New event',participantLive:true,spectatorLive:false,venueLive:false,spectatorIdentity:'names',venueIdentity:'numbers'});expect(created.status).toBe(200);
  expect((await get<Event>(f.db,1,'events','new-event'))!.body).toMatchObject({participantLive:true,spectatorLive:false,venueLive:false,spectatorIdentity:'names',venueIdentity:'numbers'});
  await f.changeEvent({venueToken:undefined,audience:undefined});const legacy=(await get<Event>(f.db,1,'events',f.event.id))!;
  expect((await post({...legacy.body,_version:legacy.version,name:'Renamed legacy event'})).status).toBe(200);
  const legacyAfter=(await get<Event>(f.db,1,'events',f.event.id))!.body;expect(legacyAfter.venueToken).toBeUndefined();expect(legacyAfter.publicToken).toBe(legacy.body.publicToken);expect(legacyAfter.audience?.venueSharing).toBe(false);
 });
 it('binds separate capabilities to spectator and venue, including legacy spectator-only links',async()=>{
  const f=await fixture();expect((await readAudienceResults(f.env,{token:'spectator-token'})).rows[0].identity).toBe('Archer 1');
  expect((await readAudienceResults(f.env,{token:'venue-token'})).rows[0].identity).toBe('Alice Secret');
  await expect(readAudienceResults(f.env,{token:'spectator-token',audience:'venue'})).rejects.toMatchObject({status:404});
  await expect(readAudienceResults(f.env,{token:'venue-token',audience:'spectator'})).rejects.toMatchObject({status:404});
  await f.changeEvent({venueToken:undefined,audience:undefined});expect((await readAudienceResults(f.env,{token:'spectator-token'})).audience).toBe('spectator');
  await expect(readAudienceResults(f.env,{token:'spectator-token',audience:'venue'})).rejects.toMatchObject({status:404});
 });
 it('allowlists number-mode output, produces opaque stable keys, and reports hand-calculated lead and end evidence',async()=>{
  const f=await fixture(),result=await readAudienceResults(f.env,{token:'spectator-token'}),body=JSON.stringify(result);
  for(const secret of ['Alice','Bob','private-','Private','marks','keeperId','guardianIds','publicToken','presetId','archerId','entryId'])expect(body).not.toContain(secret);
  expect(result.rows.map(row=>({total:row.total,rank:row.rank,gap:row.gap,last:row.lastRecordedEnd,state:row.lastEndStatus}))).toEqual([{total:18,rank:1,gap:0,last:2,state:'valid'},{total:15,rank:2,gap:3,last:2,state:'valid'}]);
  expect(result.event.key).toMatch(/^[0-9a-f]{64}$/);expect(result.rows[0].key).not.toBe(result.rows[1].key);
  const key=result.round!.key;await f.changeEvent({name:'Rescheduled practice',date:'2026-12-01'});
  const renamed=await readAudienceResults(f.env,{token:'spectator-token',round:key});expect(renamed.round!.key).toBe(key);expect(renamed.rows[0].key).toBe(result.rows[0].key);expect(renamed.accessVersion).toBeGreaterThan(result.accessVersion);
 });
 it('permits guardian event-wide viewing only through the independent participant projection',async()=>{
  const f=await fixture();await f.changeEvent({participantLive:true,spectatorLive:false,venueLive:false});
  const result=await readAudienceResults(f.env,{eventId:f.event.id},f.guardian);expect(result.rows.map(row=>[row.identity,row.myEntry])).toEqual([['Alice Secret',true],['Bob Secret',false]]);
  expect((await readAudienceResults(f.env,{token:'spectator-token'})).rows).toEqual([]);
  await expect(readAudienceResults(f.env,{eventId:f.event.id},f.stranger)).rejects.toMatchObject({status:403});
  await expect(readAudienceResults(f.env,{eventId:f.event.id})).rejects.toMatchObject({status:401});
  const before=(await get<Entry>(f.db,1,'entries',f.entries[0].id))!;await f.save([{collection:'entries',id:before.id,before,body:{...before.body,status:'withdrawn'}}]);
  await expect(readAudienceResults(f.env,{eventId:f.event.id},f.guardian)).rejects.toMatchObject({status:403});
 });
 it('returns information before live scoring and serves only a selected durable publication when live is off',async()=>{
  const f=await fixture();await f.changeEvent({spectatorLive:false});expect(await readAudienceResults(f.env,{token:'spectator-token'})).toMatchObject({mode:'information',rows:[],lastReceivedAt:null});
  const pub={id:'publication',eventId:f.event.id,roundId:f.round.id,at:'2026-11-21T11:00:00.000Z',round:f.round,preset:f.preset,results:standings(f.entries,f.scores,f.preset,'single',f.round.id,f.visits)};
  const roundBefore=(await get<Round>(f.db,1,'rounds',f.round.id))!;
  await f.save([{collection:'publications',id:pub.id,before:null,body:pub},{collection:'rounds',id:f.round.id,before:roundBefore,body:{...f.round,publication:{at:pub.at,actorId:f.owner.id,revision:(await site(f.db)).revision,snapshotId:pub.id}}}]);
  expect((await readAudienceResults(f.env,{token:'spectator-token'})).mode).toBe('information');
  await f.changeEvent({audience:{...f.event.audience!,spectatorPublished:true}});
  const scoreBefore=(await get<ScoreEnd>(f.db,1,'scores',f.scores[0].id))!;await f.save([{collection:'scores',id:scoreBefore.id,before:scoreBefore,body:{...scoreBefore.body,marks:[{id:'changed',symbol:'1'}],revision:2}}]);
  const result=await readAudienceResults(f.env,{token:'spectator-token'});expect(result.mode).toBe('published');expect(result.rows[0].total).toBe(18);expect(result.round?.publishedAt).toBe(pub.at);
  const head=(await get<Round>(f.db,1,'rounds',f.round.id))!;await f.save([{collection:'rounds',id:head.id,before:head,body:{...head.body,publication:undefined}}]);
  expect((await readAudienceResults(f.env,{token:'spectator-token'})).mode).toBe('information');
 });
 it('preserves unknown/unscored states and denies hypothetical unaccepted registration data',async()=>{
  const f=await fixture(),extra={...f.entries[0],id:'unscored',archerNumber:'3',division:''},request={...extra,id:'request',archerNumber:'4',name:'Private registration',status:'requested'};
  await f.save([{collection:'entries',id:extra.id,before:null,body:extra},{collection:'entries',id:request.id,before:null,body:request}]);
  const result=await readAudienceResults(f.env,{token:'spectator-token'});expect(result.rows).toHaveLength(3);expect(result.rows.find(row=>row.archerNumber==='3')).toMatchObject({total:null,rank:null,status:'unscored',divisionKey:'',divisionPath:[],lastRecordedEnd:null});expect(JSON.stringify(result)).not.toContain('Private registration');
 });
 it('shows an unscored second bow with its declared division without inventing published setup',async()=>{
  const f=await fixture(),extra={...f.entries[0],id:'second-bow',bow:'Barebow'};
  const original=(await get<Entry>(f.db,1,'entries',f.entries[0].id))!;
  await f.save([{collection:'entries',id:extra.id,before:null,body:extra},{collection:'entries',id:original.id,before:original,body:{...original.body,bow:'Compound'}}]);
  await f.changeEvent({participantLive:true});
  for(const result of [await readAudienceResults(f.env,{token:'spectator-token'}),await readAudienceResults(f.env,{eventId:f.event.id},f.guardian)]){
   const own=result.rows.filter(row=>row.archerNumber==='1');expect(own).toHaveLength(2);expect(new Set(own.map(row=>row.key)).size).toBe(2);
   expect(own.find(row=>row.status==='valid')).toMatchObject({bow:'Recurve',total:18});
   expect(own.find(row=>row.status==='unscored')).toMatchObject({bow:'Barebow',total:null,rank:null,gap:null,completeEnds:0,divisionKey:own.find(row=>row.status==='valid')!.divisionKey,divisionPath:[extra.division],lastRecordedEnd:null});
   if(result.audience==='participant')expect(own.every(row=>row.myEntry)).toBe(true);
  }
  const publication={id:'unscored-publication',eventId:f.event.id,roundId:f.round.id,at:'2026-11-21T21:00:00.000Z',round:f.round,preset:f.preset,results:standings([...f.entries,extra],f.scores,f.preset,'single',f.round.id,f.visits)};
  await f.save([{collection:'publications',id:publication.id,before:null,body:publication},{collection:'rounds',id:f.round.id,before:await get(f.db,1,'rounds',f.round.id),body:{...f.round,publication:{at:publication.at,actorId:f.owner.id,revision:(await site(f.db)).revision,snapshotId:publication.id}}}]);
  await f.changeEvent({audience:{...f.event.audience!,spectatorPublished:true}});
  const published=await readAudienceResults(f.env,{token:'spectator-token'});expect(published.mode).toBe('published');expect(published.rows.find(row=>row.status==='unscored')).toMatchObject({bow:'',total:null,rank:null,divisionKey:'',divisionPath:[]});
 });
 it('withholds blind independent values and blocks an alternate signed-in keeper audience path',async()=>{
  const f=await fixture(),before=(await get<Round>(f.db,1,'rounds',f.round.id))!,double={...f.round,policyDeclarations:[{...f.round.policyDeclarations[0],policy:'double' as const}]};
  const grant:Grant={id:'grant',userId:f.guardian.id,keeperId:'private-keeper',keeperName:'Private keeper name',eventId:f.event.id,roundId:f.round.id,entryIds:[f.entries[0].id],slot:'A',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
  await f.save([{collection:'rounds',id:double.id,before,body:double},{collection:'grants',id:grant.id,before:null,body:grant}]);
  const result=await readAudienceResults(f.env,{token:'spectator-token'});expect(result.rows.every(row=>row.total===null&&row.rank===null&&row.gap===null&&row.lastRecordedEnd===null)).toBe(true);
  await expect(readAudienceResults(f.env,{token:'spectator-token'},f.guardian)).rejects.toMatchObject({status:403});
 });
 it.each(['A','B'] as const)('marks only the shared total provisional while a paper record in slot %s awaits a check',async paperSlot=>{
  const f=await fixture();
  const round={...f.round,policyDeclarations:[{...f.round.policyDeclarations[0],policy:'double' as const}]};
  await f.changeEvent({recordPolicy:'double',venueIdentity:'numbers',participantLive:true});
  await f.save([{collection:'rounds',id:round.id,before:await get(f.db,1,'rounds',round.id),body:round}]);
  // Only the first entry has two independent copies. Its last end is digital
  // and already agrees. A prior end on paper still makes the total provisional.
  const changes:Change[]=[];
  for(const score of f.scores.filter(s=>s.entryId===f.entries[0].id)){
   const paper={source:'paper' as const,writtenTotal:10,evidenceId:'hidden-evidence',evidencePage:1};
   if(score.end===1&&paperSlot==='A')changes.push({collection:'scores',id:score.id,before:await get(f.db,1,'scores',score.id),body:{...score,...paper}});
   const partner:ScoreEnd={...score,id:score.id+'-other',slot:'B',keeperId:'hidden-other-keeper',keeperName:'Hidden keeper',actorId:'hidden-operator',
    ...(score.end===1&&paperSlot==='B'?paper:{})};
   changes.push({collection:'scores',id:partner.id,before:null,body:partner});
  }
  await f.save(changes);
  for(const audience of ['participant','spectator','venue'] as const){
   const selector=audience==='participant'?{eventId:f.event.id}:{token:audience+'-token'};
   const user=audience==='participant'?f.guardian:undefined;
   const available=await readAudienceResponse(f.env,selector,user);
   expect(available.status).toBe(200);
   const result=JSON.parse(available.body!);
   expect(result.rows.find((row:{archerNumber:string})=>row.archerNumber==='1')).toMatchObject({
    total:18,rank:1,provisional:true,completeEnds:2,status:'awaiting',lastRecordedEnd:2,lastEndStatus:'valid'
   });
   const blind=result.rows.find((row:{archerNumber:string})=>row.archerNumber==='2');
   expect(blind).toMatchObject({total:null,rank:null,gap:null,completeEnds:0,lastRecordedEnd:null});
   expect(blind).not.toHaveProperty('provisional');
   expect(available.body).not.toMatch(/hidden-|private-|paperCheck|reviewer|evidence|keeper|writtenTotal|actorId|marks|comparison|reason|medical/i);
   if(!user)expect(available.body).not.toMatch(/Alice Secret|Bob Secret/);
   expect((await readAudienceResponse(f.env,selector,user,available.etag)).status).toBe(304);
   await f.changeEvent({[`${audience}Live`]:false});
   const closed=await readAudienceResponse(f.env,selector,user,available.etag);
   expect(closed.status).toBe(200);
   expect(JSON.parse(closed.body!)).toMatchObject({mode:'information',rows:[],lastReceivedAt:null});
   expect(closed.body).not.toMatch(/provisional|Alice Secret|Bob Secret|hidden-|keeper|paperCheck|evidence/i);
   await f.changeEvent({[`${audience}Live`]:true});
  }
  // A reviewer sign-off applies only to the exact versions of both records.
  // The public projection must never expose that person's identity, including
  // after a later revision with identical marks invalidates the check.
  const first=f.scores[0].id,second=first+'-other';
  const paperId=paperSlot==='A'?first:second,otherId=paperSlot==='A'?second:first;
  const paper=(await get<ScoreEnd>(f.db,1,'scores',paperId))!,other=(await get<ScoreEnd>(f.db,1,'scores',otherId))!;
  const paperRevision=paper.body.revision+1;
  const paperCheck={id:'hidden-check',actorId:'hidden-reviewer',checkerName:'Hidden checker',at:'2026-11-21T10:02:00.000Z',paperRevision,otherId,otherRevision:other.body.revision,evidenceVersion:1};
  await f.save([{collection:'scores',id:paperId,before:paper,body:{...paper.body,revision:paperRevision,paperCheck}}]);
  for(const stale of [false,true]){
   if(stale)await f.save([{collection:'scores',id:otherId,before:other,body:{...other.body,revision:other.body.revision+1}}]);
   for(const audience of ['participant','spectator','venue'] as const){
    const result=audience==='participant'?await readAudienceResults(f.env,{eventId:f.event.id},f.guardian):
     await readAudienceResults(f.env,{token:audience+'-token'});
    const row=result.rows.find(row=>row.archerNumber==='1');
    expect(row).toMatchObject({total:18,status:stale?'awaiting':'valid'});
    expect(row?.provisional).toBe(stale?true:undefined);
    expect(JSON.stringify(result)).not.toMatch(/hidden|paperCheck|checker|visibleCheck|reviewer|evidence|actorId|otherRevision|paperRevision|writtenTotal/i);
   }
  }
 });
 it('keeps frozen withdrawn double records private in anonymous and participant publications without borrowing current partners',async()=>{
  const f=await fixture(),withdrawn={...f.entries[1],status:'withdrawn' as const},other={...withdrawn,id:'other-withdrawn',archerId:'other-person',name:'Another withdrawn',archerNumber:'3'},visit={...f.visits[1],id:'other-visit',entryId:other.id,setup:{...f.visits[1].setup!,archerNumber:'3'}},entries=[f.entries[0],withdrawn,other],round={...f.round,policyDeclarations:[{...f.round.policyDeclarations[0],policy:'double' as const}]};
  const frozen=f.scores.map(score=>score.entryId===withdrawn.id?{...score,receivedAt:'2026-11-21T20:00:00.000Z'}:score);
  frozen.push(...f.scores.filter(score=>score.entryId===f.entries[0].id).map(score=>({...score,id:score.id+'-B',slot:'B' as const,keeperId:'second-keeper',receivedAt:'2026-11-21T10:00:03.000Z'})));
  frozen.push(...f.scores.filter(score=>score.entryId===withdrawn.id).map(score=>({...score,id:score.id+'-other',entryId:other.id,laneVisitId:visit.id,marks:[{id:'ten',symbol:'10'}]})));
  const publication={id:'private-publication',eventId:f.event.id,roundId:round.id,at:'2026-11-21T21:00:00.000Z',round,preset:f.preset,results:standings(entries,frozen,f.preset,'double',round.id,[...f.visits,visit])};
  expect(publication.results.find(row=>row.entryId===withdrawn.id)).toMatchObject({total:15,completeEnds:2,status:'awaiting',rank:null});
  expect(publication.results.map(row=>row.entry.archerNumber)).toEqual(['1','3','2']);
  await f.save([{collection:'entries',id:withdrawn.id,before:await get(f.db,1,'entries',withdrawn.id),body:withdrawn},{collection:'publications',id:publication.id,before:null,body:publication},{collection:'rounds',id:round.id,before:await get(f.db,1,'rounds',round.id),body:{...round,publication:{at:publication.at,actorId:f.owner.id,revision:(await site(f.db)).revision,snapshotId:publication.id}}},...f.scores.map(score=>({collection:'scores',id:score.id+'-current-B',before:null,body:{...score,id:score.id+'-current-B',slot:'B',keeperId:'current-second-keeper'}}))]);
  await f.changeEvent({spectatorLive:false,participantLive:false,audience:{...f.event.audience!,spectatorPublished:true,participantPublished:true}});
  for(const result of [await readAudienceResults(f.env,{token:'spectator-token'}),await readAudienceResults(f.env,{eventId:f.event.id},f.guardian)]){
   expect(result.mode).toBe('published');expect(result.rows.find(row=>row.archerNumber==='1')).toMatchObject({total:18,rank:1,gap:0,completeEnds:2,lastRecordedEnd:2});
   expect(result.rows.map(row=>row.archerNumber)).toEqual(['1','2','3']);
   expect(result.rows.find(row=>row.archerNumber==='2')).toMatchObject({total:null,rank:null,gap:null,tied:false,completeEnds:0,lastRecordedEnd:null,lastEndStatus:null,status:'awaiting',participationStatus:'withdrawn'});
   expect(result.lastReceivedAt).toBe('2026-11-21T10:00:03.000Z');expect(JSON.stringify(result)).not.toContain('20:00:00');
  }
 });
 it('keeps frozen unknown-only evidence distinct from a real zero in published results',async()=>{
  const f=await fixture(),withdrawn={...f.entries[1],status:'withdrawn' as const},entries=[f.entries[0],withdrawn],frozen=f.scores.map(score=>({...score,marks:score.entryId===withdrawn.id?[{id:'unknown',symbol:'?'}]:[{id:'miss',symbol:'M'}]}));
  const publication={id:'zero-publication',eventId:f.event.id,roundId:f.round.id,at:'2026-11-21T21:00:00.000Z',round:f.round,preset:f.preset,results:standings(entries,frozen,f.preset,'single',f.round.id,f.visits)};
  await f.save([{collection:'publications',id:publication.id,before:null,body:publication},{collection:'rounds',id:f.round.id,before:await get(f.db,1,'rounds',f.round.id),body:{...f.round,publication:{at:publication.at,actorId:f.owner.id,revision:(await site(f.db)).revision,snapshotId:publication.id}}}]);
  await f.changeEvent({spectatorLive:false,audience:{...f.event.audience!,spectatorPublished:true}});
  const result=await readAudienceResults(f.env,{token:'spectator-token'});expect(result.rows.find(row=>row.archerNumber==='1')).toMatchObject({total:0,rank:1,gap:0,tied:false,status:'valid'});expect(result.rows.find(row=>row.archerNumber==='2')).toMatchObject({total:null,rank:null,gap:null,tied:false,status:'partial',lastRecordedEnd:null,lastEndStatus:null});
 });
 it('replaces and revokes links with guarded retries, current authority and preserved old journal',async()=>{
  const f=await fixture(),command={commandId:'replace',expectedVersion:1,reason:'Replace a forwarded handout.',audience:'spectator',action:'replace'},first=await changeAudienceLink(f.env,f.owner,f.event.id,command);
  expect(first.event.publicToken).not.toBe('spectator-token');expect(first.event.venueToken).toBe('venue-token');
  expect(await changeAudienceLink(f.env,f.owner,f.event.id,command)).toMatchObject({commandId:'replace',replayed:true});
  await expect(readAudienceResults(f.env,{token:'spectator-token'})).rejects.toMatchObject({status:404});
  await expect(changeAudienceLink(f.env,f.owner,f.event.id,{...command,reason:'Changed command.'})).rejects.toMatchObject({status:409});
  const revoked=await changeAudienceLink(f.env,f.owner,f.event.id,{...command,commandId:'revoke',expectedVersion:first.event._version,action:'revoke'});
  await expect(readAudienceResults(f.env,{token:first.event.publicToken})).rejects.toMatchObject({status:404});
  const again=await changeAudienceLink(f.env,f.owner,f.event.id,command);expect(again.commandId).toBe('replace');expect(again.event._version).toBe(revoked.event._version);
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.owner.id);
  await expect(changeAudienceLink(f.env,f.owner,f.event.id,command)).rejects.toMatchObject({status:403});
 });
 it('records all audience controls without tokens and regenerates a revoked capability when sharing resumes',async()=>{
  const f=await fixture();await changeAudienceLink(f.env,f.owner,f.event.id,{commandId:'revoke',expectedVersion:1,reason:'Disable sharing.',audience:'spectator',action:'revoke'});
  const body=await f.settings({participantLive:true,spectatorIdentity:'names',settings:{...f.event.audience!,pageSize:12,dwellSeconds:5,reducedMotion:true}}),result=await updateAudienceSettings(f.env,f.owner,f.event.id,body);
  expect(result.event.publicToken).not.toBe('spectator-token');expect(result.event.audience).toMatchObject({pageSize:12,dwellSeconds:5,reducedMotion:true});
  const audit=f.sql.prepare("SELECT before_json,after_json FROM audit WHERE kind='audience-settings-changed'").get() as {before_json:string;after_json:string};
  expect(JSON.parse(audit.after_json)).toMatchObject({participantLive:true,spectatorIdentity:'names'});expect(audit.after_json).not.toContain(result.event.publicToken!);expect(audit.before_json).not.toContain('spectator-token');
  await expect(updateAudienceSettings(f.env,f.owner,f.event.id,{...body,commandId:'stale'})).rejects.toMatchObject({status:409});
  await expect(updateAudienceSettings(f.env,f.owner,f.event.id,{...body,commandId:'bad',settings:{...body.settings,pageSize:0}})).rejects.toMatchObject({status:400});
 });
 it('rejects concurrent settings changes and revoked authority at commit without mutating audience state',async()=>{
  const f=await fixture(),body=await f.settings({spectatorIdentity:'names'});f.beforeNextCommit(()=>f.changeEvent({name:'Concurrent event edit'}));
  await expect(updateAudienceSettings(f.env,f.owner,f.event.id,body)).rejects.toMatchObject({status:409});expect((await get<Event>(f.db,1,'events',f.event.id))!.body.spectatorIdentity).toBe('numbers');
  const next=await f.settings({spectatorIdentity:'names'});f.beforeNextCommit(async()=>{f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.owner.id);});
  await expect(updateAudienceSettings(f.env,f.owner,f.event.id,next)).rejects.toMatchObject({status:403});expect((await get<Event>(f.db,1,'events',f.event.id))!.body.spectatorIdentity).toBe('numbers');
 });
 it('reads one current scoped snapshot and uses the event index independently of unrelated score volume',async()=>{
  const f=await fixture();const insert=f.sql.prepare("INSERT INTO aggregates(generation,collection,id,version,event_id,body,deleted) VALUES(1,'scores',?,1,'unrelated',?,0)");
  for(let index=0;index<2000;index++)insert.run(`unrelated-${index}`,JSON.stringify({...f.scores[0],id:`unrelated-${index}`,eventId:'unrelated'}));
  f.beforeNextSnapshot(()=>f.changeEvent({spectatorLive:false}));
  const result=await audienceSnapshot(f.env,{token:'spectator-token'});expect(result.state.revision).toBe((await site(f.db)).revision);expect(result.event.spectatorLive).toBe(false);expect(result.scores).toHaveLength(4);
  const snapshot=[...f.queries].reverse().find(query=>query.query.startsWith('WITH chosen'))!,plan=f.sql.prepare('EXPLAIN QUERY PLAN '+snapshot.query).all(...snapshot.values) as {detail:string}[];
  expect(plan.some(row=>/aggregate_event \(generation=\? AND collection=\? AND event_id=\?\)/.test(row.detail))).toBe(true);
  expect(plan.filter(row=>/SCAN a\b/.test(row.detail))).toEqual([]);
 });
 it('keeps optional audience schema compatible with legacy events and strict bounds for new settings',async()=>{
  const f=await fixture();expect(schemas.events.safeParse({...f.event,venueToken:undefined,audience:undefined,audienceCommand:undefined}).success).toBe(true);
  expect(schemas.events.safeParse({...f.event,audience:{...f.event.audience!,dwellSeconds:121}}).success).toBe(false);
 });
});

async function publishV2(f:Awaited<ReturnType<typeof fixture>>,options:{entries?:Entry[];scores?:ScoreEnd[];round?:Round;visits?:LaneVisit[];preset?:Preset}={}){
 const entries=options.entries??f.entries,scores=options.scores??f.scores,round=options.round??f.round,preset=options.preset??f.preset,visits=options.visits??f.visits;
 const results=standings(entries,scores,preset,round.policyDeclarations.at(-1)!.policy,round.id,visits),sourceRevision=(await site(f.db)).revision;
 const publication:PublicationV2={schemaVersion:2,evaluatorVersion:1,id:'compact-publication',eventId:f.event.id,roundId:round.id,at:'2026-11-22T10:00:00.000Z',actorId:f.owner.id,sourceRevision,round,preset,policyDeclarations:round.policyDeclarations,results:results.map(row=>summarizePublicationStanding(row,preset,round)),parts:entries.map(entry=>({id:'part-'+entry.id,entryId:entry.id,hash:'a'.repeat(64)}))};
 await f.save([{collection:'publications',id:publication.id,before:null,body:publication},{collection:'rounds',id:round.id,before:await get(f.db,1,'rounds',round.id),body:{...round,publication:{at:publication.at,actorId:f.owner.id,revision:sourceRevision,snapshotId:publication.id}}}]);
 await f.changeEvent({spectatorLive:false,venueLive:false,participantLive:false,audience:{...f.event.audience!,spectatorPublished:true,venuePublished:true,participantPublished:true}});
 return {publication,results};
}

describe('compact published audience',()=>{
 it('reads a 200-entry publication without hydrating 8,000 score records or any private evidence parts',async()=>{
  const f=await fixture(),preset={...f.preset,ends:20,arrowsPerEnd:3},round={...f.round,policyDeclarations:[{...f.round.policyDeclarations[0],policy:'double' as const}]};
  const entries=Array.from({length:200},(_,index)=>({...f.entries[0],id:'tournament-entry-'+index,archerId:'tournament-person-'+index,archerNumber:String(index+1),name:'Synthetic archer '+index}));
  const visits=entries.map((entry,index)=>({...f.visits[0],id:'tournament-visit-'+index,entryId:entry.id,setup:{...f.visits[0].setup!,archerNumber:entry.archerNumber}}));
  const scores:ScoreEnd[]=entries.flatMap((entry,index)=>Array.from({length:20},(_,end)=>['A','B'].map(slot=>({...f.scores[0],id:`large-${index}-${end}-${slot}`,entryId:entry.id,slot:slot as 'A'|'B',keeperId:'keeper-'+slot,end:end+1,laneVisitId:visits[index].id,marks:[{id:'a',symbol:'10'},{id:'b',symbol:'9'},{id:'c',symbol:'8'}]}))).flat());
  expect(scores).toHaveLength(8000);await publishV2(f,{entries,scores,visits,preset,round});
  const insert=f.sql.prepare('INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,body) VALUES(1,?,?,1,?,?,?)');
  for(const score of scores)insert.run('scores',score.id,f.event.id,score.entryId,JSON.stringify(score));
  // Invalid raw payloads would throw if this branch accidentally consulted them.
  for(const collection of ['publicationParts','laneVisits','classificationAssignments'])insert.run(collection,'private-'+collection,f.event.id,'private','not-json-private-source');
  const start=f.queries.length,result=await readAudienceResults(f.env,{token:'spectator-token'}),reads=f.queries.slice(start);
  expect(result).toMatchObject({schemaVersion:1,mode:'published',format:{ends:20,arrowsPerEnd:3}});expect(result.rows).toHaveLength(200);expect(result.rows.every(row=>row.total===540&&row.rank===1&&row.tied&&row.completeEnds===20)).toBe(true);
  expect(reads.some(row=>row.query.startsWith('WITH chosen'))).toBe(false);
  for(const read of reads)expect(read.query).not.toMatch(/['"](?:scores|laneVisits|classificationAssignments|publicationParts|journal)['"]/);
  const payloads=reads.flatMap(read=>read.results??[]).flatMap(row=>typeof row.body==='string'?[row.body]:[]);expect(payloads).toHaveLength(1);expect(new TextEncoder().encode(payloads[0]).byteLength).toBeLessThanOrEqual(PUBLICATION_MANIFEST_MAX_BYTES);expect(payloads[0]).not.toContain('lastOperationId');expect(payloads[0]).not.toContain('private-keeper');
 });
 it.each(['single','double'] as const)('matches legacy publication output under %s policy for withheld, unknown, DNF and actual-zero entries',async policy=>{
  const f=await fixture(),round={...f.round,policyDeclarations:[{...f.round.policyDeclarations[0],policy}]},entries=[f.entries[0],{...f.entries[1],status:'withdrawn' as const},{...f.entries[1],id:'dnf',archerNumber:'3',status:'dnf' as const},{...f.entries[1],id:'unknown',archerNumber:'4',status:'withdrawn' as const},{...f.entries[1],id:'unscored',archerNumber:'5',status:'dns' as const}];
  const visits=entries.map(entry=>({...f.visits[0],id:'visit-'+entry.id,entryId:entry.id,setup:{...f.visits[0].setup!,archerNumber:entry.archerNumber}}));
  const scores=entries.slice(0,4).flatMap((entry,index)=>[1,2].map(end=>({...f.scores[0],id:entry.id+'-'+end,entryId:entry.id,end,laneVisitId:visits[index].id,marks:[{id:'mark',symbol:index===0?'M':index===3?'?':'9'}],receivedAt:index===1?'2026-11-22T20:00:00.000Z':f.scores[0].receivedAt})));
  if(policy==='double')scores.push(...scores.filter(score=>score.entryId===entries[0].id||score.entryId==='dnf').map(score=>({...score,id:score.id+'B',slot:'B' as const,keeperId:'partner'})));
  const {publication,results}=await publishV2(f,{entries,scores,round,visits});
  const compact=await readAudienceResults(f.env,{token:'spectator-token'});
  const legacy={id:publication.id,eventId:publication.eventId,roundId:publication.roundId,at:publication.at,round,preset:f.preset,results};
  f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='publications' AND id=?").run(JSON.stringify(legacy),publication.id);
  expect(await readAudienceResults(f.env,{token:'spectator-token'})).toEqual(compact);
  expect(compact.rows.find(row=>row.archerNumber==='1')).toMatchObject({total:0,status:'valid',rank:1});expect(compact.rows.find(row=>row.archerNumber==='4')).toMatchObject({total:null,rank:null,lastRecordedEnd:null});
  if(policy==='double'){expect(compact.rows.find(row=>row.archerNumber==='2')).toMatchObject({total:null,status:'awaiting',lastRecordedEnd:null});expect(compact.lastReceivedAt).not.toContain('20:00:00');}
 });
 it('uses current guardian relationships while preserving the frozen result and protects warm conditional responses',async()=>{
  const f=await fixture();await publishV2(f);const selector={eventId:f.event.id};
  const before=await readAudienceResponse(f.env,selector,f.guardian);expect(JSON.parse(before.body!).rows.map((row:{myEntry:boolean})=>row.myEntry)).toEqual([true,false]);
  const person=(await get<Person>(f.db,1,'people',f.people[1].id))!;await f.save([{collection:'people',id:person.id,before:person,body:{...person.body,guardianIds:[f.guardian.id]}}]);
  const after=await readAudienceResponse(f.env,selector,f.guardian,before.etag);expect(after.status).toBe(200);expect(JSON.parse(after.body!).rows.every((row:{myEntry:boolean})=>row.myEntry)).toBe(true);
  for(const original of f.people){const head=(await get<Person>(f.db,1,'people',original.id))!;await f.save([{collection:'people',id:head.id,before:head,body:{...head.body,guardianIds:[]}}]);}
  await expect(readAudienceResponse(f.env,selector,f.guardian,after.etag)).rejects.toMatchObject({status:403});
 });
 it('rechecks member/session authority before releasing a manifest and supports canonical ISO session expiries',async()=>{
  const f=await fixture();await publishV2(f);
  f.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(f.guardian.id,f.guardian.name,f.guardian.email,0,0);
  f.sql.prepare('INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run('iso-session','2099-01-01T00:00:00.000Z','synthetic-iso-token',0,0,f.guardian.id);Object.defineProperty(f.guardian,'sessionId',{value:'iso-session'});
  expect((await readAudienceResults(f.env,{eventId:f.event.id},f.guardian)).mode).toBe('published');
  f.beforeNextPublication(async()=>{f.sql.prepare('UPDATE session SET expiresAt=? WHERE id=?').run('2000-01-01T00:00:00.000Z','iso-session');});
  await expect(readAudienceResults(f.env,{eventId:f.event.id},f.guardian)).rejects.toMatchObject({status:403});
  expect(f.queries.filter(row=>row.query.startsWith('WITH publication_candidate')).at(-1)!.results![0].body).toBeNull();
 });
 it('withholds cached and conditional views after sharing rotation, independent-keeper assignment and restore',async()=>{
  const f=await fixture(),round={...f.round,policyDeclarations:[{...f.round.policyDeclarations[0],policy:'double' as const}]};await publishV2(f,{round,scores:[...f.scores,...f.scores.map(score=>({...score,id:score.id+'B',slot:'B' as const,keeperId:'partner'}))]});
  const first=await readAudienceResponse(f.env,{token:'spectator-token'}),start=f.queries.length;
  expect((await readAudienceResponse(f.env,{token:'spectator-token'},undefined,first.etag)).status).toBe(304);
  expect(f.queries.slice(start).every(row=>row.query.startsWith('WITH audience_gate')&&!row.query.includes("collection='publications'"))).toBe(true);
  const grant:Grant={id:'new-blind',userId:f.guardian.id,keeperId:f.guardian.id,keeperName:f.guardian.name,eventId:f.event.id,roundId:f.round.id,entryIds:[f.entries[0].id],slot:'A',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};await f.save([{collection:'grants',id:grant.id,before:null,body:grant}]);
  await expect(readAudienceResponse(f.env,{token:'spectator-token'},f.guardian,first.etag)).rejects.toMatchObject({status:403});
  await f.changeEvent({publicToken:'replacement-token'});await expect(readAudienceResponse(f.env,{token:'spectator-token'},undefined,first.etag)).rejects.toMatchObject({status:404});
  const rotated=await readAudienceResponse(f.env,{token:'replacement-token'});f.sql.exec('INSERT INTO aggregates SELECT 2,collection,id,version,event_id,entry_id,keeper_id,body,deleted FROM aggregates WHERE generation=1; UPDATE site SET generation=2');
  const restored=await readAudienceResponse(f.env,{token:'replacement-token'},undefined,rotated.etag);expect(restored.status).toBe(200);expect(restored.etag).not.toBe(rotated.etag);expect(JSON.parse(restored.body!).rows[0].key).not.toBe(JSON.parse(rotated.body!).rows[0].key);
 });
 it('reauthorizes v2 native-cache retrieval and denies asynchronous sharing revocation',async()=>{
  const f=await fixture();await publishV2(f);let stored:Response|undefined;const cache:AudienceProjectionCache={async match(){return stored?.clone();},async put(_request,response){stored=response.clone();}};
  const first=await readAudienceResponse(f.env,{token:'spectator-token'},undefined,undefined,{sharedCache:cache});
  const freshEnv={...f.env,DB:{prepare:f.db.prepare.bind(f.db),batch:f.db.batch.bind(f.db)} as D1Database};
  expect(await readAudienceResponse(freshEnv,{token:'spectator-token'},undefined,undefined,{sharedCache:cache})).toMatchObject({projection:'edge-hit',body:first.body});
  const raced:AudienceProjectionCache={async match(){await f.changeEvent({audience:{...f.event.audience!,spectatorPublished:true,spectatorSharing:false}});return stored!.clone();},async put(){throw Error('Unexpected build');}};
  await expect(readAudienceResponse({...freshEnv,DB:{prepare:f.db.prepare.bind(f.db),batch:f.db.batch.bind(f.db)} as D1Database},{token:'spectator-token'},undefined,undefined,{sharedCache:raced})).rejects.toMatchObject({status:404});
 });
 it('checks the actual manifest byte budget in the payload snapshot and never returns an oversized body',async()=>{
  const f=await fixture(),{publication}=await publishV2(f);
  f.beforeNextPublication(async()=>{f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='publications' AND id=?").run(JSON.stringify({...publication,padding:'x'.repeat(PUBLICATION_MANIFEST_MAX_BYTES)}),publication.id);});
  await expect(readAudienceResults(f.env,{token:'spectator-token'})).rejects.toMatchObject({status:503});
  const payload=f.queries.filter(row=>row.query.startsWith('WITH publication_candidate')).at(-1)!;expect(payload.results).toEqual([expect.objectContaining({budget_allowed:0,body:null,own_entries:'[]'})]);
 });
 it('withholds completed v2 output when sharing changes during its read',async()=>{
  const f=await fixture();await publishV2(f);f.afterNextPublication(()=>f.changeEvent({audience:{...f.event.audience!,spectatorSharing:false,spectatorPublished:true}}));
  await expect(readAudienceResults(f.env,{token:'spectator-token'})).rejects.toMatchObject({status:404});
 });
 it('rebuilds a v2 view under current identity settings if they change during calculation',async()=>{
  const f=await fixture();await publishV2(f);await f.changeEvent({spectatorIdentity:'names'});
  f.afterNextPublication(()=>f.changeEvent({spectatorIdentity:'numbers'}));
  const result=await readAudienceResponse(f.env,{token:'spectator-token'});expect(result.status).toBe(200);expect(result.body).not.toContain('Alice');expect(JSON.parse(result.body!).identity).toBe('numbers');
  expect(f.queries.filter(row=>row.query.startsWith('WITH publication_candidate'))).toHaveLength(2);expect(f.queries.some(row=>row.query.startsWith('WITH chosen'))).toBe(false);
 });
 it('rejects unsupported or malformed v2 manifests without falling back to raw live evidence',async()=>{
  const f=await fixture(),{publication}=await publishV2(f);const update=(body:unknown)=>f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='publications' AND id=?").run(JSON.stringify(body),publication.id);
  for(const body of [{...publication,schemaVersion:3},{...publication,results:[{...publication.results[0],visibility:undefined}]},{...publication,eventId:'wrong-event'},{...publication,roundId:'wrong-round'}]){
   update(body);const start=f.queries.length;await expect(readAudienceResults(f.env,{token:'spectator-token'})).rejects.toMatchObject({status:503});expect(f.queries.slice(start).some(row=>row.query.startsWith('WITH chosen'))).toBe(false);
  }
 });
});
