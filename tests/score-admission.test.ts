import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {admitScoreOperations,ScoreAdmissionBusy} from '../src/server/score-admission';

const databases:DatabaseSync[]=[];
const instant=1_800_000_000_000;

function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 sql.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  async first<T>():Promise<T|null>{return (sql.prepare(this.query).get(...this.values) as T|undefined)??null;}
 }
 const db={prepare:(query:string)=>new Statement(query)} as unknown as D1Database;
 const rows=()=>sql.prepare('SELECT key,window,count FROM rate_limits ORDER BY key').all() as {key:string;window:number;count:number}[];
 return {sql,db,rows};
}

afterEach(()=>{for(const sql of databases.splice(0))sql.close();});

describe('atomic score operation admission',()=>{
 it('admits exactly 600 operation units across concurrent batches',async()=>{
  const f=fixture();
  const admitted=await Promise.all(Array.from({length:6},()=>admitScoreOperations(f.db,'keeper-a',100,instant)));
  expect(admitted).toEqual(Array(6).fill(undefined));
  await expect(admitScoreOperations(f.db,'keeper-a',1,instant)).rejects.toMatchObject({status:429,retryAfterSeconds:60,reason:'score-operations'});
  expect(f.rows()).toEqual([{key:'score-operations:keeper-a',window:Math.floor(instant/60_000),count:600}]);
 });

 it('charges an empty batch one unit and rejects invalid batch sizes without touching SQLite',async()=>{
  const f=fixture();
  await admitScoreOperations(f.db,'keeper-a',0,instant);
  expect(f.rows()).toEqual([{key:'score-operations:keeper-a',window:Math.floor(instant/60_000),count:1}]);
  for(const invalid of [-1,1.5,101,NaN,Infinity])await expect(admitScoreOperations(f.db,'keeper-a',invalid,instant)).rejects.toBeInstanceOf(RangeError);
  for(const invalidTime of [-1,1.5,NaN,Infinity])await expect(admitScoreOperations(f.db,'keeper-a',1,invalidTime)).rejects.toBeInstanceOf(RangeError);
  expect(f.rows()).toHaveLength(1);
 });

 it('keeps the newer window when an older request arrives late',async()=>{
  const f=fixture(),newer=instant+120_000,older=newer-1_000;
  await admitScoreOperations(f.db,'keeper-a',7,newer);
  const before=f.rows();
  await expect(admitScoreOperations(f.db,'keeper-a',5,older)).rejects.toBeInstanceOf(ScoreAdmissionBusy);
  expect(f.rows()).toEqual(before);
 });

 it('does not increment or extend a window when a batch exceeds remaining units',async()=>{
  const f=fixture();
  for(let index=0;index<5;index++)await admitScoreOperations(f.db,'keeper-a',100,instant);
  await admitScoreOperations(f.db,'keeper-a',50,instant);
  const before=f.rows();
  await expect(admitScoreOperations(f.db,'keeper-a',51,instant)).rejects.toMatchObject({status:429,reason:'score-operations'});
  expect(f.rows()).toEqual(before);
  await admitScoreOperations(f.db,'keeper-a',50,instant);
  expect(f.rows()[0].count).toBe(600);
 });

 it('separates authenticated users and selected workspace databases',async()=>{
  const a=fixture(),b=fixture();
  for(let index=0;index<6;index++)await admitScoreOperations(a.db,'keeper-a',100,instant);
  await admitScoreOperations(a.db,'keeper-b',9,instant);
  await admitScoreOperations(b.db,'keeper-a',11,instant);
  expect(a.rows()).toEqual([
   {key:'score-operations:keeper-a',window:Math.floor(instant/60_000),count:600},
   {key:'score-operations:keeper-b',window:Math.floor(instant/60_000),count:9},
  ]);
  expect(b.rows()).toEqual([{key:'score-operations:keeper-a',window:Math.floor(instant/60_000),count:11}]);
 });

 it('fails closed with a sanitized retry when admission storage fails',async()=>{
  const f=fixture(),broken={prepare:()=>{throw new Error('private SQLite details');}} as unknown as D1Database;
  await expect(admitScoreOperations(broken,'keeper-a',1,instant)).rejects.toMatchObject({status:503,retryAfterSeconds:2,reason:'score-admission-unavailable'});
  expect(f.rows()).toEqual([]);
 });

 it('allows exact-command recovery after an admission commit whose reply was lost',async()=>{
  const f=fixture();let drop=true;
  const uncertain={prepare:(query:string)=>{
   const statement=f.db.prepare(query);
   return {bind:(...values:unknown[])=>{
    const bound=(statement as unknown as {bind:(...items:unknown[])=>{first:<T>()=>Promise<T|null>}}).bind(...values);
    return {first:async<T>()=>{const result=await bound.first<T>();if(drop){drop=false;throw new Error('transport response lost after commit');}return result;}};
   }};
  }} as unknown as D1Database;
  await expect(admitScoreOperations(uncertain,'keeper-a',3,instant)).rejects.toMatchObject({status:503,retryAfterSeconds:2,reason:'score-admission-unavailable'});
  expect(f.rows()[0].count).toBe(3);
  await expect(admitScoreOperations(uncertain,'keeper-a',3,instant)).resolves.toBeUndefined();
  expect(f.rows()[0].count).toBe(6);
 });
});
