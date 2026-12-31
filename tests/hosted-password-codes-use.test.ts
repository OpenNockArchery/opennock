import {afterEach,describe,expect,it,vi} from 'vitest';
import {closeAll,cookies,error,fixture,next,old,paused,seen} from './hosted-password-codes-fixture';
import {CODE_ATTEMPTS,unusableCode} from '../src/server/password-codes';
import {HOSTED_LOGOUT_RECEIPTS} from '../src/server/hosted-revocation';

afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();await closeAll();});
vi.setConfig({testTimeout:30_000});
const mia='mia@example.test',oz='oz@example.test';
const wrong=(code:string,by=1)=>String((Number(code)+by)%1_000_000).padStart(6,'0');

describe('using a code',()=>{
 it('changes the password, ends every session and signs nobody in',async()=>{
  const f=await fixture(),user=await f.seed(mia,{name:'Mia Member'}),other=await f.seed(oz);
  const mine=[cookies(await f.login(mia,old)),cookies(await f.login(mia,old))],theirs=cookies(await f.login(oz,old));expect(await f.alive(mine[0])).toBe(user.id);
  const otherHash=await f.hash(other.id),code=await f.code(mia);expect(await f.alive(mine[1])).toBe(user.id);
  const reply=await f.redeem(mia,code,next,{cookie:mine[0]});
  expect(reply.status).toBe(200);expect(await reply.json()).toEqual({ok:true,signedOut:true});expect(reply.headers.getSetCookie()).toEqual([]);
  for(const cookie of mine)expect(await f.alive(cookie)).toBeNull();
  expect((await f.login(mia,old)).status).toBe(401);expect(await f.alive(cookies(await f.login(mia,next)))).toBe(user.id);
  expect(await f.alive(theirs)).toBe(other.id);expect(await f.hash(other.id)).toBe(otherHash);
  expect((await f.db.prepare('SELECT id,hostedLogoutVersion AS version FROM "user" ORDER BY email').all()).results).toEqual([{id:user.id,version:1},{id:other.id,version:0}]);
  expect(await f.db.prepare('SELECT end_reason FROM password_codes').first('end_reason')).toBe('used');
  const again=await f.redeem(mia,code,'Synthetic-third-password-3!');expect(again.status).toBe(400);expect(await error(again)).toBe(unusableCode);
  // Nothing private in the logs, the counters, the code row or the receipt.
  const rows=[];for(const table of ['password_codes','hosted_logout_receipts','auth_admission'])rows.push((await f.db.prepare(`SELECT * FROM ${table}`).all()).results);
  const text=JSON.stringify(rows)+f.logs.join('\n');for(const secret of [`"${code}"`,mia,oz,old,next,'Mia Member'])expect(text).not.toContain(secret);
  expect(f.logs.join('\n')).not.toContain(code);expect(f.logs.join('\n')).not.toContain(user.id);
 });
 it('refuses the right code after five wrong ones',async()=>{
  const f=await fixture();await f.seed(mia);const code=await f.code(mia),refusals=[];
  for(let turn=1;turn<=CODE_ATTEMPTS;turn++)refusals.push(await seen(await f.redeem(mia,wrong(code,turn))));
  refusals.push(await seen(await f.redeem(mia,code)),await seen(await f.redeem('nobody@example.test',code)),await seen(await f.redeem(mia,'12345')),await seen(await f.redeem('not an email',code)));
  expect(refusals[0].status).toBe(400);expect(JSON.parse(refusals[0].body)).toEqual({error:unusableCode});for(const refusal of refusals)expect(refusal).toEqual(refusals[0]);
  expect((await f.login(mia,old)).status).toBe(200);
  const good=await f.code(mia);for(let turn=1;turn<CODE_ATTEMPTS;turn++)await f.redeem(mia,wrong(good,turn));expect((await f.redeem(mia,good)).status).toBe(200);
 });
 it('counts guesses sent together',async()=>{
  const f=await fixture();await f.seed(mia);const code=await f.code(mia);
  const guesses=await Promise.all(Array.from({length:9},(_,index)=>f.redeem(mia,wrong(code,index+1))));expect(guesses.map(reply=>reply.status)).toEqual(Array(9).fill(400));
  expect(await f.count('SELECT attempts AS n FROM password_codes')).toBe(CODE_ATTEMPTS);expect((await f.redeem(mia,code)).status).toBe(400);
 });
 it('refuses replaced and expired codes, and another account’s code',async()=>{
  const f=await fixture(),user=await f.seed(mia);await f.seed(oz);const first=await f.code(mia);let second=await f.code(mia);while(second===first)second=await f.code(mia);
  expect((await f.redeem(mia,first)).status).toBe(400);
  let foreign=await f.code(oz);while(foreign===second)foreign=await f.code(oz);expect((await f.redeem(mia,foreign)).status).toBe(400);
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+10*60_000+1000);expect((await f.redeem(mia,second)).status).toBe(400);vi.useRealTimers();
  expect(await f.hash(user.id)).toBe(await f.hash((await f.db.prepare('SELECT id FROM "user" WHERE email=?').bind(oz).first<string>('id'))!));
 });
 it('lets exactly one of two redemptions win',async()=>{
  const f=await fixture();await f.seed(mia);
  for(let round=1;round<=3;round++){
   const code=await f.code(mia),passwords=[`Synthetic-left-${round}-pass`,`Synthetic-right-${round}-pass`],replies=await Promise.all(passwords.map(password=>f.redeem(mia,code,password)));
   expect(replies.map(reply=>reply.status).sort()).toEqual([200,400]);const winner=replies.findIndex(reply=>reply.status===200);
   expect((await f.login(mia,passwords[winner])).status).toBe(200);expect((await f.login(mia,passwords[1-winner])).status).toBe(401);
   expect(await f.count('SELECT hostedLogoutVersion AS n FROM "user"')).toBe(round);
  }
 });
 it('checks the code again in the write',async()=>{
  const f=await fixture(),user=await f.seed(mia),before=await f.hash(user.id),cookie=cookies(await f.login(mia,old));
  const changes=["UPDATE password_codes SET expires_at='2020-01-01T00:00:00.000Z' WHERE ended_at IS NULL","UPDATE password_codes SET ended_at='2020-01-01T00:00:00.000Z',end_reason='replaced' WHERE ended_at IS NULL",'UPDATE "user" SET emailVerified=0'];
  for(const change of changes){
   const code=await f.code(mia),held=paused(f.db,/INSERT INTO hosted_logout_receipts/),late=f.redeem(mia,code,next,{env:{IDENTITY_DB:held.db}});
   await held.reached;await f.db.prepare(change).run();held.release();const reply=await late;expect(reply.status,change).toBe(400);expect(await error(reply)).toBe(unusableCode);
  }
  expect(await f.hash(user.id)).toBe(before);expect(await f.count('SELECT count(*) AS n FROM hosted_logout_receipts')).toBe(0);expect(await f.alive(cookie)).toBe(user.id);
 });
 it('checks the new password first, without spending an attempt',async()=>{
  const f=await fixture();await f.seed(mia);const code=await f.code(mia);
  for(const password of ['short','x'.repeat(129),12])for(const email of [mia,'nobody@example.test']){const reply=await f.redeem(email,code,password as string);expect(reply.status).toBe(400);expect(await error(reply)).toBe('Use a password of 12 to 128 characters.');}
  expect(await f.count('SELECT attempts AS n FROM password_codes')).toBe(0);expect((await f.redeem(mia,code,'x'.repeat(128))).status).toBe(200);
 });
 it('limits attempts per source and per email, known or not',async()=>{
  const f=await fixture();await f.seed(mia);const refusals=[];
  for(const email of [mia,'nobody@example.test']){
   await f.calm();const replies=[];for(let turn=0;turn<11;turn++)replies.push(await f.redeem(email,'000000',next,{ip:'192.0.2.'+turn}));
   expect(replies.map(reply=>reply.status)).toEqual([...Array(10).fill(400),429]);expect(Number(replies[10].headers.get('Retry-After'))).toBeGreaterThan(890);refusals.push(await seen(replies[10]));
  }
  expect(refusals[0]).toEqual(refusals[1]);
  await f.calm();const crowd=await Promise.all(Array.from({length:31},(_,index)=>f.redeem(`person-${index}@example.test`,'000000')));
  expect(crowd.filter(reply=>reply.status===429)).toHaveLength(1);expect((await f.redeem('one-more@example.test','000000',next,{ip:'192.0.2.99'})).status).toBe(400);
 });
 it('changes nothing when the write fails, and says when it can’t tell',async()=>{
  const f=await fixture(),user=await f.seed(mia),before=await f.hash(user.id),cookie=cookies(await f.login(mia,old)),code=await f.code(mia);
  await f.db.prepare("CREATE TRIGGER broken BEFORE DELETE ON session BEGIN SELECT RAISE(ABORT,'private-synthetic-detail'); END").run();
  const failed=await f.redeem(mia,code);expect(failed.status).toBe(500);expect(await error(failed)).toBe('We can’t tell if your password changed. Try signing in with the new one.');
  await f.db.prepare('DROP TRIGGER broken').run();
  await f.db.prepare('UPDATE hosted_logout_capacity SET entries=?').bind(HOSTED_LOGOUT_RECEIPTS).run();
  const full=await f.redeem(mia,code);expect(full.status).toBe(503);expect(await error(full)).toBe('Your password didn’t change. Try again shortly.');
  expect(await f.hash(user.id)).toBe(before);expect(await f.alive(cookie)).toBe(user.id);expect(f.logs.join()).not.toContain('private-synthetic');
  await f.db.prepare('UPDATE hosted_logout_capacity SET entries=0').run();expect((await f.redeem(mia,code)).status).toBe(200);
 });
});
