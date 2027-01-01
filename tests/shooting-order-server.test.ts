import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {Hono} from 'hono';
import type {User,Grant,Entry} from '../src/domain/types';
import type {OrderRecord} from '../src/domain/shooting-order';
import {commit,get,site,type Change,type Env} from '../src/server/db';
import {prepareOrderRecords,prepareOwnedOrderRecords,saveOrderSettings,orderSettingsRoutes} from '../src/server/shooting-order';
import type {AppEnv} from '../src/server/index';
import {app} from '../src/server/index';
import * as authentication from '../src/server/auth';

const open:DatabaseSync[]=[];afterEach(()=>open.splice(0).forEach(db=>db.close()));
async function fixture(){
 const sql=new DatabaseSync(':memory:');open.push(sql);
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>void|Promise<void>)|undefined,afterRead:{match:(query:string)=>boolean;run:()=>void|Promise<void>}|undefined,lose=false;
 const queries:string[]=[],batchSizes:number[]=[];
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}async first(){queries.push(this.query);const result=sql.prepare(this.query).get(...this.values)??null;if(afterRead?.match(this.query)){const hook=afterRead;afterRead=undefined;await hook.run();}return result;}async all(){queries.push(this.query);return {success:true,results:sql.prepare(this.query).all(...this.values)};}}
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){batchSizes.push(statements.length);const hook=beforeBatch;beforeBatch=undefined;if(hook)await hook();sql.exec('BEGIN');try{const result=statements.map(s=>({success:true,meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');if(lose){lose=false;throw Error('lost committed response');}return result;}catch(error){try{sql.exec('ROLLBACK');}catch{}throw error;}}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},alice:User={id:'alice',name:'Alice',email:'alice@example.test',roles:['scorer']},bob:User={id:'bob',name:'Bob',email:'bob@example.test',roles:['scorer']};
 for(const user of [owner,alice,bob]){sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(user.id,user.name,user.email,1,0,0);sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));const sid='session-'+user.id;sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run(sid,new Date(Date.now()+3600_000).toISOString(),'token-'+user.id,0,0,user.id);Object.defineProperty(user,'sessionId',{value:sid});}
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-secret'.repeat(4)};
 const seed=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 const event={id:'event',name:'Event',date:'2026-11-23',timezone:'America/Los_Angeles',status:'active',presetId:'rules',presetVersion:1,recordPolicy:'double',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'};
 const round={id:'round',eventId:event.id,name:'Round',ordinal:1,presetId:'rules',presetVersion:1,status:'open',policyDeclarations:[{id:'policy',policy:'double',kind:'initial',effectiveAt:new Date().toISOString(),actorId:owner.id,scope:'whole-round'}]};
 const preset={id:'rules',name:'Rules',version:1,ends:4,arrowsPerEnd:3,marks:[{symbol:'10',points:10,tieOrder:1}],distance:18,unit:'m',face:'40cm',recordPolicy:'double',openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true};
 const entry={id:'entry',eventId:event.id,archerId:'archer',name:'Archer',archerNumber:'1',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,status:'accepted',shootingOrder:false};
 const grant=(user:User,slot:'A'|'B',mode:'digital'|'paper'='digital'):Grant=>({id:'grant-'+user.id,eventId:event.id,roundId:round.id,policyDeclarationId:'policy',userId:user.id,keeperId:user.id,keeperName:user.name,entryIds:[entry.id],slot,mode,actions:['score'],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false});
 await seed([{collection:'events',id:event.id,before:null,body:event},{collection:'rounds',id:round.id,before:null,body:round},{collection:'presets',id:'rules@1',before:null,body:preset},{collection:'entries',id:entry.id,before:null,body:entry}]);
 const assign=async(g:Grant)=>{const state=await site(db),changes=await prepareOrderRecords(db,state,g,owner);await seed([{collection:'grants',id:g.id,before:await get(db,1,'grants',g.id),body:g},...changes]);return changes;};
 const command=async(g:Grant,extra:Record<string,unknown>)=>({commandId:crypto.randomUUID(),siteId:(await site(db)).site_id,generation:1,grantId:g.id,entryId:entry.id,...extra});
 const count=()=>Number((sql.prepare('SELECT COUNT(*) AS n FROM mutations').get() as {n:number}).n);
 return {sql,db,env,owner,alice,bob,grant,assign,command,seed,count,queries,batchSizes,before:(hook:()=>void|Promise<void>)=>{beforeBatch=hook;},afterRead:(match:(query:string)=>boolean,run:()=>void|Promise<void>)=>{afterRead={match,run};},lose:()=>{lose=true;}};
}

describe('durable keeper shooting order settings',()=>{
 it('prepares a missing legacy record idempotently under current owned access',async()=>{
  const f=await fixture(),grant=f.grant(f.alice,'A');await f.assign(grant);
  await saveOrderSettings(f.env,f.alice,await f.command(grant,{preference:{expectedVersion:0,enabled:true}}));
  f.sql.prepare("DELETE FROM aggregates WHERE collection='orderRecords' AND keeper_id='alice'").run();
  const request={siteId:(await site(f.db)).site_id,generation:1,grantId:grant.id,entryId:'entry'};
  const first=await prepareOwnedOrderRecords(f.env,f.alice,request);
  expect(first.record.history[0]).toMatchObject({enabled:false});
  const count=f.count();expect(await prepareOwnedOrderRecords(f.env,f.alice,request)).toEqual(first);expect(f.count()).toBe(count);
  const route=new Hono<AppEnv>();route.use('*',async(c,next)=>{c.set('user',f.alice);await next();});orderSettingsRoutes(route);
  const response=await route.request('/api/scoring/order-records/prepare',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request)},f.env);
  expect(response.status).toBe(200);expect(await response.json()).toEqual(first);expect(f.count()).toBe(count);
  await expect(prepareOwnedOrderRecords(f.env,f.bob,request)).rejects.toMatchObject({status:403});
  await f.seed([{collection:'grants',id:grant.id,before:await get(f.db,1,'grants',grant.id),body:{...grant,revoked:true}}]);
  await expect(prepareOwnedOrderRecords(f.env,f.alice,request)).rejects.toMatchObject({status:403});
 });
 it('prepares a 1000-entry legacy assignment in batches of at most 100 and recovers a lost response',async()=>{
  const f=await fixture(),base=f.grant(f.alice,'A');
  const entries=Array.from({length:1000},(_,i):Entry=>({id:i===0?'entry':`legacy-${i}`,eventId:'event',archerId:`archer-${i}`,name:`Archer ${i+1}`,archerNumber:String(i+1),bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,status:'accepted',shootingOrder:i%2===0}));
  for(let offset=0;offset<entries.length;offset+=100){const chunk=entries.slice(offset,offset+100).filter(entry=>entry.id!=='entry');if(chunk.length)await f.seed(chunk.map(body=>({collection:'entries',id:body.id,before:null,body})));}
  const grant={...base,entryIds:entries.map(entry=>entry.id)};
  await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
  const request={siteId:(await site(f.db)).site_id,generation:1,grantId:grant.id,entryId:'entry'};
  f.batchSizes.length=0;f.lose();
  await expect(prepareOwnedOrderRecords(f.env,f.alice,request)).rejects.toThrow('lost committed response');
  const retry=await prepareOwnedOrderRecords(f.env,f.alice,request);
  expect(retry).toMatchObject({remaining:true,remainingCount:800,record:{entryId:'entry'}});
  let result=retry;
  while(result.remaining)result=await prepareOwnedOrderRecords(f.env,f.alice,request);
  expect(result.remainingCount).toBe(0);
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection='orderRecords' AND deleted=0").get()).toEqual({n:1000});
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection='orderRecords' AND deleted=0 AND json_extract(body,'$.history[0].enabled')=1").get()).toEqual({n:0});
  expect(f.batchSizes).toHaveLength(10);
  expect(Math.max(...f.batchSizes)).toBeLessThanOrEqual(204);
  expect(f.batchSizes.every(size=>size>=4)).toBe(true);
  await f.seed([{collection:'grants',id:grant.id,before:await get<Grant>(f.db,1,'grants',grant.id),body:{...grant,revoked:true}}]);
  await expect(prepareOwnedOrderRecords(f.env,f.alice,request)).rejects.toMatchObject({status:403});
 });
 it('retries the remaining count when the grant expands after the preparation commit',async()=>{
  const f=await fixture(),grant=f.grant(f.alice,'A');await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
  const request={siteId:(await site(f.db)).site_id,generation:1,grantId:grant.id,entryId:'entry'};
  let siteReads=0;
  f.afterRead(query=>query==='SELECT * FROM site WHERE id=1'&&++siteReads===2,async()=>{
   const before=(await get<Grant>(f.db,1,'grants',grant.id))!;
   const added:Entry={id:'entry-expanded',eventId:'event',archerId:'archer-expanded',name:'Expanded Archer',archerNumber:'2',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,status:'accepted',shootingOrder:false};
   await f.seed([{collection:'entries',id:added.id,before:null,body:added},{collection:'grants',id:grant.id,before,body:{...grant,entryIds:[...grant.entryIds,added.id]}}]);
  });
  const result=await prepareOwnedOrderRecords(f.env,f.alice,request);
  expect(result).toMatchObject({remaining:false,remainingCount:0,record:{entryId:'entry'}});
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection='orderRecords' AND deleted=0").get()).toEqual({n:2});
 });
 it('snapshots only the assigned digital keeper preference and leaves the record unchanged on a grant edit',async()=>{
  const f=await fixture(),a=f.grant(f.alice,'A'),b=f.grant(f.bob,'B');await f.assign(a);
  const pref=await saveOrderSettings(f.env,f.alice,await f.command(a,{preference:{expectedVersion:0,enabled:true}}));expect(pref.preference).toMatchObject({keeperId:'alice',archerId:'archer',enabled:true,revision:1});
  const changes=await f.assign(b);expect(changes).toHaveLength(1);expect((changes[0].body as OrderRecord).history[0]).toMatchObject({enabled:false});
  const aRow=await get<OrderRecord>(f.db,1,'orderRecords',(await prepareOrderRecords(f.db,await site(f.db),a,f.owner))[0]?.id??(await f.db.prepare("SELECT id FROM aggregates WHERE collection='orderRecords' AND keeper_id='alice'").first<{id:string}>())!.id);
  expect(aRow?.body.history[0].enabled).toBe(false);
  const edit={...a,expiresAt:new Date(Date.now()+7200_000).toISOString()};expect(await f.assign(edit)).toEqual([]);
  expect((await get<OrderRecord>(f.db,1,'orderRecords',aRow!.id))!.body).toEqual(aRow!.body);
  const newEntry={id:'entry-2',eventId:'event',archerId:'archer',name:'Archer',archerNumber:'2',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,status:'accepted',shootingOrder:false};
  await f.seed([{collection:'entries',id:newEntry.id,before:null,body:newEntry}]);const expanded={...a,entryIds:['entry','entry-2']};const added=await f.assign(expanded);expect(added).toHaveLength(1);expect((added[0].body as OrderRecord).history[0]).toMatchObject({enabled:true,preference:{id:pref.preference!.id,revision:1,enabled:true}});
 });
 it('blocks a conflicting paper order and saved receipt but retains digital and separate paper entries',async()=>{
  const f=await fixture(),digital=f.grant(f.alice,'A');
  const second={...(await get<Entry>(f.db,1,'entries','entry'))!.body,id:'second',archerNumber:'2'};
  await f.seed([{collection:'entries',id:second.id,before:null,body:second}]);
  const paper={...f.grant(f.bob,'B','paper'),userId:f.alice.id,entryIds:['entry','second']};
  await f.assign(paper);
  const cmd=await f.command(paper,{round:{expectedVersion:1,firstEnd:1,enabled:true}});
  await saveOrderSettings(f.env,f.alice,cmd);
  await f.assign(digital);
  const count=f.count();
  const request={siteId:cmd.siteId,generation:cmd.generation,grantId:paper.id,entryId:'entry'};
  await expect(prepareOwnedOrderRecords(f.env,f.alice,request)).rejects.toMatchObject({status:403});
  await expect(saveOrderSettings(f.env,f.alice,cmd)).rejects.toMatchObject({status:403});
  await expect(saveOrderSettings(f.env,f.alice,await f.command(paper,{round:{expectedVersion:2,firstEnd:1,enabled:false}}))).rejects.toMatchObject({status:403});
  expect(f.count()).toBe(count);
  await expect(prepareOwnedOrderRecords(f.env,f.alice,{...request,grantId:digital.id})).resolves.toMatchObject({record:{slot:'A'}});
  await expect(prepareOwnedOrderRecords(f.env,f.alice,{...request,entryId:'second'})).resolves.toMatchObject({record:{slot:'B',entryId:'second'},remainingCount:0});
 });
 it('keeps paper false, does not infer a preference for an older score, and rejects missing legacy records',async()=>{
  const f=await fixture(),digital=f.grant(f.alice,'A'),paper=f.grant(f.bob,'B','paper');await f.assign(digital);
  await saveOrderSettings(f.env,f.alice,await f.command(digital,{preference:{expectedVersion:0,enabled:true}}));
  const paperChanges=await f.assign(paper);expect((paperChanges[0].body as OrderRecord).history[0]).toMatchObject({enabled:false});
  const existing={id:'old',eventId:'event',roundId:'round',entryId:'entry',keeperId:'alice',slot:'A',source:'digital',end:1,receivedAt:new Date().toISOString()};
  await f.seed([{collection:'scores',id:'old',before:null,body:existing}]);
  f.sql.prepare("DELETE FROM aggregates WHERE collection='orderRecords' AND keeper_id='alice'").run();
  const restored=await prepareOrderRecords(f.db,await site(f.db),digital,f.owner);expect((restored[0].body as OrderRecord).history[0]).toMatchObject({enabled:false});
  await expect(saveOrderSettings(f.env,f.alice,await f.command(digital,{round:{expectedVersion:0,firstEnd:2,enabled:true}}))).rejects.toMatchObject({status:409});
 });
 it('appends future changes, checks received ends and CAS versions, and replays exact lost responses',async()=>{
  const f=await fixture(),a=f.grant(f.alice,'A');await f.assign(a);
  const input=await f.command(a,{round:{expectedVersion:1,firstEnd:2,enabled:true}});f.lose();const first=await saveOrderSettings(f.env,f.alice,input);expect(first.record?.history).toHaveLength(2);expect(first.record?.history[1]).toMatchObject({firstEnd:2,enabled:true});
  const before=f.count();expect(await saveOrderSettings(f.env,f.alice,input)).toEqual(first);expect(f.count()).toBe(before);
  await expect(saveOrderSettings(f.env,f.alice,{...input,round:{expectedVersion:2,firstEnd:3,enabled:false}})).rejects.toMatchObject({status:409});
  await expect(saveOrderSettings(f.env,f.alice,await f.command(a,{round:{expectedVersion:1,firstEnd:3,enabled:false}}))).rejects.toMatchObject({status:409});
  await f.seed([{collection:'scores',id:'received',before:null,body:{id:'received',eventId:'event',roundId:'round',entryId:'entry',keeperId:'alice',slot:'A',source:'digital',end:3,receivedAt:new Date().toISOString()}}]);
  await expect(saveOrderSettings(f.env,f.alice,await f.command(a,{round:{expectedVersion:2,firstEnd:3,enabled:false}}))).rejects.toMatchObject({status:409});
  await expect(saveOrderSettings(f.env,f.alice,await f.command(a,{round:{expectedVersion:2,firstEnd:5,enabled:false}}))).rejects.toMatchObject({status:409});
 });
 it('denies other keepers, revoked grants and sessions expired during commit; the route returns the receipt',async()=>{
  const f=await fixture(),a=f.grant(f.alice,'A'),b=f.grant(f.bob,'B');await f.assign(a);await f.assign(b);
  const input=await f.command(a,{preference:{expectedVersion:0,enabled:true}});
  await expect(saveOrderSettings(f.env,f.bob,input)).rejects.toMatchObject({status:403});
  f.before(()=>{f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').run('2000-01-01T00:00:00.000Z','session-alice');});
  await expect(saveOrderSettings(f.env,f.alice,input)).rejects.toMatchObject({status:403});expect(f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection IN ('orderPreferences','orderChanges')").get()).toEqual({n:0});
  f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').run(new Date(Date.now()+3600_000).toISOString(),'session-alice');
  const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',f.alice);await next();});orderSettingsRoutes(app);
  const response=await app.request('/api/scoring/order-settings',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)},f.env);expect(response.status).toBe(200);expect((await response.json() as {id:string}).id).toBe(input.commandId);
  await f.seed([{collection:'grants',id:a.id,before:await get(f.db,1,'grants',a.id),body:{...a,revoked:true}}]);
  await expect(saveOrderSettings(f.env,f.alice,input)).rejects.toMatchObject({status:403});
 });
 it('fences a concurrent site change and denies an old generation before reading other scopes',async()=>{
  const f=await fixture(),a=f.grant(f.alice,'A');await f.assign(a);
  const input=await f.command(a,{preference:{expectedVersion:0,enabled:true}}),before=f.count();
  f.before(async()=>{const row=await get<Entry>(f.db,1,'entries','entry');await f.seed([{collection:'entries',id:'entry',before:row,body:{...row!.body,shootingOrder:true}}]);});
  await expect(saveOrderSettings(f.env,f.alice,input)).rejects.toMatchObject({status:409});expect(f.count()).toBe(before+1);
  await expect(saveOrderSettings(f.env,f.alice,{...input,generation:2})).rejects.toMatchObject({status:409});
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection='orderChanges'").get()).toEqual({n:0});
 });
 it('rechecks a replay after the receipt read if its grant is revoked',async()=>{
  const f=await fixture(),a=f.grant(f.alice,'A');await f.assign(a);const input=await f.command(a,{preference:{expectedVersion:0,enabled:true}});
  await saveOrderSettings(f.env,f.alice,input);const before=f.count();
  f.afterRead(query=>query.includes("a.collection='orderChanges'"),async()=>{await f.seed([{collection:'grants',id:a.id,before:await get<Grant>(f.db,1,'grants',a.id),body:{...a,revoked:true}}]);});
  await expect(saveOrderSettings(f.env,f.alice,input)).rejects.toMatchObject({status:403});expect(f.count()).toBe(before+1);
 });
 it('does not adopt a new preference when a prior same-scope grant exists',async()=>{
  const f=await fixture(),a=f.grant(f.alice,'A');await f.assign(a);
  await saveOrderSettings(f.env,f.alice,await f.command(a,{preference:{expectedVersion:0,enabled:true}}));
  f.sql.prepare("DELETE FROM aggregates WHERE collection='orderRecords' AND keeper_id='alice'").run();
  const replacement={...a,id:'replacement'};const changes=await prepareOrderRecords(f.db,await site(f.db),replacement,f.owner);
  expect((changes[0].body as OrderRecord).history[0]).toMatchObject({enabled:false});
 });
 it('separates old and new entries for the same archer and keeps preparation reads bounded',async()=>{
  const f=await fixture(),a=f.grant(f.alice,'A');await f.assign(a);
  await saveOrderSettings(f.env,f.alice,await f.command(a,{preference:{expectedVersion:0,enabled:true}}));
  f.sql.prepare("DELETE FROM aggregates WHERE collection='orderRecords' AND keeper_id='alice'").run();
  const siblings=Array.from({length:80},(_,i):Entry=>({id:`entry-${i}`,eventId:'event',archerId:'archer',name:'Archer',archerNumber:String(i+2),bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,status:'accepted',shootingOrder:false}));
  await f.seed(siblings.map(body=>({collection:'entries',id:body.id,before:null,body})));
  const replacement={...a,id:'replacement',entryIds:['entry',...siblings.map(e=>e.id)]};
  const state=await site(f.db);f.queries.length=0;
  const changes=await prepareOrderRecords(f.db,state,replacement,f.owner);
  expect(changes).toHaveLength(81);
  expect((changes.find(change=>(change.body as OrderRecord).entryId==='entry')!.body as OrderRecord).history[0].enabled).toBe(false);
  expect((changes.find(change=>(change.body as OrderRecord).entryId==='entry-0')!.body as OrderRecord).history[0].enabled).toBe(true);
  expect(f.queries.length).toBeLessThanOrEqual(8);
 });
 it.each(['digital','paper'] as const)('blocks one account on opposite admin grants with %s first',async first=>{
  const f=await fixture(),digital=f.grant(f.alice,'A');
  const paper={...f.grant(f.alice,'B','paper'),id:'transcribe-b',keeperId:f.bob.id};
  const [prior,candidate]=first==='digital'?[digital,paper]:[paper,digital];
  const post=(item:Grant)=>app.request('/api/admin/grants',{method:'POST',headers:{Origin:'https://app.test','Content-Type':'application/json'},body:JSON.stringify({item})},{...f.env,APP_ORIGIN:'https://app.test'});
  vi.spyOn(console,'info').mockImplementation(()=>{});
  vi.spyOn(authentication,'currentUser').mockResolvedValue(f.owner);
  try{
   const granted=await post(prior);expect(granted.status,await granted.clone().text()).toBe(200);
   const count=f.count(),rejected=await post(candidate);
   expect(rejected.status).toBe(400);
   expect(await rejected.json()).toMatchObject({error:'A keeper cannot enter the other record.'});
   expect(f.count()).toBe(count);
   expect(await get(f.db,1,'grants',candidate.id)).toBeNull();
   const valid=await post(first==='digital'?{...paper,userId:f.owner.id}:f.grant(f.owner,'A'));
   expect(valid.status,await valid.clone().text()).toBe(200);
  }finally{vi.restoreAllMocks();}
 });
 it('keeps a legacy admin grant source fixed instead of creating a second source record',async()=>{
  const f=await fixture(),grant=f.grant(f.alice,'A');await f.assign(grant);
  const before=(await get<Grant>(f.db,1,'grants',grant.id))!;
  vi.spyOn(console,'info').mockImplementation(()=>{});
  vi.spyOn(authentication,'currentUser').mockResolvedValue(f.owner);
  try{
   const response=await app.request('/api/admin/grants',{method:'POST',headers:{Origin:'https://app.test','Content-Type':'application/json'},body:JSON.stringify({item:{...before.body,mode:'paper',_version:before.version}})},{...f.env,APP_ORIGIN:'https://app.test'});
   expect(response.status,await response.clone().text()).toBe(400);
   expect(await response.json()).toMatchObject({error:'To change who or what this is for, revoke it and create a new one.'});
   expect((await get<Grant>(f.db,1,'grants',grant.id))!.body.mode).toBe('digital');
   expect(f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection='orderRecords'").get()).toEqual({n:1});
  }finally{vi.restoreAllMocks();}
 });
});
