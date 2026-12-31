import {expect,request,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Person,Preset,ScoreOperation,User} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';

test.use({trace:'off',screenshot:'off',video:'off',timezoneId:'America/Los_Angeles'});
const id=()=>crypto.randomUUID();

// The owner, initial roster and invited account are fixtures. Create the group
// and grant, score and end access using the two signed-in browsers.
async function prepare(client:APIRequestContext,origin:string){
 async function post<T>(path:string,data:object){
  const r=await client.post('/api/'+path,{headers:{Origin:origin},data});
  expect(r.status(),path).toBe(200);
  return r.json() as Promise<T>;
 }
 async function create<T>(kind:string,item:T){
  return (await post<{item:T}>('admin/'+kind,{item})).item;
 }
 const account={name:'River Hart',email:id()+'@example.test',password:id()+'6Jr!'};
 const {token}=await post<{token:string}>('admin/invites',{name:account.name,email:account.email,roles:['scorer']});
 const member=await request.newContext({baseURL:origin});
 let user:User;
 try{
  const joined=await member.post('/api/invites/accept',{headers:{Origin:origin},data:{...account,token}});
  expect(joined.status()).toBe(200);
  user=(await joined.json()).user;
 }finally{await member.dispose();}
 const preset=await create<Preset>('presets',{...defaultPreset,id:id(),name:'Indoor practice',ends:3,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'single'});
 const event=await create<Event>('events',{id:id(),name:'Saturday practice',date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',
  presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const entries:Entry[]=[];
 for(const [name,bow] of [['Maya Reed','Recurve'],['Casey Turner','Compound']]){
  const archer=await create<Person>('people',{id:id(),name,bowTypes:[bow],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:id(),eventId:event.id,archerId:archer.id,name,archerNumber:String(40+entries.length),bow,division:'Open',
   distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false}));
 }
 return {account,user,event,entries};
}

test('grant scoring for one entry in a numbered group and remove access while the scorer is offline',async({page,browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,emptyOrigin:origin},info)=>{
 await withMobileOwner(origin,async client=>{
  const {account,user,event,entries:[maya,casey]}=await prepare(client,origin);
  const snapshot=async(api=client)=>(await (await api.get(origin+'/api/bootstrap')).json()) as Bootstrap;
  const context=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,timezoneId:'America/Los_Angeles'});
  try{
   const device=await context.newPage();
   const press=(target:Locator)=>hasTouch?target.tap():target.click();
   const button=(name:string,view=page)=>view.getByRole('button',{name,exact:true});
   const box=(name:string)=>page.getByRole('combobox',{name,exact:true});
   const nav=(section:string,name:string)=>page.getByRole('navigation',{name:section,exact:true}).getByRole('button',{name,exact:true});
   async function signIn(view:Page,login:{email:string;password:string}){
    view.setDefaultTimeout(15000);
    await view.bringToFront();await view.goto(origin);
    await view.getByLabel('Email',{exact:true}).fill(login.email);
    await view.getByLabel('Password',{exact:true}).fill(login.password);
    await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
    await expect(view.locator('.topbar')).toBeVisible();
   }
   async function screenshot(panel:Locator,file:string){
    expect(await panel.innerText()).not.toMatch(/@|[a-f0-9]{8}-[a-f0-9]{4}-|time slot|authenticated entering|ISO time|earlier dates/i);
    const overflow=await panel.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth,-el.getBoundingClientRect().left,el.getBoundingClientRect().right-innerWidth));
    expect(overflow).toBeLessThanOrEqual(1);
    const undersized=await panel.evaluate(el=>[...el.querySelectorAll('button,select,input,summary')]
     .map(control=>control.matches('[type=checkbox]')?control.closest('label')!:control)
     .filter(control=>control.getClientRects().length>0)
     .filter(control=>control.getBoundingClientRect().height<43.99||control.getBoundingClientRect().width<43.99)
     .map(control=>control.tagName));
    expect(undersized).toEqual([]);
    await panel.screenshot({path:info.outputPath(file+'.png'),scale:'css',animations:'disabled'});
   }
   await signIn(page,owner);
   if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
   await press(nav('Main navigation','Clubs'));await press(nav('Administration sections','Advanced settings'));
   await press(nav('Advanced administration sections','Groups'));
   const number=page.getByRole('spinbutton',{name:'Group number',exact:true});
   await number.fill('6');
   await expect(box('Lane').locator('option:checked')).toHaveText('No lane');
   const details=page.getByRole('form',{name:'Group details'});
   await expect(details.getByLabel(/time\s*slot|lane time|group time/i)).toHaveCount(0);
   await expect(details.locator('input[type="time"],input[type="datetime-local"]')).toHaveCount(0);
   await press(page.getByRole('checkbox',{name:/Maya Reed/}));
   await press(page.getByRole('checkbox',{name:/Casey Turner/}));
   await screenshot(page.getByRole('form',{name:'Group details'}),'56-numbered-group');
   await press(button('Save group'));
   await expect.poll(async()=>(await snapshot()).groups[0]?.name).toBe('Group 6');
   const initial=await snapshot(),group=initial.groups[0];
   expect(group.laneId).toBeNull();
   expect(initial.entries.every(e=>e.groupId===group.id&&e.laneId===null)).toBe(true);
   await press(nav('Advanced administration sections','Scoring access'));
   await expect(page.getByRole('checkbox',{name:/revoke|remove access/i})).toHaveCount(0);
   await expect(button('Remove access')).toHaveCount(0);
   await box('Member').selectOption(user.id);
   await expect(page.getByRole('checkbox',{name:'Record scores'})).toBeChecked();
   await press(page.getByRole('checkbox',{name:/Maya Reed/}));
   await box('Recording method').selectOption('paper');
   await expect(box('Original scorer')).toHaveValue('');
   await expect(button('Save access')).toBeDisabled();
   await box('Original scorer').selectOption(maya.archerId);
   await expect(button('Save access')).toBeDisabled();
   await expect(page.getByText('Choose someone else to score this archer’s paper card.')).toBeVisible();
   await box('Original scorer').selectOption(casey.archerId);
   await expect(button('Save access')).toBeEnabled();
   await box('Recording method').selectOption('digital');
   await expect(box('Original scorer')).toHaveCount(0);
   const ends=page.getByLabel('Access ends',{exact:true});
   await expect(ends).toHaveAttribute('type','datetime-local');
   // The browser's time zone differs from the UTC timestamps on the wire.
   const instant=await ends.evaluate(el=>new Date((el as HTMLInputElement).value).toISOString());
   expect(Date.parse(instant)).toBeGreaterThan(Date.now()+60000);
   await screenshot(page.getByRole('form',{name:'Scoring assignment'}),'57-one-archer');
   await press(button('Save access'));
   await expect.poll(async()=>(await snapshot()).grants.length).toBe(1);
   const grant=(await snapshot()).grants[0];
   expect(grant).toMatchObject({eventId:event.id,roundId:event.id,userId:user.id,keeperId:user.id,entryIds:[maya.id],actions:['score'],revoked:false,slot:'A'});
   expect(Date.parse(grant.expiresAt)).toBe(Date.parse(instant));
   await signIn(device,account);
   const open=device.getByRole('button',{name:/^(Open|Resume) scoring$/});
   const card=device.locator('.score-card'),saved=card.getByRole('status',{name:'Current end save status'});
   const keypad=card.getByRole('group',{name:'Arrow value keypad'});
   await expect(open.or(card)).toBeVisible();
   if(await open.isVisible())await press(open);
   await expect(card.locator('h2')).toHaveText(maya.name);
   expect((await snapshot(device.request)).entries.map(e=>e.id)).toEqual([maya.id]);
   await press(keypad.getByRole('button',{name:'9',exact:true}));
   await expect(saved).toContainText('Received by server',{timeout:20000});
   const initialScore=(await snapshot()).scores[0];
   expect(initialScore).toMatchObject({keeperId:user.id,actorId:user.id,entryId:maya.id,revision:1});
   expect(initialScore.marks.map(m=>m.symbol)).toEqual(['9']);
   await context.setOffline(true);
   await press(keypad.getByRole('button',{name:'8',exact:true}));
   await expect(saved).toContainText('Saved on this device');
   await expect(card.getByLabel('Current end marks').getByRole('button')).toHaveText(['8','9']); // The keypad sorts the display. The saved operation below keeps input order.

   await page.bringToFront();
   await box('Assignment').selectOption(grant.id);
   await expect(button('Remove access')).toBeVisible();
   const draftTime=await ends.evaluate(el=>{
    const local=new Date((el as HTMLInputElement).value);
    return new Date(local.getTime()+(120-local.getTimezoneOffset())*60000).toISOString().slice(0,16);
   });
   await ends.fill(draftTime);
   await press(button('Remove access'));
   await press(button('Cancel'));
   expect((await snapshot()).grants[0].revoked).toBe(false);
   await expect(ends).toHaveValue(draftTime);
   // A change made in the editor must not grant anything during removal.
   await press(page.getByRole('checkbox',{name:/Casey Turner/}));
   await press(button('Remove access'));
   await expect(button('Confirm removal')).toBeVisible();
   await screenshot(page.getByRole('group',{name:'Remove scoring access'}),'58-remove-access');
   await press(button('Confirm removal'));
   await expect.poll(async()=>(await snapshot()).grants[0].revoked).toBe(true);
   const ended=(await snapshot()).grants[0];
   expect(ended.entryIds).not.toContain(casey.id);
   expect(ended).toMatchObject({entryIds:[maya.id],expiresAt:grant.expiresAt,keeperId:user.id});
   await expect(button('Remove access')).toHaveCount(0);
   await expect(button('New assignment')).toBeVisible();
   await expect(ends).toBeDisabled();
   await press(button('New assignment'));
   await expect(box('Assignment')).toHaveValue('');
   await expect(page.getByRole('checkbox',{name:/Casey Turner/})).not.toBeChecked();
   await expect(page.getByRole('checkbox',{name:/Maya Reed/})).not.toBeChecked();

   await device.bringToFront();
   await context.setOffline(false);
   await expect(keypad).toHaveCount(0,{timeout:22000});
   const denied=await snapshot(device.request);
   expect(denied.entries).toHaveLength(0);expect(denied.scores).toHaveLength(0);
   const checkPending=async(capture=false)=>{
    await press(device.locator('.connection'));
    await expect(device.locator('.device-health')).toContainText('Your scoring access ended.');
    await press(button('Review saved work',device));
    const panel=device.getByRole('region',{name:'Saved work review'});
    const article=panel.getByRole('article');
    await expect(article).toContainText('9 · 8');
    await expect(article).toContainText('Show this score to the organizer.');
    await expect(article).not.toContainText(maya.name);
    if(capture)await screenshot(panel,'59-saved-after-removal');
    await press(article.getByText('Saved details',{exact:true}));
    const details=JSON.parse(await article.locator('pre').innerText()) as {status:string;operation:ScoreOperation};
    expect(details.status).toBe('rejected');
    expect(details.operation).toMatchObject({keeperId:user.id,grantId:grant.id,baseRevision:1,entryId:maya.id});
    return details.operation;
   };
   const pending=await checkPending(true);
   await device.reload();await expect(device.locator('.topbar')).toBeVisible();
   expect(await checkPending()).toEqual(pending);
   expect((await snapshot()).scores).toEqual([initialScore]);
  }finally{await context.close();}
 });
});

