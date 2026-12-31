import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {AUTH_BUCKET_LIMIT,EMAIL_BUCKET_LIMIT,UNKNOWN_ACCOUNT_BUCKETS,consumeAuth,consumeSignIn,requestSource,type AuthRule} from '../src/server/auth-admission';
import type {Env} from '../src/server/db';

const databases:DatabaseSync[]=[];
const instant=1_800_000_000_000;
const rule:AuthRule={window:60,max:15};
function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 sql.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));
 sql.exec("INSERT INTO rate_limits(key,window,count) VALUES('login:synthetic-legacy',1,5),('score:synthetic-keeper',1,7)");
 sql.exec(readFileSync(new URL('../migrations/0003_auth_admission.sql',import.meta.url),'utf8'));
 const control={batches:0,failAt:-1,unsuccessfulAt:-1};
 class Statement {
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n)}};}
  async all(){return this.execute();}
  async run(){return this.execute();}
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
 }
 const db={prepare:(query:string)=>new Statement(query),batch:async(statements:Statement[])=>{
  control.batches++;sql.exec('BEGIN');
  try{
   const results=statements.map((statement,index)=>{
    // A real SQLite constraint error verifies rollback, rather than simulating
    // atomicity with a map or returning a hand-crafted admission decision.
    if(index===control.failAt)sql.exec("INSERT INTO auth_admission(key,count,expires_at) VALUES('synthetic-failure',0,0)");
    const result=statement.execute();if(index===control.unsuccessfulAt)result.success=false;return result;
   });
   sql.exec('COMMIT');return results;
  }catch(error){sql.exec('ROLLBACK');throw error;}
 }} as unknown as D1Database;
 const env={DB:db,BETTER_AUTH_SECRET:'synthetic-auth-admission-secret'.repeat(3)} as Env;
 const rows=()=>sql.prepare('SELECT key,count,expires_at FROM auth_admission ORDER BY key').all() as {key:string;count:number;expires_at:number}[];
 const fill=(count:number,expires:number,prefix='fill')=>{
  const insert=sql.prepare('INSERT INTO auth_admission(key,count,expires_at) VALUES(?,1,?)');
  sql.exec('BEGIN');try{for(let index=0;index<count;index++)insert.run(`${prefix}-${index.toString().padStart(5,'0')}`,expires+index);sql.exec('COMMIT');}catch(error){sql.exec('ROLLBACK');throw error;}
 };
 return {sql,env,control,rows,fill};
}
afterEach(()=>{vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});

