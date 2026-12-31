import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,type BrowserContext,type Locator,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import {createFaultGateway} from '../mobile/fault-gateway';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {prepareFieldDay} from './field-day-fixture';
import type {Bootstrap,OperationReceipt,ScoreOperation} from '../../src/domain/types';

test.use({trace:'off',video:'off',screenshot:'off'});

// Compare the saved ciphertext itself across process restarts. Never give
// the test browser a storage snapshot, session cookie or injected score.
async function inventory(page:Page){
 return page.evaluate(async()=>{
  const db=await new Promise<IDBDatabase>((resolve,reject)=>{
   const open=indexedDB.open('opennock-private-v1');
   open.onsuccess=()=>resolve(open.result);
   open.onerror=()=>reject(open.error);
  });
  try{
   const tx=db.transaction(['records','operations'],'readonly');
   const cards=tx.objectStore('records').getAll(),commands=tx.objectStore('operations').getAll();
   await new Promise<void>((resolve,reject)=>{
    tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error);
   });
   const rows=[...cards.result,...commands.result];
   const raw=JSON.stringify(rows,(_,value)=>value instanceof ArrayBuffer?Array.from(new Uint8Array(value)):value);
   return {records:cards.result.length,operations:commands.result.length,
    encrypted:rows.every(item=>item.cipher?.data instanceof ArrayBuffer&&item.cipher.data.byteLength>16),
    fingerprint:[...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(raw)))]};
  }finally{db.close();}
 });
}

