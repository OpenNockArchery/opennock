import {expect,test,type Locator,type Page,type Request} from '@playwright/test';
import type {Bootstrap,ScoreOperation} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from '../mobile/owner-fixture';
import {doubleKeeperFixture} from './double-keeper-fixture';

test.use({trace:'off',screenshot:'off',video:'off',actionTimeout:15_000});

test('a revoked session locks on reconnect and only the original keeper can send the backlog',async({page,context,browser,baseURL,hasTouch})=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use a disposable local Worker.');
 const origin=baseURL;
 await withMobileOwner(origin,async owner=>{
  const {entry,a,b}=await doubleKeeperFixture(owner,origin,{ends:14});
  const records=async(client=owner)=>{
   const response=await client.get(origin+'/api/bootstrap');
   expect(response.status()).toBe(200);
   return (await response.json() as Bootstrap).scores.filter(s=>s.entryId===entry.id).sort((l,r)=>l.end-r.end);
  };
  const press=(target:Locator)=>hasTouch?target.tap():target.click();
  const signIn=async(view:Page,keeper:typeof a,offline=false)=>{
   await view.getByLabel('Email',{exact:true}).fill(keeper.email);
   await view.getByLabel('Password',{exact:true}).fill(keeper.password);
   if(offline)await press(view.getByRole('button',{name:'Sign in',exact:true}));
   else await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
   await expect(view.locator('.topbar')).toBeVisible();
  };
  function scoring(view:Page){
   const card=view.locator('.score-card'),current=view.getByLabel('Current end',{exact:true});
   const marks=card.getByLabel('Current end marks').getByRole('button');
   const status=card.getByRole('status',{name:'Current end save status'});
   const button=(name:string)=>view.getByRole('button',{name,exact:true});
   const arrow=(symbol:string)=>press(card.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true}));
   async function open(keeper:typeof a,offline=false){
    await signIn(view,keeper,offline);
    const resume=view.getByRole('button',{name:/^(Open|Resume) scoring$/});
    await expect(resume.or(card)).toBeVisible();
    if(await resume.isVisible())await press(resume);
    await expect(card).toContainText(keeper.user.name+' · Record '+keeper.slot);
   }
   async function delivery(pending:number){
    await press(view.locator('.connection'));
    await expect(view.getByRole('status',{name:'Offline preparation'})).toContainText('Ready to work offline');
    await expect(view.getByRole('status',{name:'Delivery status'})).toContainText(pending?pending+' unsynced changes':'All changes synced',{timeout:35_000});
    await press(button('Close device status'));
   }
   async function locked(){
    const password=view.getByLabel('Password',{exact:true});
    await expect(password).toBeVisible();
    await expect(view.locator('.topbar')).toHaveCount(0);
    await expect(card).toHaveCount(0);
    expect(await password.inputValue()==='').toBe(true);
    expect(await view.getByLabel('Email',{exact:true}).inputValue()==='').toBe(true);
    expect(await view.evaluate(()=>localStorage.getItem('opennock.device.v1')===null)).toBe(true);
   }
   return {open,delivery,card,current,status,marks,button,arrow,locked};
  }
  await page.goto('/');
  const first=scoring(page);
  await first.open(a);
  await first.delivery(0);
  await expect.poll(()=>page.evaluate(()=>!!navigator.serviceWorker.controller)).toBe(true);
  await first.arrow('10');
  await expect(first.status).toContainText('1 of 3 arrows · Received by server');
  const before=await records();
  expect(before).toHaveLength(1);
  expect(before[0]).toMatchObject({slot:'A',keeperId:a.user.id,actorId:a.user.id,revision:1});

  // Forty-one unsent edits split the last end across two delivery batches.
  // Keep an existing online predecessor for the very first edit as well.
  const ends=Array.from({length:14},(_,i)=>i%2?['X','7','M']:['10','9','8']);
  await context.setOffline(true);
  try{
   await first.arrow('9');
   await first.arrow('8');
   await expect(first.status).toContainText('Complete · Saved on this device');
   await first.delivery(2);
   await page.close();
   const reopened=await context.newPage();
   await reopened.goto(origin);
   expect(await reopened.evaluate(()=>!navigator.onLine&&!!navigator.serviceWorker.controller)).toBe(true);
   const device=scoring(reopened);
   await expect(reopened.getByLabel('Password',{exact:true})).toBeVisible();
   await expect(device.card).toHaveCount(0);
   await device.open(a,true);
   await expect(device.marks).toHaveText(['8','9','10']);

   // Revoke from an independently authenticated browser. Do not clear cookies
   // or alter the prepared device's storage to simulate session loss.
   const remote=await browser.newContext({baseURL:origin,hasTouch});
   try{
    const second=await remote.newPage();
    await second.goto('/');
    await signIn(second,a);
    expect(await records(remote.request)).toEqual(before);
    const revoked=await remote.request.post('/api/auth/revoke-other-sessions',{headers:{Origin:origin},data:{}});
    expect(revoked.status()).toBe(200);
    expect(await records(remote.request)).toEqual(before);
   }finally{await remote.close();}
   await reopened.bringToFront();
   for(let i=1;i<ends.length;i++){
    await press(device.button('Next end'));
    await expect(device.current).toHaveValue(String(i+1));
    for(const symbol of ends[i])await device.arrow(symbol);
    await expect(device.status).toContainText('Complete · Saved on this device');
   }
   await device.delivery(41);
   expect(await records()).toEqual(before);
   expect((await context.cookies(origin)).some(c=>c.httpOnly&&c.name.endsWith('session_token'))).toBe(true);
   const denied=reopened.waitForResponse(r=>r.url().startsWith(origin+'/api/')&&r.status()===401);
   await context.setOffline(false);
   await denied;
   await device.locked();
   await expect(reopened.getByText('Some scores are saved on this device. Sign back in to send them.',{exact:true})).toBeVisible();
   expect((await reopened.request.get('/api/bootstrap')).status()).toBe(401);
   expect(await records()).toEqual(before);

   let attempts=0;
   const countAttempt=(request:Request)=>{if(request.url()===origin+'/api/operations')attempts++;};
   reopened.on('request',countAttempt);
   await device.open(b);
   await expect(device.status).toContainText('No arrows yet');
   await expect(device.marks).toHaveCount(0);
   await device.delivery(0);
   expect(await records(reopened.request)).toEqual([]);
   expect(await records()).toEqual(before);
   const signedOut=reopened.waitForResponse(r=>r.url()===origin+'/api/logout'&&r.ok());
   await press(device.button('Lock and sign out'));
   await signedOut;
   await device.locked();
   reopened.off('request',countAttempt);
   expect(attempts,'A different keeper must never try to send these changes').toBe(0);

   const delivered:ScoreOperation[][]=[];
   reopened.on('response',response=>{
    if(response.url()===origin+'/api/operations'&&response.ok())
     delivered.push(response.request().postDataJSON().operations);
   });
   await device.open(a);
   await device.delivery(0);
   await expect(device.status).toContainText('Complete · Received by server');
   expect(delivered.length).toBeGreaterThan(1);
   const operations=delivered.flat();
   expect(operations).toHaveLength(41);
   expect(new Set(operations.map(o=>o.id)).size).toBe(41);
   const received=await records();
   expect(received).toHaveLength(ends.length);
   for(const [i,record] of received.entries()){
    const steps=operations.filter(o=>o.end===i+1);
    expect(steps).toHaveLength(i===0?2:3);
    let previous=i===0?before[0].lastOperationId:null;
    for(const step of steps){
     expect(step).toMatchObject({keeperId:a.user.id,grantId:a.grant.id,slot:'A',entryId:entry.id,predecessorId:previous});
     previous=step.id;
    }
    expect(record).toMatchObject({end:i+1,slot:'A',keeperId:a.user.id,actorId:a.user.id,revision:3,lastOperationId:previous});
    expect(record.marks.map(mark=>mark.symbol)).toEqual(ends[i]);
    expect(record.marks.map(mark=>mark.id)).toEqual(steps.at(-1)!.marks.map(mark=>mark.id));
   }
   expect(received[0].marks[0].id).toBe(before[0].marks[0].id);
  }finally{await context.setOffline(false);}
 });
});
