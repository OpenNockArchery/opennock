import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {serializeSignedCookie} from 'better-call';
import type {Grant,Health,Round,ScoreEnd} from '../src/domain/types';
import {rawBootstrap} from '../src/server/access';
import {commit,get as read,hash,site,type Env} from '../src/server/db';
import {app} from '../src/server/index';
import {exportBundle,type Bundle} from '../src/server/portability';
import {eventReviewFixture} from './event-review-fixture';

beforeEach(()=>{vi.spyOn(console,'info').mockImplementation(()=>{});});
afterEach(()=>{vi.restoreAllMocks();});

const previousExport='2026-01-01T00:00:00.000Z';
const privateReason='Confidential correction details';
async function fixture(){
 const f=await eventReviewFixture(),origin='https://admin.example.test';
 f.sql.prepare('UPDATE site SET initialized=1,last_export_at=?').run(previousExport);
 const cookie=(await serializeSignedCookie('__Secure-better-auth.session_token','token-owner',f.env.BETTER_AUTH_SECRET,{httpOnly:true,secure:true,path:'/'})).split(';')[0]!;
 const bytes=new TextEncoder().encode('Original scorecard'),file={
  id:'original',kind:'scorecard',eventId:f.event.id,entryId:f.entry.id,roundId:f.round.id,slot:'B',
  actorId:f.other.id,objectKey:'original.png',bytes:bytes.length,hash:await hash(bytes.buffer)
 };
 expect(await commit(f.db,await site(f.db),f.owner,[{collection:'evidence',id:file.id,before:null,body:file}],
  {kind:'score-correction',entryId:f.entry.id,after:f.score('B'),reason:privateReason})).toBe(true);
 const grant:Grant={id:'keeper',eventId:f.event.id,roundId:f.round.id,userId:f.owner.id,keeperId:f.owner.id,keeperName:f.owner.name,
  entryIds:[f.entry.id],slot:'A',actions:['score'],mode:'digital',expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false};
 const assign=(changes:Partial<Grant>={})=>f.seed([{collection:'grants',id:grant.id,before:null,body:{...grant,...changes}}]);
 // Delay exactly one return from storage after its payload has been read.
 let duringRead:(()=>Promise<void>)|undefined;
 const metricQueries:string[]=[];
 async function pause(){const fn=duringRead;duringRead=undefined;await fn?.();}
 // Better Auth also consumes D1 metadata on SELECTs.
 function instrument(query:string,statement:D1PreparedStatement):D1PreparedStatement{
  const bind=statement.bind.bind(statement),all=statement.all.bind(statement);
  return Object.assign(statement,{
   bind:(...values:unknown[])=>instrument(query,bind(...values)),
   async all(){
    const result=await all();
    if(/FROM operations WHERE generation=\? GROUP BY status|FROM metrics ORDER BY/.test(query))metricQueries.push(query);
    if(query.includes('FROM metrics ORDER BY'))await pause();
    if(/FROM audit\s/.test(query)&&!query.includes('mutation_id IN'))await pause();
    return {...result,meta:{changes:0,last_row_id:0}};
   }
  });
 }
 const db={...f.db,prepare:(query:string)=>instrument(query,f.db.prepare(query)),
  async exec(query:string){f.sql.exec(query);return {count:1,duration:0};},
  async batch<T>(statements:D1PreparedStatement[]){
   if(statements.every(s=>/^(SELECT|PRAGMA)/.test((s as D1PreparedStatement&{query:string}).query)))return Promise.all(statements.map(s=>s.all<T>()));
   return f.db.batch<T>(statements);
  }
 } as D1Database;
 const get=vi.fn(async(key:string)=>{
  expect(key).toBe(file.objectKey);
  return {arrayBuffer:async()=>{await pause();return bytes.buffer;}};
 });
 const env:Env={...f.env,DB:db,EVIDENCE:{get} as unknown as R2Bucket,APP_ENV:'local',APP_ORIGIN:origin};
 const request=(path:string)=>app.fetch(new Request(origin+path,{headers:{Cookie:cookie}}),env);
 return {...f,env,request,get,assign,file,metricQueries,during:(fn:()=>Promise<void>)=>{duringRead=fn;}};
}

