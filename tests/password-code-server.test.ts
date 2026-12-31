import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,Response as WorkerResponse,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {afterEach,beforeAll,describe,expect,it,vi} from 'vitest';
import {passwordEmail,passwordMailer,unusableCode,type PasswordEmail} from '../src/server/password-codes';
import type {Env} from '../src/server/db';

// The whole Worker over real D1 transactions. All accounts are synthetic.
const origin='http://localhost:8787',secret='synthetic-password-code-secret'.repeat(2);
const old='Synthetic-old-password-1!',next='Synthetic-new-password-2!';
let script='';
const open:Miniflare[]=[];
vi.setConfig({testTimeout:30_000,hookTimeout:30_000});
beforeAll(async()=>{
 const bundled=await build({entryPoints:['src/server/index.ts'],absWorkingDir:fileURLToPath(new URL('../',import.meta.url)),bundle:true,write:false,format:'esm',platform:'neutral',mainFields:['module','main'],conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 script=bundled.outputFiles[0].text;
});
afterEach(async()=>{await Promise.all(open.splice(0).map(mf=>mf.dispose()));});

async function workspace(mailer=true){
 const mail:PasswordEmail[]=[],post={status:202};
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],r2Buckets:['EVIDENCE'],
  bindings:{APP_ENV:'local',APP_ORIGIN:origin,BETTER_AUTH_SECRET:secret},
  ...(mailer?{serviceBindings:{IDENTITY_MAILER:async(request:{json():Promise<unknown>})=>{if(post.status<300)mail.push(await request.json() as PasswordEmail);return new WorkerResponse('provider detail',{status:post.status});}}}:{})}));
 open.push(mf);
 const db=await mf.getD1Database('DB');
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort()){
  const sql=readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8').replace(/^--.*$/gm,'');
  await db.batch(unstable_splitSqlQuery(sql).map(statement=>db.prepare(statement)));
 }
 const cookies=(response:{headers:{getSetCookie():string[]}})=>response.headers.getSetCookie().map(value=>value.split(';')[0]).filter(value=>!value.endsWith('=')).join('; ');
 const call=(path:string,body?:unknown,cookie='',from=origin)=>mf.dispatchFetch(origin+'/api'+path,{method:body===undefined?'GET':'POST',
  headers:{...(body===undefined?{}:{'Content-Type':'application/json',Origin:from}),...(cookie?{Cookie:cookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const calm=()=>db.prepare('DELETE FROM auth_admission').run();
 const setup=await call('/setup',{name:'Olive Owner',email:'owner@example.test',password:old});expect(setup.status).toBe(200);
 const owner={cookie:cookies(setup),email:'owner@example.test',...(await setup.json() as {user:{id:string}}).user};
 const invite=async(name:string)=>{
  const email=name.toLowerCase().replace(' ','.')+'@example.test';
  const {token}=await (await call('/admin/invites',{name,email,roles:['participant']},owner.cookie)).json() as {token:string};
  const joined=await call('/invites/accept',{token,password:old});expect(joined.status).toBe(200);await calm();
  return {cookie:cookies(joined),email,...(await joined.json() as {user:{id:string}}).user};
 };
 const login=async(email:string,password:string)=>{await calm();return call('/login',{email,password});};
 const ask=async(email:string)=>{const response=await call('/password-code',{email});return {status:response.status,body:await response.json() as Record<string,unknown>};};
 const code=async(email:string)=>{
  await calm();const before=mail.length;expect((await ask(email)).status).toBe(200);
  await vi.waitFor(()=>expect(mail.length).toBe(before+1));
  return mail.at(-1)!.text.match(/^\d{6}$/m)![0];
 };
 const redeem=(email:string,value:string,password=next)=>call('/password-code/redeem',{email,code:value,password});
 const refused=async(email:string,value:string)=>{
  const response=await redeem(email,value);expect(response.status).toBe(400);
  expect((await response.json() as {error:string}).error).toBe(unusableCode);expect(response.headers.getSetCookie()).toEqual([]);
 };
 const alive=async(who:{cookie:string;id:string})=>(await (await call('/session',undefined,who.cookie)).json() as {user:{id:string}|null}).user?.id===who.id;
 return {db,mail,post,call,calm,cookies,owner,invite,login,ask,code,redeem,refused,alive};
}
const wrong=(value:string)=>value==='000000'?'111111':'000000';

describe('password codes by email',()=>{
 it('emails the owner a code that changes the password and ends every session',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member'),value=await w.code('OWNER@Example.test');
  expect(w.mail).toHaveLength(1);expect(w.mail[0]).toMatchObject({to:'owner@example.test',subject:'Your Open Nock password code'});
  expect(w.mail[0].subject).not.toContain(value);expect(w.mail[0].text).toContain('localhost:8787');expect(w.mail[0].html).toContain(value);
  expect(JSON.stringify(await w.db.prepare('SELECT * FROM password_codes').all())).not.toContain(value);
  expect(await w.alive(w.owner)).toBe(true);
  const done=await w.redeem(w.owner.email,value);
  expect(done.status).toBe(200);expect(await done.json()).toEqual({ok:true});expect(done.headers.getSetCookie()).toEqual([]);
  expect(await w.alive(w.owner)).toBe(false);expect(await w.alive(member)).toBe(true);
  expect((await w.login(w.owner.email,old)).status).toBe(401);
  const back=await w.login(w.owner.email,next);expect(back.status).toBe(200);const cookie=w.cookies(back);
  const last=async()=>(await (await w.call('/password-reset/last',undefined,cookie)).json() as {reset:{id:string;email:boolean;by:null;seen:boolean}}).reset;
  const shown=await last();expect(shown).toMatchObject({email:true,by:null,seen:false});
  await w.call('/password-reset/seen',{id:shown.id},cookie);expect((await last()).seen).toBe(true);
  await w.refused(w.owner.email,value);
  const audit=JSON.stringify((await w.db.prepare("SELECT * FROM audit WHERE kind='password-reset-used'").all()).results);
  expect(audit).toContain('"method\\":\\"email');for(const text of [value,next,old])expect(audit).not.toContain(text);
 });
 it('answers alike for known, unknown and former members, and emails only the first',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member'),former=await w.invite('Fay Former');
  await w.db.prepare('UPDATE members SET active=0 WHERE user_id=?').bind(former.id).run();
  const replies=[];for(const email of [member.email,'nobody@example.test',former.email])replies.push(await w.ask(email));
  expect(new Set(replies.map(reply=>JSON.stringify(reply))).size).toBe(1);
  await vi.waitFor(()=>expect(w.mail).toHaveLength(1));await new Promise(resolve=>setTimeout(resolve,300));
  expect(w.mail.map(m=>m.to)).toEqual([member.email]);
  for(const email of ['nobody@example.test',former.email,member.email])await w.refused(email,wrong(w.mail[0].text.match(/^\d{6}$/m)![0]));
 });
 it('stops a code after five wrong tries, even when they arrive together',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member'),value=await w.code(member.email);
  const tries=await Promise.all(Array.from({length:8},()=>w.redeem(member.email,wrong(value))));
  expect(tries.every(response=>response.status===400)).toBe(true);
  expect(await w.db.prepare('SELECT attempts FROM password_codes').first('attempts')).toBe(5);
  await w.refused(member.email,value);
  expect((await w.login(member.email,old)).status).toBe(200);
  // A new code starts again.
  expect((await w.redeem(member.email,await w.code(member.email))).status).toBe(200);
 });
 it('refuses replaced and expired codes, and codes from before another password change or lost access',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member'),first=await w.code(member.email),second=await w.code(member.email);
  if(first!==second)await w.refused(member.email,first);
  await w.db.prepare('UPDATE password_codes SET expires_at=? WHERE ended_at IS NULL').bind(new Date(Date.now()-1).toISOString()).run();
  await w.refused(member.email,second);
  const third=await w.code(member.email);
  await w.db.prepare("UPDATE account SET password=password||'x' WHERE userId=?").bind(member.id).run();await w.refused(member.email,third);
  const fourth=await w.code(member.email);
  await w.db.prepare('UPDATE members SET active=0 WHERE user_id=?').bind(member.id).run();
  await w.db.prepare('UPDATE members SET active=1 WHERE user_id=?').bind(member.id).run();await w.refused(member.email,fourth);
  expect((await w.db.prepare('SELECT end_reason FROM password_codes ORDER BY rowid').all()).results.map(row=>row.end_reason)).toEqual(['replaced','replaced','password-changed','access-ended']);
 });
 it('lets only one of two uses of the same code win, and never another person’s code',async()=>{
  const w=await workspace(),mia=await w.invite('Mia Member'),ned=await w.invite('Ned Member');
  const value=await w.code(mia.email),other=await w.code(ned.email);if(value!==other)await w.refused(ned.email,value);
  const both=await Promise.all([w.redeem(mia.email,value,next),w.redeem(mia.email,value,next+'x')]);
  expect(both.map(response=>response.status).sort()).toEqual([200,400]);
  const winner=both[0].status===200?next:next+'x';
  expect((await w.login(mia.email,winner)).status).toBe(200);expect((await w.login(ned.email,old)).status).toBe(200);
 });
 it('checks the password first, so a short one does not use up the code',async()=>{
  const w=await workspace(),value=await w.code(w.owner.email),short=await w.redeem(w.owner.email,value,'too short');
  expect(short.status).toBe(400);expect((await short.json() as {error:string}).error).toContain('12 to 128');
  expect((await w.redeem(w.owner.email,value)).status).toBe(200);
 });
 it('limits requests and tries for every address, and says when to try again',async()=>{
  const w=await workspace();await w.calm();
  for(const email of ['owner@example.test','nobody@example.test']){
   for(let i=0;i<3;i++)expect((await w.ask(email)).status).toBe(200);
   const over=await w.call('/password-code',{email});expect(over.status).toBe(429);expect(Number(over.headers.get('Retry-After'))).toBeGreaterThan(60);
  }
  await w.calm();
  for(const email of ['owner@example.test','nobody@example.test']){
   for(let i=0;i<10;i++)await w.redeem(email,'abcdef');
   for(let i=0;i<10;i++)expect((await w.redeem(email,'123456')).status).toBe(400);
   expect((await w.redeem(email,'123456')).status).toBe(429);await w.db.prepare('DELETE FROM auth_admission WHERE count>10').run();
  }
 });
 it('sends at most ten codes a day without saying so, and keeps the open code',async()=>{
  const w=await workspace();await w.code(w.owner.email);
  const day=(count:number)=>w.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO password_codes(id,user_id,code_hash,created_at,expires_at,ended_at,end_reason) SELECT 'old-'||i,?,?,?,?,?,'replaced' FROM n`)
   .bind(count,w.owner.id,'0'.repeat(64),...Array(3).fill(new Date(Date.now()-3600_000).toISOString())).run();
  await day(8);const tenth=await w.code(w.owner.email);await w.calm();
  expect(await w.ask(w.owner.email)).toEqual(await w.ask('nobody@example.test'));await new Promise(resolve=>setTimeout(resolve,300));
  expect(w.mail).toHaveLength(2);expect((await w.redeem(w.owner.email,tenth)).status).toBe(200);
  // Requests for unknown addresses leave only short-lived counters, which sign-in shares.
  expect(Number(await w.db.prepare('SELECT max(expires_at) FROM auth_admission').first('max(expires_at)'))).toBeLessThan(Date.now()+901_000);
 });
 it('refuses other sites, reports when email is not set up, and keeps provider errors private',async()=>{
  const w=await workspace(),without=await workspace(false);
  expect((await w.call('/password-code',{email:w.owner.email},'','https://other.test')).status).toBe(403);
  expect(await (await w.call('/session')).json()).toMatchObject({passwordEmail:true});
  expect(await (await without.call('/session')).json()).not.toHaveProperty('passwordEmail');
  const off=await without.ask(w.owner.email);expect(off.status).toBe(503);expect(off.body.error).toContain('Ask your club owner');
  for(const email of ['ow ner@example.test',' owner@example.test','owner@example.test ','owner'])expect((await w.ask(email)).status,email).toBe(400);
  w.post.status=500;await w.calm();const failed=await w.ask(w.owner.email);
  expect(failed).toEqual({status:200,body:{ok:true,minutes:10}});expect(w.mail).toHaveLength(0);
 });
});
describe('the email and where it can go',()=>{
 it('escapes names and keeps them on one line',()=>{
  const mail=passwordEmail('a@example.test','<img src=x>\nEve','012345','https://club.example');
  expect(mail.html).not.toContain('<img');expect(mail.text.split('\n')[0]).toBe('Hi <img src=x> Eve,');expect(mail.text).toContain('club.example');
 });
 it('uses the local mailbox only for a local run on this computer',()=>{
  const env=(extra:object)=>({APP_ENV:'local',LOCAL_MAILBOX_URL:'http://127.0.0.1:5174',...extra}) as Env;
  expect(passwordMailer(env({}))).not.toBeNull();
  for(const extra of [{APP_ENV:'production'},{LOCAL_MAILBOX_URL:'https://mail.example'},{LOCAL_MAILBOX_URL:'http://mail.example'},{LOCAL_MAILBOX_URL:undefined}])expect(passwordMailer(env(extra))).toBeNull();
 });
});
