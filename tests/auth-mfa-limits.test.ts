import {createHmac} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {serializeSignedCookie} from 'better-call';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {auth,authenticationResponse} from '../src/server/auth';
import type {Env} from '../src/server/db';

const databases:DatabaseSync[]=[];
const instant=1_800_000_000_000;
const date=(value:number)=>new Date(value).toISOString();
const factorName='__Secure-better-auth.two_factor',sessionName='__Secure-better-auth.session_token';
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(instant);});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();for(const db of databases.splice(0))db.close();});
function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql','0003_auth_admission.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 const faults={lookup:false,admission:0,batches:0,afterPrincipalRead:undefined as ((query:string)=>void)|undefined};
 const factorReads:string[]=[];
 const privateFailure='synthetic-private-db-detail SELECT session_token verification-token';
 class Statement {
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  async first(column?:string){
   const principalRead=/^SELECT u\.id(?:,|\s)/.test(this.query);
   if(faults.lookup&&principalRead)throw Error(privateFailure);
   const row=sql.prepare(this.query).get(...this.values);
   if(principalRead)faults.afterPrincipalRead?.(this.query);
   return column?row?.[column]??null:row??null;
  }
  execute(){
   if(/\bfrom\s+"twoFactor"/i.test(this.query))factorReads.push(...this.values.filter((value):value is string=>value==='adult-a'||value==='adult-b'));
   const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};
  }
  async all(){return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async exec(query:string){sql.exec(query);return {count:1,duration:0};},async batch(statements:Statement[]){
  const admission=statements.some(statement=>statement.query.includes('auth_admission'));
  if(admission&&++faults.batches===faults.admission)throw Error(privateFailure);
  sql.exec('BEGIN');try{const result=statements.map(statement=>statement.execute());sql.exec('COMMIT');return result;}catch(error){sql.exec('ROLLBACK');throw error;}
 }} as unknown as D1Database;
 const origin='https://synthetic-mfa.workspace.test',secret='synthetic-mfa-signing-secret'.repeat(3);
 const env={DB:db,BETTER_AUTH_SECRET:secret,APP_ORIGIN:origin,APP_ENV:'production'} as Env;
 // The installed D1 adapter writes ISO strings even though SQLite's schema
 // declares INTEGER affinity. Match its real representation, including expiry.
 for(const user of ['adult-a','adult-b'])sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt,twoFactorEnabled) VALUES(?,?,?,?,?,1)').run(user,`Synthetic ${user}`,`${user}@example.test`,date(instant),date(instant));
 for(const user of ['adult-a','adult-b'])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user,'["scorer"]');
 let sequence=0;
 const signed=async(name:string,value:string,key=secret)=>(await serializeSignedCookie(name,value,key,{httpOnly:true,secure:true,path:'/'})).split(';')[0];
 const challenge=async(user='adult-a',expires=Date.now()+600_000)=>{
  const serial=++sequence,token=`2fa-${String(serial).padStart(20,'0')}`;
  sql.prepare('INSERT INTO verification(id,identifier,value,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(`verification-${serial}`,token,user,date(expires),date(Date.now()),date(Date.now()));
  return {token,cookie:await signed(factorName,token)};
 };
 const session=async(user='adult-a',expires=Date.now()+600_000)=>{
  const serial=++sequence,token=`synthetic-session-${serial}`,id=`session-${serial}`;
  sql.prepare('INSERT INTO "session"(id,token,userId,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(id,token,user,date(expires),date(Date.now()),date(Date.now()));
  return {id,token,cookie:await signed(sessionName,token)};
 };
 const rows=()=>sql.prepare('SELECT key,count,expires_at FROM auth_admission ORDER BY key').all() as {key:string;count:number;expires_at:number}[];
 const accountKey=(user:string,window:'short'|'long')=>createHmac('sha256',secret).update(JSON.stringify(['auth-admission-v1','account',JSON.stringify(['mfa',user,window])])).digest('hex');
 const account=(user='adult-a')=>Object.fromEntries((['short','long'] as const).map(window=>[window,rows().find(row=>row.key===accountKey(user,window))]));
 const attempt=(cookie?:string,path='verify-backup-code',ip='198.51.100.42',body:Record<string,unknown>={code:'000000'})=>authenticationResponse(env,new Request(`${origin}/api/auth/two-factor/${path}`,{method:'POST',headers:{Origin:origin,'Content-Type':'application/json','CF-Connecting-IP':ip,...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)}));
 return {sql,env,secret,privateFailure,faults,factorReads,signed,challenge,session,rows,account,attempt};
}
type Fixture=ReturnType<typeof fixture>;
async function invalidFactor(response:Response,code='BACKUP_CODES_NOT_ENABLED'){
 expect(response.status,await response.clone().text()).toBe(400);expect(await response.json()).toMatchObject({code});
}
async function limited(response:Response){
 expect(response.status,await response.clone().text()).toBe(429);expect(Number(response.headers.get('Retry-After'))).toBeGreaterThan(0);
 expect(response.headers.get('X-Retry-After')).toBe(response.headers.get('Retry-After'));
}
function assertNoAccount(f:Fixture){expect(f.account()).toEqual({short:undefined,long:undefined});expect(f.account('adult-b')).toEqual({short:undefined,long:undefined});}

describe('MFA admission from verified authentication context',()=>{
 it.each(['session','challenge'] as const)('does not charge an expired %s created by the installed adapter itself',async kind=>{
  const f=fixture(),context=await auth(f.env,new Request(f.env.APP_ORIGIN!)).$context;
  let cookie:string,stored:Record<string,unknown>|undefined;
  if(kind==='session'){
   const session=await context.internalAdapter.createSession('adult-a',false,{expiresAt:new Date(instant-1)},true);
   cookie=await f.signed(sessionName,session.token);
   stored=f.sql.prepare('SELECT expiresAt FROM "session" WHERE id=?').get(session.id);
  }else{
   const identifier=`2fa-${'q'.repeat(20)}`;
   const challenge=await context.internalAdapter.createVerificationValue({identifier,value:'adult-a',expiresAt:new Date(instant)});
   cookie=await f.signed(factorName,identifier);
   stored=f.sql.prepare('SELECT expiresAt FROM verification WHERE id=?').get(challenge!.id);
  }
  expect(stored?.expiresAt).toBe(date(kind==='session'?instant-1:instant));
  expect((await f.attempt(cookie)).status).toBe(401);assertNoAccount(f);expect(f.factorReads).toEqual([]);
 });

 it('matches the installed session expiry equality boundary',async()=>{
  const f=fixture(),session=await f.session('adult-a',instant);
  await invalidFactor(await f.attempt(session.cookie));expect(f.account()).toMatchObject({short:{count:1},long:{count:1}});
 });

 it.each(['session','challenge'] as const)('does not charge expired legacy numerical %s timestamps',async kind=>{
  const f=fixture(),entry=kind==='session'?await f.session():await f.challenge();
  if(kind==='session')f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE token=?').run(instant-1,entry.token);
  else f.sql.prepare('UPDATE verification SET expiresAt=? WHERE identifier=?').run(instant,entry.token);
  expect((await f.attempt(entry.cookie)).status).toBe(401);assertNoAccount(f);expect(f.factorReads).toEqual([]);
 });

 it('shares one short account limit across fresh challenges, factors and source IPs while allowing another adult behind the same NAT',async()=>{
  const f=fixture();
  const factors=[['verify-backup-code','BACKUP_CODES_NOT_ENABLED'],['verify-totp','TOTP_NOT_ENABLED'],['verify-backup-code','BACKUP_CODES_NOT_ENABLED']] as const;
  for(const [index,[path,code]] of factors.entries())await invalidFactor(await f.attempt((await f.challenge()).cookie,path,`198.51.100.${index+1}`),code);
  expect(f.account()).toMatchObject({short:{count:3,expires_at:instant+10_000},long:{count:3,expires_at:instant+300_000}});
  const full=f.account();await limited(await f.attempt((await f.challenge()).cookie,'verify-backup-code','198.51.100.3'));expect(f.account()).toEqual(full);
  await invalidFactor(await f.attempt((await f.challenge('adult-b')).cookie,'verify-backup-code','198.51.100.3'));
  expect(f.account('adult-b')).toMatchObject({short:{count:1},long:{count:1}});
  // No real OTP secret or password was installed. Each admitted request reaches
  // the installed factor validator and fails there, never authenticates.
  expect(f.sql.prepare('SELECT COUNT(*) n FROM "session"').get()!.n).toBe(0);
 });

 it('retains the fifteen-attempt account limit across renewed short windows and challenge IDs',async()=>{
  const f=fixture();
  for(let wave=0;wave<5;wave++){
   vi.setSystemTime(instant+wave*11_000);
   for(let attempt=0;attempt<3;attempt++)await invalidFactor(await f.attempt((await f.challenge()).cookie,'verify-backup-code',`198.51.100.${wave+1}`));
  }
  const full=f.account().long;expect(full).toMatchObject({count:15,expires_at:instant+344_000});
  vi.setSystemTime(instant+55_000);
  const denied=await f.attempt((await f.challenge()).cookie,'verify-backup-code','203.0.113.10');await limited(denied);
  expect(Number(denied.headers.get('Retry-After'))).toBeGreaterThan(10);expect(f.account().long).toEqual(full);
 });

 it('keeps plugin session precedence while charging both distinct signed candidates for possible fallback',async()=>{
  const f=fixture(),live=await f.session('adult-a'),other=await f.challenge('adult-b'),cookies=`${live.cookie}; ${other.cookie}`;
  for(let index=0;index<3;index++)await invalidFactor(await f.attempt(cookies,'verify-totp'),'TOTP_NOT_ENABLED');
  expect(f.factorReads).toEqual(['adult-a','adult-a','adult-a']);
  for(const user of ['adult-a','adult-b'])expect(f.account(user)).toMatchObject({short:{count:3},long:{count:3}});
  await limited(await f.attempt((await f.challenge('adult-a')).cookie));
  await limited(await f.attempt(other.cookie));
 });

 it('charges a user only once when a live session and challenge identify the same account',async()=>{
  const f=fixture(),live=await f.session(),challenge=await f.challenge(),cookie=`${live.cookie}; ${challenge.cookie}`;
  for(let index=1;index<=3;index++){
   await invalidFactor(await f.attempt(cookie));expect(f.account()).toMatchObject({short:{count:index},long:{count:index}});
  }
  await limited(await f.attempt(cookie));expect(f.account()).toMatchObject({short:{count:3},long:{count:3}});
 });

 it('charges the challenge account when the session is revoked after its admission lookup and before factor validation',async()=>{
  const f=fixture(),live=await f.session('adult-a'),challenge=await f.challenge('adult-b');
  f.faults.afterPrincipalRead=query=>{
   if(query.includes('FROM "session"')){f.sql.prepare('DELETE FROM "session" WHERE id=?').run(live.id);f.faults.afterPrincipalRead=undefined;}
  };
  await invalidFactor(await f.attempt(`${live.cookie}; ${challenge.cookie}`,'verify-totp'),'TOTP_NOT_ENABLED');
  // The installed validator actually read B's factor record after A's session
  // disappeared. Both possible principals were already covered by admission.
  expect(f.factorReads).toEqual(['adult-b']);
  for(const user of ['adult-a','adult-b'])expect(f.account(user)).toMatchObject({short:{count:1},long:{count:1}});
  expect(f.sql.prepare('SELECT COUNT(*) n FROM "session"').get()!.n).toBe(0);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM twoFactor').get()!.n).toBe(0);
  expect(f.sql.prepare('SELECT value FROM verification WHERE identifier=?').get(challenge.token)).toMatchObject({value:'adult-b'});
 });

 it('cannot bypass an exhausted challenge account by revoking another account session after admission reads it',async()=>{
  const f=fixture(),challenge=await f.challenge('adult-b');
  for(let index=0;index<3;index++)await invalidFactor(await f.attempt(challenge.cookie,'verify-totp'),'TOTP_NOT_ENABLED');
  const full=f.account('adult-b'),live=await f.session('adult-a');
  f.faults.afterPrincipalRead=query=>{
   if(query.includes('FROM "session"')){f.sql.prepare('DELETE FROM "session" WHERE id=?').run(live.id);f.faults.afterPrincipalRead=undefined;}
  };
  await limited(await f.attempt(`${live.cookie}; ${challenge.cookie}`,'verify-totp','203.0.113.42'));
  expect(f.account('adult-b')).toEqual(full);expect(f.factorReads).toEqual(['adult-b','adult-b','adult-b']);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM "session"').get()!.n).toBe(0);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM twoFactor').get()!.n).toBe(0);
 });

 it.each(['unsigned','wrong-signature','malformed','missing','expired','deleted','missing-user','latest-expired','latest-missing-user'] as const)('does not assign an account budget from a %s challenge',async kind=>{
  const f=fixture(),entry=await f.challenge();let cookie=entry.cookie;
  if(kind==='unsigned')cookie=`${factorName}=${entry.token}`;
  if(kind==='wrong-signature')cookie=await f.signed(factorName,entry.token,'unrelated-synthetic-secret'.repeat(3));
  if(kind==='malformed')cookie=await f.signed(factorName,'adult-a');
  if(kind==='missing')cookie=await f.signed(factorName,`2fa-${'z'.repeat(20)}`);
  if(kind==='expired')f.sql.prepare('UPDATE verification SET expiresAt=? WHERE identifier=?').run(date(instant),entry.token);
  if(kind==='deleted')f.sql.prepare('DELETE FROM verification WHERE identifier=?').run(entry.token);
  if(kind==='missing-user')f.sql.prepare('UPDATE verification SET value=? WHERE identifier=?').run('arbitrary-victim',entry.token);
  if(kind.startsWith('latest-'))f.sql.prepare('INSERT INTO verification(id,identifier,value,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run('newer-invalid',entry.token,kind==='latest-missing-user'?'arbitrary-victim':'adult-a',date(kind==='latest-expired'?instant:instant+60_000),date(instant+1),date(instant+1));
  const denied=await f.attempt(cookie,'verify-backup-code','198.51.100.42',{code:'000000',userId:'adult-a',email:'adult-a@example.test'});
  expect(denied.status,await denied.clone().text()).toBe(401);expect(await denied.json()).toMatchObject({code:'INVALID_TWO_FACTOR_COOKIE'});
  assertNoAccount(f);expect(f.rows()).toHaveLength(1);expect(f.rows()[0].count).toBe(1);
 });

 it.each(['expired','revoked','unsigned','missing'] as const)('does not assign an account budget from a %s session',async kind=>{
  const f=fixture(),live=await f.session();let cookie=live.cookie;
  if(kind==='expired')f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').run(date(instant-1),live.id);
  if(kind==='revoked')f.sql.prepare('DELETE FROM "session" WHERE id=?').run(live.id);
  if(kind==='unsigned')cookie=`${sessionName}=${live.token}`;
  if(kind==='missing')cookie=await f.signed(sessionName,'arbitrary-victim');
  const denied=await f.attempt(cookie);expect(denied.status).toBe(401);expect(await denied.json()).toMatchObject({code:'INVALID_TWO_FACTOR_COOKIE'});
  assertNoAccount(f);expect(f.rows()).toHaveLength(1);
 });

 it('falls back from a revoked session to the different valid challenge account',async()=>{
  const f=fixture(),old=await f.session('adult-a'),challenge=await f.challenge('adult-b');f.sql.prepare('DELETE FROM "session" WHERE id=?').run(old.id);
  await invalidFactor(await f.attempt(`${old.cookie}; ${challenge.cookie}`));
  expect(f.account()).toEqual({short:undefined,long:undefined});expect(f.account('adult-b')).toMatchObject({short:{count:1},long:{count:1}});
 });

 it.each(['session','challenge'] as const)('fails closed on a malformed persisted %s expiry without charging an account',async kind=>{
  const f=fixture(),entry=kind==='session'?await f.session():await f.challenge();
  if(kind==='session')f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE token=?').run('not-a-date',entry.token);
  else f.sql.prepare('UPDATE verification SET expiresAt=? WHERE identifier=?').run('not-a-date',entry.token);
  const response=await f.attempt(entry.cookie),body=await response.text();
  expect(response.status,body).toBe(503);expect(response.headers.get('Retry-After')).toBe('2');
  expect(body).toContain('Sign-in is temporarily unavailable.');
  for(const privateValue of ['not-a-date',entry.token,f.secret,'adult-a'])expect(body).not.toContain(privateValue);
  assertNoAccount(f);expect(f.factorReads).toEqual([]);
 });

 it('bounds invalid-cookie traffic by the source route without manufacturing arbitrary account keys',async()=>{
  const f=fixture();
  for(let index=0;index<100;index++)expect((await f.attempt(`${factorName}=unsigned-${index}`)).status).toBe(401);
  const full=f.rows();expect(full).toEqual([{key:expect.stringMatching(/^[a-f0-9]{64}$/),count:100,expires_at:instant+10_000}]);
  await limited(await f.attempt(`${factorName}=another-unsigned-value`));expect(f.rows()).toEqual(full);assertNoAccount(f);
 });

 it.each(['challenge-lookup','session-lookup','source-admission','short-admission','long-admission'] as const)('sanitizes %s dependency failures without passing factor verification',async kind=>{
  const f=fixture(),entry=kind==='session-lookup'?await f.session():await f.challenge();
  if(kind==='challenge-lookup'||kind==='session-lookup')f.faults.lookup=true;
  else f.faults.admission={'source-admission':1,'short-admission':2,'long-admission':3}[kind];
  const response=await f.attempt(entry.cookie),text=await response.text();expect(response.status,text).toBe(503);expect(response.headers.get('Retry-After')).toBe('2');
  expect(text).toContain('Sign-in is temporarily unavailable.');
  for(const privateValue of [f.privateFailure,f.secret,entry.token,'adult-a@example.test','SELECT','verification-token'])expect(text).not.toContain(privateValue);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM "session"').get()!.n).toBe(kind==='session-lookup'?1:0);
  if(kind!=='long-admission')assertNoAccount(f);else expect(f.account()).toMatchObject({short:{count:1},long:undefined});
 });
});

it('never repeats text from the address of the sign-in error page',async()=>{
 const f=fixture(),origin=f.env.APP_ORIGIN!;
 for(const APP_ENV of ['local','production'])for(const query of ['?error=planted-code&error_description=Call+planted-number',''] ){
  const response=await authenticationResponse({...f.env,APP_ENV},new Request(origin+'/api/auth/error'+query));
  expect(response.status).toBe(302);expect(response.headers.get('Location')).toBe(origin+'/');
  expect(await response.text()+JSON.stringify([...response.headers])).not.toContain('planted');
 }
});