test('offline field day survives browser shutdown and a lost first delivery',async({
 playwright,browserName,emptyOrigin,viewport,hasTouch,isMobile,deviceScaleFactor,userAgent
},info)=>{
 const {entries,event,user}=await prepareFieldDay(emptyOrigin);
 const gateway=await createFaultGateway(emptyOrigin);
 const profile=await mkdtemp(join(tmpdir(),'opennock-field-'));
 const hour=3600_000,start=Date.now();
 const errors:string[]=[];
 let device:BrowserContext|undefined;
 let page!:Page;
 const click=(target:Locator)=>hasTouch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const current=()=>page.getByLabel('Current end',{exact:true});
 const marks=()=>page.getByLabel('Current end marks').getByRole('button');
 const heading=()=>page.locator('.score-card h2');
 const status=()=>page.getByRole('status',{name:'Current end save status'});
 const arrows=()=>page.getByRole('group',{name:'Arrow value keypad'});
 const queued=()=>gateway.requests('/api/operations').filter(r=>r.method==='POST');
 const snapshot=()=>withMobileOwner(emptyOrigin,async client=>{
  const response=await client.get('/api/bootstrap');
  expect(response.status()).toBe(200);
  return await response.json() as Bootstrap;
 });
 async function launch(hours:number){
  const offline=hours>0;
  device=await playwright[browserName].launchPersistentContext(profile,{
   headless:true,serviceWorkers:'allow',offline,viewport,isMobile,hasTouch,deviceScaleFactor,userAgent
  });
  page=device.pages()[0]??await device.newPage();
  page.on('pageerror',error=>errors.push(error.name));
  // Advance just the browser's calendar. The Worker uses its own clock.
  // Elapsed physical time, sleep and OS storage eviction need real devices.
  if(offline)await page.clock.install({time:new Date(start+hours*hour)});
  await page.goto(gateway.origin);
  await expect(page.getByLabel('Password',{exact:true})).toBeVisible();
  await expect(page.locator('.topbar')).toHaveCount(0);
  if(offline){
   expect(await page.evaluate(()=>!navigator.onLine&&!!navigator.serviceWorker.controller)).toBe(true);
   expect(await page.locator('body').innerText()).not.toContain(entries[0].name);
  }
 }
 async function unlock(offline:boolean){
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  if(!offline)await page.getByRole('checkbox',{name:/Keep me signed in/}).check();
  await submitOnlineAuthentication(page,'Sign in',false,!!hasTouch);
  const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(heading())).toBeVisible({timeout:18000});
  if(await open.isVisible())await click(open);
  await expect(arrows()).toBeVisible();
  await click(button('Entered order'));
 }
 async function choose(name:string){
  await click(page.getByRole('button',{name:/^Change group,/}));
  await click(page.getByRole('dialog',{name:'Change group'}).getByRole('button').filter({hasText:name}));
  await expect(button('Change group, '+name)).toBeVisible();
 }
 async function check(index:number,end:number,values:string[]){
  await expect(heading()).toHaveText(entries[index].name);
  await expect(current()).toHaveValue(String(end));
  await expect(marks()).toHaveText(values);
  await expect(arrows().getByRole('button',{name:'9',exact:true})).toBeEnabled();
 }
 async function visibleSelection(){
  const roster=page.locator('.roster-scroll');
  await expect(roster.locator('[aria-current=true] strong')).toHaveText(entries[7].name);
  await expect.poll(()=>roster.evaluate(list=>{
   const row=list.querySelector('[aria-current=true]')!.getBoundingClientRect();
   const bounds=list.getBoundingClientRect();
   return Math.max(bounds.left-row.left,row.right-bounds.right,bounds.top-row.top,row.bottom-bounds.bottom);
  }),{message:'The full selected name must stay inside the group list'}).toBeLessThanOrEqual(1);
  const header=page.locator('.active-archer');
  await expect(header.getByRole('button',{name:'Archer options'})).toBeVisible();
  expect(await header.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
 }
 async function screenshot(file:string){
  await visibleSelection();
  const panel=page.locator('.scoring');
  expect(await panel.evaluate(el=>Math.max(document.documentElement.scrollWidth-innerWidth,el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1);
  expect(await panel.innerText()).not.toMatch(/@|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-/i);
  const options={path:info.outputPath(file+'.png'),scale:'css',animations:'disabled'} as const;
  if(viewport&&viewport.width<700){
   // Capturing beyond the phone's viewport can resize its scrolling list.
   // Keep the actual visible height and verify capture leaves the name visible.
   await page.evaluate(()=>window.scrollTo(0,0));
   await expect(heading()).toBeInViewport();
   await page.screenshot(options);
  }else await panel.screenshot(options);
  await visibleSelection();
 }
 const planned=new Map<string,{symbols:string[];kind:ScoreOperation['kind'];exception:boolean}[]>();
 const plan=(index:number,end:number,symbols:string[],kind:ScoreOperation['kind']='marks',exception=false)=>{
  const key=entries[index].id+'/'+end;
  const list=planned.get(key)??[];
  list.push({symbols,kind,exception});planned.set(key,list);
 };
 const count=()=>[...planned.values()].reduce((sum,changes)=>sum+changes.length,0);
 async function enter(index:number,end:number,values:string[],from=0){
  await check(index,end,values.slice(0,from));
  for(let i=from;i<values.length;i++){
   await click(arrows().getByRole('button',{name:values[i],exact:true}));
   plan(index,end,values.slice(0,i+1));
  }
  await expect(marks()).toHaveText(values);
  await expect(status()).toContainText('Saved on this device');
 }
 async function pending(){
  await click(page.locator('.connection'));
  await expect(page.getByRole('status',{name:'Delivery status'})).toContainText(count()+' unsynced changes');
  await click(button('Close device status'));
  expect(queued()).toHaveLength(0);
  const data=await inventory(page);
  expect(data).toMatchObject({encrypted:true,records:planned.size,operations:count()});
  return data;
 }
 async function reopen(hours:number){
  const before=await pending();
  expect((await snapshot()).scores).toHaveLength(0);
  await device!.close();device=undefined;
  await launch(hours);
  expect(await inventory(page)).toEqual(before);
  await unlock(true);
  expect(await inventory(page)).toEqual(before);
 }
 const values=(i:number,e:number)=>[
  ['X','9','8','7','6','10','M','5'][i],String(11-e),e===5?'M':String(8-e)
 ];
 try{
  await launch(0);await unlock(false);
  await click(page.locator('.connection'));
  await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
  await click(button('Close device status'));
  await choose('Group 1');
  await expect(page.locator('.archer-option')).toHaveCount(8);
  gateway.setFault('*','offline');
  await device!.setOffline(true);
  await enter(0,1,['X']);
  await click(button('Next Archer'));await check(1,1,[]);
  await click(page.locator('.archer-option').filter({hasText:'Archer 1'}));
  await check(0,1,['X']);
  await click(button('Edit mark X, entered position 1'));
  await click(arrows().getByRole('button',{name:'8',exact:true}));plan(0,1,['8']);
  await expect(marks()).toHaveText(['8']);
  await click(button('Undo'));plan(0,1,['X'],'undo');
  await check(0,1,['X']);
  for(let end=1;end<=5;end++){
   if(end>1)await click(button('Next end'));
   for(let i=0;i<8;i++){
    if(i)await click(button('Next Archer'));
    const target=values(i,end);
    if(i===7&&end===3){
     await enter(i,end,target.slice(0,2));
     await choose('Group 2');
     // A new group opens at the current end. Give it its own position
     // and verify that the next switch restores it, even after a restart.
     await check(8,3,[]);
     await current().selectOption('1');await enter(8,1,['8','X']);
     await choose('Ungrouped');await enter(9,1,['M','7','8']);
     await choose('Group 1');await check(i,end,target.slice(0,2));
     await reopen(6);
     await expect(button('Change group, Group 1')).toBeVisible();
     await check(i,end,target.slice(0,2));
     await expect(status()).toContainText('Saved on this device');
     if(viewport&&hasTouch){
      await visibleSelection();
      await page.setViewportSize({width:viewport.height,height:viewport.width});
      await visibleSelection();await check(i,end,target.slice(0,2));
      await page.setViewportSize(viewport);
      await visibleSelection();await check(i,end,target.slice(0,2));
     }
     await screenshot('99-offline-return');
     await enter(i,end,target,2);
     await click(button('Out of order for this end'));plan(i,end,target,'order',true);
     await expect(button('Out of order declared')).toHaveAttribute('aria-pressed','true');
    }else await enter(i,end,target,i===0&&end===1?1:0);
   }
   await expect(page.getByLabel('Group progress')).toContainText('8/8 complete · 0 received');
  }
  await choose('Group 2');await enter(8,1,['8','X','9'],2);
  await choose('Ungrouped');await check(9,1,['M','7','8']);
  await choose('Group 1');await check(7,5,values(7,5));
  await reopen(12);await check(7,5,values(7,5));
  await current().selectOption('3');
  await check(7,3,values(7,3));
  await expect(button('Out of order declared')).toHaveAttribute('aria-pressed','true');
  await click(button('Out of order declared'));plan(7,3,values(7,3),'order',false);
  await expect(button('Out of order for this end')).toHaveAttribute('aria-pressed','false');
  await expect(status()).toContainText('Saved on this device');
  await current().selectOption('5');
  await check(7,5,values(7,5));
  expect(count()).toBe(130);expect(planned.size).toBe(42);
  await pending();
  // Keep a weekend-sized delay distinct from an actual hardware soak.
  if(info.project.name==='android-chromium'||info.project.name==='tablet-webkit'){
   await reopen(60);await check(7,5,values(7,5));
  }
  await screenshot('100-offline-group');
  expect((await snapshot()).scores).toHaveLength(0);
  gateway.setFault('/api/operations','drop-after-commit-once');
  // Also lose the next full batch after the first one has been recovered.
  gateway.dropNextMatching(request=>request.path==='/api/operations'&&request.method==='POST'&&
   request.upstreamStatus===200&&JSON.parse(request.body).operations.length===40&&
   JSON.parse(request.upstreamBody!).receipts.every((receipt:OperationReceipt)=>receipt.status==='received'));
  gateway.setFault('*',null);
  await device!.setOffline(false);
  await expect.poll(()=>queued().some(q=>q.dropped&&q.upstreamStatus===200),{timeout:30000}).toBe(true);
  await expect(page.getByLabel('Group progress')).toContainText('8/8 complete · 8 received',{timeout:75000});
  await expect.poll(async()=>(await inventory(page)).operations,{timeout:30000}).toBe(0);
  await expect(status()).toContainText('Received by server');
  await click(button('View full scorecard'));
  const card=page.getByRole('dialog');
  await expect(card).toContainText('87 checked · 5 of 5 ends');
  const lines=card.getByRole('button',{name:/^Open end /});
  await expect(lines).toHaveCount(5);
  for(const [index,total] of [22,20,18,16,11].entries()){
   await expect(lines.nth(index)).toContainText(String(total));
  }
  await card.screenshot({path:info.outputPath('101-offline-delivered.png'),scale:'css',animations:'disabled'});
  const delivered=queued().filter(q=>q.upstreamStatus===200);
  const lost=delivered.find(q=>q.dropped)!;
  expect(delivered.filter(q=>!q.dropped&&lost.bodyBytes.equals(q.bodyBytes))).toHaveLength(1);
  const batches=delivered.map(request=>({
   operations:(JSON.parse(request.body) as {operations:ScoreOperation[]}).operations,
   receipts:(JSON.parse(request.upstreamBody!) as {receipts:OperationReceipt[]}).receipts
  }));
  expect(batches[0].operations).toHaveLength(40);
  expect(batches[1].receipts).toHaveLength(40);
  expect(batches[1].receipts.every(r=>r.status==='duplicate')).toBe(true);
  const lostBatches=batches.filter((_,i)=>delivered[i].dropped);
  expect(lostBatches).toHaveLength(2);
  expect(lostBatches[1].operations).toHaveLength(40);
  const full=lostBatches[1];
  expect(full.receipts).toHaveLength(40);
  expect(full.receipts.every(receipt=>receipt.status==='received')).toBe(true);
  const second=batches.indexOf(full);
  expect(delivered[second+1].bodyBytes.equals(delivered[second].bodyBytes)).toBe(true);
  expect(batches[second+1].receipts).toEqual(full.receipts.map(receipt=>({...receipt,status:'duplicate'})));
  expect(batches.every(batch=>batch.operations.length<=40)).toBe(true);
  const operations=batches.flatMap(batch=>batch.operations);
  const accepted=batches.flatMap(batch=>batch.receipts).filter(r=>r.status==='received');
  const unique=new Map(operations.map(op=>[op.id,op]));
  expect(unique.size).toBe(count());
  expect(accepted).toHaveLength(count());
  expect(new Set(accepted.map(r=>r.operationId))).toEqual(new Set(unique.keys()));
  expect(new Set(operations.map(op=>op.deviceId)).size).toBe(1);
  const data=await snapshot();
  expect(data.scores).toHaveLength(planned.size);
  const first=data.scores.find(s=>s.entryId===entries[0].id&&s.end===1)!;
  const history=await withMobileOwner(emptyOrigin,async client=>{
   const result=await client.get('/api/paper-review?scoreId='+encodeURIComponent(first.id));
   expect(result.status()).toBe(200);
   return result.json() as Promise<{rows:{symbols:string[];actor:string}[]}>;
  });
  expect(history.rows.map(row=>row.symbols).reverse()).toEqual(planned.get(first.entryId+'/1')!.map(m=>m.symbols));
  expect(history.rows.every(row=>row.actor===user.name)).toBe(true);
  for(const [key,expected] of planned){
   const changes=[...unique.values()].filter(op=>op.entryId+'/'+op.end===key);
   expect(changes.map(op=>({symbols:op.marks.map(m=>m.symbol),kind:op.kind,exception:op.outOfOrder}))).toEqual(expected);
   const last=changes.at(-1)!;
   const actual=data.scores.find(s=>s.entryId+'/'+s.end===key);
   expect(actual).toMatchObject({actorId:user.id,keeperId:user.id,slot:'A',eventId:event.id,revision:expected.length,
    lastOperationId:last.id,marks:last.marks,source:'digital',outOfOrder:false});
   const entry=entries.find(e=>e.id===actual!.entryId)!;
   const visit=data.laneVisits.find(v=>v.id===actual!.laneVisitId);
   expect(visit).toMatchObject({entryId:entry.id,groupId:entry.groupId,laneId:null});
   for(const [i,op] of changes.entries()){
    expect(op).toMatchObject({keeperId:user.id,slot:'A',eventId:event.id,entryId:entry.id,laneVisitId:visit!.id,
     predecessorId:i?changes[i-1].id:null,baseRevision:i});
   }
  }
  expect(Math.max(...operations.map(o=>Date.parse(o.clientAt)))-start).toBeGreaterThanOrEqual(12*hour);
  expect(errors).toEqual([]);
 }finally{
  try{await device?.close();}finally{await gateway.close();await rm(profile,{recursive:true,force:true});}
 }
});
