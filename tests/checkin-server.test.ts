import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {readCheckers,saveArrival,saveEquipment} from '../src/server/check-in';
import {commit,get,list,site,type Env} from '../src/server/db';
import {archerCheckIn,arrivalKey,checkInArchers,checkInCounts,checkInStatus} from '../src/domain/checkin';
import {createSampleData} from '../src/domain/seed';
import type {Arrival,Entry,Event,Grant,User} from '../src/domain/types';
const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});
async function fixture(grantPatch:Partial<Grant>={}){
  const sql=new DatabaseSync(':memory:');databases.push(sql);
  sql.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));
  let nextBatch:(()=>Promise<void>)|undefined;
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
    bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit exceeded');return new Statement(this.query,values);}
    async first(){return sql.prepare(this.query).get(...this.values)??null;}
    async all(){return {results:sql.prepare(this.query).all(...this.values)};}
  }
  const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
    const before=nextBatch;nextBatch=undefined;if(before)await before();sql.exec('BEGIN');
    try{const results=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');return results;}
    catch(error){sql.exec('ROLLBACK');throw error;}
  }} as unknown as D1Database;
  const admin:User={id:'owner',name:'Synthetic owner',email:'owner@example.test',roles:['admin']};
  const checker:User={id:'checker',name:'Synthetic checker',email:'checker@example.test',roles:['scorer']};
  for(const user of [admin,checker])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  const sample=createSampleData('check-in-server');
  const event:Event={...sample.events[0],checkIn:{required:true,checklist:[{id:'safe',label:'Basic equipment check',required:true}]}};
  const first:Entry={...sample.entries[0],bow:'Recurve'};
  const second:Entry={...first,id:'second-bow',bow:'Compound',archerNumber:'12',checkIn:{arrived:false,bow:'Compound',arrowsBrought:9,ready:true,checks:{safe:true},needsReview:false,notes:'Separate compound check',actorId:'earlier-checker',at:'2026-11-20T10:00:00.000Z'}};
  const grant:Grant={id:'check-in-grant',userId:checker.id,keeperId:checker.id,keeperName:checker.name,eventId:event.id,entryIds:[first.id],slot:'A',actions:['check-in'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false,...grantPatch};
  const state=await site(db);
  expect(await commit(db,state,admin,[{collection:'events',id:event.id,before:null,body:event},{collection:'entries',id:first.id,before:null,body:first},{collection:'entries',id:second.id,before:null,body:second},{collection:'grants',id:grant.id,before:null,body:grant}])).toBe(true);
  const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
  const arrival={eventId:event.id,archerId:first.archerId,arrived:true,notes:'Shared arrival',expectedVersion:0};
  const equipment={entryId:first.id,expectedVersion:1,bow:first.bow,arrowsBrought:12,ready:true,checks:{safe:true},notes:'Confirmed first bow'};
  const counts=()=>['mutations','journal','audit','aggregates'].map(table=>Number(sql.prepare(`SELECT COUNT(*) n FROM ${table}`).get()!.n));
  return {sql,db,env,admin,checker,event,first,second,grant,arrival,equipment,counts,beforeNextCommit:(action:()=>Promise<void>)=>{nextBatch=action;}};
}
describe('durable check-in commands',()=>{
  it('records one shared arrival and separate equipment without changing the sibling or its audit attribution',async()=>{
    const f=await fixture(),initialFirst=await get<Entry>(f.db,1,'entries',f.first.id),initialSecond=await get<Entry>(f.db,1,'entries',f.second.id);
    const received=await saveArrival(f.env,f.checker,f.arrival);
    expect(received.arrival).toMatchObject({id:arrivalKey(f.event.id,f.first.archerId),actorId:f.checker.id,_version:1,arrived:true});
    expect(await get(f.db,1,'entries',f.first.id)).toEqual(initialFirst);
    expect(await get(f.db,1,'entries',f.second.id)).toEqual(initialSecond);
    const updated=await saveEquipment(f.env,f.checker,f.equipment);
    expect(updated.entry._version).toBe(2);expect(updated.entry.checkIn).toMatchObject({arrowsBrought:12,ready:true,actorId:f.checker.id});
    expect(await get(f.db,1,'entries',f.second.id)).toEqual(initialSecond);
    const arrivals=await list<Arrival>(f.db,1,'arrivals');expect(arrivals).toHaveLength(1);
    expect(checkInStatus(updated.entry,f.event,arrivals[0]).readyForParticipation).toBe(true);
    expect(checkInStatus(initialSecond!.body,f.event,arrivals[0]).readyForParticipation).toBe(true);
    const audits=f.sql.prepare('SELECT kind,actor_id,entry_id,before_json,after_json FROM audit ORDER BY rowid').all();
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({kind:'arrival-checked',actor_id:f.checker.id,entry_id:null});
    expect(audits[1]).toMatchObject({kind:'equipment-checked',actor_id:f.checker.id,entry_id:f.first.id,before_json:null});
    expect(JSON.parse(String(audits[1]!.after_json))).toMatchObject({bow:'Recurve',arrowsBrought:12});
    const before=await get<Entry>(f.db,1,'entries',f.first.id);
    await saveArrival(f.env,f.checker,{...f.arrival,arrived:false,expectedVersion:1});
    expect(await get(f.db,1,'entries',f.first.id)).toEqual(before);
    expect((await list<Arrival>(f.db,1,'arrivals'))[0].arrived).toBe(false);
  });
  it('requires explicit active check-in authority for the affected entry',async()=>{
    for(const patch of [{actions:undefined},{actions:['score']},{revoked:true},{expiresAt:'2000-01-01T00:00:00.000Z'}] as Partial<Grant>[]){
      const f=await fixture(patch),before=f.counts();
      await expect(saveArrival(f.env,f.checker,f.arrival)).rejects.toMatchObject({status:403});
      await expect(saveEquipment(f.env,f.checker,f.equipment)).rejects.toMatchObject({status:403});expect(f.counts()).toEqual(before);
    }
    const f=await fixture(),before=f.counts();
    await expect(saveEquipment(f.env,f.checker,{...f.equipment,entryId:f.second.id,bow:f.second.bow})).rejects.toMatchObject({status:403});expect(f.counts()).toEqual(before);
    expect((await saveEquipment(f.env,f.admin,{...f.equipment,entryId:f.second.id,bow:f.second.bow})).entry.checkIn?.actorId).toBe(f.admin.id);
  });
  it('rejects mixed arrival/equipment payloads and incomplete ready declarations without side effects',async()=>{
    const f=await fixture(),before=f.counts();
    await expect(saveEquipment(f.env,f.checker,{...f.equipment,arrived:true})).rejects.toMatchObject({status:400});
    await expect(saveArrival(f.env,f.checker,{...f.arrival,ready:true})).rejects.toMatchObject({status:400});
    await expect(saveEquipment(f.env,f.checker,{...f.equipment,checks:{safe:false}})).rejects.toMatchObject({status:400});
    await expect(saveEquipment(f.env,f.checker,{...f.equipment,bow:'Compound'})).rejects.toMatchObject({status:400});expect(f.counts()).toEqual(before);
    const attention=await saveEquipment(f.env,f.checker,{...f.equipment,bow:'Compound',ready:false,checks:{safe:false}});expect(attention.entry.checkIn).toMatchObject({ready:false,needsReview:true});
  });
  it('requires matching versions and permits only one concurrent edit from the same equipment version',async()=>{
    const f=await fixture();
    const results=await Promise.allSettled([saveEquipment(f.env,f.checker,{...f.equipment,arrowsBrought:12,notes:'first competing check'}),saveEquipment(f.env,f.checker,{...f.equipment,arrowsBrought:15,notes:'second competing check'})]);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    const rejected=results.find(r=>r.status==='rejected') as PromiseRejectedResult;expect(rejected.reason).toMatchObject({status:409});
    const current=await get<Entry>(f.db,1,'entries',f.first.id);expect(current!.version).toBe(2);expect([12,15]).toContain(current!.body.checkIn!.arrowsBrought);
    expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='equipment-checked'").get()!.n).toBe(1);
    const before=f.counts();await expect(saveEquipment(f.env,f.checker,f.equipment)).rejects.toMatchObject({status:409});expect(f.counts()).toEqual(before);
    await saveArrival(f.env,f.checker,f.arrival);const afterArrival=f.counts();
    await expect(saveArrival(f.env,f.checker,{...f.arrival,arrived:false})).rejects.toMatchObject({status:409});expect(f.counts()).toEqual(afterArrival);
    expect((await get<Arrival>(f.db,1,'arrivals',arrivalKey(f.event.id,f.first.archerId)))!.body.arrived).toBe(true);
  });
  it('gives a retried save its original receipt without writing it again',async()=>{
    const f=await fixture(),arrived=await saveArrival(f.env,f.checker,f.arrival),checked=await saveEquipment(f.env,f.checker,f.equipment);
    const before=f.counts();
    expect(await saveArrival(f.env,f.checker,f.arrival)).toEqual(arrived);expect(await saveEquipment(f.env,f.checker,f.equipment)).toEqual(checked);
    expect(f.counts()).toEqual(before);
    // A later change by someone else stays, and the retry still learns that its own save arrived.
    await saveArrival(f.env,f.admin,{...f.arrival,arrived:false,notes:'Went home',expectedVersion:1});const later=f.counts();
    expect(await saveArrival(f.env,f.checker,f.arrival)).toEqual(arrived);expect(f.counts()).toEqual(later);
    expect((await list<Arrival>(f.db,1,'arrivals'))[0]).toMatchObject({arrived:false,notes:'Went home',actorId:f.admin.id});
  });
  it('gives no receipt for different values, another account or lost access',async()=>{
    const f=await fixture();await saveArrival(f.env,f.checker,f.arrival);await saveEquipment(f.env,f.checker,f.equipment);const before=f.counts();
    await expect(saveArrival(f.env,f.checker,{...f.arrival,notes:'Other'})).rejects.toMatchObject({status:409});
    await expect(saveArrival(f.env,f.admin,f.arrival)).rejects.toMatchObject({status:409});
    for(const patch of [{notes:'Other'},{arrowsBrought:11},{ready:false},{checks:{safe:false}}])await expect(saveEquipment(f.env,f.checker,{...f.equipment,...patch})).rejects.toMatchObject({status:409});
    await expect(saveEquipment(f.env,f.admin,f.equipment)).rejects.toMatchObject({status:409});expect(f.counts()).toEqual(before);
    const grant=await get<Grant>(f.db,1,'grants',f.grant.id);
    await commit(f.db,await site(f.db),f.admin,[{collection:'grants',id:f.grant.id,before:grant,body:{...grant!.body,revoked:true}}],{kind:'grant-revoked'});
    await expect(saveArrival(f.env,f.checker,f.arrival)).rejects.toMatchObject({status:403});await expect(saveEquipment(f.env,f.checker,f.equipment)).rejects.toMatchObject({status:403});
  });
  it('does not mistake another change to the entry for the retried check',async()=>{
    const f=await fixture();await saveEquipment(f.env,f.checker,f.equipment);
    const before=await get<Entry>(f.db,1,'entries',f.first.id);
    await commit(f.db,await site(f.db),f.checker,[{collection:'entries',id:f.first.id,before,body:{...before!.body,laneId:'lane'}}],{kind:'starting-lane-assigned'});
    await expect(saveEquipment(f.env,f.checker,{...f.equipment,expectedVersion:2})).rejects.toMatchObject({status:409});
  });
  it('answers two copies of the same save alike when they arrive together',async()=>{
    const f=await fixture(),[first,second]=await Promise.all([saveArrival(f.env,f.checker,f.arrival),saveArrival(f.env,f.checker,f.arrival)]);
    expect(second.arrival._version).toBe(1);expect(first.arrival._version).toBe(1);
    expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='arrival-checked'").get()!.n).toBe(1);
  });
  it('checks assignment changes inside the same transaction as equipment effects',async()=>{
    const f=await fixture();f.beforeNextCommit(async()=>{const grant=await get<Grant>(f.db,1,'grants',f.grant.id);expect(await commit(f.db,await site(f.db),f.admin,[{collection:'grants',id:f.grant.id,before:grant,body:{...grant!.body,revoked:true}}],{kind:'grant-revoked'})).toBe(true);});
    await expect(saveEquipment(f.env,f.checker,f.equipment)).rejects.toMatchObject({status:409});
    expect((await get<Entry>(f.db,1,'entries',f.first.id))!.version).toBe(1);expect((await get<Entry>(f.db,1,'entries',f.first.id))!.body.checkIn).toBeUndefined();
    expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='equipment-checked'").get()!.n).toBe(0);expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='grant-revoked'").get()!.n).toBe(1);
  });

  it('names checkers only for records the account can already open',async()=>{
    const f=await fixture();
    for(const [id,name] of [['owner','Synthetic owner'],['checker','Synthetic checker'],['earlier-checker','Earlier checker'],['unrelated','Unrelated account']])
      f.sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,0,0)').run(id,name,id+'@example.test');
    await saveArrival(f.env,f.admin,f.arrival);await saveEquipment(f.env,f.checker,f.equipment);
    expect((await readCheckers(f.env,f.admin,f.event.id)).checkers).toEqual([
      {id:'checker',name:'Synthetic checker'},{id:'earlier-checker',name:'Earlier checker'},{id:'owner',name:'Synthetic owner'}]);
    // The assignment covers the first bow, so the second bow's checker is left out.
    expect((await readCheckers(f.env,f.checker,f.event.id)).checkers.map(row=>row.id)).toEqual(['checker','owner']);
    const outsider:User={...f.checker,id:'unrelated'};
    const denied=async(user:User,event:string)=>readCheckers(f.env,user,event).then(()=>null,error=>[error.status,error.message]);
    expect(await denied(outsider,f.event.id)).toEqual([403,expect.any(String)]);
    expect(await denied(outsider,'unknown')).toEqual(await denied(outsider,f.event.id));
  });
  it.each([{actions:['score']},{revoked:true},{expiresAt:'2000-01-01T00:00:00.000Z'}] as Partial<Grant>[])('withholds checker names without a current check-in task',async patch=>{
    const f=await fixture(patch);await expect(readCheckers(f.env,f.checker,f.event.id)).rejects.toMatchObject({status:403});
  });
});
describe('check-in list status',()=>{
  const sample=createSampleData('check-in-list');
  const event:Event={...sample.events[0],checkIn:{required:true,checklist:[{id:'safe',label:'Basic check',required:true}]}};
  const entry=(id:string,patch:Partial<Entry>={}):Entry=>({...sample.entries[0],id,bow:'Recurve',status:'accepted',checkIn:undefined,...patch});
  const checked=(patch:Partial<NonNullable<Entry['checkIn']>>={})=>({arrived:false,bow:'Recurve',arrowsBrought:12,ready:true,checks:{safe:true},needsReview:false,notes:'',actorId:'a',at:'2026-11-20T10:00:00.000Z',...patch});
  const arrival=(archerId:string,arrived=true):Arrival=>({id:archerId,eventId:event.id,archerId,arrived,notes:'',actorId:'a',at:'2026-11-20T10:00:00.000Z'});
  it('needs an arrival and every accepted bow before an archer is ready',()=>{
    const here=arrival('x'),status=(...rows:Entry[])=>archerCheckIn(rows,event,here);
    expect(archerCheckIn([entry('a',{checkIn:checked()})],event)).toBe('not-arrived');
    expect(archerCheckIn([entry('a',{checkIn:checked()})],event,arrival('x',false))).toBe('not-arrived');
    expect(status(entry('a'))).toBe('arrived');
    expect(status(entry('a',{checkIn:checked()}),entry('b'))).toBe('arrived');
    expect(status(entry('a',{checkIn:checked()}),entry('b',{checkIn:checked({ready:false})}))).toBe('attention');
    expect(status(entry('a',{checkIn:checked({needsReview:true})}))).toBe('attention');
    expect(status(entry('a',{checkIn:checked({checks:{}})}))).toBe('attention');
    expect(status(entry('a',{checkIn:checked()}),entry('b',{checkIn:checked()}))).toBe('ready');
    expect(status(entry('a',{checkIn:checked()}),entry('b',{status:'withdrawn'}))).toBe('ready');
    expect(status(entry('a',{status:'withdrawn'}))).toBe('inactive');
  });
  it('counts people rather than bows and leaves out other events and withdrawn archers',()=>{
    const rows=checkInArchers(event,[
      entry('a',{archerId:'x',checkIn:checked()}),entry('b',{archerId:'x',checkIn:checked()}),entry('c',{archerId:'y'}),
      entry('d',{archerId:'z',status:'withdrawn'}),entry('e',{archerId:'w',eventId:'elsewhere'}),
    ],[arrival('x'),{...arrival('y'),eventId:'elsewhere'}]);
    expect(rows.map(row=>[row.archerId,row.entries.length,row.status])).toEqual([['x',2,'ready'],['y',1,'not-arrived'],['z',1,'inactive']]);
    expect(checkInCounts(rows)).toEqual({total:2,ready:1});
  });
});