test('expiring offline must stop input before it can land on a different archer',async({page,context,hasTouch,emptyOrigin:origin})=>{
 await withMobileOwner(origin,async client=>{
  const {account,user,event,entries}=await prepare(client,origin);
  const ids=[id(),id()].sort(),now=Date.now();
  for(const [index,entry] of entries.entries()){
   const item={id:ids[index],eventId:event.id,roundId:event.id,userId:user.id,keeperId:user.id,keeperName:user.name,mode:'digital',slot:'A',
    entryIds:[entry.id],actions:['score'],revoked:false,expiresAt:new Date(now+(index?3600:180)*1000).toISOString()};
   const result=await client.post('/api/admin/grants',{headers:{Origin:origin},data:{item}});
   expect(result.status()).toBe(200);
  }
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const press=(target:Locator)=>hasTouch?target.tap():target.click();
  await page.clock.install({time:new Date(now)});
  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(account.email);
  await page.getByLabel('Password',{exact:true}).fill(account.password);
  await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
  const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  const card=page.locator('.score-card'),keypad=card.getByRole('group',{name:'Arrow value keypad'});
  await expect(open.or(card)).toBeVisible();
  if(await open.isVisible())await press(open);
  await expect(card.locator('h2')).toHaveText(entries[0].name);
  const menu=button('Change scoring context');
  if(await menu.isVisible())await press(menu);
  const assignments=page.getByRole('combobox',{name:'Scoring assignment',exact:true});
  await expect(assignments).toBeVisible();
  await expect(assignments.locator('option')).toHaveText(['Maya Reed #40 · Single record','Casey Turner #41 · Single record']);
  await expect(card.locator('.active-archer')).toContainText('Single record');
  if(await menu.isVisible())await press(menu);
  await context.setOffline(true);
  await press(keypad.getByRole('button',{name:'8',exact:true}));
  await expect(card.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
  // Advance only the scorer's clock. No network event or navigation should be
  // needed to retire this keypad. The server still considers this grant live.
  await page.clock.fastForward(181000);
  await expect(page.getByRole('heading',{name:'This assignment ended'})).toBeVisible();
  await expect(keypad).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(entries[1].name);
  await press(button('Back to home'));
  await press(open);
  await expect(card.locator('h2')).toHaveText(entries[1].name);
  await expect(card.getByLabel('Current end marks').getByRole('button')).toHaveCount(0);
  await press(page.locator('.connection'));
  await press(button('Review saved work'));
  const saved=page.getByRole('region',{name:'Saved work review'}).getByRole('article');
  await expect(saved).toHaveCount(1);
  await press(saved.getByText('Saved details',{exact:true}));
  const pending=JSON.parse(await saved.locator('pre').innerText()) as {status:string;operation:ScoreOperation};
  expect(pending.status).toBe('pending');
  expect(pending.operation).toMatchObject({keeperId:user.id,grantId:ids[0],entryId:entries[0].id});
  expect(pending.operation.marks.map(m=>m.symbol)).toEqual(['8']);
  await context.setOffline(false);
  await expect.poll(async()=>((await (await client.get('/api/bootstrap')).json()) as Bootstrap).scores.map(s=>[s.entryId,s.marks.map(m=>m.symbol)]),{timeout:16000})
   .toEqual([[entries[0].id,['8']]]);
 });
});

test('Advanced settings respects the event host and preserves the policy through a failed lookup',async({page,emptyOrigin:origin,hasTouch})=>{
 await withMobileOwner(origin,async client=>{
  const {event}=await prepare(client,origin);
  const boot=async()=>await (await client.get('/api/bootstrap')).json() as Bootstrap;
  const managed=id(),headers={Origin:origin};
  const added=await client.post('/api/event-management/configuration',{headers,data:{
   id:managed,commandId:id(),expectedGeneration:(await boot()).generation,expectedVersion:0,reason:'Evening practice',
   definition:{name:'Evening practice',date:event.date,timezone:event.timezone,presetId:event.presetId,presetVersion:1,recordPolicy:'single',allowSelfScoring:true},
   host:{kind:'independent',name:'Range organizer'},registrationOpen:false}});
  expect(added.status()).toBe(200);
  page.setDefaultTimeout(12000);
  const press=(control:Locator)=>hasTouch?control.tap():control.click();
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const nav=(label:string,name:string)=>page.getByRole('navigation',{name:label,exact:true}).getByRole('button',{name,exact:true});
  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
  await expect(page.locator('.topbar')).toBeVisible();
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(nav('Main navigation','Clubs'));
  await press(nav('Administration sections','Advanced settings'));
  await press(nav('Advanced administration sections','Events'));
  const select=page.getByRole('combobox',{name:'Choose an event',exact:true});
  const policy=page.getByRole('checkbox',{name:'Allow self-scoring',exact:true});
  await expect(policy).not.toBeChecked();
  await select.selectOption(managed);
  await expect(policy).toBeChecked();await expect(policy).toBeDisabled();
  await expect(page.getByText('Change this in Events → Event details.')).toBeVisible();
  // Stop the network for this device, including requests intercepted by a service worker.
  await page.context().setOffline(true);
  await select.selectOption(event.id);
  await expect(page.getByText('Couldn’t check this setting.')).toBeVisible();
  await expect(policy).not.toBeChecked();await expect(policy).toBeDisabled();
  await page.context().setOffline(false);
  await press(button('Try again'));
  await expect(policy).toBeEnabled();await press(policy.locator('..'));
  await expect(policy).toBeChecked();await press(button('Save event'));
  await expect.poll(async()=>(await boot()).events.find(e=>e.id===event.id)?.allowSelfScoring).toBe(true);
  const result=await boot();
  expect(result.events.find(e=>e.id===managed)?.allowSelfScoring).toBe(true);
  expect(result.grants).toHaveLength(0);
 });
});
