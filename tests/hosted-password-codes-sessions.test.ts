import {afterEach,describe,expect,it,vi} from 'vitest';
import {closeAll,cookies,fixture,issuer,next,old,paused,totp} from './hosted-password-codes-fixture';

afterEach(async()=>{vi.useRealTimers();vi.restoreAllMocks();await closeAll();});
vi.setConfig({testTimeout:30_000});
const mia='mia@example.test',oz='oz@example.test';

describe('what the old password had opened',()=>{
 it('ends club sign-in tokens and unused sign-in codes, for that account only',async()=>{
  const f=await fixture(),client=await f.client();await f.seed(mia);await f.seed(oz);const people=[];
  for(const email of [mia,oz]){
   const cookie=cookies(await f.login(email,old)),used=await f.authorize(f.authorizePath(client),cookie),token=await f.exchange(client,used.searchParams.get('code')!);expect(token.status,await token.clone().text()).toBe(200);
   people.push({token:(await token.json() as {access_token:string}).access_token,unused:(await f.authorize(f.authorizePath(client),cookie)).searchParams.get('code')!});
  }
  const pending=()=>f.count("SELECT count(*) AS n FROM verification WHERE value LIKE '%authorization_code%'");expect(await pending()).toBe(2);
  expect((await f.redeem(mia,await f.code(mia))).status).toBe(200);expect(await pending()).toBe(1);
  const info=(token:string)=>f.call('/api/auth/oauth2/userinfo',{headers:{Authorization:'Bearer '+token}});
  expect((await info(people[0].token)).status).toBe(401);expect((await info(people[1].token)).status).toBe(200);
  expect((await f.exchange(client,people[0].unused)).status).toBe(400);expect((await f.exchange(client,people[1].unused)).status).toBe(200);
 });
 it('keeps the authenticator and drops half-finished and remembered sign-ins, even ones still finishing',async()=>{
  const f=await fixture(),user=await f.seed(mia),first=cookies(await f.login(mia,old));
  const enabled=await f.call('/api/auth/two-factor/enable',{cookie:first,body:{password:old,method:'totp',issuer:'Open Nock'}}),{totpURI}=await enabled.json() as {totpURI:string};
  const verify=async(cookie:string,trustDevice=false)=>{await f.calm();return f.call('/api/auth/two-factor/verify-totp',{cookie,body:{code:totp(totpURI),trustDevice}});};
  expect((await verify(first)).status).toBe(200);
  let password=old,round=0;
  const challenge=async()=>cookies(await f.login(mia,password)),reset=async()=>{const changed='Synthetic-changed-'+(++round);expect((await f.redeem(mia,await f.code(mia),changed)).status).toBe(200);password=changed;await f.calm();};
  const rows=async()=>[await f.count('SELECT count(*) AS n FROM session WHERE userId=?',user.id),await f.count('SELECT count(*) AS n FROM verification WHERE value=?',user.id)];
  // Already waiting for a code, and already remembered.
  const waiting=await challenge(),trusted=cookies(await verify(await challenge(),true));expect(trusted).toContain('trust_device');expect((await rows())[1]).toBe(2);
  await reset();expect(await rows()).toEqual([0,0]);expect((await verify(waiting)).status).toBe(401);
  expect(await (await f.login(mia,password,trusted)).json()).toMatchObject({twoFactorRedirect:true});
  const during=async(match:RegExp,path:string,body:object,cookie:string)=>{
   await f.calm();const held=paused(f.db,match),late=f.call('/api/auth'+path,{body,cookie,env:{IDENTITY_DB:held.db}});await held.reached;await reset();held.release();
   const reply=await late;expect(reply.status,path).toBe(401);expect(reply.headers.getSetCookie()).toEqual([]);expect(await reply.json()).toEqual({message:'Your account changed while you were signing in. Sign in again.'});expect(await rows(),path).toEqual([0,0]);
  };
  const session=/insert into "session"/i,record=/insert into "verification"/i;
  await during(record,'/sign-in/email',{email:mia,password},'');
  await during(session,'/two-factor/verify-totp',{code:totp(totpURI),trustDevice:false},await challenge());
  await during(record,'/two-factor/verify-totp',{code:totp(totpURI),trustDevice:true},await challenge());
  const remembered=cookies(await verify(await challenge(),true));await during(record,'/sign-in/email',{email:mia,password},remembered);
  expect(await (await f.login(mia,password)).json()).toMatchObject({twoFactorRedirect:true});
 });
 it('takes back an old-password sign-in that finishes later, and nobody else’s',async()=>{
  const f=await fixture(),user=await f.seed(mia),other=await f.seed(oz),code=await f.code(mia);await f.calm();
  const mine=paused(f.db,/insert into "session"/i),theirs=paused(f.db,/insert into "session"/i);
  const sign=(email:string,held:typeof mine)=>f.call('/api/auth/sign-in/email',{body:{email,password:old},env:{IDENTITY_DB:held.db}}),late=sign(mia,mine),unrelated=sign(oz,theirs);
  await Promise.all([mine.reached,theirs.reached]);expect((await f.redeem(mia,code)).status).toBe(200);mine.release();theirs.release();
  const [refused,kept]=await Promise.all([late,unrelated]);
  expect(refused.status).toBe(401);expect(refused.headers.getSetCookie()).toEqual([]);expect(await refused.json()).toEqual({message:'Your account changed while you were signing in. Sign in again.'});
  expect(await f.count('SELECT count(*) AS n FROM session WHERE userId=?',user.id)).toBe(0);expect(kept.status).toBe(200);expect(await f.alive(cookies(kept))).toBe(other.id);
 });
 it('refuses every other way to change a password',async()=>{
  const f=await fixture(),user=await f.seed(mia),before=await f.hash(user.id),cookie=cookies(await f.login(mia,old));
  // Rows as Better Auth would write them, in case a later setting sends its links.
  await f.core.internalAdapter.createVerificationValue({identifier:'reset-password:synthetic-token',value:user.id,expiresAt:new Date(Date.now()+600_000)});
  for(const [path,body] of [['change-password',{currentPassword:old,newPassword:next,revokeOtherSessions:true}],['request-password-reset',{email:mia,redirectTo:issuer}],['reset-password',{newPassword:next,token:'synthetic-token'}],['reset-password?token=synthetic-token',{newPassword:next}]] as const){
   const reply=await f.call('/api/auth/'+path,{body,cookie});expect(reply.status,path).toBe(403);expect(reply.headers.getSetCookie()).toEqual([]);
  }
  expect((await f.call('/api/auth/reset-password/synthetic-token?callbackURL='+encodeURIComponent(issuer),{cookie})).status).toBe(403);
  expect(await f.hash(user.id)).toBe(before);expect(await f.alive(cookie)).toBe(user.id);
 });
 it('still continues to the club when the signed request ran out during the reset',async()=>{
  const f=await fixture(),client=await f.client(),user=await f.seed(mia);
  const page=new URL((await f.call(f.authorizePath(client),{headers:{Accept:'text/html'}})).headers.get('Location')!,issuer),query=page.search.slice(1);expect(page.pathname).toBe('/account/sign-in');
  expect((await f.redeem(mia,await f.code(mia))).status).toBe(200);await f.calm();
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+5*60_000);
  // This is why the page signs in without the old query and then continues with it.
  expect((await f.call('/api/auth/sign-in/email',{body:{email:mia,password:next,oauth_query:query}})).status).toBe(400);
  const signed=await f.login(mia,next);expect(signed.status).toBe(200);
  const back=await f.authorize('/api/auth/oauth2/authorize?'+query,cookies(signed));expect(back.origin+back.pathname).toBe('https://club.codes.test/api/auth/callback/opennock-hosted');expect(back.searchParams.get('state')).toBe('synthetic-state');
  expect((await f.exchange(client,back.searchParams.get('code')!)).status).toBe(200);expect(user.id).toBeTruthy();
 });
});
