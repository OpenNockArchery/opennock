import {expect,type Locator,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {doubleKeeperFixture} from './double-keeper-fixture';
import type {Bootstrap} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});

test('organizer who scores cannot use live review or publish while an edit is waiting',async({page,browser,context,emptyOrigin:origin,hasTouch,isMobile,userAgent,deviceScaleFactor},info)=>{
 const press=(element:Locator)=>hasTouch?element.tap():element.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 async function nav(name:string){
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name,exact:true}));
 }
 async function signIn(view:Page,account:typeof owner|{email:string;password:string}){
  view.setDefaultTimeout(15000);
  await view.bringToFront();
  await view.goto(origin);
  await view.getByLabel('Email',{exact:true}).fill(account.email);
  await view.getByLabel('Password',{exact:true}).fill(account.password);
  await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
  await expect(view.locator('.topbar')).toBeVisible();
 }
 const keypad=(view:Page,symbol:string)=>view.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true});
 const saved=(view:Page)=>view.getByRole('status',{name:'Current end save status'});
 async function score(view:Page,values:string[]){
  const open=view.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(view.locator('.score-card'))).toBeVisible();
  if(await open.isVisible())await press(open);
  for(const symbol of values)await press(keypad(view,symbol));
  await expect(saved(view)).toContainText('Complete · Received by server');
 }
 await withMobileOwner(origin,async admin=>{
  async function snapshot(){
   const response=await admin.get('/api/bootstrap');
   expect(response.status()).toBe(200);
   return response.json() as Promise<Bootstrap>;
  }
  const {user}=await snapshot();
  const {a,b,entry,event}=await doubleKeeperFixture(admin,origin,{ends:1,organizer:{...owner,user}});
  const base='/api/event-management/'+event.id;
  const other=await browser.newContext({baseURL:origin,viewport:page.viewportSize(),isMobile,hasTouch,deviceScaleFactor,userAgent});
  try{
   const partner=await other.newPage();
   await signIn(partner,b);
   await score(partner,['8','6','9']);
   await signIn(page,a);
   expect((await snapshot()).scores).toEqual([]);
   const field=page.getByRole('region',{name:'Live scoring',exact:true});
   const live=async()=>{
    await nav('Events');
    await press(button('Open event '+event.name));
    await press(button('Live scoring'));
   };
   const inspect=()=>press(button('Inspect '+entry.name+' '+entry.archerNumber));
   const checkPair=async()=>{
    await expect(field.locator('tbody tr [data-label="Total"]').first()).toHaveText('23');
    await inspect();
    await expect(field.locator('.live-record')).toHaveCount(2);
    const partnerRecord=field.getByRole('article',{name:'Record B'});
    await expect(partnerRecord).toContainText('6 / 8 / 9');
    await expect(partnerRecord.getByRole('button',{name:/Correct score|View history/})).toHaveCount(0);
   };
   await live();
   await expect(field.locator('tbody tr [data-label="Total"]').first()).toHaveText('—');
   await inspect();
   await expect(field.locator('.live-record')).toHaveCount(0);
   await expect(field).not.toContainText(b.user.name);
   const selected=new URLSearchParams({roundId:event.id,entryId:entry.id});
   const corrections=await admin.get(base+'/operations/review?kind=correction&'+selected);
   expect(corrections.status()).toBe(200);
   expect((await corrections.json()).records).toEqual([]);
   expect((await admin.get(base+'/operations/review?kind=publish&roundId='+event.id)).status()).toBe(403);
   expect((await admin.get('/api/export')).status()).toBe(403);
   expect((await admin.get('/api/audit?entryId='+entry.id)).status()).toBe(403);
   await nav('Clubs');
   await press(button('Advanced settings'));
   await press(button('System health'));
   await expect(page.getByText('Details are hidden while you’re scoring.',{exact:true})).toBeVisible();
   await expect(button('Download ZIP')).toHaveCount(0);
   await expect(page.getByText(/Changes received|Recent requests|Last change received/)).toHaveCount(0);
   await nav('Score');
   await score(page,['9','8','6']);
   await expect(page.locator('.receipt-line')).toContainText('Matched');
   const original=(await snapshot()).scores;
   expect(original.map(s=>s.slot).sort()).toEqual(['A','B']);
   await live();
   await checkPair();
   await nav('Score');

   // Simulate a working event API while score delivery is stalled. A stale
   // server pair still exists, so an offline-only assertion would miss a leak.
   let stalled=true,attempts=0;
   const reads:string[]=[];
   page.on('request',r=>{
    if(stalled&&/\/(live|operations\/review|publication-reviews|publish)(\/|$)/.test(new URL(r.url()).pathname))reads.push(r.method());
   });
   // WebKit can send a controlled page's requests past a Playwright network
   // route. Interrupt only this page's delivery before the service worker.
   await page.exposeFunction('interruptDelivery',()=>{if(stalled)attempts++;return stalled;});
   await page.evaluate(()=>{
    const original=window.fetch.bind(window);
    window.fetch=async(input,init)=>{
     const url=new URL(input instanceof Request?input.url:String(input),location.href);
     if(url.pathname==='/api/operations'&&await (window as Window&typeof globalThis&{interruptDelivery():Promise<boolean>}).interruptDelivery())
      throw new TypeError('Simulated score delivery interruption.');
     return original(input,init);
    };
   });
   await context.setOffline(true);
   await press(button('Edit mark 6, entered position 3'));
   await press(button('Remove arrow'));
   await expect(saved(page)).toContainText('2 of 3 arrows · Saved on this device');
   await press(keypad(page,'6'));
   await expect(saved(page)).toContainText('Complete · Saved on this device');
   await context.setOffline(false);
   await expect.poll(()=>attempts).toBeGreaterThan(0);
   await live();
   const notice=page.getByText('Sync your changes before reviewing this event.',{exact:true});
   await expect(notice).toBeVisible();
   await expect(field).toHaveCount(0);
   await press(button('Event details'));
   await press(button('Review and publication'));
   await expect(notice).toBeVisible();
   await expect(page.getByRole('region',{name:'Event review and publication'})).toHaveCount(0);
   await nav('Results');
   await expect(page.getByText('Sync your changes to see results.',{exact:true})).toBeVisible();
   await expect(page.locator('.result-standings')).toHaveCount(0);
   await expect(button('Publish official results')).toHaveCount(0);
   await expect(button('Download result snapshot')).toHaveCount(0);
   expect((await snapshot()).scores).toEqual(original);
   expect(reads).toEqual([]);
   stalled=false;
   await context.setOffline(true);
   await context.setOffline(false);
   await expect(page.locator('.result-standings')).toContainText('23',{timeout:30000});
   const final=await snapshot();
   expect(final.scores.find(s=>s.slot==='A')).toMatchObject({revision:5,keeperId:user.id});
   expect(final.scores.find(s=>s.slot==='B')).toEqual(original.find(s=>s.slot==='B'));
   await live();
   await checkPair();
   await press(button('Event details'));
   await press(button('Review and publication'));
   await press(button('Publication'));
   await expect(page.getByRole('combobox',{name:'Review entry',exact:true})).toHaveCount(0);
   await page.getByRole('combobox',{name:'Review round',exact:true}).selectOption({label:'Round 1 · Open'});
   await press(button('Review round for publication'));
   await expect(button('Publish this round')).toBeEnabled({timeout:16000});
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
   await page.screenshot({path:info.outputPath('50-review-round.png'),fullPage:true,animations:'disabled',scale:'css'});
   await press(button('Publish this round'));
   await expect.poll(async()=>(await snapshot()).rounds?.find(r=>r.id===event.id)?.publication?.snapshotId).toBeTruthy();
   await nav('Results');
   await expect(page.locator('.result-standings')).toContainText('23');
   await expect(button('Publish official results')).toBeDisabled();
  }finally{await other.close();}
 });
});
