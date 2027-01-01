import {expect,test,type Locator,type Page} from '@playwright/test';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from '../mobile/owner-fixture';
import {doubleKeeperFixture} from './double-keeper-fixture';
import {entryResult} from '../../src/domain/scoring';
import type {Bootstrap,ScoreEnd} from '../../src/domain/types';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import {reloadOffline} from '../offline-reload';

test.use({trace:'off',screenshot:'off',video:'off'});
const symbols=(record:ScoreEnd)=>record.marks.map(m=>m.symbol);

test('independent keepers compare received arrows, even when totals agree',async({page,browser,baseURL,isMobile,hasTouch,deviceScaleFactor,userAgent},info)=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use a disposable loopback Worker.');
 const origin=baseURL;
 await withMobileOwner(origin,async owner=>{
  const {preset,entry,a,b}=await doubleKeeperFixture(owner,origin);
  expect(a.user.id).not.toBe(b.user.id);
  const other=await browser.newContext({baseURL:origin,viewport:page.viewportSize(),isMobile,hasTouch,deviceScaleFactor,userAgent});
  const rows=async(client=owner)=>{
   const response=await client.get(origin+'/api/bootstrap');
   expect(response.status()).toBe(200);
   return ((await response.json()) as Bootstrap).scores.filter(score=>score.entryId===entry.id);
  };
  const press=(control:Locator)=>hasTouch?control.tap():control.click();
  function keeper(view:Page,account:typeof a){
   view.setDefaultTimeout(16000);
   const button=(name:string)=>view.getByRole('button',{name,exact:true});
   const key=(symbol:string)=>view.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true});
   const marks=view.getByLabel('Current end marks').getByRole('button');
   const current=view.getByLabel('Current end',{exact:true});
   const status=view.getByRole('status',{name:'Current end save status'});
   const card=view.locator('.score-card');
   const comparison=card.locator('.receipt-line');
   const differences=view.getByRole('region',{name:'Arrow differences'});
   const focus=()=>view.bringToFront();
   async function login(offline=false){
    await focus();
    if(offline)await reloadOffline(view);else await view.goto('/');
    await view.getByLabel('Email',{exact:true}).fill(account.email);
    await view.getByLabel('Password',{exact:true}).fill(account.password);
    if(offline)await press(button('Sign in'));else await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
    const open=view.getByRole('button',{name:/^(Open|Resume) scoring$/});
    const title=card.getByRole('heading',{name:entry.name});
    await expect(open.or(title)).toBeVisible();
    if(await open.isVisible())await press(open);
    await expect(title).toBeVisible();
    await expect(card).toContainText(account.user.name+' · Record '+account.slot);
    await expect(current).toHaveValue('1');
    if(!offline){
     await press(view.locator('.connection'));
     await expect(view.getByRole('status',{name:'Offline preparation'})).toContainText('Ready to work offline');
     await press(button('Close device status'));
    }
   }
   async function blind(){
    await expect(comparison).toContainText('Awaiting comparison');
    await expect(comparison).not.toContainText(/Matched|Disputed/);
    await expect(differences).toHaveCount(0);
    const visible=await rows(view.request);
    expect(visible.every(record=>record.slot===account.slot&&record.keeperId===account.user.id)).toBe(true);
    return visible;
   }
   async function capture(name:string){
    await focus();
    const surface=view.locator('.scoring');
    await expect(current).toHaveValue('1');
    await expect(card.getByRole('heading',{name:entry.name})).toBeVisible();
    const layout=await surface.evaluate(el=>{
     const visible=(element:Element)=>!!element.getBoundingClientRect().width;
     const touches=[...el.querySelectorAll('.score-card button,.keeper-roster button')].filter(visible);
     const tooSmall=touches.filter(element=>{
      const bounds=element.getBoundingClientRect();
      return bounds.width<43.95||bounds.height<43.95;
     });
     return {page:document.documentElement.scrollWidth-innerWidth,region:el.scrollWidth-el.clientWidth,small:tooSmall.map(c=>c.className)};
    });
    expect(layout.page).toBeLessThanOrEqual(1);expect(layout.region).toBeLessThanOrEqual(1);expect(layout.small).toEqual([]);
    await surface.screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
   }
   return {view,button,key,marks,current,status,comparison,differences,focus,login,blind,capture};
  }
  try{
   const one=keeper(page,a);
   await one.login();
   for(const symbol of ['10','9','8'])await press(one.key(symbol));
   await expect(one.marks).toHaveText(['8','9','10']);
   await expect(one.status).toContainText('Received by server');
   const [original]=await one.blind();
   expect(original).toMatchObject({actorId:a.user.id,slot:'A',end:1,revision:3});
   expect(symbols(original)).toEqual(['10','9','8']);
   await one.capture('42-keeper-waiting');

   const two=keeper(await other.newPage(),b);
   await two.login();
   expect(await two.blind()).toHaveLength(0);
   await expect(two.marks).toHaveCount(0);
   expect((await two.view.request.get(origin+'/api/paper-review?scoreId='+encodeURIComponent(original.id))).status()).toBe(404);
   for(const symbol of ['9','9'])await press(two.key(symbol));
   await expect(two.marks).toHaveText(['9','9']);
   await expect(two.status).toContainText('Received by server');
   const [partial]=await two.blind();
   expect(partial.revision).toBe(2);
   expect(await one.blind()).toHaveLength(1);
   await other.setOffline(true);
   try{
    await press(two.key('9'));
    await expect(two.status).toContainText('Saved on this device');
    await two.login(true);
    await expect(two.status).toContainText('Saved on this device');
    await expect(two.marks).toHaveText(['9','9','9']);
    await expect(two.comparison).toContainText('Awaiting comparison');
    await expect(two.differences).toHaveCount(0);
    expect((await rows()).find(r=>r.slot==='B')?.marks).toEqual(partial.marks);
    expect(await one.blind()).toHaveLength(1);
   }finally{await other.setOffline(false);}

   // A network reconnect and ordinary refresh polling are sufficient. Neither
   // keeper advances to another archer, leaves scoring or submits an end.
   await expect(two.status).toContainText('Received by server',{timeout:20000});
   await expect(two.comparison).toContainText('Disputed',{timeout:20000});
   await one.focus();
   await expect(one.comparison).toContainText('Disputed',{timeout:20000});
   const paired=await rows();
   expect(paired).toHaveLength(2);
   const incorrect=paired.find(r=>r.slot==='B')!;
   expect(incorrect).toMatchObject({revision:3,keeperId:b.user.id,actorId:b.user.id,source:'digital'});
   expect(symbols(incorrect)).toEqual(['9','9','9']);
   expect(entryResult(entry,paired,preset,'double')).toMatchObject({status:'disputed',total:27});
   for(const device of [one,two]){
    await expect(device.view.locator('.end-total')).toContainText('27');
    await expect(device.current).toHaveValue('1');
    const left=device.differences.getByRole('group',{name:'Record A'});
    const right=device.differences.getByRole('group',{name:'Record B'});
    await expect(left.getByRole('listitem')).toHaveText(['8','9','10']);
    await expect(right.getByRole('listitem')).toHaveText(['9','9','9']);
    await expect(left.locator('mark')).toHaveText(['8','10']);
    await expect(right.locator('mark')).toHaveText(['9','9']);
    expect((await rows(device.view.request)).map(r=>r.slot).sort()).toEqual(['A','B']);
   }
   await one.capture('43-keeper-difference');
   await press(one.button('Entered order'));
   const entered=one.differences.getByRole('group',{name:'Record A'});
   await expect(entered.getByRole('listitem')).toHaveText(['10','9','8']);
   await expect(entered.locator('mark')).toHaveText(['10','8']);
   await press(one.button('Low to high'));

   // A previously visible partner must disappear when either record becomes
   // incomplete again. Undo restores the original IDs, order and disagreement.
   await two.focus();
   await press(two.button('Edit mark 9, entered position 2'));
   await press(two.button('Remove arrow'));
   await expect(two.marks).toHaveText(['9','9']);
   await expect(two.status).toContainText('Received by server');
   expect(await two.blind()).toHaveLength(1);
   await one.focus();
   expect(await one.blind()).toHaveLength(1);
   await two.focus();
   await press(two.button('Undo'));
   await expect(two.comparison).toContainText('Disputed',{timeout:20000});
   await expect(two.differences).toBeVisible();
   const restored=(await rows()).find(record=>record.slot==='B')!;
   expect(restored).toMatchObject({id:incorrect.id,revision:5,marks:incorrect.marks});
   await one.focus();
   await expect(one.comparison).toContainText('Disputed',{timeout:20000});
   await expect(one.differences).toBeVisible();
   await two.focus();
   for(const [position,value,revision] of [[1,'8',6],[3,'10',7]] as const){
    await press(two.button('Edit mark 9, entered position '+position));
    await press(two.key(value));
    await expect.poll(async()=>(await rows()).find(record=>record.slot==='B')?.revision).toBe(revision);
    if(revision===6)await expect(two.comparison).toContainText('Disputed');
   }
   await expect(two.comparison).toContainText('Matched',{timeout:20000});
   await one.focus();
   await expect(one.comparison).toContainText('Matched',{timeout:20000});
   for(const device of [one,two]){
    await expect(device.differences).toHaveCount(0);
    await expect(device.current).toHaveValue('1');
   }
   await press(one.button('Entered order'));
   await expect(one.marks).toHaveText(['10','9','8']);
   await one.capture('44-keeper-agreement');
   await two.focus();
   await press(two.button('Entered order'));
   await expect(two.marks).toHaveText(['8','9','10']);
   const final=await rows();
   expect(final).toHaveLength(2);
   const left=final.find(r=>r.slot==='A')!,right=final.find(r=>r.slot==='B')!;
   expect(left).toMatchObject({id:original.id,actorId:a.user.id,keeperId:a.user.id,marks:original.marks,revision:3});
   expect(right).toMatchObject({id:incorrect.id,actorId:b.user.id,keeperId:b.user.id,revision:7});
   expect(right.marks.map(m=>m.id)).toEqual(incorrect.marks.map(m=>m.id));
   expect(symbols(right)).toEqual(['8','9','10']);
   expect(new Set([...left.marks,...right.marks].map(m=>m.id)).size).toBe(6);
   const summary=entryResult(entry,final,preset,'double');
   expect(summary.ends[0].comparison).toMatchObject({status:'agreed',scoreAgrees:true});
   expect(summary.total).toBe(27);
   for(const [record,account,revisions] of [[left,a,3],[right,b,7]] as const){
    const response=await owner.get('/api/paper-review?scoreId='+encodeURIComponent(record.id));
    expect(response.status()).toBe(200);
    const {rows:history}=await response.json() as ScoreHistoryPage;
    expect(history).toHaveLength(revisions);
    expect(history.every(h=>h.actor===account.user.name&&h.keeper===account.user.name)).toBe(true);
    expect(history.find(h=>h.revision===3)?.symbols).toEqual(account.slot==='A'?['10','9','8']:['9','9','9']);
   }
  }finally{await other.close();}
 });
});
