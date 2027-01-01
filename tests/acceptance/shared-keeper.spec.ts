import {expect,test,type Locator,type Page,type Response} from '@playwright/test';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from '../mobile/owner-fixture';
import {doubleKeeperFixture} from './double-keeper-fixture';
import {entryResult} from '../../src/domain/scoring';
import {signOutHeader} from '../../src/domain/logout';
import type {Bootstrap,ScoreEnd} from '../../src/domain/types';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import {reloadOffline} from '../offline-reload';

test.use({trace:'off',screenshot:'off',video:'off'});
type Keeper=Awaited<ReturnType<typeof doubleKeeperFixture>>['a'];
const symbols=(score:ScoreEnd)=>score.marks.map(mark=>mark.symbol);

function watchLogout(page:Page,origin:string){
 let done:Response|undefined;
 const observe=(response:Response)=>{
  if(response.url()!==origin+'/api/logout'||response.request().method()!=='POST'||!response.ok())return;
  done=response;
  page.off('response',observe);
 };
 page.on('response',observe);
 return async()=>{
  await expect.poll(()=>!!done,{message:'The pending server sign-out did not complete'}).toBe(true);
  const request=await done!.request().headerValue(signOutHeader),receipt=await done!.headerValue(signOutHeader);
  expect(!!request&&request===receipt,'The server must acknowledge this sign-out').toBe(true);
 };
}

function sharedDevice(page:Page,hasTouch:boolean){
 page.setDefaultTimeout(16000);
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const email=page.getByLabel('Email',{exact:true}),password=page.getByLabel('Password',{exact:true});
 const card=page.locator('.score-card');
 const marks=card.getByLabel('Current end marks').getByRole('button');
 const status=card.getByRole('status',{name:'Current end save status'});
 const comparison=card.locator('.receipt-line');
 const arrow=(symbol:string)=>press(card.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true}));
 async function locked(){
  await expect(password).toBeVisible();
  await expect(page.locator('.topbar')).toHaveCount(0);
  await expect(card).toHaveCount(0);
  // Never include the actual credentials in assertion output.
  expect(await email.inputValue()==='','The previous email must be cleared').toBe(true);
  expect(await password.inputValue()==='','The previous password must be cleared').toBe(true);
  expect(await page.evaluate(()=>localStorage.getItem('opennock.device.v1')===null)).toBe(true);
 }
 async function login(who:Keeper,offline=false){
  await locked();
  await email.fill(who.email);await password.fill(who.password);
  if(offline)await press(button('Sign in'));else await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
  const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(card)).toBeVisible();
  if(await open.isVisible())await press(open);
  await expect(card).toContainText(who.user.name+' · Record '+who.slot);
  await expect(page.getByLabel('Current end',{exact:true})).toHaveValue('1');
 }
 async function deviceStatus(pending:number){
  await press(page.locator('.connection'));
  await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Ready to work offline');
  await expect(page.getByRole('status',{name:'Delivery status'})).toContainText(pending?pending+(pending===1?' unsynced change':' unsynced changes'):'All changes synced');
  await press(button('Close device status'));
 }
 async function awaiting(){
  await expect(comparison).toContainText('Awaiting comparison');
  await expect(comparison).not.toContainText(/Disputed|Matched/);
  await expect(page.getByRole('region',{name:'Arrow differences'})).toHaveCount(0);
 }
 async function signOut(pending=false){
  await press(button('Lock and sign out'));
  await locked();
  if(pending)await expect(page.getByText('Some scores are saved on this device. Sign back in to send them.',{exact:true})).toBeVisible();
 }
 return {login,locked,signOut,deviceStatus,awaiting,marks,status,comparison,arrow};
}

