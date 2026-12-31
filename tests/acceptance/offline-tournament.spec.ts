import {expect,type Locator} from '@playwright/test';
import type {Bootstrap,OperationReceipt,ScoreOperation} from '../../src/domain/types';
import {test} from '../empty-workspace';
import type {Bundle} from '../../src/server/portability';
import {withRestoreSite} from './group-restore-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {createFaultGateway} from '../mobile/fault-gateway';
import {audienceUrl} from '../../src/client/audience-handout';
import {prepareFieldDay} from './field-day-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

test('a group scores all 240 arrows offline and replays a lost middle batch',async({
 page,context,browser,emptyOrigin,hasTouch,viewport
},info)=>{
 const {entries,user,event}=await prepareFieldDay(emptyOrigin,'tournament');
 const gateway=await createFaultGateway(emptyOrigin);
 const viewer=await browser.newPage({viewport,hasTouch});
 const standings=viewer.getByRole('table',{name:'Audience standings'});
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
  return data.scores.sort((a,b)=>a.entryId.localeCompare(b.entryId)||a.end-b.end);
 });
 const errors:string[]=[];
 page.on('pageerror',e=>errors.push(e.name));
 viewer.on('pageerror',e=>errors.push(e.name));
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

  await expect(page.locator('.archer-option')).toHaveCount(4);
  const input=(index:number,end:number)=>[String(10-index),end%2?'8':'9',end%5?'7':'M'];
  const current=page.getByLabel('Current end',{exact:true});
  const progress=page.getByLabel('Group progress');
  gateway.setFault('*','offline');
  await context.setOffline(true);
  for(let end=1;end<=20;end++){
   if(end>1)await press(button('Next end'));
   await expect(current).toHaveValue(String(end));
   for(let index=0;index<4;index++){
    if(index)await press(button('Next Archer'));
    await expect(heading).toHaveText(entries[index].name);
    await expect(marks).toHaveCount(0);
    for(const symbol of input(index,end))await arrow(symbol);
    await expect(marks).toHaveText(input(index,end));
    await expect(status).toContainText('Saved on this device');
   }
   await expect(progress).toContainText('4/4 complete · 0 received');
  }
  expect(delivered()).toHaveLength(0);
  expect(await snapshot()).toHaveLength(0);

  // Keep this spectator in a separate, signed-out browser session. It stays
  // online while the scorer holds the only copy of all 240 arrows.
  await viewer.goto(audienceUrl(emptyOrigin,event.publicToken!,'spectator'));
  await expect(standings.getByText('No score received',{exact:true})).toHaveCount(4);
  const scoresOnScreen=standings.locator('td[data-label="Score"]');
  await expect(scoresOnScreen).toHaveText(['—','—','—','—']);

  // Batch 2 ends after two of the third archer's three arrows on end 7.
  // The real client must recover the dropped reply before sending arrow 81.
  let batch=0;
  gateway.dropNextMatching(r=>r.path==='/api/operations'&&r.method==='POST'&&r.upstreamStatus===200&&++batch===2);
  gateway.setFault('*',null);
  await context.setOffline(false);
  await expect(progress).toContainText('4/4 complete · 4 received',{timeout:75000});
  await expect(status).toContainText('Received by server');
  // No manual refresh. The same open table must catch up, including the
  // transaction whose response the scorer lost.
  await viewer.bringToFront();
  await expect(standings.locator('td[data-label="Ends"]')).toHaveText(['20/20','20/20','20/20','20/20'],{timeout:15_000});
  await expect(standings.locator('td strong')).toHaveText(['Archer 1','Archer 2','Archer 3','Archer 4']);
  expect(await scoresOnScreen.evaluateAll(cells=>cells.map(cell=>cell.firstChild?.textContent))).toEqual(['482','462','442','422']);
  await expect(standings).not.toContainText(/valid|comparison|keeper|received by server/i);
  expect(await viewer.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  await standings.screenshot({path:info.outputPath('spectator-after-reconnect.png'),scale:'css',animations:'disabled'});
  await page.bringToFront();
  const attempts=delivered();
  expect(attempts).toHaveLength(7);
  expect(attempts[1].dropped).toBe(true);
  expect(attempts[2].bodyBytes.equals(attempts[1].bodyBytes)).toBe(true);
  const receipts=attempts.map(r=>JSON.parse(r.upstreamBody!).receipts as OperationReceipt[]);
  expect(receipts[2]).toEqual(receipts[1].map(r=>({...r,status:'duplicate'})));
  const commands:ScoreOperation[]=[];
  for(const [i,request] of attempts.entries()){
   if(i===2)continue;
   const operations:ScoreOperation[]=JSON.parse(request.body).operations;
   expect(operations).toHaveLength(40);
   expect(receipts[i].map(r=>[r.operationId,r.status,r.revision])).toEqual(operations.map(op=>[op.id,'received',op.baseRevision+1]));
   commands.push(...operations);
  }
  expect(commands).toHaveLength(240);
  expect(new Set(commands.map(op=>op.id)).size).toBe(240);
  expect(new Set(commands.map(op=>op.marks.at(-1)!.id)).size).toBe(240);
  const scores=await snapshot();
  expect(scores).toHaveLength(80);
  for(const [i,entry] of entries.entries())for(let end=1;end<=20;end++){
   const first=(end-1)*12+i*3;
   const chain=commands.slice(first,first+3),last=chain[2];
   expect(last.orderDeclaration?.recordId).toBeTruthy();
   expect(last.laneVisitId).toBeTruthy();
   for(const [j,op] of chain.entries()){
    expect(op).toMatchObject({eventId:event.id,roundId:event.id,entryId:entry.id,end,kind:'marks',source:'digital',
     keeperId:user.id,orderDeclaration:last.orderDeclaration,laneVisitId:last.laneVisitId,baseRevision:j,
     predecessorId:j?chain[j-1].id:null,marks:last.marks.slice(0,j+1)});
   }
   expect(last.marks.map(m=>m.symbol)).toEqual(input(i,end));
   expect(scores[20*i+end-1]).toMatchObject({entryId:entry.id,end,actorId:user.id,keeperId:user.id,marks:last.marks,
    revision:3,lastOperationId:last.id,orderDeclaration:last.orderDeclaration,laneVisitId:last.laneVisitId});
  }
  await press(button('View full scorecard'));
  const card=page.getByRole('dialog');
  await expect(card.getByRole('heading')).toHaveText(entries[3].name+' · Scorecard');
  await expect(card).toContainText('422 checked · 20 of 20 ends');
  await expect(card.getByRole('button',{name:/^Open end /})).toHaveCount(20);
  expect(await card.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  const picture={path:info.outputPath('103-group-of-four.png'),scale:'css',animations:'disabled'} as const;
  if(viewport&&viewport.width<700)await page.screenshot(picture);
  else await card.screenshot(picture);
  expect(errors).toEqual([]);

  const archive=async(origin:string)=>withMobileOwner(origin,async client=>{
   const response=await client.get('/api/export');
   expect(response.status()).toBe(200);
   return await response.json() as Bundle;
  });
  const source=await archive(emptyOrigin);
  expect(source.operations).toHaveLength(240);
  const history=source.journal.filter(row=>row.collection==='scores');
  expect(history.map(row=>JSON.parse(row.body).lastOperationId)).toEqual(commands.map(op=>op.id));
  await withRestoreSite(1,async target=>{
   expect(target).not.toBe(emptyOrigin);
   await withMobileOwner(target,async client=>{
    const response=await client.post('/api/restore',{headers:{Origin:target},data:{bundle:source}});
    expect(response.status()).toBe(200);
   });
   const restored=await archive(target);
   expect(restored.siteId).not.toBe(source.siteId);
   for(const key of ['scores','entries','groups','laneVisits','orderRecords'])expect(restored.collections[key]).toEqual(source.collections[key]);
   // Sequence numbers and mutation IDs belong to the new site. Preserve the
   // score order, exact operation contents and one-to-one mutation links.
   const changes=(b:Bundle)=>b.journal.filter(row=>row.collection==='scores').map(({seq,mutation_id,...data})=>data);
   const records=(b:Bundle)=>b.operations.map(({mutation_id,...data})=>data).sort((a,b)=>a.id.localeCompare(b.id));
   expect(changes(restored)).toEqual(changes(source));
   expect(records(restored)).toEqual(records(source));
   const ids=new Map(restored.operations.map(op=>[op.mutation_id,op.id]));
   expect(ids.size).toBe(240);
   expect(restored.journal.filter(row=>row.collection==='scores').map(row=>ids.get(row.mutation_id))).toEqual(commands.map(op=>op.id));
   expect(restored.collections.grants.every(g=>g.revoked)).toBe(true);
  });
 }finally{
  await viewer.close();
  await gateway.close();
 }
});
