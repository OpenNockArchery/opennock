import {expect,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from '../mobile/owner-fixture';
import {openSection} from './progress-fixture';
import {doubleKeeperFixture} from './double-keeper-fixture';
import type {Bootstrap} from '../../src/domain/types';
import {reloadOffline} from '../offline-reload';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();

async function coachFixture(owner:APIRequestContext,origin:string,ends:number){
 async function post<T>(path:string,data:object){
  const response=await owner.post('/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return response.json() as Promise<T>;
 }
 const {a,b,entry,event}=await doubleKeeperFixture(owner,origin,{ends,coachA:true});
 const snapshot=await owner.get('/api/bootstrap');
 expect(snapshot.status()).toBe(200);
 await post('coaching/activity',{id:uuid(),eventId:event.id,roundId:event.id,environment:'practice',occurredOn:event.date,expectedPreviousId:null,
  reason:'Practice confirmed by organizer.',expectedRevision:(await snapshot.json()).revision});
 return {a,b,entry,event};
}

for(const ends of [1,3])test('coach scoring record A sees only the current received pair in a '+ends+'-end round',async({page,context,browser,baseURL,hasTouch,isMobile,userAgent,deviceScaleFactor},info)=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use a disposable loopback Worker.');
 const origin=baseURL;
 await withMobileOwner(origin,async owner=>{
  const {a,b,entry,event}=await coachFixture(owner,origin,ends);
  const press=(control:Locator)=>hasTouch?control.tap():control.click();
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const saved=(view:Page)=>view.getByRole('status',{name:'Current end save status'});
  const keypad=(view:Page,symbol:string)=>view.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true});
  const nav=async(name:string)=>{
   if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
   await press(page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name,exact:true}));
  };
  async function signIn(view:Page,account:typeof a,offline=false){
   view.setDefaultTimeout(16000);
   await view.bringToFront();
   if(offline)await reloadOffline(view);else await view.goto('/');
   await view.getByLabel('Email',{exact:true}).fill(account.email);
   await view.getByLabel('Password',{exact:true}).fill(account.password);
   if(offline)await press(button('Sign in'));else await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
   await expect(view.locator('.topbar')).toBeVisible();
  }
  async function score(view:Page,account:typeof a,symbols:string[]){
   const open=view.getByRole('button',{name:/^(Open|Resume) scoring$/});
   const card=view.locator('.score-card');
   await expect(open.or(card)).toBeVisible();
   if(await open.isVisible())await press(open);
   await expect(card).toContainText(account.user.name+' · Record '+account.slot);
   for(const symbol of symbols)await press(keypad(view,symbol));
   await expect(saved(view)).toContainText('Complete · Received by server');
  }
  const detail=page.locator('#end-detail');
  const order=detail.getByRole('group',{name:'End detail order'});
  const entered=order.getByRole('button',{name:'Entered order'}),low=order.getByRole('button',{name:'Low to high'});
  const capture=async(name:string)=>{
   if(ends!==1)return;
   expect(await detail.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
   const options={path:info.outputPath(name+'.png'),scale:'css' as const,animations:'disabled' as const};
   if((page.viewportSize()?.height??0)<600){
    // A fixed bottom bar can cover part of a panel taller than the usable
    // viewport. Verify the note can be reached, then capture its entire panel.
    const note=detail.getByRole('textbox',{name:'Note',exact:true});
    await note.tap({trial:true});
    const clip=await detail.evaluate(el=>{
     const {top,left,width,height}=el.getBoundingClientRect();
     return {x:left+scrollX,y:top+scrollY,width,height};
    });
    await page.screenshot({...options,fullPage:true,clip});
   }else await detail.screenshot(options);
  };
  const worksheet=page.locator('#round-worksheet');
  const row=worksheet.locator('tbody tr').first();
  const individual=page.locator('#round-diagnostics');
  const comparison=page.locator('#practice-comparison');
  const tracker=page.locator('#team-tracker');
  const privacy=page.getByRole('status',{name:'Coaching privacy restriction'});
  async function coaching(){
   await nav('Coaching');
   await expect(page.locator('#progress-overview')).toContainText(entry.name);
   await expect(page.locator('#round-review select').first()).toHaveValue(entry.id);
   await expect(detail.locator('select').first()).toHaveValue('1');
   await expect(worksheet.locator('tbody tr')).toHaveCount(ends);
   await openSection(page,'Round');await expect(individual).toBeVisible();
   await openSection(page,'Compare');await expect(comparison).toBeVisible();
   await openSection(page,'Team tracker');await expect(tracker).toBeVisible();
   await openSection(page,'Notes');
  }
  // The tracker may still list this archer, but no round, live arrow, score
  // or drilldown from this protected practice can contribute to it.
  async function restrictedRound(){
   await openSection(page,'Round');await expect(privacy).toBeVisible();
   await expect(page.locator('#round-overview,.season-chart,.history-card')).toHaveCount(0);
   await expect(individual.locator('.diagnostic-grid,table,button')).toHaveCount(0);
   await expect(comparison.locator('.comparison-picker,table,button')).toHaveCount(0);
   await openSection(page,'Team tracker');await expect(tracker.locator('.tracker-counts dd')).toHaveText(['1','0','0','0']);
   await expect(tracker.locator('.tracker-archers tbody')).not.toContainText('23.00');
   await expect(tracker.locator('.tracker-active article,.tracker-round-table tbody tr,.tracker-inspect')).toHaveCount(0);
   await expect(tracker.getByRole('button',{name:'Review '+entry.name})).toHaveCount(0);
   for(const region of [individual,comparison,tracker])await expect(region).not.toContainText(b.user.name);
   await openSection(page,'Notes');
  }
  async function hidden(){
   await coaching();
   await expect(detail).not.toContainText(b.user.name);
   await expect(detail).not.toContainText(/6 · 8 · 9|8 · 6 · 9|23 points/);
   await expect(order).toHaveCount(0);
   await expect(row.locator('[data-label="Privacy"]')).toHaveCount(1);
   await expect(row.locator('.review-marks,.review-shots,[data-label="End total"]')).toHaveCount(0);
   await restrictedRound();
  }
  async function pair(restored=false){
   await expect(detail).toContainText(b.user.name);
   await expect(detail).toContainText('23 points · Scores match');
   await expect(detail).toContainText(a.user.name);
   const first=detail.getByRole('article',{name:'Record A · '+a.user.name});
   const other=detail.getByRole('article',{name:'Record B · '+b.user.name});
   await expect(order.getByRole('button',{name:'Card order'})).toHaveCount(0);
   await expect(low).toBeEnabled();
   await press(low);
   await expect(low).toHaveAttribute('aria-pressed','true');
   await expect(first).toContainText('6 · 8 · 9');
   await expect(other).toContainText('6 · 8 · 9');
   await expect(entered).toBeEnabled();
   await press(entered);
   await expect(entered).toHaveAttribute('aria-pressed','true');
   await expect(low).toHaveAttribute('aria-pressed','false');
   await expect(other).toContainText('8 · 6 · 9');
   await expect(first).toContainText('9 · 8 · 6');
   await openSection(page,'Round');await worksheet.locator('select').first().selectOption('B');
   await expect(row.locator('[data-label="End total"]')).toContainText('23');
   await expect(row).toContainText(b.user.name);
   if(ends>1){
    await restrictedRound();
    await expect(worksheet.locator('tbody [data-label="Privacy"]')).toHaveCount(ends-1);
    await detail.getByRole('combobox').first().selectOption('2');
    await expect(detail).not.toContainText(b.user.name);
    await expect(order).toHaveCount(0);
    await detail.getByRole('combobox').first().selectOption('1');
   }else{
    await openSection(page,'Round');await expect(privacy).toHaveCount(0);
    await expect(page.locator('#round-overview')).toBeVisible();
    await expect(individual.locator('.diagnostic-grid')).toBeVisible();
    await expect(tracker.locator('.tracker-counts dd')).toHaveText(['1','1','1','0']);
    await openSection(page,'Team tracker');
    const review=tracker.getByRole('button',{name:'Review '+entry.name});
    await expect(review).toBeVisible();
    if(!restored){
     await press(review);
     await expect(page.locator('#round-review select').first()).toHaveValue(entry.id);
     await openSection(page,'Compare');await press(comparison.locator('.comparison-choices button').filter({hasText:event.name}));
     await press(comparison.locator('.comparison-picker > button.primary'));
    }
    // An explicit comparison stays selected across a restart. It must
    // disappear while our revision is pending, then reopen on receipt.
    await openSection(page,'Compare');await expect(comparison.locator('.comparison-metrics tbody')).toContainText('23.00');
    await press(comparison.locator('.comparison-links button').filter({hasText:'23'}));
    await openSection(page,'Notes');await expect(detail).toContainText(b.user.name);
   }
  }
  async function received(client=owner){
   const response=await client.get(origin+'/api/bootstrap');
   expect(response.status()).toBe(200);
   const data=await response.json() as Bootstrap;
   return data.scores.filter(s=>s.entryId===entry.id&&s.end===1);
  }

  const other=await browser.newContext({baseURL:origin,viewport:page.viewportSize(),isMobile,hasTouch,deviceScaleFactor,userAgent});
  try{
   const partner=await other.newPage();
   await signIn(partner,b);
   await score(partner,b,['8','6','9']);
   expect((await received()).map(row=>row.slot)).toEqual(['B']);
   await signIn(page,a);
   expect(await received(page.request)).toHaveLength(0);
   await hidden();
   await nav('Score');
   await score(page,a,['9','8','6']);
   await expect(page.locator('.receipt-line')).toContainText('Matched',{timeout:20000});
   const original=await received(page.request);
   expect(original.map(score=>score.slot).sort()).toEqual(['A','B']);
   await press(page.locator('.connection'));
   await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
   await press(button('Close device status'));
   await coaching();
   await pair();
   await nav('Score');
   await context.setOffline(true);
   try{
    await press(button('Edit mark 6, entered position 3'));
    await press(button('Remove arrow'));
    await expect(saved(page)).toContainText('2 of 3 arrows · Saved on this device');
    await nav('Results');
    await expect(page.getByText('Sync your changes to see results.',{exact:true})).toBeVisible();
    await expect(page.locator('.result-standings')).toHaveCount(0);
    await hidden();
    await signIn(page,a,true);
    await hidden();
    await nav('Score');
    await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['8','9']);
    await press(keypad(page,'6'));
    await expect(saved(page)).toContainText('Complete · Saved on this device');
    await hidden();
    await capture('48-end-private');
    expect(await received()).toEqual(original);
   }finally{await context.setOffline(false);}
   await pair(true);
   await capture('49-end-compared');
   const final=await received(page.request);
   expect(final.find(score=>score.slot==='A')).toMatchObject({keeperId:a.user.id,revision:5});
   expect(final.find(score=>score.slot==='B')).toEqual(original.find(score=>score.slot==='B'));
   if(ends===1){
    await nav('Results');
    await expect(page.locator('.result-standings').getByRole('row').filter({hasText:entry.name})).toContainText('23');
   }
  }finally{await other.close();}
 });
});
