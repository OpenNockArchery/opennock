import {expect,request,test,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,OperationReceipt,Person,Preset,ScoreEnd,ScoreOperation,User} from '../../src/domain/types';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from '../mobile/owner-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();
const symbols=(row:ScoreEnd)=>row.marks.map(mark=>mark.symbol);

async function groupFixture(owner:APIRequestContext,origin:string){
 async function post<T>(path:string,data:object){
  const response=await owner.post('/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return response.json() as Promise<T>;
 }
 async function create<T>(collection:string,item:T){
  return (await post<{item:T}>('admin/'+collection,{item})).item;
 }
 async function enroll(name:string){
  const email=uuid()+'@scorer.test',password=uuid()+'37Mf!';
  const {token}=await post<{token:string}>('admin/invites',{email,name,roles:['scorer']});
  const signUp=await request.newContext({baseURL:origin});
  try{
   const response=await signUp.post('/api/invites/accept',{headers:{Origin:origin},data:{email,name,password,token}});
   expect(response.status()).toBe(200);
   const {user}=await response.json() as {user:User};
   return {user,email,password};
  }finally{await signUp.dispose();}
 }
 const scorer=await enroll('Jamie King'),official=await enroll('Alex Park');
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor practice',ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'single'});
 const event=await create<Event>('events',{id:uuid(),name:'Saturday practice',date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const group=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group 6',laneId:null,entryIds:[]});
 const other=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group 7',laneId:null,entryIds:[]});
 // Stable UUID order makes the first two archers adjacent on every run.
 const entries:Entry[]=[],entryPrefix=uuid().slice(0,-1);
 for(const name of ['Ali Hall','Blair Moss','Casey Hart','Devin West','Eli Chen','Finn Wood','Gale Hill','Hari Lee','Indy Green']){
  const bow=entries.length%2?'Compound':'Recurve';
  const archer=await create<Person>('people',{id:uuid(),name,bowTypes:[bow],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:entryPrefix+entries.length,eventId:event.id,archerId:archer.id,name,archerNumber:String(101+entries.length),bow,
   division:'Open',distance:18,unit:'m',face:'40 cm',groupId:entries.length===8?other.id:group.id,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const outside=entries.pop()!;
 const scope={keeperId:scorer.user.id,keeperName:scorer.user.name,eventId:event.id,roundId:event.id,slot:'A',mode:'digital',
  revoked:false,expiresAt:new Date(Date.now()+86400000).toISOString()} as const;
 const grant=await create<Grant>('grants',{...scope,id:uuid(),userId:scorer.user.id,entryIds:entries.map(e=>e.id),actions:['score']});
 await create<Grant>('grants',{...scope,id:uuid(),userId:official.user.id,entryIds:[entries[0].id],actions:['correct']});
 return {scorer,official,event,group,entries,outside,grant};
}

test('reconnect an offline group, keep both edits and resolve just the disputed end',async({page,context,browser,baseURL,hasTouch,isMobile,userAgent,deviceScaleFactor},info)=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use a disposable loopback Worker.');
 const origin=baseURL;
 await withMobileOwner(origin,async owner=>{
  const {scorer,official,event,group,entries,outside,grant}=await groupFixture(owner,origin);
  const press=(control:Locator)=>hasTouch?control.tap():control.click();
  const button=(name:string,view=page)=>view.getByRole('button',{name,exact:true});
  const box=(name:string,view=page)=>view.getByRole('combobox',{name,exact:true});
  const heading=page.locator('.score-card h2'),marks=page.getByLabel('Current end marks').getByRole('button');
  const status=page.getByRole('status',{name:'Current end save status'});
  const key=(symbol:string)=>page.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true});
  const device=()=>press(page.locator('.connection'));
  const saved=page.getByRole('region',{name:'Saved work review'});
  const reviewed=saved.getByRole('region',{name:'Reviewed score',exact:true});
  async function openSaved(){
   if(!await button('Review saved work').isVisible())await device();
   await press(button('Review saved work'));
   await expect(saved).toBeVisible();
  }
  async function closeSaved(){
   await press(button('Close saved work review'));
   if(await button('Close device status').isVisible())await press(button('Close device status'));
  }
  async function originalOperation(article:Locator){
   await press(article.getByText('Saved details',{exact:true}));
   const value=JSON.parse(await article.locator('pre').innerText()) as {status:string;operation:ScoreOperation};
   await press(article.getByText('Saved details',{exact:true}));
   return value;
  }
  async function capture(panel:Locator,name:string){
   // Only the decision or synthetic end, with no raw operation, identifier
   // or account credentials. Check the actual panel and viewport separately.
   await expect(panel.locator('pre')).not.toBeVisible();
   expect(await panel.innerText()).not.toMatch(/@|[a-f0-9]{8}-[a-f0-9]{4}-/i);
   const overflow=await panel.evaluate(el=>{
    const bounds=el.getBoundingClientRect();
    return Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth,-bounds.left,bounds.right-innerWidth);
   });
   expect(overflow).toBeLessThanOrEqual(1);
   await panel.screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
  }
  const score=async(index:number)=>{
   const picker=page.getByLabel('Choose archer',{exact:true});
   if(await picker.isVisible())await picker.selectOption(entries[index].id);
   else await press(page.locator('.archer-option').filter({hasText:entries[index].name}));
   await expect(heading).toHaveText(entries[index].name);
  };
  async function login(view:Page,account:typeof scorer,offline=false){
   view.setDefaultTimeout(16000);
   await view.bringToFront();
   if(offline){
    // Chromium on Linux tells the closing page it is online again, and the app then sends its waiting scores.
    await view.evaluate(()=>{window.fetch=()=>Promise.reject(new TypeError('Offline'));});
    await view.reload();
   }else await view.goto('/');
   await view.getByLabel('Email',{exact:true}).fill(account.email);
   await view.getByLabel('Password',{exact:true}).fill(account.password);
   if(offline)await press(button('Sign in',view));else await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
   await expect(view.locator('.topbar')).toBeVisible();
   if(view===page){
    const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
    await expect(open.or(heading)).toBeVisible();
    if(await open.isVisible())await press(open);
    if(!offline){
     await press(page.getByRole('button',{name:/^Change group,/}));
     await press(page.getByRole('dialog',{name:'Change group'}).getByRole('button').filter({hasText:group.name}));
    }
    await expect(button('Change group, '+group.name)).toBeVisible();
    await expect(page.getByLabel('Current end',{exact:true})).toHaveValue('1');
   }
  }
  async function snapshot(client=owner){
   const response=await client.get(origin+'/api/bootstrap');
   expect(response.status()).toBe(200);
   return response.json() as Promise<Bootstrap>;
  }
  const records=async()=>(await snapshot()).scores.filter(s=>s.eventId===event.id);
  const local=async(arrows:string[])=>{
   await expect(marks).toHaveText(arrows);
   await expect(status).toContainText('Saved on this device');
   await expect(status).not.toContainText('Received');
  };
  const other=await browser.newContext({baseURL:origin,viewport:page.viewportSize(),isMobile,hasTouch,deviceScaleFactor,userAgent});
  try{
   await login(page,scorer);
   const mine=await snapshot(page.request);
   expect(mine.entries.some(e=>e.id===outside.id)).toBe(false);
   expect(mine.grants.map(g=>g.id)).toEqual([grant.id]);
   await expect(page.locator('.archer-option')).toHaveCount(8);
   await score(0);
   await device();
   await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
   await press(button('Close device status'));
   for(const value of ['10','9','8'])await press(key(value));
   await expect(status).toContainText('Complete · Received by server');
   const [original]=await records();
   expect(original).toMatchObject({entryId:entries[0].id,revision:3,actorId:scorer.user.id,keeperId:scorer.user.id});
   expect(symbols(original)).toEqual(['10','9','8']);
   const history='/api/paper-review?scoreId='+encodeURIComponent(original.id);
   expect((await page.request.get(history)).status()).toBe(404);

   // Change the received end, leave a duplicate pair unfinished, skip the
   // third archer, and reach the last archer without submitting any scores.
   await context.setOffline(true);
   await press(button('Edit mark 8, entered position 3'));await press(key('7'));
   await local(['7','9','10']);
   await press(button('Next Archer'));
   await expect(heading).toHaveText(entries[1].name);
   await press(key('9'));await press(key('9'));await local(['9','9']);
   await press(button('Next Archer'));await expect(heading).toHaveText(entries[2].name);
   await expect(marks).toHaveCount(0);
   await score(7);
   for(const value of ['8','8','10'])await press(key(value));
   await local(['8','8','10']);
   expect(await records()).toEqual([original]);

   // A different person is assigned only to correct the original record.
   const judge=await other.newPage();
   await login(judge,official);
   const exposed=await snapshot(judge.request);
   expect(exposed.grants).toHaveLength(1);
   expect(exposed.grants[0]).toMatchObject({actions:['correct'],entryIds:[entries[0].id],keeperId:scorer.user.id});
   if(await button('Toggle navigation',judge).isVisible())await press(button('Toggle navigation',judge));
   await press(button('Paper & photos',judge));
   await box('Event',judge).selectOption(event.id);
   await box('Received record to correct',judge).selectOption(original.id);
   const review=judge.getByRole('region',{name:'Review scores',exact:true});
   const alternatives=review.getByRole('region',{name:'Conflicting scores',exact:true});
   await expect(alternatives).toHaveCount(0);
   const reason=review.getByRole('textbox',{name:'Correction reason',exact:true});
   const apply=review.getByRole('button',{name:'Apply correction',exact:true});
   const edit='The scorer reported a six for the last arrow.';
   const resolution='Reviewed both versions with the scorer. Keep the confirmed six.';
   async function correct(why:string){
    await expect(apply).toBeDisabled();
    await reason.fill(why);
    await expect(apply).toBeEnabled();
    const result=judge.waitForResponse(r=>r.url()===origin+'/api/corrections'&&r.request().method()==='POST');
    await press(apply);
    const response=await result;
    expect(response.status()).toBe(200);
    return (await response.json()).score as ScoreEnd;
   }
   await box('Arrow 3',judge).selectOption('6');
   const online=await correct(edit);
   expect(online).toMatchObject({id:original.id,revision:4,actorId:official.user.id,keeperId:scorer.user.id,conflict:false});
   expect(symbols(online)).toEqual(['10','9','6']);

   await login(page,scorer,true);
   await expect(heading).toHaveText(entries[7].name);
   await local(['8','8','10']);
   await score(1);await local(['9','9']);
   await score(0);await local(['7','9','10']);

   // On desktop the Worker commits the actual operations but its first
   // response never reaches the app. Observe the retry without faking a receipt.
   const loseReply=info.project.name==='desktop-chromium';
   let lost:OperationReceipt[]=[];
   const retries:OperationReceipt[]=[];
   if(loseReply){
    await page.route(origin+'/api/operations',async route=>{
     const response=await route.fetch();
     lost=(await response.json()).receipts;
     await route.abort('failed');
    },{times:1});
    page.on('response',async response=>{
     if(response.url()===origin+'/api/operations'&&response.ok())retries.push(...(await response.json()).receipts);
    });
   }
   await context.setOffline(false);
   await expect(status).toContainText('Needs review',{timeout:25000});
   await expect(marks).toHaveText(['7','9','10']);
   await expect(key('4')).toBeDisabled();
   await score(1);await expect(status).toContainText('2 of 3 arrows · Received by server');
   await score(7);await expect(status).toContainText('Complete · Received by server');
   const received=await records();
   expect(received).toHaveLength(3);
   const conflict=received.find(s=>s.entryId===entries[0].id)!;
   expect(conflict).toMatchObject({id:original.id,conflict:true,revision:4,actorId:official.user.id,marks:online.marks});
   for(const [index,expected] of [[1,['9','9']],[7,['8','8','10']]] as const){
    const row=received.find(s=>s.entryId===entries[index].id)!;
    expect(row).toMatchObject({end:1,revision:expected.length,keeperId:scorer.user.id,actorId:scorer.user.id,slot:'A'});
    expect(symbols(row)).toEqual(expected);
    expect(new Set(row.marks.map(mark=>mark.id)).size).toBe(expected.length);
   }
   await openSaved();
   const disputed=saved.getByRole('article').filter({hasText:entries[0].name});
   await expect(saved.getByRole('article')).toHaveCount(1);
   await expect(disputed).toContainText('10 · 9 · 7');
   await expect(reviewed).toHaveCount(0);
   await expect(button('Use reviewed score')).toHaveCount(0);
   const evidence=await originalOperation(disputed);
   expect(evidence.status).toBe('conflict');
   expect(evidence.operation).toMatchObject({grantId:grant.id,entryId:entries[0].id,keeperId:scorer.user.id,end:1,baseRevision:3,predecessorId:original.lastOperationId});
   if(loseReply){
    expect(lost.filter(r=>r.status==='conflict')).toMatchObject([{operationId:evidence.operation.id,conflictingRevision:online.revision}]);
    expect(lost).toContainEqual(expect.objectContaining({status:'received'}));
    for(const receipt of lost){
     const expected=receipt.status==='received'?{...receipt,status:'duplicate'}:receipt;
     expect(retries).toContainEqual(expect.objectContaining(expected));
    }
   }
   await closeSaved();
   await score(0);

   await judge.bringToFront();
   await expect(review).toContainText('Conflicting edits',{timeout:20000});
   await expect(box('Arrow 3',judge)).toHaveValue('6');
   await expect(alternatives).toBeVisible();
   await expect(alternatives).toContainText('Current score');
   await expect(alternatives).toContainText('10 · 9 · 6');
   await expect(alternatives).toContainText('Other version');
   await expect(alternatives).toContainText('10 · 9 · 7');
   await capture(alternatives,'50-review-conflict');
   const decided=await correct(resolution);
   await expect(alternatives).toHaveCount(0);
   expect(decided).toMatchObject({id:original.id,conflict:false,revision:5,actorId:official.user.id,keeperId:scorer.user.id,marks:online.marks});
   await page.bringToFront();
   await openSaved();
   await expect(reviewed).toBeVisible({timeout:20000});
   await expect(reviewed).toContainText('On this device');
   await expect(reviewed).toContainText('After review');
   await expect(reviewed).toContainText('10 · 9 · 7');
   await expect(reviewed).toContainText('10 · 9 · 6');
   await expect(button('Use reviewed score')).toBeEnabled();
   await closeSaved();
   await expect(status).toContainText('Needs review');
   await expect(marks).toHaveText(['7','9','10']);

   // Keep a different archer's edit queued. The decision is already on this
   // device, but a restart must never treat it as consent to replace an end.
   await context.setOffline(true);
   await score(1);
   await press(key('8'));await local(['8','9','9']);
   await login(page,scorer,true);
   await expect(heading).toHaveText(entries[1].name);
   await local(['8','9','9']);
   await score(0);
   await expect(status).toContainText('Needs review');
   await expect(marks).toHaveText(['7','9','10']);
   await openSaved();
   await expect(saved.getByRole('article')).toHaveCount(2);
   expect(await originalOperation(disputed)).toEqual(evidence);
   const unfinished=saved.getByRole('article').filter({hasText:entries[1].name});
   const pending=await originalOperation(unfinished);
   expect(pending.status).toBe('pending');
   expect(pending.operation).toMatchObject({entryId:entries[1].id,baseRevision:2,grantId:grant.id});
   await expect(unfinished.getByRole('button',{name:'Use reviewed score'})).toHaveCount(0);
   await capture(disputed,'51-conflicting-arrows');
   await press(button('Use reviewed score'));
   await expect(button('Confirm reviewed score')).toBeEnabled();
   await capture(disputed,'52-confirm-review');
   await press(reviewed.getByRole('button',{name:'Cancel',exact:true}));
   await expect(button('Confirm reviewed score')).toHaveCount(0);
   await expect(button('Use reviewed score')).toBeEnabled();
   expect(await originalOperation(disputed)).toEqual(evidence);
   expect(await originalOperation(unfinished)).toEqual(pending);
   await press(button('Use reviewed score'));
   await press(button('Confirm reviewed score'));
   await expect(disputed).toHaveCount(0);
   await expect(unfinished).toContainText('9 · 9 · 8');
   await closeSaved();
   await expect(status).toContainText('Received by server');
   await expect(marks).toHaveText(['6','9','10']);
   await login(page,scorer,true);
   await expect(heading).toHaveText(entries[0].name);
   await expect(status).toContainText('Received by server');
   await expect(marks).toHaveText(['6','9','10']);
   await openSaved();
   await expect(saved.getByRole('article')).toHaveCount(1);
   expect(await originalOperation(unfinished)).toEqual(pending);
   await closeSaved();
   await score(1);await local(['8','9','9']);
   expect((await records()).find(s=>s.entryId===entries[1].id)).toEqual(received.find(s=>s.entryId===entries[1].id));

   await context.setOffline(false);
   await expect(status).toContainText('Complete · Received by server',{timeout:20000});
   await device();
   await expect(page.getByRole('status',{name:'Delivery status'})).toContainText('All changes synced');
   await press(button('Close device status'));
   // The retained original receives its own conflict receipt on replay. It
   // cannot reopen the dispute or add a sixth scoring revision.
   const replay=await page.request.post('/api/operations',{headers:{Origin:origin},data:{operations:[evidence.operation]}});
   expect(replay.status()).toBe(200);
   expect((await replay.json()).receipts).toMatchObject([{status:'conflict',operationId:evidence.operation.id,conflictingRevision:online.revision}]);
   const final=await records();
   expect(final).toHaveLength(3);
   expect(final.find(s=>s.id===original.id)).toMatchObject({revision:5,conflict:false,marks:decided.marks,lastOperationId:decided.lastOperationId});
   expect(final.find(s=>s.entryId===entries[1].id)).toMatchObject({revision:3,marks:pending.operation.marks,lastOperationId:pending.operation.id});
   expect(final.find(s=>s.entryId===entries[7].id)).toEqual(received.find(s=>s.entryId===entries[7].id));
   const log=await judge.request.get(history);expect(log.status()).toBe(200);
   const {rows}=await log.json() as ScoreHistoryPage;
   expect(rows.map(row=>row.revision)).toEqual([5,4,3,2,1]);
   expect(rows.find(r=>r.revision===3)).toMatchObject({actor:scorer.user.name,symbols:['10','9','8']});
   for(const [revision,why] of [[4,edit],[5,resolution]] as const)expect(rows.find(r=>r.revision===revision)).toMatchObject({
    keeper:scorer.user.name,actor:official.user.name,reason:why,symbols:['10','9','6']});
  }finally{await context.setOffline(false);await other.close();}
 });
});
