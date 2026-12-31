import {submitOnlineAuthentication} from '../auth-browser';
import {test as base,expect,type Page,type APIRequestContext} from '@playwright/test';
import {createFaultGateway} from './fault-gateway';
import {withMobileOwner} from './owner-fixture';
import {createSampleData} from '../../src/domain/seed';
import type {Bootstrap,ScoreOperation} from '../../src/domain/types';

const password='Synthetic-mobile-test-password-83917';
const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`;
type Gateway=Awaited<ReturnType<typeof createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({
 gateway:async({},use)=>{const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},
 baseURL:async({gateway},use)=>{await use(gateway.origin);},
});
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
 const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});
 expect(response.status(),path).toBe(200);return response.json() as Promise<T>;
}
async function openScoring(page:Page){
 const card=page.locator('.score-card h2');
 const home=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
 await expect(home.or(card)).toBeVisible({timeout:12000});
 if(await home.isVisible())await home.tap();
 await expect(card).toBeVisible();
}
async function unlock(page:Page,email:string,offline=false){
 await noPageOverflow(page);
 await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);
 if(offline)await page.getByRole('button',{name:'Sign in',exact:true}).tap();else await submitOnlineAuthentication(page,'Sign in',false,true);
 await openScoring(page);
}
async function prepare(page:Page){
 const client=page.request;
 const email=`mobile-${crypto.randomUUID()}@mobile.test`,name='Mobile Keeper';
 const invite=await withMobileOwner(origin,owner=>json<{token:string}>(owner,'/admin/invites',{email,name,roles:['admin']}));
 await json(client,'/invites/accept',{token:invite.token,email,name,password});
 const data=await json<Bootstrap>(client,'/bootstrap'),sample=createSampleData(crypto.randomUUID());
 // Two entries can belong to the same person; the chooser must distinguish bows.
 sample.people[0].bowTypes.push('Compound');
 sample.entries[1]={...sample.entries[1],archerId:sample.people[0].id,name:sample.people[0].name,archerNumber:sample.entries[0].archerNumber,bow:'Compound'};
 for(const collection of ['presets','events','lanes','groups','people','entries'] as const){
  for(const source of sample[collection]){
   const item=collection==='groups'?{...source,entryIds:[]}:source;
   await json(client,'/admin/'+collection,{item});
  }
 }
 const event=sample.events[0],entries=sample.entries,group=sample.groups[0];
 await json(client,'/admin/grants',{item:{id:crypto.randomUUID(),userId:data.user.id,keeperId:data.user.id,keeperName:name,eventId:event.id,entryIds:entries.map(entry=>entry.id),slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false}});
 await page.goto('/');await unlock(page,email);
 const toggle=page.getByRole('button',{name:'Change scoring context'});
 if(await toggle.isVisible())await toggle.tap();
 await page.getByLabel('Scoring event',{exact:true}).selectOption(event.id);
 await page.getByLabel('Scoring group',{exact:true}).selectOption(group.id);
 if(await toggle.isVisible())await toggle.tap();
 await expect(page.locator('.score-card h2')).toHaveText(entries[0].name);
 await page.locator('.connection').tap();
 await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
 await page.getByRole('button',{name:'Close device status'}).tap();
 return {email,entries,event,group,userId:data.user.id};
}
async function noPageOverflow(page:Page){
 const size=await page.evaluate(()=>({page:document.documentElement.scrollWidth,viewport:document.documentElement.clientWidth}));
 const overflowing=size.page>size.viewport+1?await page.locator('body *').evaluateAll(elements=>elements.filter(el=>{const r=el.getBoundingClientRect();return r.width&&r.right>document.documentElement.clientWidth+1}).slice(-15).map(el=>el.outerHTML.slice(0,180))):[];
 expect(size.page,JSON.stringify(overflowing)).toBeLessThanOrEqual(size.viewport+1);
}

async function encryptedScores(page:Page){
 return page.evaluate(()=>new Promise<string>((resolve,reject)=>{
  const opening=indexedDB.open('opennock-private-v1');
  opening.onerror=()=>reject(opening.error);
  opening.onsuccess=()=>{
   const db=opening.result,tx=db.transaction(['records','operations'],'readonly');
   const records=tx.objectStore('records').getAll(),operations=tx.objectStore('operations').getAll();
   tx.oncomplete=()=>{db.close();resolve(JSON.stringify({records:records.result,operations:operations.result},(_key,value)=>value instanceof ArrayBuffer?[...new Uint8Array(value)]:value));};
   tx.onabort=()=>{db.close();reject(tx.error);};
  };
 }));
}

test('selected arrow deletion and entered-order edits survive offline reload and a lost receipt',async({page,context,gateway},info)=>{
 const fixture=await prepare(page),marks=page.getByLabel('Current end marks').getByRole('button'),saved=page.getByRole('status',{name:'Current end save status'});
 for(const symbol of ['9','8','9'])await page.getByRole('button',{name:symbol,exact:true}).tap();
 await expect(marks).toHaveText(['8','9','9']);await expect(saved).toContainText('Received by server');
 const before=await json<Bootstrap>(page.request,'/bootstrap'),original=before.scores.find(score=>score.entryId===fixture.entries[0].id)!;
 expect(original.revision).toBe(3);expect(original.marks.map(mark=>mark.symbol)).toEqual(['9','8','9']);
 const [first,middle,last]=original.marks;
 gateway.setFault('*','offline');await context.setOffline(true);
 await page.getByRole('button',{name:'Edit mark 9, entered position 3',exact:true}).tap();
 await page.getByRole('button',{name:'Remove arrow',exact:true}).tap();
 await expect(marks).toHaveText(['8','9']);await expect(page.locator('.end-total')).toContainText('Partial total');await expect(saved).toContainText('Saved on this device');
 await page.getByRole('button',{name:'Undo',exact:true}).tap();await expect(marks).toHaveText(['8','9','9']);
 await page.getByRole('button',{name:'Edit mark 9, entered position 1',exact:true}).tap();
 await page.getByRole('button',{name:'Remove arrow',exact:true}).tap();await expect(marks).toHaveText(['8','9']);
 await page.getByRole('button',{name:'7',exact:true}).tap();await expect(marks).toHaveText(['7','8','9']);
 await page.getByRole('button',{name:'Edit mark 7, entered position 3',exact:true}).tap();
 const beforeDisplay=await encryptedScores(page);
 await page.getByRole('button',{name:'Edit entered order',exact:true}).tap();await expect(marks).toHaveText(['8','9','7']);
 expect(await encryptedScores(page),'Changing display order does not change any saved records or queued commands').toBe(beforeDisplay);
 const display=page.getByRole('group',{name:'Mark display order'});
 await expect(display.getByRole('button',{name:'Entered order',exact:true})).toHaveAttribute('aria-pressed','true');
 await expect(display.getByRole('button')).toHaveCount(2);
 for(const choice of await display.getByRole('button').all()){
  const bounds=await choice.evaluate(e=>({width:e.clientWidth,height:e.clientHeight,needed:e.scrollWidth,lines:e.scrollHeight}));
  expect(bounds.width,'Each order label must fit its control').toBeGreaterThanOrEqual(bounds.needed);
  expect(bounds.height).toBeGreaterThanOrEqual(bounds.lines);
  expect(bounds.height).toBeGreaterThanOrEqual(42); // 44px tap target including border
 }
 await expect(page.getByRole('button',{name:'Move arrow later',exact:true})).toBeDisabled();
 await page.getByRole('button',{name:'Move arrow earlier',exact:true}).tap();await expect(marks).toHaveText(['8','7','9']);
 await expect(page.locator('.end-total')).toContainText('24');await expect(saved).toContainText('Saved on this device');
 const actions=page.getByRole('group',{name:'Selected arrow actions'});
 for(const button of await actions.getByRole('button').all()){
  const box=await button.boundingBox();expect(box!.height).toBeGreaterThanOrEqual(44);expect(box!.width).toBeGreaterThanOrEqual(44);
 }
 await noPageOverflow(page);await actions.scrollIntoViewIfNeeded();await page.screenshot({path:info.outputPath('arrow-sequence-actions.png'),fullPage:true});
 const queued=await encryptedScores(page);expect(JSON.parse(queued).operations).toHaveLength(5);
 await page.reload();await unlock(page,fixture.email,true);
 await page.getByRole('group',{name:'Mark display order'}).getByRole('button',{name:'Entered order'}).tap();await expect(marks).toHaveText(['8','7','9']);
 expect(await encryptedScores(page)).toBe(queued);await expect(saved).toContainText('Saved on this device');
 gateway.setFault('/api/operations','drop-after-commit-then-hold');gateway.setFault('*',null);await context.setOffline(false);
 await expect.poll(()=>gateway.requests('/api/operations').filter(record=>record.dropped&&record.upstreamStatus===200).length).toBe(1);
 const dropped=gateway.requests('/api/operations').find(record=>record.dropped&&record.upstreamStatus===200)!;
 const sent=JSON.parse(dropped.body).operations;
 expect(sent.map((op:{kind:string})=>op.kind)).toEqual(['delete','undo','delete','marks','sequence']);
 expect(sent[0].marks).toEqual([first,middle]);expect(sent[1].marks).toEqual(original.marks);expect(sent[2].marks).toEqual([middle,last]);
 const committed=await json<Bootstrap>(page.request,'/bootstrap'),edited=committed.scores.find(score=>score.entryId===fixture.entries[0].id)!;
 expect(edited.revision).toBe(8);expect(edited.marks[0]).toEqual(middle);expect(edited.marks[2]).toEqual(last);
 expect(edited.marks[1].symbol).toBe('7');expect(original.marks.map(mark=>mark.id)).not.toContain(edited.marks[1].id);
 expect(edited).toMatchObject({keeperId:original.keeperId,slot:original.slot,source:original.source,laneVisitId:original.laneVisitId,orderKnown:false,outOfOrder:false});
 expect(committed.scores.filter(score=>score.eventId===fixture.event.id)).toHaveLength(1);
 // A lost acknowledgement must leave the exact encrypted commands available.
 expect(await encryptedScores(page)).toBe(queued);await expect(saved).toContainText('Saved on this device');
 gateway.setFault('/api/operations',null);
 await expect(saved).toContainText('Received by server');expect(JSON.parse(await encryptedScores(page)).operations).toHaveLength(0);
 const retries=gateway.requests('/api/operations').filter(record=>record!==dropped&&record.upstreamStatus===200&&record.bodyBytes.equals(dropped.bodyBytes));
 expect(retries.length).toBeGreaterThanOrEqual(1);
 const after=await json<Bootstrap>(page.request,'/bootstrap');expect(after.scores.find(score=>score.entryId===fixture.entries[0].id)).toEqual(edited);
 await noPageOverflow(page);
});

test('storage protection and cached app repair preserve unreceived encrypted scores',async({page,context,gateway},info)=>{
 // Deterministic browser-policy denial/grant; this does not simulate OS eviction.
 await context.addInitScript(()=>Object.defineProperty(navigator,'storage',{configurable:true,value:{persisted:async()=>false,persist:async()=>false,estimate:async()=>({usage:1024*1024,quota:100*1024*1024})}}));
 const fixture=await prepare(page);gateway.setFault('/api/operations','hold');
 await page.getByRole('button',{name:'7',exact:true}).tap();
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 const before=await encryptedScores(page);
 expect(JSON.parse(before).operations).toHaveLength(1);expect(JSON.parse(before).records).toHaveLength(1);
 await page.locator('.connection').tap();
 const protection=page.getByRole('status',{name:'Device storage protection'});
 await expect(protection).toContainText('protection is off');
 await page.getByRole('button',{name:'Protect device storage',exact:true}).tap();await expect(protection).toContainText('protection is off');
 await page.evaluate(()=>{navigator.storage.persist=async()=>true;navigator.storage.persisted=async()=>true;});
 await page.getByRole('button',{name:'Protect device storage',exact:true}).tap();await expect(protection).toContainText('protection is on');
 expect(await encryptedScores(page)).toBe(before);
 const damaged=await page.evaluate(async()=>{
  const names=(await caches.keys()).filter(name=>name.startsWith('opennock-shell-'));
  if(names.length!==1)throw Error('Expected one active synthetic shell');
  const cache=await caches.open(names[0]),keys=await cache.keys();
  const url=keys.find(key=>new URL(key.url).pathname.startsWith('/assets/index-')&&new URL(key.url).pathname.endsWith('.js'))!.url;
  if(!await cache.delete(url))throw Error('Expected cached application JavaScript');
  document.dispatchEvent(new Event('visibilitychange'));
  return {cache:names[0],path:new URL(url).pathname};
 });
 const prepared=page.getByRole('status',{name:'Offline preparation'});
 await expect(prepared).not.toContainText('Offline app prepared');
 gateway.setFault(damaged.path,'login-html');
 await page.getByRole('button',{name:'Repair cached app assets',exact:true}).tap();
 await expect(page.getByRole('button',{name:'Repair cached app assets',exact:true})).toBeEnabled();
 expect(gateway.requests(damaged.path).filter(record=>record.fault==='login-html'&&record.injectedResponseStatus===200&&record.completion==='responded')).toHaveLength(1);
 await expect(prepared).not.toContainText('Offline app prepared');
 expect(await page.evaluate(async value=>!!await(await caches.open(value.cache)).match(value.path),damaged)).toBe(false);
 expect(await encryptedScores(page)).toBe(before);
 gateway.setFault(damaged.path,null);
 await page.getByRole('button',{name:'Repair cached app assets',exact:true}).tap();await expect(prepared).toContainText('Offline app prepared');
 expect(await page.evaluate(async value=>!!await(await caches.open(value.cache)).match(value.path),damaged)).toBe(true);
 expect(await encryptedScores(page)).toBe(before);
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('storage-and-repair.png'),fullPage:true});
 gateway.setFault('*','offline');await context.setOffline(true);await page.reload();await unlock(page,fixture.email,true);
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7']);
 expect(await encryptedScores(page)).toBe(before);
 const offline=await json<Bootstrap>(page.request,'/bootstrap');expect(offline.scores.filter(score=>score.entryId===fixture.entries[0].id)).toHaveLength(0);
 gateway.setFault('/api/operations',null);gateway.setFault('*',null);await context.setOffline(false);
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');
 const boot=await json<Bootstrap>(page.request,'/bootstrap'),score=boot.scores.find(score=>score.entryId===fixture.entries[0].id)!;
 expect(score.marks.map(mark=>mark.symbol)).toEqual(['7']);expect(score.revision).toBe(1);
});

test('failed local capture retains rapid taps and blocks navigation until recovery',async({page,gateway},info)=>{
 const fixture=await prepare(page);gateway.setFault('/api/operations','hold');
 const before=await encryptedScores(page);expect(JSON.parse(before).operations).toHaveLength(0);expect(JSON.parse(before).records).toHaveLength(0);
 await page.evaluate(()=>{
  const original=IDBObjectStore.prototype.put;let fail=true;
  IDBObjectStore.prototype.put=function(value:unknown,key?:IDBValidKey){
   if(fail&&this.name==='operations'){fail=false;throw new DOMException('Synthetic storage quota failure','QuotaExceededError');}
   return key===undefined?original.call(this,value):original.call(this,value,key);
  };
  for(const symbol of ['9','8','10'])Array.from(document.querySelectorAll<HTMLButtonElement>('.score-key')).find(button=>button.textContent===symbol)!.click();
 });
 const recovery=page.getByRole('region',{name:'Unsaved score changes'});
 await expect(recovery).toBeVisible();
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Not saved');
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveCount(0);
 expect(gateway.requests('/api/operations')).toHaveLength(0);
 expect(await encryptedScores(page)).toBe(before);
 const failed=await json<Bootstrap>(page.request,'/bootstrap');expect(failed.scores.filter(score=>score.entryId===fixture.entries[0].id)).toHaveLength(0);
 await expect(page.getByRole('button',{name:'Next Archer',exact:true})).toBeDisabled();await expect(page.locator('.score-card h2')).toHaveText(fixture.entries[0].name);
 const menu=page.getByRole('button',{name:'Toggle navigation'});if(await menu.isVisible())await menu.tap();
 await page.getByRole('button',{name:'Results',exact:true}).tap();
 await expect(page.locator('.score-card h2')).toHaveText(fixture.entries[0].name);await expect(recovery).toBeVisible();
 await page.locator('.topbar .brand').tap();await expect(recovery).toBeVisible();
 await expect(page.locator('.score-card h2')).toHaveText(fixture.entries[0].name);
 expect(await encryptedScores(page)).toBe(before);
 await page.getByRole('button',{name:'Lock and sign out',exact:true}).tap();await expect(recovery).toBeVisible();
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('unsaved-score-recovery.png'),fullPage:true});
 await page.getByRole('button',{name:'Retry saving score changes',exact:true}).tap();
 await expect(recovery).toHaveCount(0);await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['8','9','10']);
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 gateway.setFault('/api/operations',null);await page.locator('.connection').tap();await page.getByRole('button',{name:'Retry sync',exact:true}).tap();
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');
 const boot=await json<Bootstrap>(page.request,'/bootstrap'),score=boot.scores.find(score=>score.entryId===fixture.entries[0].id)!;
 expect(score.marks.map(mark=>mark.symbol)).toEqual(['9','8','10']);expect(score.revision).toBe(3);
 await page.getByRole('button',{name:'Close device status'}).tap();await page.getByRole('button',{name:'Next Archer',exact:true}).tap();
 await expect(page.locator('.score-card h2')).toHaveText(fixture.entries[1].name);
 // Same person has two entries: selection must actually move to the other bow.
 await expect(page.locator('.score-setup-context')).toContainText('Compound');
});

test('server cooldown survives mobile wake and retry while preserving the exact saved command',async({page,gateway},info)=>{
 const fixture=await prepare(page);gateway.setFault('/api/operations','busy');
 await page.getByRole('button',{name:'8',exact:true}).tap();
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 await expect.poll(()=>gateway.requests('/api/operations').filter(record=>record.injectedResponseStatus===503).length).toBe(1);
 const rejected=gateway.requests('/api/operations')[0],before=await encryptedScores(page);
 expect(rejected.upstreamStatus).toBeUndefined();expect(JSON.parse(before).operations).toHaveLength(1);
 gateway.setFault('/api/operations',null);
 await page.locator('.connection').tap();await expect(page.locator('.device-health')).toContainText('Synthetic server busy');
 for(let attempt=0;attempt<3;attempt++){
  await page.getByRole('button',{name:'Retry sync',exact:true}).tap();
  await page.evaluate(()=>{for(const name of ['focus','online','pageshow'])window.dispatchEvent(new Event(name));document.dispatchEvent(new Event('visibilitychange'));});
 }
 await expect.poll(()=>Date.now()-rejected.injectedResponseAtMs!).toBeGreaterThanOrEqual(2000);
 expect(gateway.requests('/api/operations')).toHaveLength(1);expect(await encryptedScores(page)).toBe(before);
 const unsent=await json<Bootstrap>(page.request,'/bootstrap');expect(unsent.scores.filter(score=>score.entryId===fixture.entries[0].id)).toHaveLength(0);
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('server-cooldown.png'),fullPage:true});
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');
 const received=gateway.requests('/api/operations').find(record=>record.upstreamStatus===200)!;
 expect(received.startedAtMs-rejected.injectedResponseAtMs!).toBeGreaterThanOrEqual(8000);
 expect(received.bodyBytes.equals(rejected.bodyBytes)).toBe(true);
 const synced=await json<Bootstrap>(page.request,'/bootstrap'),score=synced.scores.find(score=>score.entryId===fixture.entries[0].id)!;
 expect(score.marks.map(mark=>mark.symbol)).toEqual(['8']);expect(score.revision).toBe(1);
});

test('real score admission preserves phone work through a whole-window cooldown and exact retry',async({page,gateway},info)=>{
 test.setTimeout(180000);
 const fixture=await prepare(page);
 // Use the real selected D1 admission path. Invalid items consume work without
 // creating scores or durable operation receipts; no transport fault is injected.
 let saturated=false;
 for(let windowAttempt=0;windowAttempt<2&&!saturated;windowAttempt++){
  for(let batch=0;batch<14;batch++){
   const response=await page.request.post(origin+'/api/operations',{headers:{Origin:origin},data:{operations:Array(100).fill(null)}});
   expect([200,429]).toContain(response.status());
   if(response.status()===200){expect((await response.json()).receipts).toHaveLength(100);continue;}
   const remaining=Number(response.headers()['retry-after']);expect(remaining).toBeGreaterThan(0);
   expect((await response.json()).receipts).toBeUndefined();
   if(remaining>=15){saturated=true;break;}
   // Leave enough time to exercise wake/retry before the actual server window
   // rolls over. This is test scheduling, not a modified production clock.
   const nextWindow=Date.now()+remaining*1000;
   await expect.poll(()=>Date.now(),{timeout:20000}).toBeGreaterThan(nextWindow);
   break;
  }
 }
 expect(saturated,'Fixture must reach the real operation quota').toBe(true);
 const deniedResponse=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/operations'&&response.status()===429);
 await page.getByRole('button',{name:'8',exact:true}).tap();
 const denied=await deniedResponse,receivedDenialAt=Date.now(),retrySeconds=Number(denied.headers()['retry-after']);
 expect(retrySeconds).toBeGreaterThan(0);expect(denied.headers()['x-opennock-backpressure']).toBe('score-operations');
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 await expect.poll(()=>gateway.requests('/api/operations').filter(record=>record.upstreamStatus===429).length).toBe(1);
 const rejected=gateway.requests('/api/operations')[0],before=await encryptedScores(page);
 expect(rejected.injectedResponseStatus).toBeUndefined();expect(JSON.parse(rejected.upstreamBody!).receipts).toBeUndefined();
 expect(JSON.parse(before).operations).toHaveLength(1);
 await page.locator('.connection').tap();
 for(let attempt=0;attempt<3;attempt++){
  await page.getByRole('button',{name:'Retry sync',exact:true}).tap();
  await page.evaluate(()=>{for(const name of ['focus','online','pageshow'])window.dispatchEvent(new Event(name));document.dispatchEvent(new Event('visibilitychange'));});
 }
 expect(gateway.requests('/api/operations')).toHaveLength(1);expect(await encryptedScores(page)).toBe(before);
 const unsent=await json<Bootstrap>(page.request,'/bootstrap');expect(unsent.scores.filter(score=>score.entryId===fixture.entries[0].id)).toHaveLength(0);
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('real-score-cooldown.png'),fullPage:true});
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server',{timeout:75000});
 const received=gateway.requests('/api/operations').find(record=>record.upstreamStatus===200)!;
 expect(received.startedAtMs-receivedDenialAt).toBeGreaterThanOrEqual(retrySeconds*1000-250);
 expect(received.bodyBytes.equals(rejected.bodyBytes)).toBe(true);
 const synced=await json<Bootstrap>(page.request,'/bootstrap'),score=synced.scores.find(score=>score.entryId===fixture.entries[0].id)!;
 expect(score.marks.map(mark=>mark.symbol)).toEqual(['8']);expect(score.revision).toBe(1);
});

test('one sign-in action opens prepared scoring during server cooldown without retrying authentication',async({page,gateway},info)=>{
 const fixture=await prepare(page);gateway.setFault('/api/operations','hold');
 await page.getByRole('button',{name:'6',exact:true}).tap();
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 const before=await encryptedScores(page);
 const menu=page.getByRole('button',{name:'Toggle navigation'});if(await menu.isVisible())await menu.tap();
 await page.getByRole('button',{name:'Lock and sign out',exact:true}).tap();
 await expect(page.getByRole('heading',{name:'Welcome back',exact:true})).toBeVisible();
 gateway.setFault('/api/login','busy');
 const prior=gateway.requests('/api/login').length;
 await page.getByLabel('Email',{exact:true}).fill(fixture.email);await page.getByLabel('Password',{exact:true}).fill(password);
 const login=page.getByRole('button',{name:'Sign in',exact:true});
 await expect(page.locator('.login-form form button')).toHaveCount(1);await login.tap();
 await openScoring(page);
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['6']);
 for(let attempt=0;attempt<3;attempt++)await page.evaluate(()=>{
  window.dispatchEvent(new Event('online'));window.dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));
 });
 expect(gateway.requests('/api/login').length-prior).toBe(1);expect(await encryptedScores(page)).toBe(before);
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('prepared-scoring-during-cooldown.png'),fullPage:true});
});

test('phone scoring keeps touch targets, group reachability and context at narrow widths',async({page},info)=>{
 const fixture=await prepare(page);await noPageOverflow(page);
 await page.screenshot({path:info.outputPath('initial-scoring.png'),fullPage:true});
 const targets=page.locator('.score-key,.end-navigation button,.end-navigation select,.next-archer,.connection,.mobile-menu,.scoring-context-toggle,.scoring-archer-picker select,.score-actions .btn,.score-actions .check-label');
 for(const target of await targets.all()){
  if(!await target.isVisible())continue;
  const box=await target.boundingBox();expect(box).not.toBeNull();expect(box!.width,await target.evaluate(el=>el.outerHTML.slice(0,300))).toBeGreaterThanOrEqual(44);expect(box!.height,await target.evaluate(el=>el.outerHTML.slice(0,300))).toBeGreaterThanOrEqual(44);
 }
 for(const input of await page.locator('input:not([type=checkbox]),select,textarea').all())if(await input.isVisible())expect(await input.evaluate(el=>parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
 // All eight group members are reachable without shrinking the scoring controls.
 const picker=page.getByLabel('Choose archer',{exact:true});
 if(await picker.isVisible()){
  const options=await picker.locator('option').allTextContents();
  expect(options[0]).toContain('Recurve');expect(options[1]).toContain('Compound');expect(options[0]).not.toBe(options[1]);
  await picker.selectOption(fixture.entries[7].id);
 }
 else await page.locator('.archer-option').filter({hasText:'Sample Archer 8'}).tap();
 await expect(page.locator('.score-card h2')).toHaveText('Sample Archer 8');
 await page.getByRole('button',{name:'Next Archer',exact:true}).tap();await expect(page.locator('.score-card h2')).toHaveText('Sample Archer 1');
 for(const mark of ['9','8','10'])await page.getByRole('button',{name:mark,exact:true}).tap();
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['8','9','10']);
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
 await page.getByLabel('Current end',{exact:true}).selectOption('2');
 await expect(page.getByRole('region',{name:'Previous ends'})).toContainText('8 · 9 · 10');
 await expect(page.getByRole('region',{name:'Previous ends'})).toContainText('27');
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('previous-end.png'),fullPage:true});
 // Compact viewport also approximates available space with browser chrome/keyboard;
 // this is layout evidence, not native keyboard behavior.
 await page.setViewportSize({width:320,height:480});await noPageOverflow(page);
 await page.getByRole('button',{name:'7',exact:true}).tap();
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7']);
 await page.screenshot({path:info.outputPath('short-screen.png'),fullPage:true});
 // Large text wraps the header; expanded navigation must start below it.
 await page.addStyleTag({content:':root{font-size:28px!important}'});
 await page.getByRole('button',{name:'Toggle navigation'}).tap();await noPageOverflow(page);
 for(const key of await page.locator('.score-key').all()){
  const size=await key.evaluate(el=>({width:el.clientWidth,scrollWidth:el.scrollWidth,height:el.clientHeight,scrollHeight:el.scrollHeight}));
  expect(size.scrollWidth,await key.innerText()).toBeLessThanOrEqual(size.width+1);expect(size.scrollHeight,await key.innerText()).toBeLessThanOrEqual(size.height+1);
 }
 const previous=page.locator('.previous-end-marks').first();
 const previousSize=await previous.evaluate(el=>({height:el.getBoundingClientRect().height,lineHeight:parseFloat(getComputedStyle(el).lineHeight)}));
 expect(previousSize.height).toBeLessThanOrEqual(previousSize.lineHeight*2+1);
 const header=await page.locator('.topbar').boundingBox(),menu=await page.locator('.sidebar.open').boundingBox();
 expect(menu!.y).toBeGreaterThanOrEqual(header!.y+header!.height-1);
 await page.screenshot({path:info.outputPath('large-text-menu.png'),fullPage:true});
 await page.getByRole('button',{name:'Check-in',exact:true}).tap();await noPageOverflow(page);
 await page.getByRole('button',{name:'Toggle navigation'}).tap();
 await page.getByRole('button',{name:'Paper & photos',exact:true}).tap();await noPageOverflow(page);
 await expect(page.getByLabel('Original file')).toBeVisible();
 await page.getByRole('button',{name:'Toggle navigation'}).tap();
 await page.getByRole('button',{name:'Account security',exact:true}).tap();
 await expect(page.getByRole('heading',{name:'Account security',exact:true})).toBeVisible();await noPageOverflow(page);
});

test('mobile delivery survives a lost post-commit response, suspended request and misleading network hint',async({page,gateway},info)=>{
 const fixture=await prepare(page),client=page.request;
 gateway.setFault('/api/operations','drop-after-commit-then-hold');
 await page.getByRole('button',{name:'9',exact:true}).tap();
 await expect.poll(()=>gateway.requests('/api/operations').filter(r=>r.dropped).length).toBe(1);
 const first=gateway.requests('/api/operations')[0];
 expect(first.upstreamStatus).toBe(200);expect(JSON.parse(first.upstreamBody!).receipts[0].status).toBe('received');
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toHaveCount(0);
 // Hold even a browser's transparent socket retry until the unreceived state is inspected.
 gateway.setFault('/api/operations',null);
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
 const delivered=gateway.requests('/api/operations');expect(delivered.length).toBeGreaterThanOrEqual(2);
 for(const request of delivered)expect(request.body).toBe(first.body);
 expect(delivered.some(request=>request.upstreamStatus===200&&JSON.parse(request.upstreamBody!).receipts[0].status==='duplicate')).toBe(true);
 const beforeHeld=delivered.length;
 gateway.setFault('/api/operations','hold');
 await page.getByRole('button',{name:'8',exact:true}).tap();await expect.poll(()=>gateway.requests('/api/operations').length).toBe(beforeHeld+1);
 // Deterministic lifecycle fault. Page departure locks private data even when
 // the browser later restores its cached page. Actual OS suspension still needs physical tests.
 await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new PageTransitionEvent('pagehide'));});
 await expect(page.getByLabel('Current end marks')).toHaveCount(0);
 await page.waitForTimeout(1500);expect(gateway.requests('/api/operations')).toHaveLength(beforeHeld+1);
 gateway.setFault('/api/operations',null);
 await page.evaluate(()=>{Object.defineProperty(document,'visibilityState',{configurable:true,value:'visible'});document.dispatchEvent(new Event('visibilitychange'));window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}));});
 await expect(page.getByLabel('Current end marks')).toHaveCount(0);
 await unlock(page,fixture.email,true);
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
 const resumed=gateway.requests('/api/operations');expect(resumed).toHaveLength(beforeHeld+2);expect(resumed[beforeHeld+1].body).toBe(resumed[beforeHeld].body);
 // Explicit Retry is permitted even if navigator.onLine is an incorrect hint.
 await page.evaluate(()=>{Object.defineProperty(navigator,'onLine',{configurable:true,value:false});window.dispatchEvent(new Event('offline'));});
 await page.getByRole('button',{name:'10',exact:true}).tap();await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
 await page.locator('.connection').tap();await page.getByRole('button',{name:'Retry sync',exact:true}).tap();
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
 const boot=await json<Bootstrap>(client,'/bootstrap'),score=boot.scores.find(score=>score.entryId===fixture.entries[0].id&&score.keeperId===fixture.userId)!;
 expect(score.marks.map(mark=>mark.symbol)).toEqual(['9','8','10']);expect(score.revision).toBe(3);
 const bundle=await json<{operations:{body:string}[]}>(client,'/export');
 const commands=bundle.operations.map(row=>JSON.parse(row.body) as ScoreOperation).filter(op=>op.keeperId===fixture.userId);
 expect(commands).toHaveLength(3);expect(new Set(commands.map(op=>op.id)).size).toBe(3);
 await page.screenshot({path:info.outputPath('recovered-delivery.png'),fullPage:true});
});

test('one sign-in action preserves scoring through connection loss, offline reopening and stalled sign-in',async({page,context,gateway},info)=>{
 const fixture=await prepare(page);
 // Connectivity disappears during an already-open scoring session: no sign-in
 // screen, context reset or server receipt is introduced.
 gateway.setFault('*','offline');await context.setOffline(true);
 await expect(page.locator('.score-card h2')).toHaveText(fixture.entries[0].name);
 await expect(page.getByRole('heading',{name:'Welcome back'})).toHaveCount(0);
 await page.getByRole('button',{name:'7',exact:true}).tap();await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 const saved=await encryptedScores(page);
 await page.reload();
 await expect(page.getByRole('button',{name:'Sign in',exact:true})).toHaveCount(1);
 await expect(page.locator('.login-form button')).toHaveCount(1);
 await unlock(page,fixture.email,true);
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7']);
 expect(await encryptedScores(page)).toBe(saved);
 const offline=await json<Bootstrap>(page.request,'/bootstrap');expect(offline.scores.filter(score=>score.entryId===fixture.entries[0].id)).toHaveLength(0);
 gateway.setFault('*',null);await context.setOffline(false);await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');
 // A failed discovery cannot guess this is a local password endpoint. The same
 // action can open existing records without posting a password anywhere.
 const beforeSession=gateway.requests('/api/session').length;gateway.setFault('/api/session','hold');await page.reload();
 await expect(page.getByRole('button',{name:'Sign in',exact:true})).toBeVisible({timeout:8000});
 expect(gateway.requests('/api/session').length).toBe(beforeSession+1);
 const beforeLogin=gateway.requests('/api/login').length;
 await unlock(page,fixture.email,true);expect(gateway.requests('/api/login').length).toBe(beforeLogin);
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7']);
 gateway.setFault('/api/session',null);await page.reload();
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7']);
 // Explicitly sign out before exercising a stalled password request.
 await page.getByRole('button',{name:'Lock and sign out'}).tap();
 await page.getByLabel('Email',{exact:true}).fill(fixture.email);await page.getByLabel('Password',{exact:true}).fill(password);
 gateway.setFault('/api/login','hold');
 await expect(page.locator('.login-form form button')).toHaveCount(1);
 await page.getByRole('button',{name:'Sign in',exact:true}).tap();
 await expect.poll(()=>gateway.requests('/api/login').length).toBe(beforeLogin+1);
 await openScoring(page);
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7'],{timeout:10000});
 gateway.setFault('/api/login',null);
 // Sign-in can succeed just before the bootstrap connection fails. Saved
 // scoring is still opened by that one action.
 await page.getByRole('button',{name:'Lock and sign out'}).tap();await page.getByLabel('Email',{exact:true}).fill(fixture.email);await page.getByLabel('Password',{exact:true}).fill(password);
 gateway.setFault('/api/bootstrap','hold');await page.getByRole('button',{name:'Sign in',exact:true}).tap();
 await openScoring(page);
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7'],{timeout:10000});
 gateway.setFault('/api/bootstrap',null);await page.screenshot({path:info.outputPath('unified-sign-in-recovered.png'),fullPage:true});
});


test('one sign-in action rejects wrong credentials and changed identity without altering saved scoring',async({page,gateway})=>{
 const fixture=await prepare(page);gateway.setFault('/api/operations','hold');
 await page.getByRole('button',{name:'6',exact:true}).tap();
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 const before=await encryptedScores(page);
 await page.getByRole('button',{name:'Lock and sign out',exact:true}).tap();
 await page.getByLabel('Email',{exact:true}).fill(fixture.email);
 await page.getByLabel('Password',{exact:true}).fill('Wrong-synthetic-password');
 const rejection=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/login'&&response.request().method()==='POST');
 await page.getByRole('button',{name:'Sign in',exact:true}).tap();
 expect((await rejection).status()).toBe(401);
 await expect(page.getByRole('alert')).toBeVisible();await expect(page.locator('.topbar')).toHaveCount(0);
 expect(await encryptedScores(page)).toBe(before);
 gateway.setJsonPage('/api/bootstrap',body=>({...body,user:{...(body.user as Record<string,unknown>),id:'different-synthetic-identity'}}));
 await page.getByLabel('Password',{exact:true}).fill(password);
 await page.getByRole('button',{name:'Sign in',exact:true}).tap();
 await expect(page.getByRole('alert')).toContainText('Account identity changed');
 await expect(page.locator('.topbar')).toHaveCount(0);expect(await encryptedScores(page)).toBe(before);
 gateway.setJsonPage('/api/bootstrap',null);
});

test('group and archer order options keep offline scores tied to their original settings',async({page,context,gateway},info)=>{
 const fixture=await prepare(page),saved=page.getByRole('status',{name:'Current end save status'}),first=fixture.entries[0];
 await expect(page.getByLabel('Entering in shooting order',{exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:'9',exact:true}).tap();await expect(saved).toContainText('Received by server');
 const label=`Scores entered in shooting order for ${first.name} #${first.archerNumber} · ${first.bow}`;
 gateway.setFault('*','offline');await context.setOffline(true);
 await page.getByRole('button',{name:'Group options',exact:true}).tap();
 const groupOptions=page.getByRole('region',{name:'Group options',exact:true});
 // The two bow entries share a future preference but retain separate current records.
 const control=groupOptions.getByRole('checkbox',{name:label,exact:true});
 await control.tap();await expect(control).toBeChecked();await expect(control).toBeEnabled();await expect(groupOptions.getByRole('checkbox',{name:`Scores entered in shooting order for ${first.name} #${first.archerNumber} · Compound`,exact:true})).not.toBeChecked();
 await expect(groupOptions.getByText('From end 2',{exact:true})).toBeVisible();await noPageOverflow(page);
 await page.screenshot({path:info.outputPath('group-order-options.png'),fullPage:true});
 await groupOptions.getByRole('button',{name:'Done',exact:true}).tap();
 await page.getByLabel('Current end',{exact:true}).selectOption('2');await page.getByRole('button',{name:'10',exact:true}).tap();await expect(saved).toContainText('Saved on this device');
 await page.getByRole('button',{name:'Archer options',exact:true}).tap();
 const archerOptions=page.getByRole('region',{name:'Archer options',exact:true});
 await expect(archerOptions.getByRole('checkbox',{name:label,exact:true})).toBeChecked();
 await expect(archerOptions.getByText('From end 3',{exact:true})).toBeVisible();
 await archerOptions.getByRole('checkbox',{name:label,exact:true}).tap();await expect(archerOptions.getByRole('checkbox',{name:label,exact:true})).not.toBeChecked();await expect(archerOptions.getByRole('button',{name:'Done',exact:true})).toBeEnabled();await archerOptions.getByRole('button',{name:'Done',exact:true}).tap();
 await page.getByLabel('Current end',{exact:true}).selectOption('3');await page.getByRole('button',{name:'8',exact:true}).tap();await expect(saved).toContainText('Saved on this device');
 await page.reload();await unlock(page,fixture.email,true);await expect(page.getByLabel('Current end',{exact:true})).toHaveValue('3');
 await page.getByRole('button',{name:'Archer options',exact:true}).tap();await expect(archerOptions.getByRole('checkbox',{name:label,exact:true})).not.toBeChecked();await archerOptions.getByRole('button',{name:'Done',exact:true}).tap();
 gateway.setFault('/api/scoring/order-settings','drop-after-commit-then-hold','POST');gateway.setFault('*',null);await context.setOffline(false);
 await expect.poll(()=>gateway.requests('/api/scoring/order-settings').filter(item=>item.dropped&&item.upstreamStatus===200).length).toBe(1);
 const dropped=gateway.requests('/api/scoring/order-settings').find(item=>item.dropped&&item.upstreamStatus===200)!;
 const firstCommand=JSON.parse(dropped.body);expect(firstCommand.round.firstEnd).toBe(2);
 const during=await json<Bootstrap>(page.request,'/bootstrap');expect(during.scores.filter(score=>score.eventId===fixture.event.id).map(score=>score.end)).toEqual([1]);
 gateway.setFault('/api/scoring/order-settings',null,'POST');await page.locator('.connection').tap();await page.getByRole('button',{name:'Retry sync',exact:true}).tap();await page.getByRole('button',{name:'Close device status'}).tap();
 await expect(saved).toContainText('Received by server',{timeout:30000});
 const after=await json<Bootstrap>(page.request,'/bootstrap'),scores=after.scores.filter(score=>score.entryId===first.id).sort((a,b)=>a.end-b.end);
 expect(scores.map(score=>[score.end,score.orderKnown])).toEqual([[1,false],[2,true],[3,false]]);
 expect(scores[1].orderDeclaration?.declarationId).toBe(firstCommand.commandId);
 const record=after.orderRecords!.find(record=>record.id===scores[1].orderDeclaration!.recordId)!;
 expect(record.history).toHaveLength(3);expect(scores[0].orderDeclaration?.declarationId).toBe(record.history[0].id);expect(scores[2].orderDeclaration?.declarationId).toBe(record.history[2].id);
 expect(after.orderPreferences!.find(preference=>preference.archerId===first.archerId)).toMatchObject({enabled:false,revision:2});
 expect(gateway.requests('/api/scoring/order-settings').filter(item=>item!==dropped&&item.upstreamStatus===200&&item.bodyBytes.equals(dropped.bodyBytes)).length).toBeGreaterThan(0);
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('scoring-order-phone.png'),fullPage:true});
});

