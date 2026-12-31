import {expect,type Locator} from '@playwright/test';
import type {Bootstrap,OperationReceipt,ScoreOperation} from '../../src/domain/types';
import {test} from '../empty-workspace';
import type {Bundle} from '../../src/server/portability';
import {withRestoreSite} from './group-restore-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {createFaultGateway} from '../mobile/fault-gateway';
import {prepareFieldDay} from './field-day-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

test('two archers keep their offline edits when the server reply is lost',async({
 page,context,emptyOrigin,hasTouch,viewport
},info)=>{
 const {entries,user}=await prepareFieldDay(emptyOrigin);
 const gateway=await createFaultGateway(emptyOrigin);
 const press=(target:Locator)=>hasTouch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const marks=page.getByLabel('Current end marks').getByRole('button');
 const status=page.getByRole('status',{name:'Current end save status'});
 const heading=page.locator('.score-card h2');
 const arrow=(name:string)=>press(page.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name,exact:true}));
 const delivered=()=>gateway.requests('/api/operations').filter(r=>r.method==='POST'&&r.upstreamStatus===200);
 const snapshot=()=>withMobileOwner(emptyOrigin,async client=>{
  const response=await client.get('/api/bootstrap');
  expect(response.status()).toBe(200);
  const data=await response.json() as Bootstrap;
  return data.scores.sort((a,b)=>a.entryId.localeCompare(b.entryId));
 });
 const errors:string[]=[];
 page.on('pageerror',e=>errors.push(e.name));
 try{
  await page.goto(gateway.origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,!!hasTouch);
  const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(heading)).toBeVisible({timeout:18000});
  if(await open.isVisible())await press(open);
  await press(button('Entered order'));
  await press(page.getByRole('button',{name:/^Change group,/}));
  await press(page.getByRole('dialog',{name:'Change group'}).getByRole('button').filter({hasText:'Group 1'}));
  await expect(button('Change group, Group 1')).toBeVisible();
  // Shoot two ends from different scorecards in a numbered group without a lane.
  for(const index of [0,1]){
   if(index)await press(button('Next Archer'));
   await expect(heading).toHaveText(entries[index].name);
   await expect(marks).toHaveCount(0);
   const values=[index?'7':'8','10','9'];
   for(const symbol of values)await arrow(symbol);
   await expect(marks).toHaveText(values);
   await expect(status).toContainText('Received by server',{timeout:25000});
  }
  const original=await snapshot();
  expect(original).toHaveLength(2);
  expect(original.map(end=>end.revision)).toEqual([3,3]);
  const count=delivered().length;
  gateway.setFault('*','offline');
  await context.setOffline(true);
  for(const index of [1,0]){
   if(index===0)await press(page.locator('.archer-option').filter({hasText:'Archer 1'}));
   await expect(heading).toHaveText(entries[index].name);
   const old=index?'7':'8',replacement=index?'6':'X';
   await press(button('Edit mark '+old+', entered position 1'));
   await arrow(replacement);
   await expect(marks).toHaveText([replacement,'10','9']);
   await expect(status).toContainText('Saved on this device');
   expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  }
  expect(await snapshot()).toEqual(original);
  expect(delivered()).toHaveLength(count);
  await press(page.locator('.connection'));
  const delivery=page.getByRole('status',{name:'Delivery status'});
  await expect(delivery).toContainText('2 unsynced changes');
  gateway.setFault('/api/operations','drop-after-commit-once');
  gateway.setFault('*',null);
  await context.setOffline(false);
  await expect(delivery).toContainText('All changes synced',{timeout:45000});
  await press(button('Close device status'));
  const attempts=delivered().slice(count);
  expect(attempts).toHaveLength(2);
  expect(attempts[0].dropped).toBe(true);
  expect(attempts[1].bodyBytes.equals(attempts[0].bodyBytes)).toBe(true);
  const ops:ScoreOperation[]=JSON.parse(attempts[0].body).operations;
  expect(ops.map(op=>op.entryId)).toEqual([entries[1].id,entries[0].id]);
  const [saved,replay]=attempts.map(r=>JSON.parse(r.upstreamBody!).receipts as OperationReceipt[]);
  expect(saved.map(r=>[r.operationId,r.revision,r.status])).toEqual(ops.map(op=>[op.id,4,'received']));
  expect(replay).toEqual(saved.map(r=>({...r,status:'duplicate'})));
  const after=await snapshot();
  expect(after).toHaveLength(2);
  for(const [i,end] of after.entries()){
   const op=ops[1-i],before=original[i];
   expect(op).toMatchObject({kind:'marks',source:'digital',end:1,baseRevision:3,predecessorId:before.lastOperationId,
    keeperId:user.id,entryId:entries[i].id,laneVisitId:before.laneVisitId});
   expect(op.orderDeclaration).toEqual(before.orderDeclaration);
   expect(end).toMatchObject({id:before.id,revision:4,lastOperationId:op.id,actorId:user.id,keeperId:user.id,
    marks:[{...before.marks[0],symbol:i?'6':'X'},...before.marks.slice(1)]});
  }
  await expect(status).toContainText('Received by server');
  await expect(marks).toHaveText(['X','10','9']);
  await press(button('View full scorecard'));
  const card=page.getByRole('dialog');
  const first=card.getByRole('button',{name:/^Open end 1\b/});
  await expect(card.getByRole('heading')).toHaveText(entries[0].name+' · Scorecard');
  await expect(first).toContainText('29');
  await press(button('Back to scoring'));
  await press(button('Next Archer'));
  await expect(marks).toHaveText(['6','10','9']);
  await expect(status).toContainText('Received by server');
  await press(button('View full scorecard'));
  await expect(card.getByRole('heading')).toHaveText(entries[1].name+' · Scorecard');
  await expect(first).toContainText('25');
  expect(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  const picture={path:info.outputPath('102-offline-edits.png'),scale:'css',animations:'disabled'} as const;
  if(viewport&&viewport.width<700)await page.screenshot(picture);
  else await card.screenshot(picture);
  await press(button('End detail'));
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(heading).toHaveText(entries[1].name);
  await expect(marks).toHaveText(['6','10','9']);
  expect(errors).toEqual([]);

  // Restore only into a second, newly allocated empty Worker. The original
  // scorer, edits and receipts must survive with no live access transferred.
  const archive=async(origin:string)=>withMobileOwner(origin,async client=>{
   const response=await client.get('/api/export');
   expect(response.status()).toBe(200);
   return await response.json() as Bundle;
  });
  const source=await archive(emptyOrigin);
  expect(source.operations).toHaveLength(8);
  expect(source.journal.filter(row=>row.collection==='scores')).toHaveLength(8);
  await withRestoreSite(1,async target=>{
   expect(target).not.toBe(emptyOrigin);
   await withMobileOwner(target,async client=>{
    const restored=await client.post('/api/restore',{headers:{Origin:target},data:{bundle:source}});
    expect(restored.status()).toBe(200);
    expect(await restored.json()).toMatchObject({ok:true,report:{sourceRevision:source.revision}});
   });
   const copy=await archive(target);
   expect(copy.siteId).not.toBe(source.siteId);
   for(const collection of ['scores','entries','groups','laneVisits']){
    expect(copy.collections[collection]).toEqual(source.collections[collection]);
   }
   expect(copy.collections.grants.every(grant=>grant.revoked)).toBe(true);
   const history=(bundle:Bundle)=>bundle.operations.map(({mutation_id,...record})=>record).sort((a,b)=>a.id.localeCompare(b.id));
   expect(history(copy)).toEqual(history(source));
   for(const end of after){
    const versions=copy.journal.filter(row=>row.collection==='scores'&&row.entity_id===end.id).map(row=>JSON.parse(row.body));
    expect(versions.map(v=>v.revision)).toEqual([1,2,3,4]);
    expect(versions.map(v=>v.actorId)).toEqual(Array(4).fill(user.id));
    expect(versions.at(-1).marks).toEqual(end.marks);
   }
  });
 }finally{await gateway.close();}
});
