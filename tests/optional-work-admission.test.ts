import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {OPTIONAL_WORK_BUDGET,OptionalWorkBusy,acquireOptionalWorkSlot,admitOptionalWork,optionalWorkPressureMeasurement,type OptionalWorkKind} from '../src/server/optional-work-admission';

const databases:DatabaseSync[]=[];
const instant=1_800_000_000_000;

function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 sql.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  async all<T>():Promise<{results:T[]}>{return {results:sql.prepare(this.query).all(...this.values) as T[]};}
 }
 const db={
  prepare:(query:string)=>new Statement(query),
  async batch(statements:Statement[]){
   sql.exec('BEGIN IMMEDIATE');
   try{
    const results=statements.map(statement=>({success:true,meta:{changes:Number(sql.prepare(statement.query).run(...statement.values).changes)}}));
    sql.exec('COMMIT');return results;
   }catch(error){try{sql.exec('ROLLBACK');}catch{}throw error;}
  },
 } as unknown as D1Database;
 const rows=()=>sql.prepare('SELECT key,window,count FROM rate_limits ORDER BY key').all() as {key:string;window:number;count:number}[];
 return {sql,db,rows};
}

afterEach(()=>{for(const sql of databases.splice(0))sql.close();});

describe('shared optional-work admission',()=>{
 it('exports bounded defaults and admits a representative 30-archer event-day workload',async()=>{
  expect(OPTIONAL_WORK_BUDGET).toEqual({windowMs:60_000,actorUnits:60,workspaceUnits:120,costs:{upload:1,archer:2,export:10,restore:20}});
  const f=fixture();
  for(let index=0;index<30;index++)await admitOptionalWork(f.db,'organizer','upload',instant);
  await admitOptionalWork(f.db,'organizer','export',instant);
  await admitOptionalWork(f.db,'organizer','restore',instant);
  expect(f.rows()).toEqual([
   {key:'optional-work:v1:actor:organizer',window:Math.floor(instant/60_000),count:60},
   {key:'optional-work:v1:workspace',window:Math.floor(instant/60_000),count:60},
  ]);
 });

 it('denies an over-budget actor without charging either counter',async()=>{
  const f=fixture();
  for(let index=0;index<6;index++)await admitOptionalWork(f.db,'admin','export',instant);
  const before=f.rows();
  await expect(admitOptionalWork(f.db,'admin','upload',instant)).rejects.toMatchObject({status:429,reason:'optional-work',retryAfterSeconds:60});
  expect(f.rows()).toEqual(before);
 });

 it('denies a workspace-over-budget actor without charging that actor',async()=>{
  const f=fixture();
  for(let index=0;index<6;index++)await admitOptionalWork(f.db,`scorer-${index}`,'restore',instant);
  const before=f.rows();
  await expect(admitOptionalWork(f.db,'scorer-final','restore',instant)).rejects.toMatchObject({status:429,reason:'optional-work',retryAfterSeconds:60});
  expect(f.rows()).toEqual(before);
  expect(f.rows().some(row=>row.key==='optional-work:v1:actor:scorer-final')).toBe(false);
 });

 it('admits concurrent work up to exactly the actor budget',async()=>{
  const f=fixture();
  const results=await Promise.allSettled(Array.from({length:70},()=>admitOptionalWork(f.db,'scorer','upload',instant)));
  expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(60);
  expect(results.filter(result=>result.status==='rejected'&&result.reason instanceof OptionalWorkBusy&&result.reason.status===429)).toHaveLength(10);
  expect(f.rows()).toEqual([
   {key:'optional-work:v1:actor:scorer',window:Math.floor(instant/60_000),count:60},
   {key:'optional-work:v1:workspace',window:Math.floor(instant/60_000),count:60},
  ]);
 });

 it('uses fixed minute boundaries and rejects a backwards clock without mutation',async()=>{
  const f=fixture(),window=Math.floor(instant/60_000);
  for(let index=0;index<60;index++)await admitOptionalWork(f.db,'keeper','upload',instant);
  await expect(admitOptionalWork(f.db,'keeper','upload',instant+59_999)).rejects.toMatchObject({status:429,retryAfterSeconds:1});
  expect(f.rows()).toEqual([
   {key:'optional-work:v1:actor:keeper',window,count:60},
   {key:'optional-work:v1:workspace',window,count:60},
  ]);
  await admitOptionalWork(f.db,'keeper','upload',instant+60_000);
  expect(f.rows()).toEqual([
   {key:'optional-work:v1:actor:keeper',window:window+1,count:1},
   {key:'optional-work:v1:workspace',window:window+1,count:1},
  ]);
  const before=f.rows();
  await expect(admitOptionalWork(f.db,'keeper','upload',instant)).rejects.toMatchObject({status:429,reason:'optional-work'});
  expect(f.rows()).toEqual(before);
 });

 it('keeps actors and separately selected workspace databases independent',async()=>{
  const first=fixture(),second=fixture();
  await admitOptionalWork(first.db,'alice','export',instant);
  await admitOptionalWork(first.db,'bob','restore',instant);
  await admitOptionalWork(second.db,'alice','upload',instant);
  expect(first.rows()).toHaveLength(3);
  expect(second.rows()).toEqual([
   {key:'optional-work:v1:actor:alice',window:Math.floor(instant/60_000),count:1},
   {key:'optional-work:v1:workspace',window:Math.floor(instant/60_000),count:1},
  ]);
 });

 it('rolls back the actor reservation if the workspace upsert fails',async()=>{
  const f=fixture();
  f.sql.exec(`CREATE TRIGGER reject_workspace_insert BEFORE INSERT ON rate_limits WHEN NEW.key='optional-work:v1:workspace' BEGIN SELECT RAISE(ABORT,'private sqlite detail'); END`);
  await expect(admitOptionalWork(f.db,'admin','upload',instant)).rejects.toMatchObject({status:503,reason:'optional-work-unavailable',retryAfterSeconds:2});
  expect(f.rows()).toEqual([]);
 });

 it('fails closed on storage errors and treats a lost committed reply as charged',async()=>{
  const f=fixture(),broken={batch:async()=>{throw Error('private storage detail');}} as unknown as D1Database;
  await expect(admitOptionalWork(broken,'admin','upload',instant)).rejects.toMatchObject({status:503,reason:'optional-work-unavailable',retryAfterSeconds:2});
  let lose=true;
  const uncertain={prepare:(query:string)=>f.db.prepare(query),batch:async(statements:D1PreparedStatement[])=>{const result=await f.db.batch(statements);if(lose){lose=false;throw Error('response lost after commit');}return result;}} as unknown as D1Database;
  await expect(admitOptionalWork(uncertain,'admin','upload',instant)).rejects.toMatchObject({status:503,reason:'optional-work-unavailable'});
  expect(f.rows().map(row=>row.count)).toEqual([1,1]);
  await admitOptionalWork(uncertain,'admin','upload',instant);
  expect(f.rows().map(row=>row.count)).toEqual([2,2]);
 });

 it('validates actor, kind and time before touching D1',async()=>{
  let touched=false;
  const db={batch:async()=>{touched=true;return [];}} as unknown as D1Database;
  await expect(admitOptionalWork(db,'','upload',instant)).rejects.toThrow(RangeError);
  await expect(admitOptionalWork(db,'admin','upload' as OptionalWorkKind,-1)).rejects.toThrow(RangeError);
  await expect(admitOptionalWork(db,'admin','analysis' as OptionalWorkKind,instant)).rejects.toThrow(RangeError);
  expect(touched).toBe(false);
 });

 it('holds one in-memory heavy slot until idempotent release and allowlists reasons',()=>{
  const release=acquireOptionalWorkSlot();
  expect(()=>acquireOptionalWorkSlot()).toThrowError(expect.objectContaining({status:503,reason:'optional-work-capacity',retryAfterSeconds:2}));
  release();release();
  const next=acquireOptionalWorkSlot();next();
  expect(optionalWorkPressureMeasurement('optional-work-capacity')).toBe('optional-work-capacity');
  expect(optionalWorkPressureMeasurement('database-error')).toBeUndefined();
 });
});
