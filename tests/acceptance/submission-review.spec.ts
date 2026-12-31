import {expect,request,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,ScoreOperation,User} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {createFaultGateway} from '../mobile/fault-gateway';
import {owner,withMobileOwner} from '../mobile/owner-fixture';

test.use({trace:'off',screenshot:'off',video:'off',timezoneId:'America/Los_Angeles'});
const id=()=>crypto.randomUUID();

/** One archer, one round of two three-arrow ends, and a scorer with access. */
async function prepare(client:APIRequestContext,origin:string){
 async function post<T>(path:string,data:object){
  const response=await client.post('/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return response.json() as Promise<T>;
 }
 const create=async<T,>(kind:string,item:T)=>(await post<{item:T}>('admin/'+kind,{item})).item;
 const account={name:'River Hart',email:id()+'@example.test',password:id()+'6Jr!'};
 const {token}=await post<{token:string}>('admin/invites',{name:account.name,email:account.email,roles:['scorer']});
 const member=await request.newContext({baseURL:origin});
 let user:User;
 try{
  const joined=await member.post('/api/invites/accept',{headers:{Origin:origin},data:{...account,token}});
  expect(joined.status()).toBe(200);user=(await joined.json()).user;
 }finally{await member.dispose();}
 const preset=await create<Preset>('presets',{...defaultPreset,id:id(),name:'Indoor practice',ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'single'});
 const event=await create<Event>('events',{id:id(),name:'Saturday practice',date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',
  presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const archer=await create<Person>('people',{id:id(),name:'Maya Reed',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
 const entry=await create<Entry>('entries',{id:id(),eventId:event.id,archerId:archer.id,name:archer.name,archerNumber:'40',bow:'Recurve',division:'Open',
  distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:true});
 await create<Group>('groups',{id:id(),eventId:event.id,name:'Group 6',laneId:null,entryIds:[entry.id]} as Group);
 const grant=await create<Grant>('grants',{id:id(),eventId:event.id,roundId:event.id,userId:user.id,keeperId:user.id,keeperName:user.name,mode:'digital',slot:'A',
  entryIds:[entry.id],actions:['score'],revoked:false,expiresAt:new Date(Date.now()+3600_000).toISOString()} as Grant);
 return {account,user,event,entry,grant,revoke:()=>create('grants',{...grant,revoked:true})};
}

test('an organizer reviews scores that arrived after access ended and the scorer closes them out',async({page,browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,emptyOrigin:origin},info)=>{
 await withMobileOwner(origin,async client=>{
  const {account,user,event,entry,grant,revoke}=await prepare(client,origin);
  const snapshot=async(api=client)=>(await (await api.get(origin+'/api/bootstrap')).json()) as Bootstrap;
  const archive=async()=>(await (await client.get(origin+'/api/export')).json()) as Bundle;
  const context=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,timezoneId:'America/Los_Angeles'});
  // Faults sit below the service worker, so every browser engine loses the same reply.
  const gateway=await createFaultGateway(origin),errors:string[]=[];
  try{
   const device=await context.newPage();
   for(const view of [page,device])view.on('pageerror',error=>errors.push(error.name));
   const press=(target:Locator)=>hasTouch?target.tap():target.click();
   const button=(name:string|RegExp,view:Page|Locator=page)=>view.getByRole('button',{name,exact:true});
   const nav=(section:string,name:string)=>page.getByRole('navigation',{name:section,exact:true}).getByRole('button',{name,exact:true});
   async function signIn(view:Page,login:{email:string;password:string},site=origin){
    view.setDefaultTimeout(15000);await view.bringToFront();await view.goto(site);
    await view.getByLabel('Email',{exact:true}).fill(login.email);await view.getByLabel('Password',{exact:true}).fill(login.password);
    await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
    await expect(view.locator('.topbar')).toBeVisible();
   }
   async function screenshot(panel:Locator,file:string){
    expect(await panel.innerText()).not.toMatch(/@|[a-f0-9]{8}-[a-f0-9]{4}-|quarantin|submission|operation/i);
    const overflow=await panel.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth,-el.getBoundingClientRect().left,el.getBoundingClientRect().right-innerWidth));
    expect(overflow).toBeLessThanOrEqual(1);
    const undersized=await panel.evaluate(el=>[...el.querySelectorAll('button,select,input,summary,textarea')]
     .filter(control=>control.getClientRects().length>0&&(control.getBoundingClientRect().height<43.99||control.getBoundingClientRect().width<43.99))
     .map(control=>control.outerHTML.slice(0,80)));
    expect(undersized).toEqual([]);
    await panel.screenshot({path:info.outputPath(file+'.png'),scale:'css',animations:'disabled'});
   }

   // One arrow reaches the server. The rest of the round is scored offline.
   await signIn(device,account);
   const open=device.getByRole('button',{name:/^(Open|Resume) scoring$/}),card=device.locator('.score-card');
   const keypad=card.getByRole('group',{name:'Arrow value keypad'}),status=card.getByRole('status',{name:'Current end save status'});
   const arrow=(name:string)=>press(keypad.getByRole('button',{name,exact:true}));
   await expect(open.or(card)).toBeVisible();if(await open.isVisible())await press(open);
   await expect(card.locator('h2')).toHaveText(entry.name);
   await arrow('10');await expect(status).toContainText('Received by server',{timeout:20000});
   const [online]=(await snapshot()).scores;
   expect(online).toMatchObject({revision:1,keeperId:user.id});
   await context.setOffline(true);
   await arrow('9');await arrow('8');await expect(status).toContainText('Saved on this device');
   await press(button('Next end',device));
   for(const symbol of ['7','6','M'])await arrow(symbol);
   await expect(status).toContainText('Saved on this device');
   await revoke();

   // Reconnecting delivers every edit but changes no score.
   await context.setOffline(false);
   await expect(keypad).toHaveCount(0,{timeout:25000});
   await expect.poll(async()=>(await archive()).operations.filter(row=>row.status==='rejected').length,{timeout:20000}).toBe(5);
   expect((await snapshot()).scores).toEqual([online]);
   const kept=(await archive()).operations.filter(row=>row.status==='rejected').map(row=>JSON.parse(row.body) as ScoreOperation);
   const last=(end:number)=>kept.filter(op=>op.end===end).sort((a,b)=>a.baseRevision-b.baseRevision).at(-1)!;
   const saved=device.getByRole('region',{name:'Saved work review'});
   const openSaved=async()=>{
    await device.bringToFront();
    if(await saved.isVisible())return;
    if(!await device.locator('.device-health').isVisible())await press(device.locator('.connection'));
    await press(button('Review saved work',device));await expect(saved).toBeVisible();
   };
   await openSaved();
   await expect(saved.getByText('Your scoring access ended. Show this score to the organizer.')).toHaveCount(5);
   await expect(button('Close this score',saved)).toHaveCount(0);

   // System health leads straight to this event's late scores.
   await signIn(page,owner,gateway.origin);
   if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
   await press(nav('Main navigation','Clubs'));await press(nav('Administration sections','Advanced settings'));
   await press(button('System health'));
   await expect(page.getByText('2 scores weren’t accepted and need review.',{exact:true})).toBeVisible();
   await press(button('Review Saturday practice · 2'));
   const review=page.getByRole('region',{name:'Unaccepted scores',exact:true}),item=(end:number)=>review.getByRole('article',{name:`Maya Reed · End ${end}`,exact:true});
   await expect(review.getByRole('article')).toHaveCount(2);
   await expect(item(1)).toContainText('The scorer’s access had ended when this score arrived.');
   await expect(item(1)).toContainText('Scored by River Hart');
   await expect(item(1).locator('.score-versions > div')).toHaveCount(2);
   await expect(item(1).locator('.score-versions > div').nth(0)).toContainText('10 · 9 · 8');
   await expect(item(1).locator('.score-versions > div').nth(0)).toContainText('Total 27');
   // One arrow is not a finished end, so it has no total to compare.
   await expect(item(1).locator('.score-versions > div').nth(1).locator('strong')).toHaveText('10');
   await expect(item(1).locator('.score-versions > div').nth(1)).not.toContainText('Total');
   await expect(item(2).locator('.score-versions > div')).toHaveCount(1);
   await expect(item(2)).toContainText('7 · 6 · M');await expect(item(2)).toContainText('Total 13');
   await screenshot(review,'120-late-scores');

   await press(button('Accept',item(1)));
   await expect(button('Accept score',item(1))).toBeDisabled();
   await item(1).getByLabel('Reason',{exact:true}).fill('Checked against the paper notes.');
   await screenshot(item(1),'121-accept-score');
   // The reply is lost after the server commits. The same decision is retried.
   const path=`/api/event-management/${event.id}/operations/submissions`,sent=()=>gateway.requests(path).filter(row=>row.method==='POST');
   gateway.dropNextMatching(row=>row.method==='POST'&&row.path===path);
   await press(button('Accept score',item(1)));
   // Chromium may resend a dropped request by itself. Otherwise the organizer
   // retries. Either way the server must see the same bytes and answer the same.
   const retry=button('Retry event change',item(1)),accepted=review.getByText('Score accepted.',{exact:true});
   await expect(retry.or(accepted)).toBeVisible({timeout:20000});
   if(await retry.isVisible()){await expect(retry).toBeEnabled();await press(retry);}
   await expect(accepted).toBeVisible();
   expect(sent()).toHaveLength(2);expect(sent()[0]).toMatchObject({dropped:true,upstreamStatus:200});
   expect(sent()[1].bodyBytes.equals(sent()[0].bodyBytes)).toBe(true);expect(sent()[1].upstreamBody).toBe(sent()[0].upstreamBody);
   await expect(item(1)).toHaveCount(0);

   await press(button('Dismiss',item(2)));
   await item(2).getByLabel('Reason',{exact:true}).fill('This end was shot again.');
   await press(button('Dismiss score',item(2)));
   await expect(review.getByText('No unaccepted scores.',{exact:true})).toBeVisible();
   await screenshot(review,'122-late-scores-done');

   // The accepted arrows keep their scorer, order, identities and time.
   const scores=(await snapshot()).scores;
   expect(scores).toHaveLength(1);
   expect(scores[0]).toMatchObject({id:online.id,end:1,revision:2,actorId:user.id,keeperId:user.id,keeperName:user.name,clientAt:last(1).clientAt,marks:last(1).marks});
   expect(!!scores[0].conflict).toBe(false);
   expect(scores[0].marks.map(mark=>mark.symbol)).toEqual(['10','9','8']);
   const bundle=await archive();
   expect(bundle.collections.scoreDecisions).toHaveLength(2);
   expect(bundle.operations.filter(row=>row.status==='rejected').map(row=>JSON.parse(row.body))).toEqual(kept);
   if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
   await press(nav('Main navigation','Results'));
   await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(event.id);
   await expect(page.locator('main').getByText('27',{exact:true}).first()).toBeVisible();

   // The scorer learns both decisions but gains no event data.
   await device.bringToFront();
   await expect(button('Close this score',saved)).toHaveCount(2,{timeout:45000});
   const denied=await snapshot(device.request);
   expect([denied.entries,denied.scores,denied.events.filter(row=>row.id===event.id)]).toEqual([[],[],[]]);
   const cards=saved.getByRole('article');await expect(cards).toHaveCount(2);
   await expect(cards.nth(0)).toContainText('10 · 9 · 8');await expect(cards.nth(0)).toContainText('Accepted as the score');
   await expect(cards.nth(0)).toContainText('Organizer’s note: Checked against the paper notes.');
   await expect(cards.nth(1)).toContainText('7 · 6 · M');await expect(cards.nth(1)).toContainText('Not used');
   await expect(cards.nth(1)).toContainText('Organizer’s note: This end was shot again.');
   await expect(saved).not.toContainText(entry.name);await expect(saved).not.toContainText(owner.name);
   await screenshot(saved,'123-decisions');
   await press(button('Close this score',cards.nth(0)));await press(button('Cancel',cards.nth(0)));await expect(cards).toHaveCount(2);
   for(let left=1;left>=0;left--){
    await press(button('Close this score',cards.first()));
    if(left)await screenshot(cards.first(),'124-close-score');
    await press(button('Confirm close',cards.first()));await expect(cards).toHaveCount(left);
   }
   await expect(saved.getByText('Nothing waiting to sync.',{exact:true})).toBeVisible();

   // Closing survives a reload and the exact work stays on the phone.
   await device.reload();await expect(device.locator('.topbar')).toBeVisible();
   await press(device.locator('.connection'));
   await expect(device.getByRole('status',{name:'Delivery status'})).toContainText('All changes synced');
   await openSaved();
   await press(saved.getByText('Saved copies (2)',{exact:true}));
   await expect(saved).toContainText('10 · 9 · 8');await expect(saved).toContainText('7 · 6 · M');
   await screenshot(saved,'125-saved-copies');
   expect((await snapshot()).scores).toEqual(scores);
   expect((await snapshot()).grants.find(row=>row.id===grant.id)?.revoked).toBe(true);
   expect(errors).toEqual([]);
  }finally{await context.close();await gateway.close();}
 });
});

test('an organizer sees when a late score was shot at another distance or is missing arrows',async({page,hasTouch,emptyOrigin:origin},info)=>{
 await withMobileOwner(origin,async client=>{
  const {account,user,event,entry,grant,revoke}=await prepare(client,origin),scorer=await request.newContext({baseURL:origin});
  const snapshot=async()=>(await (await client.get(origin+'/api/bootstrap')).json()) as Bootstrap;
  try{
   expect((await scorer.post('/api/auth/sign-in/email',{headers:{Origin:origin},data:{email:account.email,password:account.password}})).status()).toBe(200);
   // The archer moves from 18 m to 50 m for the second end.
   const state=await snapshot(),{siteId,generation}=state,start=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end:2});
   if(start.status!=='resolved')throw Error('Expected one starting setup.');
   const near=start.visit.id;
   const moved=await client.post('/api/movements',{headers:{Origin:origin},data:{id:id(),eventId:event.id,roundId:event.id,kind:'entry-setup',firstEnd:2,entryId:entry.id,laneId:null,reason:'Distance change.',
    entries:[{entryId:entry.id,expectedVisitId:near,bow:entry.bow,division:entry.division,distance:50,unit:'m',face:entry.face}]}});
   expect(moved.status(),await moved.text()).toBe(200);const far:string=(await moved.json()).movement.visitIds[0];
   const op=(end:number,laneVisitId:string,symbols:string[],before?:ScoreOperation):ScoreOperation=>({id:id(),siteId,generation,deviceId:'late-phone',grantId:grant.id,eventId:event.id,roundId:event.id,entryId:entry.id,keeperId:user.id,slot:'A',end,
    baseRevision:before?1:0,predecessorId:before?.id??null,marks:symbols.map((symbol,index)=>before?.marks[index]??{id:id(),symbol}),source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),laneVisitId});
   const send=async(...operations:ScoreOperation[])=>{
    const response=await scorer.post('/api/operations',{headers:{Origin:origin},data:{operations}});expect(response.status()).toBe(200);
    return ((await response.json()).receipts as {status:string}[]).map(row=>row.status);
   };
   const online=op(1,near,['10']);expect(await send(online)).toEqual(['received']);await revoke();
   expect(await send(op(1,far,['10','9','8'],online),op(2,near,['7']))).toEqual(['rejected','rejected']);

   const press=(target:Locator)=>hasTouch?target.tap():target.click(),button=(name:string,view:Page|Locator=page)=>view.getByRole('button',{name,exact:true});
   page.setDefaultTimeout(15000);await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(owner.email);await page.getByLabel('Password',{exact:true}).fill(owner.password);
   await submitOnlineAuthentication(page,'Sign in',false,hasTouch);await expect(page.locator('.topbar')).toBeVisible();
   if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
   await press(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true}));
   await press(page.getByRole('navigation',{name:'Administration sections',exact:true}).getByRole('button',{name:'Advanced settings',exact:true}));
   await press(button('System health'));await press(button('Review Saturday practice · 2'));
   const review=page.getByRole('region',{name:'Unaccepted scores',exact:true}),item=(end:number)=>review.getByRole('article',{name:`Maya Reed · End ${end}`,exact:true}),version=(end:number,index:number)=>item(end).locator('.score-versions > div').nth(index);
   await expect(version(1,0)).toContainText('50 m');await expect(version(1,1)).toContainText('18 m');
   await expect(item(1)).toContainText('The shooting setup is different from the current score.');
   await expect(button('Accept',item(1))).toHaveCount(0);await expect(button('Dismiss',item(1))).toBeVisible();
   await expect(version(2,0)).toContainText('18 m');
   await expect(item(2)).toContainText('This end has 1 of 3 arrows. The scorer’s phone may have more to send.');
   await expect(item(2)).toContainText('The archer’s setup for this end is different.');
   expect(await review.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth))).toBeLessThanOrEqual(1);
   await review.screenshot({path:info.outputPath('126-late-score-setups.png'),scale:'css',animations:'disabled'});

   // Accepting the short end keeps where it was shot and flags it for Corrections.
   await press(button('Accept',item(2)));await item(2).getByLabel('Reason',{exact:true}).fill('Confirmed with the scorer.');await press(button('Accept score',item(2)));
   await expect(review.getByText('Score accepted.',{exact:true})).toBeVisible();await expect(item(2)).toHaveCount(0);
   const scores=(await snapshot()).scores,score=(end:number)=>scores.find(row=>row.end===end)!;
   expect(score(2)).toMatchObject({laneVisitId:near,actorId:user.id,contextReview:{expectedVisitId:far}});
   expect(score(1)).toMatchObject({revision:1,laneVisitId:near});
  }finally{await scorer.dispose();}
 });
});