test('all eight entries, ungrouped work and explicit unfinished ends survive offline switching',async({page,context,gateway},info)=>{
 const {entries,group,event}=await prepare(page);
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const marks=page.getByLabel('Current end marks').getByRole('button');
 const saved=page.getByRole('status',{name:'Current end save status'});
 const current=page.getByLabel('Current end',{exact:true});
 const heading=page.locator('.score-card h2');
 const chooser=page.getByRole('button',{name:/^Find an archer,/});
 const change=page.getByRole('button',{name:/^Change group,/});
 const dialog=page.getByRole('dialog');
 async function switchTo(groupName:string){
   await change.tap();
   await dialog.getByRole('button').filter({hasText:groupName}).tap();
   await expect(change).toHaveAccessibleName('Change group, '+groupName);
 }
 gateway.setFault('*','offline');await context.setOffline(true);
 await button('9').tap();await expect(saved).toContainText('Saved on this device');
 await chooser.tap();await dialog.getByLabel('Find an archer').fill('Archer 8');
 await noPageOverflow(page);await dialog.getByRole('button').filter({hasText:entries[7].name}).tap();
 await expect(heading).toHaveText(entries[7].name);
 await button('M').tap();await expect(saved).toContainText('Saved on this device');
 await button('Next end').tap();await expect(dialog).toContainText('0/8 complete');
 await expect(dialog).toHaveAccessibleName('Finish end 1');
 await expect(dialog.getByRole('button').filter({hasText:/of 3 arrows/})).toHaveCount(8);
 await dialog.getByRole('button',{name:'Continue to end 2',exact:true}).tap();
 await expect(current).toHaveValue('2');await expect(marks).toHaveCount(0);
 for(let i=0;i<8;i++){
  await expect(heading).toHaveText(entries[i].name);
  await expect(chooser).toHaveAccessibleName('Find an archer, '+(i+1)+' of 8');
  for(const mark of ['X',String(i+1),'M'])await button(mark).tap();
  await expect(marks).toHaveText(['M',String(i+1),'X']);
  await expect(saved).toContainText('Saved on this device');
  if(i!==7)await button('Next Archer').tap();
 }
 await expect(page.getByLabel('Group progress')).toContainText('8/8 complete · 0 received');
 await noPageOverflow(page);
 await page.screenshot({path:info.outputPath('eight-archers.png'),scale:'css',fullPage:true});
 await switchTo('Ungrouped');await expect(heading).toHaveText(entries[8].name);
 await expect(page.locator('.archer-option')).toHaveCount(1);
 await current.selectOption('3');await button('7').tap();
 await expect(saved).toContainText('Saved on this device');
 await switchTo(group.name);await expect(current).toHaveValue('2');
 await expect(heading).toHaveText(entries[7].name);await expect(marks).toHaveText(['M','8','X']);
 await button('View full scorecard').tap();
 await expect(dialog).toContainText('— checked · 0 of 10 ends');
 await dialog.getByRole('button',{name:/^Open end 1,/}).tap();
 await expect(current).toHaveValue('1');await expect(marks).toHaveText(['M']);
 await expect(page.locator('.end-total strong')).toHaveText('0');
 await button('Next Archer').tap();await expect(marks).toHaveText(['9']);
 await switchTo('Ungrouped');await expect(current).toHaveValue('3');await expect(marks).toHaveText(['7']);
 const records=async()=>(await json<Bootstrap>(page.request,'/bootstrap')).scores.filter(s=>s.eventId===event.id);
 expect(await records()).toHaveLength(0);
 gateway.setFault('*',null);await context.setOffline(false);
 // Reading a snapshot mid-batch correctly returns 409. Wait for all receipts
 // on this device, then verify the complete committed server state independently.
 await expect(saved).toContainText('Received by server',{timeout:30000});
 await page.locator('.connection').tap();
 await expect(page.getByRole('status',{name:'Delivery status'})).toContainText('All changes synced',{timeout:30000});
 await button('Close device status').tap();
 const all=await records();
 expect(all.filter(s=>s.end===1).map(s=>s.marks[0].symbol).sort()).toEqual(['9','M']);
 for(let i=0;i<8;i++)expect(all.find(s=>s.entryId===entries[i].id&&s.end===2)?.marks.map(m=>m.symbol)).toEqual(['X',String(i+1),'M']);
 expect(all.find(s=>s.end===3)?.entryId).toBe(entries[8].id);
});