const limited={status:'limited',database:'ok',build:'local'};
describe('administrative reads',()=>{
 it('allows the original administrator to read only a selected history and export a single copy of each asset',async()=>{
  const f=await fixture();
  const audit=await f.request('/api/audit?entryId=entry');
  expect(audit.status).toBe(200);expect(await audit.json()).toMatchObject({items:[{reason:privateReason,after:{id:'score-B'}}]});
  expect(await (await f.request('/api/audit?entryId=other')).json()).toEqual({items:[]});
  // Older saves of an author-private comparison stored its contents. They stay hidden.
  f.sql.prepare("UPDATE audit SET kind='coaching-comparison-saved' WHERE entry_id='entry'").run();
  const [saved]=(await (await f.request('/api/audit?entryId=entry')).json() as {items:Record<string,unknown>[]}).items;
  expect(saved).toMatchObject({kind:'coaching-comparison-saved',reason:null});
  expect(saved).not.toHaveProperty('before');expect(saved).not.toHaveProperty('after');
  f.sql.prepare("UPDATE audit SET kind='score-correction' WHERE entry_id='entry'").run();
  const response=await f.request('/api/export');
  expect(response.status).toBe(200);
  const bundle=await response.json() as Bundle,head=await site(f.db);
  expect(bundle.revision).toBe(head.revision);expect(bundle.evidenceFiles).toMatchObject([{id:f.file.id,hash:f.file.hash}]);
  expect(head.last_export_at).not.toEqual(previousExport);expect(f.get).toHaveBeenCalledTimes(1);
 });

 it('never includes files added after the authorized projection',async()=>{
  const f=await fixture(),snapshot=await rawBootstrap(f.db,await site(f.db),f.owner);
  await f.assign();
  await f.seed([{collection:'evidence',id:'new',before:null,body:{...f.file,id:'new',objectKey:'later.png'}}]);
  await expect(exportBundle(f.env,f.owner,snapshot)).rejects.toMatchObject({status:409});
  expect(f.get).toHaveBeenCalledTimes(1);expect((await site(f.db)).last_export_at).toBe(previousExport);
 });

 for(const path of ['/api/export','/api/audit?entryId=entry','/api/health']){
  it(path+' withholds data when the administrator becomes an independent keeper during the read',async()=>{
   const f=await fixture();f.during(f.assign);
   const response=await f.request(path),text=await response.text();
   expect(text).not.toContain(privateReason);expect(response.headers.get('Content-Disposition')).toBeNull();
   if(path==='/api/health')expect(JSON.parse(text)).toEqual(limited);
   else expect(response.status).toBe(403);
   expect((await site(f.db)).last_export_at).toBe(previousExport);
  });
  it.each(["site_id='new-workspace'","generation=generation+1"])(path+' never mixes in a workspace replaced during the read (%s)',async(change)=>{
   const f=await fixture(),before=await site(f.db);
   f.during(async()=>{f.sql.exec('UPDATE site SET '+change);});
   const response=await f.request(path),text=await response.text(),after=await site(f.db);
   expect([after.site_id,after.generation]).not.toEqual([before.site_id,before.generation]);
   // The answer is the one a new request gets.
   expect(response.status).toBe(200);
   const fresh=await f.request(path),same=(value:string)=>value.replace(/"(createdAt|checksum|lastExportAt)":"[^"]*"|"requests":\[.*?\]/g,'');
   expect(same(text)).toBe(same(await fresh.text()));
  });
  it.each([
   ['logout','DELETE FROM "session" WHERE id=\'session-owner\''],
   ['session expiry','UPDATE "session" SET expiresAt=0 WHERE id=\'session-owner\''],
   ['membership removal',"UPDATE members SET active=0 WHERE user_id='owner'"],
   ['role change',`UPDATE members SET roles='["scorer"]' WHERE user_id='owner'`]
  ])(path+' rechecks %s even without a journal change',async(_,sql)=>{
   const f=await fixture(),before=await site(f.db);
   f.during(async()=>{f.sql.exec(sql);});
   const response=await f.request(path);
   expect(response.status).toBe(403);expect(await response.text()).not.toContain(privateReason);
   expect(response.headers.get('Content-Disposition')).toBeNull();
   expect(await site(f.db)).toEqual(before);
  });
 }
});

describe('system health during independent scoring',()=>{
 it.each([0,1,2])('returns only service state with %i received records',async(count)=>{
  const f=await fixture();
  for(const slot of (['A','B'] as const).slice(0,2-count)){
   const id=f.score(slot).id,before=await read(f.db,1,'scores',id);
   await f.seed([{collection:'scores',id,before,body:before!.body,deleted:true}]);
  }
  await f.assign();
  const response=await f.request('/api/health');
  expect(response.status).toBe(200);expect(await response.json()).toEqual(limited);
  expect(f.metricQueries).toEqual([]);
  expect((await site(f.db)).last_export_at).toBe(previousExport);
 });

 it('keeps independent history hidden after a single-record ruling, then restores the full view after revocation',async()=>{
  const f=await fixture();await f.assign();
  const before=await read<Round>(f.db,1,'rounds',f.round.id);
  const ruling={...f.round.policyDeclarations[0],id:'reviewed',policy:'single',kind:'ruling',reason:'Reviewed round'};
  await f.seed([{collection:'rounds',id:f.round.id,before,body:{...f.round,policyDeclarations:[...f.round.policyDeclarations,ruling]}}]);
  expect(await (await f.request('/api/health')).json()).toEqual(limited);
  const grant=await read<Grant>(f.db,1,'grants','keeper');
  await f.seed([{collection:'grants',id:'keeper',before:grant,body:{...grant!.body,revoked:true}}]);
  const response=await f.request('/api/health');
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({requests:expect.any(Array),alerts:expect.any(Array),lastExportAt:previousExport,evidenceBytes:f.file.bytes});
 });

 it.each([{expiresAt:'2000-01-01T00:00:00Z'},{actions:['correct'] as Grant['actions']}])('keeps diagnostics available without an active scoring task (%j)',async(grant)=>{
  const f=await fixture();await f.assign(grant);
  const before=await read<ScoreEnd>(f.db,1,'scores','score-B');
  await f.seed([{collection:'scores',id:'score-B',before,body:{...before!.body,conflict:true}}]);
  const health=await (await f.request('/api/health')).json() as Health;
  expect(health.status).toBe('attention');expect(health.conflicts).toBe(1);
  expect(health.alerts.map(a=>a.code)).toContain('SCORE_CONFLICTS');
 });
});
