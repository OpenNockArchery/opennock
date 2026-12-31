import {createHash,createHmac} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {afterEach,beforeAll,describe,expect,it} from 'vitest';
import {redeemReset,createReset,listResets,revokeReset,unusableLink} from '../src/server/password-reset';
import {authenticationResponse,currentUser} from '../src/server/auth';
import type {Env} from '../src/server/db';
import type {User} from '../src/domain/types';

// The whole Worker over real D1 transactions. All accounts are synthetic.
const origin='http://localhost:8787',secret='synthetic-password-reset-secret'.repeat(2);
const old='Synthetic-old-password-1!',next='Synthetic-new-password-2!';
let script='';
const open:Miniflare[]=[];
beforeAll(async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 const bundled=await build({entryPoints:['src/server/index.ts'],absWorkingDir:root,bundle:true,write:false,format:'esm',platform:'neutral',mainFields:['module','main'],conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 script=bundled.outputFiles[0].text;
});
afterEach(async()=>{await Promise.all(open.splice(0).map(mf=>mf.dispose()));});

/** The same database seen by a second Worker isolate, which stops just before
 * the first write that matches and waits. */
function paused(db:unknown,match:RegExp){
 const real=db as D1Database;
 let arrive=()=>{},release=()=>{},stopped=false;
 const reached=new Promise<void>(resolve=>{arrive=resolve;}),go=new Promise<void>(resolve=>{release=resolve;});
 const gate=async(sql:string)=>{if(!stopped&&match.test(sql)){stopped=true;arrive();await go;}};
 type Wrapped={sql:string;statement:D1PreparedStatement};
 const wrap=(sql:string,statement:D1PreparedStatement):object=>({sql,statement,bind:(...values:unknown[])=>wrap(sql,statement.bind(...values)),
  first:async(column?:string)=>{await gate(sql);return column===undefined?statement.first():statement.first(column);},
  run:async()=>{await gate(sql);return statement.run();},all:async()=>{await gate(sql);return statement.all();}});
 const DB={prepare:(sql:string)=>wrap(sql,real.prepare(sql)),exec:(sql:string)=>real.exec(sql),
  batch:async(list:Wrapped[])=>{for(const item of list)await gate(item.sql);return real.batch(list.map(item=>item.statement));}} as unknown as D1Database;
 const env={DB,BETTER_AUTH_SECRET:secret,APP_ORIGIN:origin,APP_ENV:'local'} as Env;
 const send=(path:string,body:unknown,cookie='')=>authenticationResponse(env,new Request(origin+'/api/auth'+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:origin,...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(body)}));
 return {env,send,reached,release:()=>release()};
}
const totp=(uri:string)=>{
 const key=new URL(uri).searchParams.get('secret')!;
 const bits=[...key.replace(/=+$/,'')].map(c=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5,'0')).join('');
 const bytes=Buffer.from((bits.match(/.{8}/g)??[]).map(b=>parseInt(b,2))),step=Buffer.alloc(8);step.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
 const mac=createHmac('sha1',bytes).update(step).digest(),at=mac[19]&15;
 return String((mac.readUInt32BE(at)&0x7fffffff)%1e6).padStart(6,'0');
};
const writes={session:/insert into "session"/i,record:/insert into "verification"/i};

