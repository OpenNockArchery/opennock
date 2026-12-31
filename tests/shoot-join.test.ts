import {afterEach,describe,expect,it,vi} from 'vitest';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {Hono} from 'hono';
import type {AppEnv} from '../src/server/index';
import {site,type Env} from '../src/server/db';
import {purgeShootJoins,shootJoin} from '../src/server/shoot-join';
import {accountCode,ticketPattern} from '../src/domain/archer-codes';
import type {User} from '../src/domain/types';

const opened:DatabaseSync[]=[];
afterEach(()=>{vi.useRealTimers();for(const db of opened.splice(0))db.close();});
async function fixture(){
 vi.useFakeTimers({toFake:['Date']});vi.setSystemTime('2026-12-01T12:00:00Z');
 const sql=new DatabaseSync(':memory:');opened.push(sql);
 for(const name of ['0001_initial','0017_archer_profiles','0018_shoot_join'])sql.exec(readFileSync(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
 class Statement{
  constructor(readonly q:string,readonly args:SQLInputValue[]=[]){}
  bind(...args:SQLInputValue[]){return new Statement(this.q,args);}
  async first(){return sql.prepare(this.q).get(...this.args)??null;}
  async all(){return {results:sql.prepare(this.q).all(...this.args)};}
  async run(){return sql.prepare(this.q).run(...this.args);}
 }
 const db={prepare:(q:string)=>new Statement(q),async batch(statements:Statement[]){
  sql.exec('BEGIN');try{const result=await Promise.all(statements.map(s=>s.all()));sql.exec('COMMIT');return result;}
  catch(error){sql.exec('ROLLBACK');throw error;}
 }} as unknown as D1Database;
 const scope=await site(db);
 const client=(id:string,name:string)=>{
  const user:User={id,email:id+'@example.test',name,roles:id==='outsider'?['admin']:['participant']};
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(id,JSON.stringify(user.roles));
  sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,0,0)').run(id,name,user.email);
  const app=new Hono<AppEnv>();
  app.use('*',async(c,next)=>{c.set('user',user);await next();});
  app.post('/api/shoot-join',shootJoin);
  return async(action:string,fields:object={},status=200)=>{
   const body=JSON.stringify({action,actor:id,siteId:scope.site_id,generation:scope.generation,...fields});
   const response=await app.request('/api/shoot-join',{method:'POST',body},{DB:db} as Env);
   expect(response.status,action).toBe(status);
   return status===200?response.json():null;
  };
 };
 const host=client('host','Lane Leader'),first=client('first','Robin Kay'),second=client('second','Robin Kay'),other=client('outsider','Other Admin');
 const create=async(who:typeof host,purpose:'practice'|'roster')=>await who('create',{purpose}) as {token:string;expires:number};
 const count=(table:string)=>sql.prepare('SELECT count(*) AS n FROM '+table).get()!.n;
 return {db,sql,host,first,second,other,count,create};
}

describe('shoot check-in',()=>{
 it('requires a preview by the same account and an explicit purpose before sharing',async()=>{
  const {sql,host,first,second,other,count,create}=await fixture();
  await host('create',{},400);
  const purpose='roster';
  const {token,expires}=await create(host,purpose);
  expect(ticketPattern.test(token)).toBe(true);expect(expires).toBe(Date.now()+600_000);
  await first('join',{token,purpose},404);
  await host('peek',{token},404);
  expect(await first('peek',{token})).toEqual({host:'Lane Leader',expires,purpose});
  expect(await host('list',{token})).toEqual({archers:[]});
  expect(count('archer_profiles')).toBe(0);
  expect(sql.prepare('SELECT archer_id FROM shoot_join_requests').get()?.archer_id).toBeNull();
  await first('join',{token},400);
  await first('join',{token,purpose:'practice'},404);
  await second('join',{token,purpose},404);
  await other('list',{token},404);await other('close',{token},404);
  for(const patch of [{siteId:'other'},{actor:'host'},{generation:2}])await first('join',{token,purpose,...patch},403);
  expect(await first('join',{token,purpose})).toEqual({joined:true});
  await first('list',{token},404);
  const before=sql.prepare('SELECT joined FROM shoot_join_requests').get()?.joined;
  vi.setSystemTime(Date.now()+500);
  expect(await first('join',{token,purpose})).toEqual({joined:true});
  expect(sql.prepare('SELECT joined FROM shoot_join_requests').get()?.joined).toEqual(before);
  expect(await second('peek',{token:token.replaceAll('-','').toLowerCase()})).toEqual({host:'Lane Leader',expires,purpose});
  expect(await second('join',{token,purpose})).toEqual({joined:true});
  const codes=sql.prepare('SELECT code FROM archer_profiles ORDER BY rowid').all().map(r=>r.code);
  expect(new Set(codes).size).toBe(2);
  for(const code of codes)expect(accountCode.safeParse(code).success).toBe(true);
  expect(await host('list',{token})).toEqual({archers:codes.map(code=>({name:'Robin Kay',code}))});
  expect(JSON.stringify(sql.prepare('SELECT * FROM shoot_join_sessions').all()).includes(token.replaceAll('-',''))).toBe(false);
  expect(count('aggregates')).toBe(0);expect(count('journal')).toBe(0);
  expect(sql.prepare("SELECT roles FROM members WHERE user_id='first'").get()?.roles).toBe('["participant"]');
  sql.exec("UPDATE members SET active=0 WHERE user_id='second'");
  expect(await host('list',{token})).toEqual({archers:[{name:'Robin Kay',code:codes[0]}]});
  expect(await host('close',{token})).toEqual({closed:true});
  expect(count('shoot_join_sessions')).toBe(0);expect(count('shoot_join_requests')).toBe(0);
  await first('join',{token,purpose},404);await host('list',{token},404);
 });
 it('replaces just this host’s queue and blocks cross-generation or inactive access',async()=>{
  const {sql,host,first,other,count,create}=await fixture();
  const purpose='practice',old=await create(host,purpose),another=await create(other,purpose);
  await first('peek',{token:old.token});await first('join',{token:old.token,purpose});
  const {token}=await create(host,purpose);
  expect(count('shoot_join_sessions')).toBe(2);expect(count('shoot_join_requests')).toBe(0);
  await first('peek',{token:old.token},404);await host('close',{token:old.token},404);
  await first('join',{token,purpose},404);
  expect(await other('list',{token:another.token})).toEqual({archers:[]});
  await first('peek',{token});
  sql.exec("UPDATE members SET active=0 WHERE user_id='host'");
  await first('peek',{token},404);await first('join',{token,purpose},404);
  sql.exec("UPDATE members SET active=1 WHERE user_id='host'; UPDATE site SET generation=2");
  await first('join',{token,purpose},403);
  await first('join',{token,purpose,generation:2},404);await host('list',{token,generation:2},404);
 });
 it('rejects expiry at the exact boundary and erases preview and queue rows',async()=>{
  const {db,host,first,count,create}=await fixture();
  const purpose='practice',{token,expires}=await create(host,purpose);
  await first('peek',{token});
  vi.setSystemTime(expires);
  await first('join',{token,purpose},404);
  expect(count('shoot_join_requests')).toBe(0);expect(count('shoot_join_sessions')).toBe(0);
  for(const action of ['peek','list','close'])await host(action,{token},404);
  const next=await create(host,purpose);await first('peek',{token:next.token});
  await first('join',{token:next.token,purpose});
  vi.setSystemTime(next.expires);await purgeShootJoins(db);
  expect(count('shoot_join_sessions')).toBe(0);expect(count('shoot_join_requests')).toBe(0);
 });
 it('bounds repeated polling separately per signed-in caller',async()=>{
  const {host,other,create}=await fixture();
  const {token}=await create(host,'practice');
  for(let n=1;n<40;n++)await host('list',{token});
  await host('list',{token},429);
  await other('peek',{token});
  vi.setSystemTime(Date.now()+60000);await host('close',{token});
 });
});
