import {expect,type Locator,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {createSampleData} from '../../src/domain/seed';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import type {Bootstrap,Grant,ScoreEnd} from '../../src/domain/types';
import {backTab} from '../webkit';

test.use({trace:'off',screenshot:'off',video:'off'});

async function failWrite(control:Locator,store:'operations'|'vaults'){
 await control.evaluate((button,store)=>{
  button.addEventListener('click',()=>{
   const proto=IDBObjectStore.prototype,put=proto.put;
   proto.put=function(...args:Parameters<IDBObjectStore['put']>){
    if(this.name===store){
     proto.put=put;
     throw new DOMException('Synthetic device write failure','QuotaExceededError');
    }
    return put.apply(this,args);
   };
  },{capture:true,once:true});
 },store);
}

// Hold the device navigation behind an open transaction on the metadata store.
// No score or account data is read. Releasing it lets the Vault commit proceed.
async function holdNavigation(page:Page){
 return page.evaluateHandle(async()=>{
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
   const request=indexedDB.open('opennock-private-v1');
   request.onsuccess=()=>resolve(request.result);
   request.onerror=()=>reject(request.error);
  });
  const transaction=db.transaction('vaults','readwrite'),store=transaction.objectStore('vaults');
  let held=true;
  const hold=()=>{store.count().onsuccess=()=>{if(held)hold();};};
  hold();
  transaction.oncomplete=()=>db.close();
  return ()=>{held=false;};
 });
}