test('brief outages stay quiet and a prolonged outage clears only on automatic sync',async({page,context,gateway},info)=>{
 await page.clock.install();
 const fixture=await prepare(page);
 const device=page.locator('.connection'),saved=page.getByRole('status',{name:'Current end save status'});
 await expect(device).toHaveAccessibleName('Device and sync');
 await expect(device).toHaveText('');
 gateway.setFault('*','offline');await context.setOffline(true);
 await page.getByRole('button',{name:'8',exact:true}).tap();
 await expect(saved).toContainText('Saved on this device');
 await page.clock.fastForward(110_000);
 await expect(device).toHaveText('');
 await expect(page.locator('.app-footer')).not.toContainText(/offline|pending|connected|awaiting/i);
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('brief-outage.png'),scale:'css'});
 await page.clock.fastForward(12_000);
 await expect(device).toHaveText('Offline');
 await noPageOverflow(page);await page.screenshot({path:info.outputPath('long-outage.png'),scale:'css'});
 // The browser claims to be online before the server can actually be reached.
 await context.setOffline(false);
 await expect(device).toHaveText('Sync delayed');
 gateway.setFault('*',null);
 await expect(saved).toContainText('Received by server',{timeout:30000});
 await expect(device).toHaveText('');
 const data=await json<Bootstrap>(page.request,'/bootstrap');
 const rows=data.scores.filter(row=>row.eventId===fixture.event.id);
 expect(rows).toHaveLength(1);expect(rows[0].revision).toBe(1);
 expect(rows[0].marks.map(mark=>mark.symbol)).toEqual(['8']);
});
