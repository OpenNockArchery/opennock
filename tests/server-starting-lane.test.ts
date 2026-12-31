import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {Hono} from 'hono';
import {afterEach,describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {Entry,Grant,LaneVisit,Round,User} from '../src/domain/types';
import type {AppEnv} from '../src/server/index';
import {startingLaneRoutes} from '../src/server/starting-lane';
import {commit,get,list,site,type Env} from '../src/server/db';

const databases:DatabaseSync[]=[];afterEach(()=>{for(const sql of databases.splice(0))sql.close();});
async function fixture(scope:'event'|'legacy'|'other'){
  const sql=new DatabaseSync(':memory:');databases.push(sql);for(const migration of ['0001_initial.sql','0002_operation_journal.sql'])sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){return new Statement(this.query,values);}async first(){return sql.prepare(this.query).get(...this.values)??null;}async all(){return {results:sql.prepare(this.query).all(...this.values)};}}
  const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){sql.exec('BEGIN');try{const results=statements.map(statement=>({meta:{changes:Number(sql.prepare(statement.query).run(...statement.values).changes)}}));sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
  const user:User={id:'lane-official',name:'Synthetic official',email:'official@example.test',roles:['scorer']};sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  const data=createSampleData('starting-lane'),event=data.events[0],preset=data.presets[0],entry:Entry={...data.entries[0],groupId:null,laneId:null};
  const round:Round={id:event.id,eventId:event.id,name:'Round 1',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',policyDeclarations:[{id:'policy',policy:'single',kind:'initial',scope:'whole-round',effectiveAt:'2026-11-21T00:00:00Z',actorId:user.id}]};
  const grant:Grant={id:'task',userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,...(scope==='event'?{}:{roundId:scope==='legacy'?event.id:'round-2'}),entryIds:[entry.id],slot:'A',actions:['assign-lane'],revoked:false,expiresAt:'2099-01-01T00:00:00Z'};
  expect(await commit(db,await site(db),user,[{collection:'events',id:event.id,before:null,body:event},{collection:'rounds',id:round.id,before:null,body:round},{collection:'rounds',id:'round-2',before:null,body:{...round,id:'round-2',ordinal:2,name:'Round 2'}},{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},{collection:'entries',id:entry.id,before:null,body:entry},{collection:'grants',id:grant.id,before:null,body:grant},{collection:'lanes',id:'lane',before:null,body:{id:'lane',name:'Lane',distance:18,unit:'m',face:'40 cm'}}])).toBe(true);
  const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)},app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',user);await next();});startingLaneRoutes(app);
  const request=(laneId='lane',reason='Prepare the starting lane.')=>app.request('/api/starting-lane',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({entryId:entry.id,expectedVersion:1,laneId,reason})},env);
  return {db,entry,request};
}
describe('starting lane authority',()=>{
  it('does not let an explicit later-round delegate change legacy starting context',async()=>{
    const f=await fixture('other'),before=await get<Entry>(f.db,1,'entries',f.entry.id);expect((await f.request()).status).toBe(403);expect(await get<Entry>(f.db,1,'entries',f.entry.id)).toEqual(before);expect(await list(f.db,1,'laneVisits')).toEqual([]);
  });
  it.each(['event','legacy'] as const)('permits %s-scoped starting lane authority and records the legacy round',async scope=>{
    const f=await fixture(scope);expect((await f.request()).status).toBe(200);expect((await get<Entry>(f.db,1,'entries',f.entry.id))!.body.laneId).toBe('lane');expect(await list<LaneVisit>(f.db,1,'laneVisits')).toMatchObject([{roundId:f.entry.eventId,laneId:'lane',entryId:f.entry.id}]);
  });
  it('gives a retried assignment its original receipt without repeating it',async()=>{
    const f=await fixture('event'),first=await (await f.request()).json(),visits=await list(f.db,1,'laneVisits'),again=await f.request();
    expect(again.status).toBe(200);expect(await again.json()).toEqual(first);expect(await list(f.db,1,'laneVisits')).toEqual(visits);
    expect((await get<Entry>(f.db,1,'entries',f.entry.id))!.version).toBe(2);expect((await f.request('other lane')).status).toBe(409);expect((await f.request('lane','Another reason.')).status).toBe(409);
  });
});