test('keyboard corrections stay on the chosen arrow at 200% text',async({page,emptyOrigin:origin,hasTouch,browserName})=>{
 await withMobileOwner(origin,async client=>{
  const read=async()=>{
   const response=await client.get('/api/bootstrap');
   expect(response.status()).toBe(200);
   return await response.json() as Bootstrap;
  };
  const {user}=await read(),sample=createSampleData(crypto.randomUUID());
  const [event]=sample.events,entries=sample.entries.slice(0,2);
  const grant:Grant={id:crypto.randomUUID(),userId:user.id,keeperId:user.id,keeperName:user.name,
   eventId:event.id,entryIds:entries.map(entry=>entry.id),slot:'A',mode:'digital',actions:['score'],
   expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false};
  const setup={presets:[sample.presets[0]],events:[{...event,status:'active'}],lanes:sample.lanes,
   groups:[{...sample.groups[0],name:'Group 1',entryIds:[]}],people:sample.people.slice(0,2),entries,grants:[grant]};
  for(const [collection,items] of Object.entries(setup))for(const item of items){
   const response=await client.post('/api/admin/'+collection,{headers:{Origin:origin},data:{item}});
   expect(response.status(),collection).toBe(200);
  }
  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
  const heading=page.locator('.score-card h2'),open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(heading)).toBeVisible({timeout:16000});
  if(await open.isVisible())await open.press('Enter');
  await expect(heading).toHaveText(entries[0].name);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const marks=page.getByLabel('Current end marks').getByRole('button');
  const keypad=page.getByRole('group',{name:'Arrow value keypad'});
  const key=(name:string)=>keypad.getByRole('button',{name,exact:true});
  const low=button('Low to high'),entered=button('Entered order'),undo=button('Undo'),next=button('Next Archer');
  const earlier=button('Move arrow earlier'),later=button('Move arrow later');
  const retry=button('Retry saving score changes');
  // Option+Tab includes buttons in WebKit's default keyboard traversal.
  const goBack=()=>page.keyboard.press(backTab(browserName==='webkit'));
  await expect(key('9')).toBeEnabled();
  const font=()=>key('9').evaluate(el=>parseFloat(getComputedStyle(el).fontSize));
  const normal=await font();
  await page.evaluate(()=>{
   const root=document.documentElement;
   root.style.fontSize=2*parseFloat(getComputedStyle(root).fontSize)+'px';
  });
  expect(await font()).toBeCloseTo(2*normal,1);

  // Check the actual focused control before using Enter/Space. A locator
  // click or a scrollIntoView here could hide focus loss or a covered key.
  async function focused(control:Locator){
   await expect(control).toBeFocused();
   await expect.poll(()=>control.evaluate(el=>{
    const rect=el.getBoundingClientRect();
    const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
    return {reachable:el.contains(hit)||{top:rect.top,bottom:rect.bottom,coveredBy:hit?.tagName},target:rect.width>=44&&rect.height>=44,
     fits:el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1};
   }),{message:'Focused control '+control}).toEqual({reachable:true,target:true,fits:true});
  }
  async function activate(control:Locator,press='Enter'){
   await expect(control).toBeEnabled();
   await control.focus();
   await focused(control);
   await page.keyboard.press(press);
  }
  async function fits(){
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
   expect(await keypad.getByRole('button').evaluateAll(buttons=>buttons.filter(el=>{
    const {width,height}=el.getBoundingClientRect();
    return width<44||height<44||el.scrollWidth>el.clientWidth+1||el.scrollHeight>el.clientHeight+1;
   }).map(el=>el.textContent))).toEqual([]);
  }
  const history:string[][][]=[[],[]];
  async function received(symbols:string[],index=0){
   history[index].push(symbols);
   let score:ScoreEnd|undefined;
   await expect.poll(async()=>{
    const response=await client.get('/api/bootstrap');
    if(response.status()===409)return 'refresh';
    expect(response.status()).toBe(200);
    const {scores}=await response.json() as Bootstrap;
    score=scores.find(row=>row.entryId===entries[index].id);
    return score?.revision;
   },{timeout:16000,intervals:[100,250,500]}).toBe(history[index].length);
   if(!score)throw Error('Missing score after receipt');
   expect(score.marks.map(mark=>mark.symbol)).toEqual(symbols);
   await expect(next).toBeEnabled();
   return score;
  }
  await fits();
  await expect(low).toHaveAttribute('aria-pressed','true');
  await activate(key('9'));
  await received(['9']);
  await focused(key('9'));
  await page.keyboard.press('Space');
  await received(['9','9']);
  await focused(key('9'));
  await goBack();
  await focused(key('8'));
  await goBack();
  await focused(key('7'));
  await page.keyboard.press('Enter');
  const original=await received(['9','9','7']);
  const [first,second,third]=original.marks;
  await expect(marks).toHaveText(['7','9','9']);
  await expect(marks.nth(2)).toHaveAccessibleName('Edit mark 9, entered position 2');
  await activate(marks.nth(2));
  await focused(marks.nth(2));
  await activate(entered);
  await focused(entered);
  await expect(marks).toHaveText(['9','9','7']);
  await expect(marks.nth(1)).toHaveAttribute('aria-pressed','true');
  await goBack();
  await focused(low);
  await page.keyboard.press('Space');
  await expect(marks.nth(2)).toHaveAttribute('aria-pressed','true');
  await fits();
  await activate(button('Edit entered order'));
  await focused(earlier);
  await fits();
  expect((await read()).scores).toEqual([original]);

  // Moving two equal values swaps identities without changing the symbols.
  await page.keyboard.press('Enter');
  expect((await received(['9','9','7'])).marks).toEqual([second,first,third]);
  await focused(later);
  await expect(marks.nth(0)).toHaveAttribute('aria-pressed','true');
  await page.keyboard.press('Enter');
  expect((await received(['9','9','7'])).marks).toEqual(original.marks);
  await focused(later);
  await page.keyboard.press('Space');
  expect((await received(['9','7','9'])).marks).toEqual([first,third,second]);
  await focused(earlier);
  await expect(marks.nth(2)).toHaveAttribute('aria-pressed','true');
  await activate(key('10'));
  expect((await received(['9','7','10'])).marks).toEqual([first,third,{...second,symbol:'10'}]);
  await focused(key('10'));
  await activate(undo);
  const restored=await received(['9','7','9']);
  expect(restored.marks).toEqual([first,third,second]);
  await focused(undo);
  await activate(low);
  await activate(marks.nth(2),'Space');
  await failWrite(key('8'),'operations');
  await activate(key('8'));
  await focused(retry);
  await expect(next).toBeDisabled();
  await expect(undo).toBeDisabled();
  await expect(key('8')).toBeDisabled();
  await expect(marks).toHaveText(['7','9','9']);
  expect((await read()).scores).toEqual([restored]);
  await page.keyboard.press('Enter');
  const corrected=await received(['9','7','8']);
  expect(corrected.marks).toEqual([first,third,{...second,symbol:'8'}]);
  await focused(key('8'));
  await expect(marks).toHaveText(['7','8','9']);
  await activate(marks.nth(1));
  await activate(button('Remove arrow'));
  expect((await received(['9','7'])).marks).toEqual([first,third]);
  await focused(marks.nth(1));
  await activate(undo);
  const final=await received(['9','7','8']);
  expect(final.marks).toEqual(corrected.marks);
  await focused(undo);

  // A failed change of archer must never leave a live keypad on a card
  // the scorer believes they have left. Check both options for resuming.
  await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');
  await activate(marks.nth(1));
  const warning=page.locator('.score-card').getByRole('alert');
  async function failedSwitch(){
   await failWrite(next,'vaults');
   await activate(next);
   await expect(warning).toBeFocused();
   await expect(warning).toBeInViewport();
   await expect(heading).toHaveText(entries[0].name);
   await expect(marks.nth(1)).toHaveAttribute('aria-pressed','true');
   await expect(key('8')).toBeDisabled();
   await expect(button('Remove arrow')).toBeDisabled();
   await expect(undo).toBeDisabled();
   await expect(next).toBeEnabled();
   expect((await read()).scores).toEqual([final]);
  }
  await failedSwitch();
  await activate(button('Stay on this card'));
  await expect(warning).toHaveCount(0);
  await expect(marks.nth(1)).toHaveAttribute('aria-pressed','true');
  await expect(key('8')).toBeEnabled();
  await failedSwitch();
  const release=await holdNavigation(page);
  try{
   await activate(next);
   await expect(heading).toHaveText(entries[0].name);
   await expect(key('8')).toBeDisabled();
   await expect(marks.nth(1)).toBeDisabled();
   await expect(undo).toBeDisabled();
   await expect(next).toBeDisabled();
  }finally{
   await release.evaluate(resume=>resume());
   await release.dispose();
  }
  await expect(heading).toHaveText(entries[1].name);
  await expect(heading).toBeFocused();
  await expect(heading).toBeInViewport();
  await expect(warning).toHaveCount(0);
  await expect(marks).toHaveCount(0);
  await expect(page.getByRole('group',{name:'Selected arrow actions'})).toHaveCount(0);
  expect((await read()).scores).toEqual([final]);
  await activate(key('X'));
  await expect(marks).toHaveText(['X']);
  await received(['X'],1);
  await activate(undo);
  await expect(marks).toHaveCount(0);
  const empty=await received([],1);
  await focused(key('M'));
  await fits();
  const scores=(await read()).scores;
  expect(scores).toHaveLength(2);
  expect(scores).toEqual(expect.arrayContaining([final,empty]));
  const response=await client.get('/api/paper-review?scoreId='+encodeURIComponent(final.id));
  expect(response.status()).toBe(200);
  const {rows}=await response.json() as ScoreHistoryPage;
  expect(rows.map(row=>row.symbols).reverse()).toEqual(history[0]);
  expect(rows.map(row=>row.kind).reverse()).toEqual([
   'score-marks','score-marks','score-marks','score-sequence','score-sequence','score-sequence',
   'score-marks','score-undo','score-marks','score-delete','score-undo',
  ]);
  expect(rows.every(row=>row.actor===user.name&&row.keeper===user.name&&Number.isFinite(Date.parse(row.at)))).toBe(true);
 });
});
