import {afterEach,describe,expect,it,vi} from 'vitest';
import {closeAll,error,fixture,old,paused,seen} from './hosted-password-codes-fixture';
import {EMAIL_BUCKET_LIMIT} from '../src/server/auth-admission';

afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();await closeAll();});
vi.setConfig({testTimeout:30_000});
const mia='mia@example.test';

describe('asking for a code',()=>{
 it('sends one code to a real account and gives everyone the same reply',async()=>{
  const f=await fixture();await f.seed(mia,{name:'Mia Member'});await f.seed('new@example.test',{verified:false});await f.seed('linked@example.test',{password:false});
  const replies=[];for(const email of ['MIA@example.test','nobody@example.test','new@example.test','linked@example.test'])replies.push(await seen(await f.ask(email)));
  expect(replies[0]).toMatchObject({status:200,body:'{"ok":true}'});for(const reply of replies)expect(reply).toEqual(replies[0]);
  expect(f.mails).toHaveLength(1);
  expect(f.mails[0]).toMatchObject({url:'https://identity-mailer.internal/password-code',to:mia,subject:'Your Open Nock password code'});
  expect(f.mails[0].text).toContain('identity.codes.test');expect(f.mails[0].text).toMatch(/^\d{6}$/m);
  expect(await f.count('SELECT count(*) AS n FROM password_codes')).toBe(1);
 });
 it('replies before it looks up the account',async()=>{
  const f=await fixture();await f.seed(mia);
  for(const email of [mia,'nobody@example.test']){
   const held=paused(f.db,/FROM "user" u WHERE u\.email/),{reply,pending}=await f.start('/api/hosted/password-code',{body:{email},env:{IDENTITY_DB:held.db}});
   await held.reached;expect(reply.status).toBe(200);expect(f.mails).toHaveLength(0);expect(pending).toHaveLength(1);
   if(email===mia)continue;held.release();await Promise.all(pending);
  }
 });
 it('finishes the work first when nothing can run after the reply',async()=>{
  const f=await fixture();await f.seed(mia);expect((await f.ask(mia,{context:false})).status).toBe(200);expect(f.mails).toHaveLength(1);
 });
 it('says so when email is not set up, and tells the sign-in page',async()=>{
  const f=await fixture();await f.seed(mia);const off={env:{IDENTITY_MAILER:undefined}};
  const reply=await f.ask(mia,off);expect(reply.status).toBe(503);expect(await error(reply)).toBe('We can’t send password emails right now. Try again later.');
  expect(await (await f.call('/api/hosted/session',off)).json()).toMatchObject({passwordEmail:false});
  expect(await (await f.call('/api/hosted/session')).json()).toMatchObject({user:null,passwordEmail:true});
 });
 it('hides a failed send and logs only a fixed event',async()=>{
  const f=await fixture();await f.seed(mia);const good=await seen(await f.ask('nobody@example.test'));f.logs.length=0;
  f.mailbox.fail=true;expect(await seen(await f.ask(mia))).toEqual(good);f.mailbox.fail=false;f.mailbox.status=500;expect(await seen(await f.ask(mia))).toEqual(good);
  expect(f.logs.filter(line=>!line.includes('identity_request'))).toEqual(Array(2).fill('{"event":"password_code_send_failed"}'));
  expect(f.logs.join()).not.toMatch(/private-provider|example\.test|Synthetic/);
 });
 it('answers only its own origin with an exact, small body',async()=>{
  const f=await fixture();await f.seed(mia);const path='/api/hosted/password-code';
  for(const target of [path,path+'/redeem'])expect((await f.call(target,{body:{email:mia},headers:{Origin:'https://other.test'}})).status).toBe(403);
  for(const body of [{email:mia,extra:1},{email:'not an email'},{email:' '+mia},{email:mia+' '},{email:[mia]},{},'{'])expect((await f.call(path,{body})).status).toBe(400);
  expect((await f.call(path,{body:{email:mia,pad:'x'.repeat(5000)}})).status).toBe(413);
  expect((await f.call(path,{body:{email:mia},origin:'https://unused.codes.test'})).status).toBe(503);
  expect(f.mails).toHaveLength(0);
 });
 it('limits each source and each email, and stops sending after ten codes in a day',async()=>{
  const f=await fixture();await f.seed(mia);vi.useFakeTimers({toFake:['Date']});
  const statuses=async(emails:string[],ip='192.0.2.1')=>{const result=[];for(const email of emails)result.push((await f.ask(email,{ip})).status);return result;};
  const crowd=Array.from({length:11},(_,index)=>`person-${index}@example.test`);
  expect(await statuses(crowd)).toEqual([...Array(10).fill(200),429]);expect(await statuses(['fresh@example.test'],'192.0.2.2')).toEqual([200]);
  // A known and an unknown email run out at the same moment, with the same words.
  const refusals=[];
  for(const [index,email] of [mia,'nobody@example.test'].entries()){
   await f.calm();const ips=[1,2,3,4].map(n=>`198.51.100.${index*10+n}`),replies=[];for(const ip of ips)replies.push(await f.ask(index?email:email.toUpperCase(),{ip}));
   expect(replies.map(reply=>reply.status)).toEqual([200,200,200,429]);expect(Number(replies[3].headers.get('Retry-After'))).toBeGreaterThan(890);refusals.push(await seen(replies[3]));
  }
  expect(refusals[0]).toEqual(refusals[1]);
  // Past the daily limit the reply stays the same and the open code keeps working.
  await f.calm();vi.setSystemTime(Date.now()+25*3600_000);const before=f.mails.length;
  for(let turn=0;turn<11;turn++){vi.setSystemTime(Date.now()+16*60_000);expect((await f.ask(mia)).status).toBe(200);}
  expect(f.mails).toHaveLength(before+10);
 });
 it('leaves room for sign-in when made-up emails fill the counters',async()=>{
  const f=await fixture();await f.seed(mia);
  await f.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?) INSERT INTO auth_admission SELECT 'filled-'||i,1,? FROM n`).bind(EMAIL_BUCKET_LIMIT,Date.now()+3600_000).run();
  const filled=()=>f.count('SELECT count(*) AS n FROM auth_admission');
  expect((await f.ask('nobody@example.test')).status).toBe(503);expect((await f.redeem('nobody@example.test','123456')).status).toBe(503);expect(await filled()).toBe(EMAIL_BUCKET_LIMIT);
  expect((await f.call('/api/auth/sign-in/email',{body:{email:mia,password:old}})).status).toBe(200);
 });
});