describe('workspace-local atomic authentication admission',()=>{
 it('admits exactly the configured maximum from 50 concurrent requests',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture();
  const decisions=await Promise.all(Array.from({length:50},()=>consumeAuth(f.env,'ip','198.51.100.42',rule)));
  expect(decisions.filter(item=>item.allowed)).toHaveLength(rule.max);
  expect(decisions.filter(item=>!item.allowed)).toHaveLength(50-rule.max);
  expect(decisions.filter(item=>item.allowed).every(item=>item.retryAfter===null)).toBe(true);
  expect(decisions.filter(item=>!item.allowed).every(item=>item.retryAfter===60)).toBe(true);
  expect(f.rows()).toEqual([{key:expect.stringMatching(/^[a-f0-9]{64}$/),count:15,expires_at:instant+60_000}]);
 });

 it('extends the idle window only on accepted requests, preserves denied counters and resets at the exact expiry',async()=>{
  let time=instant;vi.spyOn(Date,'now').mockImplementation(()=>time);const f=fixture(),short={window:10,max:2};
  expect(await consumeAuth(f.env,'account','synthetic@example.test',short)).toEqual({allowed:true,retryAfter:null});
  time+=1000;expect((await consumeAuth(f.env,'account','synthetic@example.test',short)).allowed).toBe(true);
  const full=f.rows();expect(full[0]).toMatchObject({count:2,expires_at:instant+11_000});
  time=instant+4000;expect(await consumeAuth(f.env,'account','synthetic@example.test',short)).toEqual({allowed:false,retryAfter:7});expect(f.rows()).toEqual(full);
  time=instant+10_999;expect(await consumeAuth(f.env,'account','synthetic@example.test',short)).toEqual({allowed:false,retryAfter:1});expect(f.rows()).toEqual(full);
  time=instant+11_000;expect(await consumeAuth(f.env,'account','synthetic@example.test',short)).toEqual({allowed:true,retryAfter:null});
  expect(f.rows()).toEqual([{key:full[0].key,count:1,expires_at:instant+21_000}]);
 });

 it('does not shorten accepted expiry when an earlier request reaches its D1 transaction after a later one',async()=>{
  let time=instant;vi.spyOn(Date,'now').mockImplementation(()=>time);const f=fixture();
  let release!:()=>void,started!:()=>void,calls=0;
  const gate=new Promise<void>(resolve=>{release=resolve;}),held=new Promise<void>(resolve=>{started=resolve;});
  const delayed={...f.env,DB:{prepare:(query:string)=>f.env.DB.prepare(query),batch:async(statements:D1PreparedStatement[])=>{
   // Transport ordering across isolates can differ from the wall-clock order
   // of calls. Both admissions still execute the real atomic SQLite batch.
   if(calls++===0){started();await gate;}return f.env.DB.batch(statements);
  }} as D1Database};
  const earlier=consumeAuth(delayed,'account','synthetic@example.test',rule);
  try{
   await held;time+=1000;
   expect((await consumeAuth(delayed,'account','synthetic@example.test',rule)).allowed).toBe(true);
   expect(f.rows()[0].expires_at).toBe(instant+61_000);
   release();expect((await earlier).allowed).toBe(true);
   expect(f.rows()[0]).toMatchObject({count:2,expires_at:instant+61_000});
  }finally{release();await Promise.allSettled([earlier]);}
 });

 it('resets an expired existing bucket even when the bounded pruning pass cannot reach it',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture();
  await consumeAuth(f.env,'ip','198.51.100.42',rule);const key=f.rows()[0].key;
  f.sql.prepare('UPDATE auth_admission SET count=99,expires_at=? WHERE key=?').run(instant-1,key);
  f.fill(64,instant-10_000,'older');
  expect(await consumeAuth(f.env,'ip','198.51.100.42',rule)).toEqual({allowed:true,retryAfter:null});
  expect(f.rows()).toEqual([{key,count:1,expires_at:instant+60_000}]);
 });

 it('persists keyed opaque identifiers, separates namespaces and changes keys on secret rotation',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture(),identifier='synthetic.private@example.test';
  await consumeAuth(f.env,'account',identifier,rule);await consumeAuth(f.env,'account',identifier,rule);
  const expected=createHmac('sha256',f.env.BETTER_AUTH_SECRET).update(JSON.stringify(['auth-admission-v1','account',identifier])).digest('hex');
  expect(f.rows()).toEqual([{key:expected,count:2,expires_at:instant+60_000}]);
  await consumeAuth(f.env,'ip',identifier,rule);
  await consumeAuth({...f.env,BETTER_AUTH_SECRET:'different-synthetic-secret'.repeat(3)},'account',identifier,rule);
  const rows=f.rows();expect(rows).toHaveLength(3);expect(new Set(rows.map(row=>row.key)).size).toBe(3);
  expect(rows.every(row=>/^[a-f0-9]{64}$/.test(row.key))).toBe(true);
  expect(JSON.stringify(rows)).not.toContain(identifier);expect(JSON.stringify(rows)).not.toContain('account');
 });

 it('keeps separate physical workspace allowances for otherwise identical callers and secrets',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const a=fixture(),b=fixture(),one={window:60,max:1};
  expect((await consumeAuth(a.env,'ip','198.51.100.42',one)).allowed).toBe(true);
  expect((await consumeAuth(a.env,'ip','198.51.100.42',one)).allowed).toBe(false);
  expect((await consumeAuth(b.env,'ip','198.51.100.42',one)).allowed).toBe(true);
  expect(a.rows()).toEqual(b.rows());
 });

 it('stops counters for account emails at half the table, even together, and leaves the rest for sign-in',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture(),rule={window:900,max:3};
  f.fill(EMAIL_BUCKET_LIMIT-1,instant+100_000);
  const decisions=await Promise.all(Array.from({length:20},(_,index)=>consumeAuth(f.env,'account',`made-up-${index}@example.test`,rule,EMAIL_BUCKET_LIMIT)));
  expect(decisions.filter(value=>value.allowed)).toHaveLength(1);expect(decisions.filter(value=>value.full)).toHaveLength(19);expect(f.rows()).toHaveLength(EMAIL_BUCKET_LIMIT);
  expect((await consumeAuth(f.env,'account','someone@example.test',rule)).allowed).toBe(true);
 });

 it('never lets made-up addresses fill the table or lock out a real account',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture(),rule={window:300,max:15};
  for(let index=0;index<UNKNOWN_ACCOUNT_BUCKETS*4;index++)await consumeSignIn(f.env,'password',`email:made-up-${index}@example.test`,'long',false,rule);
  expect(f.rows().length).toBeLessThanOrEqual(UNKNOWN_ACCOUNT_BUCKETS);expect(f.rows().length).toBeGreaterThan(UNKNOWN_ACCOUNT_BUCKETS*0.9);
  f.fill(AUTH_BUCKET_LIMIT,instant+100_000);
  const real=()=>consumeSignIn(f.env,'password','email:member@example.test','long',true,rule);
  for(let attempt=0;attempt<15;attempt++)expect((await real()).allowed).toBe(true);
  expect(await real()).toEqual({allowed:false,retryAfter:300});
 });

 it('limits an address without an account just like one that has it',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture(),rule={window:10,max:3};
  const attempts=async(known:boolean)=>{const seen=[];for(let index=0;index<5;index++)seen.push(await consumeSignIn(f.env,'password','email:one@example.test','short',known,rule));return seen;};
  expect(await attempts(false)).toEqual(await attempts(true));
  f.sql.exec('DELETE FROM auth_admission');f.fill(AUTH_BUCKET_LIMIT,instant+100_000);
  const whenFull=await attempts(false);expect(whenFull).toEqual(await attempts(true));expect(whenFull.map(value=>value.allowed)).toEqual([true,true,true,false,false]);
 });

 it('treats one IPv6 /64 as one source',()=>{
  const source=(value?:string,local=false)=>requestSource({APP_ENV:local?'local':'production'} as Env,new Request('https://club.example.test',{headers:value?{'CF-Connecting-IP':value}:{}}));
  expect(source('2001:db8:1:1::1')).toBe(source('2001:db8:1:1:ffff:eeee:dddd:cccc'));
  expect(source('2001:db8:1:1::1')).not.toBe(source('2001:db8:1:2::1'));
  expect(source('198.51.100.1')).toBe('198.51.100.1');
  for(const value of [source(),source('198.51.100.1',true)])expect(value).toBe('no-trusted-ip');
 });

 it('fails closed for new buckets at 4096 while preserving existing allowance and reclaiming expired capacity',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture(),existing={window:60,max:3};
  expect(AUTH_BUCKET_LIMIT).toBe(4096);
  await consumeAuth(f.env,'account','existing@example.test',existing);const key=f.rows()[0].key;
  f.fill(AUTH_BUCKET_LIMIT-1,instant+100_000);
  const full=f.rows();expect(full).toHaveLength(AUTH_BUCKET_LIMIT);
  expect(await consumeAuth(f.env,'account','new@example.test',existing)).toEqual({allowed:false,retryAfter:60,full:true});expect(f.rows()).toEqual(full);
  expect((await consumeAuth(f.env,'account','existing@example.test',existing)).allowed).toBe(true);
  expect((await consumeAuth(f.env,'account','existing@example.test',existing)).allowed).toBe(true);
  expect(await consumeAuth(f.env,'account','existing@example.test',existing)).toEqual({allowed:false,retryAfter:60});
  expect(f.rows()).toHaveLength(AUTH_BUCKET_LIMIT);expect(f.rows().find(row=>row.key===key)?.count).toBe(3);
  f.sql.prepare("UPDATE auth_admission SET expires_at=? WHERE key IN (SELECT key FROM auth_admission WHERE key LIKE 'fill-%' ORDER BY key LIMIT 64)").run(instant);
  expect(await consumeAuth(f.env,'account','new@example.test',existing)).toEqual({allowed:true,retryAfter:null});
  expect(f.rows()).toHaveLength(AUTH_BUCKET_LIMIT-64+1);expect(f.rows().find(row=>row.key===key)?.count).toBe(3);
 });

 it('prunes at most 64 oldest expired rows per transaction through the expiry index',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture();f.fill(200,instant-10_000,'expired');f.fill(1,instant+10_000,'live');
  expect((await consumeAuth(f.env,'account','new@example.test',rule)).allowed).toBe(true);
  const expired=f.rows().filter(row=>row.key.startsWith('expired-'));
  expect(expired).toHaveLength(136);expect(expired[0].key).toBe('expired-00064');
  expect(f.rows()).toHaveLength(138);expect(f.rows().some(row=>row.key==='live-00000')).toBe(true);
  await consumeAuth(f.env,'account','new@example.test',rule);expect(f.rows().filter(row=>row.key.startsWith('expired-'))).toHaveLength(72);
  expect(f.sql.prepare("PRAGMA index_info('auth_admission_expiry')").all()).toEqual([expect.objectContaining({name:'expires_at'})]);
  const plan=f.sql.prepare('EXPLAIN QUERY PLAN SELECT key FROM auth_admission WHERE expires_at<=? ORDER BY expires_at LIMIT ?').all(instant,64);
  expect(plan.some(row=>String(row.detail).includes('USING INDEX auth_admission_expiry'))).toBe(true);
 });

 it('migrates only obsolete login counters, preserving independent scoring limits',()=>{
  const f=fixture();expect(f.sql.prepare('SELECT key,window,count FROM rate_limits ORDER BY key').all()).toEqual([{key:'score:synthetic-keeper',window:1,count:7}]);
 });

 it('propagates a rejected SQLite transaction and rolls back pruning rather than silently allowing',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture();f.fill(65,instant-10_000,'expired');const before=f.rows();f.control.failAt=1;
  await expect(consumeAuth(f.env,'account','new@example.test',rule)).rejects.toThrow('CHECK constraint failed');expect(f.rows()).toEqual(before);
  f.control.failAt=-1;expect(await consumeAuth(f.env,'account','new@example.test',rule)).toEqual({allowed:true,retryAfter:null});
 });

 it.each([0,1,2])('does not authorize when D1 reports unsuccessful statement %s',async index=>{
  vi.spyOn(Date,'now').mockReturnValue(instant);const f=fixture();f.control.unsuccessfulAt=index;
  await expect(consumeAuth(f.env,'account','new@example.test',rule)).rejects.toThrow('Authentication admission is unavailable.');
 });

 it('rejects invalid rules before accessing the database',async()=>{
  const f=fixture();
  for(const invalid of [{window:0,max:1},{window:1,max:0},{window:1.5,max:1},{window:1,max:1.5},{window:NaN,max:1},{window:1,max:Infinity}]){
   await expect(consumeAuth(f.env,'account','synthetic@example.test',invalid)).rejects.toThrow('Invalid authentication admission rule.');
  }
  expect(f.control.batches).toBe(0);expect(f.rows()).toEqual([]);
 });
});
