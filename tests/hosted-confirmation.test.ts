import {afterEach,describe,expect,it,vi} from 'vitest';
import {closeAll,error,fixture,old,seen} from './hosted-password-codes-fixture';

afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();await closeAll();});
vi.setConfig({testTimeout:30_000});
const mia='mia@example.test',path='/api/hosted/confirmation';
const link=(mail:unknown)=>new URL((mail as {url:string}).url);

describe('asking for another confirmation email',()=>{
 it('sends a working link to an account that needs one and gives everyone the same reply',async()=>{
  const f=await fixture();await f.seed(mia,{verified:false});await f.seed('done@example.test');
  const replies=[];for(const email of ['MIA@example.test','done@example.test','nobody@example.test'])replies.push(await seen(await f.call(path,{body:{email}})));
  expect(replies[0]).toMatchObject({status:200,body:'{"ok":true}'});for(const reply of replies)expect(reply).toEqual(replies[0]);
  expect(f.mails).toHaveLength(1);expect(Object.keys(f.mails[0]).sort()).toEqual(['to','url']);expect(f.mails[0].to).toBe(mia);
  const url=link(f.mails[0]);expect(url.pathname).toBe('/api/auth/verify-email');expect(url.searchParams.get('callbackURL')).toBe(f.env.IDENTITY_ORIGIN+'/account/sign-in');
  expect((await f.login(mia,old)).status).toBe(403);
  const opened=await f.call(url.pathname+url.search);expect(opened.status).toBe(302);expect(opened.headers.get('Location')).toBe(f.env.IDENTITY_ORIGIN+'/account/sign-in');
  expect((await f.login(mia,old)).status).toBe(200);
 });
 it('says nothing about a failed send and refuses spaces, extra fields and other origins',async()=>{
  const f=await fixture();await f.seed(mia,{verified:false});const good=await seen(await f.call(path,{body:{email:'nobody@example.test'}}));f.logs.length=0;
  f.mailbox.fail=true;expect(await seen(await f.call(path,{body:{email:mia}}))).toEqual(good);f.mailbox.fail=false;
  expect(f.logs.filter(line=>!line.includes('identity_request'))).toEqual(['{"event":"confirmation_send_failed"}']);
  for(const body of [{email:' '+mia},{email:mia+' '},{email:mia,callbackURL:'https://evil.example'},{}])expect((await f.call(path,{body})).status).toBe(400);
  expect((await f.call(path,{body:{email:mia},headers:{Origin:'https://other.test'}})).status).toBe(403);
  const off=await f.call(path,{body:{email:mia},env:{IDENTITY_MAILER:undefined}});expect(off.status).toBe(503);expect(await error(off)).toBe('We can’t send emails right now. Try again later.');
  expect(f.mails).toHaveLength(0);
 });
 it('limits each email, and stops sending after five in a day',async()=>{
  const f=await fixture();await f.seed(mia,{verified:false});vi.useFakeTimers({toFake:['Date']});
  const refused=[];for(const email of [mia,'nobody@example.test']){
   const replies=[];for(let turn=0;turn<4;turn++)replies.push(await f.call(path,{body:{email}}));
   expect(replies.map(reply=>reply.status)).toEqual([200,200,200,429]);refused.push(await seen(replies[3]));
  }
  expect(refused[0]).toEqual(refused[1]);expect(f.mails).toHaveLength(3);
  for(let turn=0;turn<4;turn++){vi.setSystemTime(Date.now()+16*60_000);expect((await f.call(path,{body:{email:mia}})).status).toBe(200);}
  expect(f.mails).toHaveLength(5);
 });
});
it('keeps unused account routes closed',async()=>{
 const f=await fixture();await f.seed(mia);const login=await f.login(mia,old),cookie=login.headers.getSetCookie().map(value=>value.split(';')[0]).join('; ');expect(login.status).toBe(200);
 for(const route of ['two-factor/disable','two-factor/generate-backup-codes','send-verification-email'])expect((await f.call('/api/auth/'+route,{cookie,body:{password:old,email:mia}})).status,route).toBe(404);
});