test('two keepers finish independently on one device after an offline handoff',async({page,context,baseURL,hasTouch})=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use a disposable loopback Worker.');
 const origin=baseURL;
 await withMobileOwner(origin,async owner=>{
  const {entry,preset,a,b}=await doubleKeeperFixture(owner,origin);
  const device=sharedDevice(page,hasTouch);
  const records=async(client=owner,who?:Keeper)=>{
   const response=await client.get(origin+'/api/bootstrap');
   expect(response.status()).toBe(200);
   const snapshot=await response.json() as Bootstrap;
   if(who)expect(snapshot.user.id).toBe(who.user.id);
   return snapshot.scores.filter(score=>score.entryId===entry.id);
  };
  // Prepare both accounts on one tab. No cookie injection, device reset,
  // second browser or server-side entry of marks during the handoff.
  await page.goto('/');
  await device.login(b);
  await device.deviceStatus(0);
  const onlineLogout=watchLogout(page,origin);
  await device.signOut();
  await onlineLogout();
  expect((await page.request.get('/api/bootstrap')).status()).toBe(401);
  await device.login(a);
  await device.deviceStatus(0);
  await device.arrow('10');
  await expect(device.status).toContainText('1 of 3 arrows · Received by server');
  const [first]=await records(page.request,a);
  expect(first).toMatchObject({actorId:a.user.id,keeperId:a.user.id,slot:'A',revision:1});
  expect(symbols(first)).toEqual(['10']);
  const waitForLogout=watchLogout(page,origin);
  await context.setOffline(true);
  try{
   await device.arrow('9');
   await expect(device.status).toContainText('2 of 3 arrows · Saved on this device');
   await device.awaiting();
   await device.deviceStatus(1);
   await device.signOut(true);

   // B cannot see A's received arrow or borrow A's outstanding local work.
   await device.login(b,true);
   await expect(device.status).toContainText('No arrows yet');
   await expect(device.marks).toHaveCount(0);
   await device.awaiting();
   await device.deviceStatus(0);
   for(const symbol of ['8','9','10'])await device.arrow(symbol);
   await expect(device.status).toContainText('Complete · Saved on this device');
   await device.awaiting();
   await device.deviceStatus(3);
   await device.signOut(true);
   await reloadOffline(page);

   // Reopen the originating account while still offline. Only A's two
   // arrows should reappear, even though B finished the same end.
   await device.login(a,true);
   await expect(device.marks).toHaveText(['9','10']);
   await expect(device.status).toContainText('2 of 3 arrows · Saved on this device');
   await device.deviceStatus(1);
   await device.awaiting();
   expect(await records()).toEqual([first]);
   await device.signOut(true);
  }finally{await context.setOffline(false);}
  await waitForLogout();
  await device.locked();
  expect((await page.request.get('/api/bootstrap')).status()).toBe(401);
  await device.login(a);
  await expect(device.status).toContainText('2 of 3 arrows · Received by server',{timeout:20000});
  await expect(device.marks).toHaveText(['9','10']);
  await device.arrow('8');
  await expect(device.status).toContainText('Complete · Received by server');
  await device.awaiting();
  const [left]=await records(page.request,a);
  expect(left).toMatchObject({id:first.id,revision:3,actorId:a.user.id,keeperId:a.user.id,slot:'A'});
  expect(left.marks[0]).toEqual(first.marks[0]);
  expect(symbols(left)).toEqual(['10','9','8']);
  expect(await records()).toEqual([left]);
  await device.signOut();

  // B delivers B's own three saved arrows. A can compare only once those
  // three independent revisions have arrived.
  await device.login(b);
  await expect(device.status).toContainText('Complete · Received by server',{timeout:20000});
  await expect(device.comparison).toContainText('Matched',{timeout:20000});
  await device.deviceStatus(0);
  const final=await records(page.request,b);
  expect(final).toHaveLength(2);
  const right=final.find(score=>score.slot==='B')!;
  expect(right).toMatchObject({revision:3,actorId:b.user.id,keeperId:b.user.id,source:'digital'});
  expect(symbols(right)).toEqual(['8','9','10']);
  expect(new Set([...left.marks,...right.marks].map(mark=>mark.id)).size).toBe(6);
  expect(entryResult(entry,final,preset,'double').ends[0].comparison).toMatchObject({status:'agreed',scoreAgrees:true});
  await device.signOut();
  await device.login(a);
  await expect(device.comparison).toContainText('Matched');
  await device.deviceStatus(0);
  expect((await records(page.request,a)).find(score=>score.slot==='A')).toEqual(left);
  expect(await records()).toHaveLength(2);
  for(const [record,who] of [[left,a],[right,b]] as const){
   const response=await owner.get('/api/paper-review?scoreId='+encodeURIComponent(record.id));
   expect(response.status()).toBe(200);
   const {rows}=await response.json() as ScoreHistoryPage;
   expect(rows).toHaveLength(3);
   for(const revision of [1,2,3]){
    expect(rows.find(row=>row.revision===revision)).toMatchObject({slot:who.slot,keeper:who.user.name,actor:who.user.name,
     source:'digital',symbols:symbols(record).slice(0,revision)});
   }
  }
 });
});

test('locking offline ends the earlier online session on reconnect, before and after reload',async({page,context,baseURL,hasTouch},info)=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use a disposable loopback Worker.');
 const origin=baseURL;
 await withMobileOwner(origin,async owner=>{
  const {a,b}=await doubleKeeperFixture(owner,origin);
  const device=sharedDevice(page,hasTouch);
  async function sessionUser(){
   const response=await page.request.get('/api/session');
   expect(response.status()).toBe(200);
   return (await response.json()).user as Bootstrap['user']|null;
  }
  async function signedOut(){
   // Report a boolean instead of logging any account fields on failure.
   expect(await sessionUser()===null,'The old online session is still active').toBe(true);
   expect((await page.request.get('/api/bootstrap')).status()).toBe(401);
   await device.locked();
  }
  await page.goto('/');
  await device.login(a);
  await device.deviceStatus(0);
  expect((await sessionUser())?.id).toBe(a.user.id);
  await device.arrow('10');
  await expect(device.status).toContainText('1 of 3 arrows · Received by server');
  // Hold the cleanup request in one profile. The unmodified session and
  // bootstrap endpoints must already reject the previous account.
  const delay=info.project.name==='desktop-chromium';
  let held=false,release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  if(delay)await page.route(origin+'/api/logout',async route=>{
   held=true;
   await gate;
   await route.continue();
  },{times:1});
  const waitForLogout=watchLogout(page,origin);
  await context.setOffline(true);
  try{await device.signOut();}finally{await context.setOffline(false);}
  if(delay)try{
   await expect.poll(()=>held).toBe(true);
   await signedOut();
  }finally{release();}
  await waitForLogout();
  await signedOut();
  await page.reload();
  await signedOut();

  // A delayed sign-out must not apply to a newly authenticated keeper.
  await device.login(b);
  await expect(device.marks).toHaveCount(0);
  await device.awaiting();
  await page.reload();
  await expect(page.locator('.topbar')).toBeVisible();
  expect((await sessionUser())?.id).toBe(b.user.id);
  const response=await page.request.get('/api/bootstrap');
  expect(response.status()).toBe(200);
  const data=await response.json() as Bootstrap;
  expect(data.user.id).toBe(b.user.id);
  expect(data.scores).toHaveLength(0);
 });
});