type Client={cookie:string;id:string;email:string;name:string};
async function workspace(){
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],r2Buckets:['EVIDENCE'],
  bindings:{APP_ENV:'local',APP_ORIGIN:origin,BETTER_AUTH_SECRET:secret}}));
 open.push(mf);
 const db=await mf.getD1Database('DB');
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort()){
  const sql=readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8').replace(/^--.*$/gm,'');
  await db.batch(unstable_splitSqlQuery(sql).map(statement=>db.prepare(statement)));
 }
 const cookies=(response:{headers:{getSetCookie():string[]}})=>response.headers.getSetCookie().map(value=>value.split(';')[0]).filter(value=>!value.endsWith('=')).join('; ');
 const call=(path:string,body?:unknown,cookie='')=>mf.dispatchFetch(origin+'/api'+path,{method:body===undefined?'GET':'POST',
  headers:{...(body===undefined?{}:{'Content-Type':'application/json',Origin:origin}),...(cookie?{Cookie:cookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const calm=()=>db.prepare('DELETE FROM auth_admission').run();
 const setup=await call('/setup',{name:'Olive Owner',email:'owner@example.test',password:old});
 expect(setup.status).toBe(200);
 const owner:Client={cookie:cookies(setup),...(await setup.json() as {user:{id:string;email:string;name:string}}).user};
 const invite=async(name:string,roles:string[]):Promise<Client>=>{
  const email=name.toLowerCase().replace(' ','.')+'@example.test';
  const made=await call('/admin/invites',{name,email,roles},owner.cookie);expect(made.status).toBe(200);
  const {token}=await made.json() as {token:string};
  const joined=await call('/invites/accept',{token,password:old});expect(joined.status,await joined.clone().text()).toBe(200);
  await calm();
  return {cookie:cookies(joined),...(await joined.json() as {user:{id:string;email:string;name:string}}).user};
 };
 const login=async(who:{email:string},password:string)=>{await calm();return call('/login',{email:who.email,password});};
 const link=async(who:Client)=>{
  const response=await call('/admin/password-resets',{userId:who.id},owner.cookie);expect(response.status,await response.clone().text()).toBe(200);
  const made=await response.json() as {id:string;expiresAt:string;url:string},url=new URL(made.url);
  expect(url.search).toBe('');expect(url.pathname).toBe('/');
  return {...made,token:new URLSearchParams(url.hash.slice(1)).get('reset')!};
 };
 const redeem=(token:string,password=next)=>call('/password-reset',{token,password});
 const alive=async(who:Client)=>(await (await call('/session',undefined,who.cookie)).json() as {user:User|null}).user?.id===who.id;
 const refused=async(token:string)=>{
  const response=await redeem(token);expect(response.status).toBe(400);
  expect((await response.json() as {error:string}).error).toBe(unusableLink);
  expect(response.headers.getSetCookie()).toEqual([]);
 };
 const count=async(sql:string,...values:unknown[])=>Number(await db.prepare(sql).bind(...values).first('n'));
 return {mf,db,call,calm,cookies,owner,invite,login,link,redeem,alive,refused,count};
}

describe('password reset links',()=>{
 it('sets the password, ends every session, signs nobody in and tells the member',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  const second=await w.login(member,old);expect(second.status).toBe(200);
  const other:Client={...member,cookie:w.cookies(second)};
  const made=await w.link(member);
  expect(made.token).toMatch(/^[a-f0-9]{64}$/);
  expect(Math.abs(Date.parse(made.expiresAt)-Date.now()-3600_000)).toBeLessThan(10_000);
  expect(await w.alive(member)&&await w.alive(other)).toBe(true);
  // Making a link changes nothing for the member.
  const stored=await w.db.prepare('SELECT * FROM password_resets').first();
  expect(JSON.stringify(stored)).not.toContain(made.token);

  const done=await w.redeem(made.token);
  expect(done.status).toBe(200);expect(await done.json()).toEqual({ok:true});
  expect(done.headers.getSetCookie()).toEqual([]);
  expect(await w.alive(member)).toBe(false);expect(await w.alive(other)).toBe(false);
  expect(await w.alive(w.owner)).toBe(true);
  expect((await w.call('/bootstrap',undefined,member.cookie)).status).toBe(401);
  expect((await w.login(member,old)).status).toBe(401);
  const back=await w.login(member,next);expect(back.status).toBe(200);
  const cookie=w.cookies(back);
  const {reset}=await (await w.call('/password-reset/last',undefined,cookie)).json() as {reset:{id:string;at:string;by:string;seen:boolean}};
  expect(reset).toMatchObject({by:'Olive Owner',seen:false});expect(Math.abs(Date.parse(reset.at)-Date.now())).toBeLessThan(30_000);
  // Another account cannot dismiss the message.
  await w.call('/password-reset/seen',{id:reset.id},w.owner.cookie);
  expect(await (await w.call('/password-reset/last',undefined,cookie)).json()).toMatchObject({reset:{seen:false}});
  await w.call('/password-reset/seen',{id:reset.id},cookie);
  expect(await (await w.call('/password-reset/last',undefined,cookie)).json()).toEqual({reset:{...reset,seen:true}});
  expect(await (await w.call('/password-reset/last',undefined,w.owner.cookie)).json()).toEqual({reset:null});

  const audit=(await w.db.prepare("SELECT kind,actor_id,after_json,before_json,reason FROM audit WHERE kind LIKE 'password-reset%' ORDER BY rowid").all()).results;
  expect(audit.map(row=>[row.kind,row.actor_id])).toEqual([['password-reset-created',w.owner.id],['password-reset-used',member.id]]);
  const text=JSON.stringify(audit)+JSON.stringify((await w.db.prepare('SELECT * FROM journal').all()).results.filter(row=>row.collection==='_commits'));
  for(const secretText of [made.token,createHash('sha256').update(made.token).digest('hex'),String(stored!.token_hash),old,next,'Mia','Olive','example.test'])expect(text).not.toContain(secretText);
 },60_000);

 it('allows the owner only, and never for the owner’s own account',async()=>{
  const w=await workspace(),admin=await w.invite('Ada Admin',['admin']),coach=await w.invite('Cam Coach',['coach']),member=await w.invite('Mia Member',['participant']);
  // A full club authority grants club work, not control of other accounts.
  const site=await w.db.prepare('SELECT * FROM site').first();
  const club=crypto.randomUUID();
  expect((await w.call('/clubs',{id:club,commandId:crypto.randomUUID(),expectedVersion:0,expectedGeneration:site!.generation,definition:{name:'Synthetic Club',active:true},reason:'Fixture'},w.owner.cookie)).status).toBe(200);
  const access=await w.call('/clubs/'+club+'/access',{id:crypto.randomUUID(),commandId:crypto.randomUUID(),expectedVersion:0,expectedGeneration:site!.generation,reason:'Fixture',
   definition:{clubId:club,userId:coach.id,actions:['metadata','roster','manage-access'],revoked:false,expiresAt:null}},w.owner.cookie);
  expect(access.status,await access.clone().text()).toBe(200);
  const made=await w.link(member);
  for(const [who,target] of [[admin,member],[admin,w.owner],[admin,coach],[admin,admin],[coach,member],[coach,coach],[member,member],[member,w.owner]] as const){
   const response=await w.call('/admin/password-resets',{userId:target.id},who.cookie);
   expect(response.status,who.name+' for '+target.name).toBe(403);
   expect((await w.call('/admin/password-resets/'+made.id+'/revoke',{},who.cookie)).status).toBe(403);
  }
  expect((await w.call('/admin/password-resets',{userId:w.owner.id},w.owner.cookie)).status).toBe(403);
  expect((await w.call('/admin/password-resets',{userId:member.id})).status).toBe(401);
  expect((await w.call('/password-reset/last')).status).toBe(401);
  expect(await (await w.call('/admin/password-resets',undefined,admin.cookie)).json()).toEqual({owner:false,members:[]});
  expect((await w.call('/admin/password-resets',undefined,coach.cookie)).status).toBe(403);
  // A same-site page is required for every change.
  for(const path of ['/admin/password-resets','/password-reset'])expect((await w.mf.dispatchFetch(origin+'/api'+path,{method:'POST',headers:{'Content-Type':'application/json',Origin:'http://elsewhere.test',Cookie:w.owner.cookie},body:'{}'})).status).toBe(403);
  for(const userId of ['missing','',7])expect([400,409]).toContain((await w.call('/admin/password-resets',{userId},w.owner.cookie)).status);
  const list=await (await w.call('/admin/password-resets',undefined,w.owner.cookie)).json() as {owner:boolean;members:{id:string;link:object|null}[]};
  expect(list.owner).toBe(true);expect(list.members.map(m=>[m.id,!!m.link])).toEqual([[admin.id,false],[coach.id,false],[member.id,true]]);
  expect(JSON.stringify(list)).not.toContain(made.token);
  // The owner may recover another administrator, the most powerful account
  // below them. An imported owner row in a later generation changes nothing.
  await w.db.prepare("INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at) VALUES('copied','m',2,'owner-initialized',?,'2020-01-01T00:00:00.000Z')").bind(admin.id).run();
  expect((await w.call('/admin/password-resets',{userId:member.id},admin.cookie)).status).toBe(403);
  await w.refused((await w.link(admin)).token.replace(/^./,c=>c==='0'?'1':'0'));
  expect((await w.redeem((await w.link(admin)).token)).status).toBe(200);
  // Losing administration or access ends the owner's own power too.
  await w.db.prepare('UPDATE members SET roles=? WHERE user_id=?').bind('["coach"]',w.owner.id).run();
  expect((await w.call('/admin/password-resets',{userId:member.id},w.owner.cookie)).status).toBe(403);
 },60_000);

 it('refuses expired, revoked, replaced, used and unknown links with one reply',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  await w.refused('0'.repeat(64));await w.refused('short');
  const short=await w.call('/password-reset',{token:'0'.repeat(64),password:'too short'});
  expect(short.status).toBe(400);expect((await short.json() as {error:string}).error).toMatch(/12 to 128/);

  const first=await w.link(member),second=await w.link(member);
  await w.refused(first.token);
  expect(await w.count('SELECT count(*) AS n FROM password_resets WHERE ended_at IS NULL')).toBe(1);
  expect((await w.call('/admin/password-resets/'+second.id+'/revoke',{},w.owner.cookie)).status).toBe(200);
  expect((await w.call('/admin/password-resets/'+second.id+'/revoke',{},w.owner.cookie)).status).toBe(409);
  await w.refused(second.token);

  const expired=await w.link(member);
  await w.db.prepare('UPDATE password_resets SET expires_at=? WHERE id=?').bind(new Date(Date.now()-1).toISOString(),expired.id).run();
  await w.refused(expired.token);
  const list=await (await w.call('/admin/password-resets',undefined,w.owner.cookie)).json() as {members:{link:object|null}[]};
  expect(list.members[0].link).toBeNull();
  expect(await w.alive(member)).toBe(true);expect((await w.login(member,old)).status).toBe(200);

  const used=await w.link(member);
  // The first reply is lost. Sending it again never sets a password twice or
  // reveals more, and the new password already works.
  expect((await w.redeem(used.token)).status).toBe(200);
  await w.refused(used.token);
  expect((await w.redeem(used.token,'Synthetic-third-password-3!')).status).toBe(400);
  expect((await w.login(member,next)).status).toBe(200);
  expect((await w.login(member,'Synthetic-third-password-3!')).status).toBe(401);
  const reasons=(await w.db.prepare('SELECT end_reason FROM password_resets ORDER BY rowid').all()).results.map(r=>r.end_reason);
  expect(reasons).toEqual(['replaced','revoked','replaced','used']);
 },60_000);

 it('ends an open link when the password changes or access is lost',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  const changed=await w.link(member);
  // Any other route to a new credential, such as an offline repair.
  await w.db.prepare("UPDATE account SET password=(SELECT password FROM account WHERE userId=?) WHERE userId=? AND providerId='credential'").bind(w.owner.id,member.id).run();
  await w.refused(changed.token);
  const lost=await w.link(member);
  await w.db.prepare('UPDATE members SET active=0 WHERE user_id=?').bind(member.id).run();
  await w.refused(lost.token);
  expect((await w.call('/admin/password-resets',{userId:member.id},w.owner.cookie)).status).toBe(409);
  await w.db.prepare('UPDATE members SET active=1 WHERE user_id=?').bind(member.id).run();
  await w.refused(lost.token);
  const removed=await w.link(member);
  await w.db.prepare('DELETE FROM members WHERE user_id=?').bind(member.id).run();
  await w.refused(removed.token);
  expect((await w.db.prepare('SELECT end_reason FROM password_resets ORDER BY rowid').all()).results.map(r=>r.end_reason)).toEqual(['password-changed','access-ended','access-ended']);
 },60_000);

 it('does not let an account rename itself or reach other unused account actions',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  for(const [path,body] of [['update-user',{name:'Owner'}],['update-session',{}],['is-username-available',{username:'owner'}],['two-factor/disable',{password:old}],['two-factor/send-otp',{}],['two-factor/verify-otp',{code:'000000'}]] as const)
   expect((await w.call('/auth/'+path,body,member.cookie)).status,path).toBe(403);
  expect(await w.db.prepare('SELECT name FROM "user" WHERE id=?').bind(member.id).first('name')).toBe('Mia Member');
 },60_000);

 it('refuses the unused password-change route, which could overwrite a new password',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']),hash=()=>w.db.prepare("SELECT password FROM account WHERE userId=?").bind(member.id).first('password');
  const before=await hash(),refused=await w.call('/auth/change-password',{currentPassword:old,newPassword:next,revokeOtherSessions:true},member.cookie);
  expect(refused.status).toBe(403);expect(refused.headers.getSetCookie()).toEqual([]);expect(await hash()).toBe(before);
  expect(await w.alive(member)).toBe(true);expect((await w.login(member,old)).status).toBe(200);
 },60_000);

 it('takes back an old-password sign-in that finishes after the link is used',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']),other=await w.invite('Oz Other',['participant']);
  const {token}=await w.link(member);await w.calm();
  const mine=paused(w.db,writes.session),theirs=paused(w.db,writes.session);
  const late=mine.send('/sign-in/email',{email:member.email,password:old}),unrelated=theirs.send('/sign-in/email',{email:other.email,password:old});
  await Promise.all([mine.reached,theirs.reached]);
  expect((await w.redeem(token)).status).toBe(200);
  const sessions=await w.count('SELECT count(*) AS n FROM "session" WHERE userId=?',other.id);
  mine.release();theirs.release();
  const [refused,kept]=await Promise.all([late,unrelated]);
  expect(refused.status).toBe(401);expect(refused.headers.getSetCookie()).toEqual([]);expect(await refused.json()).toEqual({message:'Your password changed. Sign in again.'});
  expect(await w.count('SELECT count(*) AS n FROM "session" WHERE userId=?',member.id)).toBe(0);
  // Someone else signing in at that moment is not interrupted.
  expect(kept.status).toBe(200);expect(await w.count('SELECT count(*) AS n FROM "session" WHERE userId=?',other.id)).toBe(sessions+1);
  expect(await w.alive({...other,cookie:w.cookies(kept)})).toBe(true);
  expect((await w.login(member,next)).status).toBe(200);
 },60_000);

 it('takes back two-factor steps that finish after the link is used',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  await w.calm();
  const enabled=await w.call('/auth/two-factor/enable',{password:old,method:'totp',issuer:'Open Nock'},member.cookie),{totpURI}=await enabled.json() as {totpURI:string};
  const verify=async(cookie:string,trustDevice=false)=>{await w.calm();return w.call('/auth/two-factor/verify-totp',{code:totp(totpURI),trustDevice},cookie);};
  expect((await verify(member.cookie)).status).toBe(200);
  const rows=async()=>[await w.count('SELECT count(*) AS n FROM "session" WHERE userId=?',member.id),await w.count('SELECT count(*) AS n FROM verification WHERE value=?',member.id)];
  let password=old,round=0;
  const during=async(match:RegExp,path:string,body:object,cookie:string)=>{
   const {token}=await w.link(member);await w.calm();
   const held=paused(w.db,match),late=held.send(path,body,cookie);await held.reached;
   const changed='Synthetic-changed-'+(++round);expect((await w.redeem(token,changed)).status).toBe(200);password=changed;held.release();
   const reply=await late;expect(reply.status,path).toBe(401);expect(reply.headers.getSetCookie()).toEqual([]);expect(await rows(),path).toEqual([0,0]);
  };
  const signIn=()=>({email:member.email,password}),challenge=async()=>w.cookies(await w.login(member,password));
  await during(writes.record,'/sign-in/email',signIn(),'');
  await during(writes.session,'/two-factor/verify-totp',{code:totp(totpURI),trustDevice:false},await challenge());
  await during(writes.record,'/two-factor/verify-totp',{code:totp(totpURI),trustDevice:true},await challenge());
  // A remembered device gets a new record at each sign-in.
  const trusted=await verify(await challenge(),true);expect(trusted.status).toBe(200);
  await during(writes.record,'/sign-in/email',signIn(),w.cookies(trusted));
  // Two-factor itself is still on.
  expect(await (await w.login(member,password)).json()).toMatchObject({twoFactorRedirect:true});
 },60_000);

 it('checks the deadline, the owner and the owner’s session again in the write',async()=>{
  const w=await workspace(),admin=await w.invite('Ada Admin',['admin']),member=await w.invite('Mia Member',['participant']);
  const {id,token}=await w.link(member),held=paused(w.db,/UPDATE password_resets/);
  const late=redeemReset(held.env,new Request(origin),{token,password:next}).then(()=>200,error=>error.status);await held.reached;
  await w.db.prepare('UPDATE password_resets SET expires_at=? WHERE id=?').bind(new Date(Date.now()-60_000).toISOString(),id).run();held.release();
  expect(await late).toBe(400);expect((await w.login(member,old)).status).toBe(200);
  const create=async(change:()=>Promise<unknown>)=>{
   const making=paused(w.db,/INSERT INTO password_resets/),user=await currentUser(making.env,new Request(origin,{headers:{Cookie:w.owner.cookie}}));
   const made=createReset(making.env,user!,{userId:member.id},origin).then(()=>200,error=>error.status);await making.reached;await change();making.release();return made;
  };
  const links=()=>w.count('SELECT count(*) AS n FROM password_resets'),before=await links();
  // The owner's setup row is the only authority. Both accounts stay administrators.
  expect(await create(()=>w.db.prepare("UPDATE audit SET actor_id=? WHERE kind='owner-initialized'").bind(admin.id).run())).toBe(409);
  await w.db.prepare("UPDATE audit SET actor_id=? WHERE kind='owner-initialized'").bind(w.owner.id).run();
  // Every write refuses a deleted session. This one also refuses an expired one.
  expect(await create(()=>w.db.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').bind(new Date(Date.now()-60_000).toISOString(),w.owner.id).run())).toBe(409);
  await w.db.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').bind(new Date(Date.now()+600_000).toISOString(),w.owner.id).run();
  expect(await create(()=>w.db.prepare('DELETE FROM "session" WHERE userId=?').bind(w.owner.id).run())).toBe(409);
  expect(await links()).toBe(before);
 },60_000);

 it('lets exactly one of two redemptions win',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  for(let round=0;round<4;round++){
   const {token}=await w.link(member),passwords=['Synthetic-race-left-'+round,'Synthetic-race-right-'+round];
   const replies=await Promise.all(passwords.map(password=>w.redeem(token,password)));
   expect(replies.map(r=>r.status).sort()).toEqual([200,400]);
   const winner=replies.findIndex(r=>r.status===200);
   expect((await w.login(member,passwords[winner])).status).toBe(200);
   expect((await w.login(member,passwords[1-winner])).status).toBe(401);
  }
  expect(await w.count("SELECT count(*) AS n FROM audit WHERE kind='password-reset-used'")).toBe(4);
 },60_000);

 it('settles revoke against redeem, and redeem against a replacement link',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  for(let round=0;round<6;round++){
   const {id,token}=await w.link(member),password='Synthetic-revoke-race-'+round;
   const redeem=()=>w.redeem(token,password),revoke=()=>w.call('/admin/password-resets/'+id+'/revoke',{},w.owner.cookie);
   // The redemption hashes first, so start the revoke at different points in it.
   const pending=redeem();if(round)await new Promise(resolve=>setTimeout(resolve,round*15));
   const [used,revoked]=await Promise.all([pending,revoke()]);
   expect([used.status,revoked.status]).toEqual(used.status===200?[200,409]:[400,200]);
   const {end_reason}=(await w.db.prepare('SELECT end_reason FROM password_resets WHERE id=?').bind(id).first())!;
   expect(end_reason).toBe(used.status===200?'used':'revoked');
   expect((await w.login(member,password)).status).toBe(used.status===200?200:401);
  }
  const {token}=await w.link(member);
  const [used,replacement]=await Promise.all([w.redeem(token,next),w.link(member)]);
  expect([200,400]).toContain(used.status);
  expect(await w.count('SELECT count(*) AS n FROM password_resets WHERE ended_at IS NULL')).toBe(1);
  await w.refused(token);expect((await w.redeem(replacement.token,next+'x')).status).toBe(200);
  const pair=await Promise.all([w.link(member),w.link(member)]);
  expect(await w.count('SELECT count(*) AS n FROM password_resets WHERE ended_at IS NULL')).toBe(1);
  expect((await Promise.all(pair.map(l=>w.redeem(l.token)))).map(r=>r.status).sort()).toEqual([200,400]);
 },60_000);

 it('changes nothing when the write fails part way',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']),{token}=await w.link(member);
  await w.db.prepare("CREATE TRIGGER synthetic_failure BEFORE DELETE ON \"session\" BEGIN SELECT RAISE(ABORT,'synthetic failure'); END").run();
  const failed=await w.redeem(token);expect(failed.status).toBe(500);expect(await failed.text()).not.toContain('synthetic failure');
  expect(await w.alive(member)).toBe(true);
  expect(await w.count("SELECT count(*) AS n FROM audit WHERE kind='password-reset-used'")).toBe(0);
  await w.db.prepare('DROP TRIGGER synthetic_failure').run();
  expect((await w.login(member,old)).status).toBe(200);
  expect((await w.redeem(token)).status).toBe(200);
 },60_000);

 it('keeps two-factor on and drops half-finished and remembered sign-ins',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  await w.calm();
  const enabled=await w.call('/auth/two-factor/enable',{password:old,method:'totp',issuer:'Open Nock'},member.cookie);
  expect(enabled.status,await enabled.clone().text()).toBe(200);
  const {totpURI}=await enabled.json() as {totpURI:string},code=()=>totp(totpURI);
  const verify=async(cookie:string,trustDevice=false)=>{await w.calm();return w.call('/auth/two-factor/verify-totp',{code:code(),trustDevice},cookie);};
  const confirmed=await verify(member.cookie);expect(confirmed.status,await confirmed.clone().text()).toBe(200);
  const challenge=await w.login(member,old);expect(await challenge.json()).toMatchObject({twoFactorRedirect:true});
  const trusted=await verify(w.cookies(challenge),true);expect(trusted.status).toBe(200);
  const remembered=w.cookies(trusted);
  await w.calm();
  expect(await (await w.call('/login',{email:member.email,password:old},remembered)).json()).not.toMatchObject({twoFactorRedirect:true});
  const half=w.cookies(await w.login(member,old));
  const factor=await w.db.prepare('SELECT secret,backupCodes,verified FROM twoFactor WHERE userId=?').bind(member.id).first();
  expect((await w.redeem((await w.link(member)).token)).status).toBe(200);
  expect((await verify(half)).status).toBe(401);
  expect(await w.db.prepare('SELECT secret,backupCodes,verified FROM twoFactor WHERE userId=?').bind(member.id).first()).toEqual(factor);
  await w.calm();
  // Neither the new password alone nor the remembered device skips the code.
  const again=await w.call('/login',{email:member.email,password:next},remembered);
  expect(await again.json()).toMatchObject({twoFactorRedirect:true});
  expect(again.headers.getSetCookie().some(c=>/session_token=[^;]+/.test(c))).toBe(false);
  expect((await verify(w.cookies(again))).status).toBe(200);
 },60_000);

 it('limits attempts with a clear deadline',async()=>{
  const w=await workspace(),member=await w.invite('Mia Member',['participant']);
  const {token}=await w.link(member);
  for(let n=0;n<30;n++)expect((await w.redeem('0'.repeat(64))).status).toBe(400);
  const limited=await w.redeem(token);expect(limited.status).toBe(429);expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
  // Guessed links never create per-link counters that could crowd out sign-in.
  expect(await w.count('SELECT count(*) AS n FROM auth_admission')).toBeLessThan(8);
  await w.calm();expect((await w.redeem(token)).status).toBe(200);
  await w.db.prepare('DROP TABLE auth_admission').run();
  const closed=await w.redeem('0'.repeat(64));expect(closed.status).toBe(503);expect(closed.headers.get('Retry-After')).toBe('2');
 },60_000);

 it('never exports a link, and a restored copy keeps only the history',async()=>{
  const source=await workspace(),member=await source.invite('Mia Member',['participant']);
  const used=await source.link(member);expect((await source.redeem(used.token)).status).toBe(200);
  const live=await source.link(member);
  const hashes=(await source.db.prepare('SELECT token_hash FROM password_resets').all()).results.map(r=>String(r.token_hash));
  const exported=await source.call('/export',undefined,source.owner.cookie);expect(exported.status).toBe(200);
  const text=await exported.text(),bundle=JSON.parse(text);
  for(const value of [used.token,live.token,...hashes,'password_resets',old,next])expect(text).not.toContain(value);
  expect(bundle.audit.filter((row:{kind:string})=>row.kind.startsWith('password-reset')).map((row:{kind:string})=>row.kind)).toHaveLength(3);
  const target=await workspace();
  const restored=await target.call('/restore',{bundle},target.owner.cookie);expect(restored.status,await restored.clone().text()).toBe(200);
  expect(await target.count('SELECT count(*) AS n FROM password_resets')).toBe(0);
  expect(await target.count("SELECT count(*) AS n FROM audit WHERE kind LIKE 'password-reset%'")).toBe(3);
  await target.refused(live.token);await target.refused(used.token);
  // The destination's own owner keeps the authority. The source owner's
  // imported setup record does not add a second one.
  const local=await target.invite('Tia Target',['admin']);
  expect(await (await target.call('/admin/password-resets',undefined,target.owner.cookie)).json()).toMatchObject({owner:true,members:[{id:local.id}]});
  expect((await target.redeem((await target.link(local)).token)).status).toBe(200);
  // The original link still works where it was made.
  expect((await source.redeem(live.token,next+'y')).status).toBe(200);
 },60_000);
});

it('refuses everything in a hosted workspace before reading the database',async()=>{
 const env={HOSTED_ISSUER:'https://identity.example.test',HOSTED_CLIENT_ID:'client',HOSTED_CLIENT_SECRET:'s'.repeat(40),HOSTED_WORKSPACE_ID:'a',HOSTED_WORKSPACE_NAME:'A',WORKSPACE_SITE_ID:'site-a',APP_ORIGIN:'https://a.example.test',APP_ENV:'production',BETTER_AUTH_SECRET:'x'.repeat(40),
  DB:new Proxy({},{get(){throw Error('The database must not be used.');}})} as unknown as Env;
 const user:User={id:'u',name:'n',email:'e@example.test',roles:['admin']};
 const request=new Request('https://a.example.test/api/password-reset',{method:'POST'});
 await expect(redeemReset(env,request,{token:'0'.repeat(64),password:next})).rejects.toMatchObject({status:403});
 await expect(createReset(env,user,{userId:'v'},'https://a.example.test')).rejects.toMatchObject({status:403});
 await expect(revokeReset(env,user,'r')).rejects.toMatchObject({status:403});
 expect(await listResets(env,user)).toEqual({owner:false,members:[]});
});
