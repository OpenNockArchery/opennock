import {expect,type Locator,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import {audienceSettings} from '../../src/domain/audiences';
import type {Bootstrap} from '../../src/domain/types';
import {openSection} from './progress-fixture';

// Routes hold a response here, so the service worker must not own the fetches.
test.use({serviceWorkers:'block',trace:'off',screenshot:'off',video:'off'});
async function signIn(page:Page,origin:string,touch:boolean){
 await page.goto(origin);
 await page.getByLabel('Email',{exact:true}).fill(owner.email);
 await page.getByLabel('Password',{exact:true}).fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,touch);
 await expect(page.locator('.topbar')).toBeVisible();
}
test('forms left while saving stay separate and recover from full storage',async({page,emptyOrigin:origin},info)=>{
 page.setDefaultTimeout(16000);
 const touch=!!info.project.use.hasTouch,press=async(target:Locator)=>touch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const eventId='reopened-event',clubId='reopened-club',person={id:'reopened-archer',name:'Sam Rivers',bowTypes:['Recurve'],fields:{},coachIds:[] as string[],guardianIds:[]};
 await withMobileOwner(origin,async client=>{
  const boot=await (await client.get('/api/bootstrap')).json() as Bootstrap;
  const create=async(collection:string,item:unknown)=>expect((await client.post('/api/admin/'+collection,{headers:{Origin:origin},data:{item}})).status(),collection).toBe(200);
  await create('presets',{...defaultPreset,id:'reopened-format',name:'Reopened format'});
  const club=await client.post('/api/clubs',{headers:{Origin:origin},data:{commandId:crypto.randomUUID(),id:clubId,expectedGeneration:boot.generation,expectedVersion:0,definition:{name:'North Archers',active:true},reason:'Create club.'}});expect(club.status(),await club.text()).toBe(200);
  await create('people',{...person,coachIds:[boot.user.id]});
  await create('events',{id:eventId,name:'Reopened event',date:'2026-11-24',timezone:'UTC',status:'active',presetId:'reopened-format',presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 });
 await signIn(page,origin,touch);
 const snapshot=async():Promise<Bootstrap>=>(await page.request.get(origin+'/api/bootstrap')).json();
 const visit=async(name:string)=>{if(!await button(name).isVisible())await press(button('Toggle navigation'));await press(button(name));};

 // Leave while the first goal is still being saved, come back, then add another.
 const details=page.getByRole('textbox',{name:'Goal details',exact:true});
 const openGoals=async()=>{await visit('Coaching');await page.getByRole('combobox',{name:'Archer',exact:true}).selectOption(person.id);await openSection(page,'Goals');await expect(details).toBeVisible();};
 const describe=async(text:string)=>{
  await page.getByRole('combobox',{name:'Goal type',exact:true}).selectOption('process');
  await page.getByRole('spinbutton',{name:'Target',exact:true}).fill('3');
  await page.getByLabel('Goal start date',{exact:true}).fill('2026-01-01');await page.getByLabel('Due date',{exact:true}).fill('2026-12-31');
  await page.getByRole('textbox',{name:'Goal evidence unit',exact:true}).fill('sessions');await details.fill(text);
 };
 await openGoals();await describe('First goal');
 let release!:()=>void,held=false;const wait=new Promise<void>(resolve=>{release=resolve;});
 await page.route('**/api/goals',async route=>{const response=await route.fetch();held=true;await wait;await route.fulfill({response});});
 await press(button('Add goal'));await expect.poll(()=>held).toBe(true);
 await visit('Results');await openGoals();await expect(details).toHaveValue('First goal');await expect(details).toBeDisabled();
 release();await expect(details).toHaveValue('');await expect(details).toBeEnabled();await page.unroute('**/api/goals');
 const chooser=page.getByRole('combobox',{name:'Goal to create or revise',exact:true}),texts=async()=>(await snapshot()).goals.map(goal=>goal.text).sort();
 await describe('Second goal');await press(button('Add goal'));await expect.poll(texts).toEqual(['First goal','Second goal']);
 await expect(chooser.locator('option:checked')).toContainText('Second goal');

 // A retry confirms a goal while its first request is still open.
 await chooser.selectOption('');await describe('Third goal');
 let open=0,late=0,finish!:()=>void;const first=new Promise<void>(resolve=>{finish=resolve;});
 await page.route('**/api/goals',async route=>{const response=await route.fetch();const own=++open;if(own===1)await first;await route.fulfill({response});if(own===1)late++;});
 await press(button('Add goal'));await expect.poll(()=>open).toBe(1);
 await visit('Results');await openGoals();await press(button('Retry goal receipt'));
 await expect(chooser.locator('option:checked')).toContainText('Third goal');
 await chooser.selectOption('');await expect(details).toHaveValue('');finish();await expect.poll(()=>late).toBe(1);
 await describe('Fourth goal');await press(button('Add goal'));await expect.poll(texts).toEqual(['First goal','Fourth goal','Second goal','Third goal']);
 await expect(chooser.locator('option:checked')).toContainText('Fourth goal');

 // Someone who has moved to another goal stays there when the new one arrives.
 await chooser.selectOption('');await describe('Late goal');let seen=false,answer!:()=>void;const pause=new Promise<void>(resolve=>{answer=resolve;});
 await page.route('**/api/goals',async route=>{const response=await route.fetch();seen=true;await pause;await route.fulfill({response});});
 await press(button('Add goal'));await expect.poll(()=>seen).toBe(true);await chooser.selectOption({label:'First goal · process'});if(await button('Edit goal').isVisible())await press(button('Edit goal'));await details.fill('First goal, revised');
 answer();await expect(chooser.locator('option').filter({hasText:'Late goal'})).toHaveCount(1);await expect(chooser.locator('option:checked')).toContainText('First goal');await expect(details).toHaveValue('First goal, revised');

 // So does someone who has started a new goal while a change to an existing one is saved.
 let changed=false,confirm!:()=>void;const reply=new Promise<void>(resolve=>{confirm=resolve;});
 await page.route('**/api/goals',async route=>{const response=await route.fetch();changed=true;await reply;await route.fulfill({response});});
 await press(button('Save goal'));await expect.poll(()=>changed).toBe(true);await chooser.selectOption('');await describe('Typed meanwhile');
 confirm();await expect(chooser.locator('option').filter({hasText:'First goal, revised'})).toHaveCount(1);await expect(chooser).toHaveValue('');await expect(details).toHaveValue('Typed meanwhile');

 // The goal is saved but the page can't load it yet.
 await chooser.selectOption('');await describe('Fifth goal');
 let failed=0;await page.route('**/api/bootstrap',route=>{failed++;return route.abort('failed');});
 await press(button('Add goal'));await expect.poll(()=>failed).toBeGreaterThan(0);await expect(details).toHaveValue('');await expect(details).toBeEnabled();await page.unroute('**/api/bootstrap');
 await details.fill('Sixth goal');await page.evaluate(()=>window.dispatchEvent(new Event('online')));await expect(chooser.locator('option').filter({hasText:'Fifth goal'})).toHaveCount(1);
 await expect(chooser).toHaveValue('');await expect(details).toHaveValue('Sixth goal');await describe('Sixth goal');await press(button('Add goal'));
 await expect.poll(async()=>(await texts()).length).toBe(7);expect(await texts()).toEqual(expect.arrayContaining(['Fifth goal','Sixth goal']));
 for(const goal of (await snapshot()).goals)expect((goal as typeof goal&{history:unknown[]}).history,goal.text).toHaveLength(goal.text==='First goal, revised'?2:1);

 // A saved comparison whose reply was lost can be retried after the club roster becomes unavailable.
 const tracker=page.getByRole('region',{name:'Saved comparisons and team tracker'}),retry=button('Retry comparison save');
 await openSection(page,'Team tracker');await page.getByRole('combobox',{name:'Archer group',exact:true}).selectOption('club:'+clubId);
 await press(tracker.getByText('Comparison settings',{exact:true}));await tracker.getByRole('textbox',{name:'Comparison name',exact:true}).fill('Club review');
 const views='**/api/coaching/views',roster='**/api/coaching/club-roster?*';
 await page.route(views,async route=>{await route.fetch();await route.abort('failed');});
 await press(button('Save comparison view'));await expect(retry).toBeEnabled();await page.unroute(views);
 await page.route(roster,route=>route.fulfill({status:403,json:{error:'No access.'}}));
 await visit('Results');await openGoals();await openSection(page,'Team tracker');await expect(tracker.getByText(/Club roster unavailable/).first()).toBeVisible();
 await expect(retry).toBeEnabled();await press(retry);
 await expect(page.getByRole('combobox',{name:'Saved comparison view',exact:true}).locator('option:checked')).toHaveText('Club review');await page.unroute(roster);

 // Storage refuses the saved command, then recovers after the organizer has left and returned.
 const settings=page.getByRole('form',{name:'Audience settings',exact:true}),sharing=settings.getByLabel('Spectator sharing',{exact:true});
 const openSettings=async()=>{await visit('Results');await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(eventId);await expect(settings).toBeVisible();};
 const failure=settings.getByRole('alert').filter({hasText:'Could not keep this change'});
 const failSaves=(on:boolean)=>page.evaluate(on=>{
  const w=window as any;w.__transaction??=IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction=on?function(this:IDBDatabase,...args:any[]){if(args[1]==='readwrite')throw new DOMException('Device storage is unavailable','UnknownError');return w.__transaction.apply(this,args);} as any:w.__transaction;
 },on);
 await openSettings();const before=await sharing.isChecked();await sharing.setChecked(!before);await expect(button('Save audience settings')).toBeEnabled();
 await failSaves(true);await press(button('Save audience settings'));await expect(failure).toBeVisible();await failSaves(false);
 await visit('Coaching');await openSettings();await expect(failure).toBeVisible();
 await press(button('Retry audience settings receipt'));await expect(failure).toHaveCount(0);await expect(button('Save audience settings')).toBeEnabled();
 await expect(sharing).toBeChecked({checked:!before});
 expect(audienceSettings((await snapshot()).events.find(event=>event.id===eventId)!).spectatorSharing).toBe(!before);
});
test('a practice setup left behind cannot replace the next one',async({page,emptyOrigin:origin},info)=>{
 page.setDefaultTimeout(16000);
 const touch=!!info.project.use.hasTouch,press=async(target:Locator)=>touch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true}),archer=(name:string)=>page.getByRole('checkbox',{name,exact:true});
 await withMobileOwner(origin,async client=>{
  for(const name of ['Sam Rivers','Alex Moss'])expect((await client.post('/api/admin/people',{headers:{Origin:origin},data:{item:{id:crypto.randomUUID(),name,bowTypes:['Compound'],fields:{},coachIds:[],guardianIds:[]}}})).status()).toBe(200);
 });
 await signIn(page,origin,touch);
 const visit=async(name:string)=>{if(!await button(name).isVisible())await press(button('Toggle navigation'));await press(button(name));};
 await press(button('Set up a practice'));await press(button('Continue without a club'));
 await press(archer('Sam Rivers'));await press(button('Continue with 1 archer'));
 await page.getByLabel('Distance',{exact:true}).fill('18');
 let held=0,release!:()=>void,done=0;const wait=new Promise<void>(resolve=>{release=resolve;});
 await page.route('**/api/**',async route=>{
  if(route.request().method()!=='POST'||/scorers$/.test(new URL(route.request().url()).pathname))return route.fallback();
  held++;const response=await route.fetch();await wait;await route.fulfill({response});done++;
 });
 await expect(button('Start scoring')).toBeEnabled();await press(button('Start scoring'));await expect.poll(()=>held).toBe(1);
 await visit('Events');await visit('Home');await press(button('Set up a practice'));
 await press(page.getByText('Other options',{exact:true}));await press(button('Start another practice'));
 await press(archer('Alex Moss'));await expect(button('Continue with 1 archer')).toBeEnabled();
 release();await expect.poll(()=>done).toBe(1);await page.waitForTimeout(500);
 expect(held).toBe(1);await expect(archer('Alex Moss')).toBeChecked();await expect(archer('Sam Rivers')).not.toBeChecked();
 await press(button('Continue with 1 archer'));await expect(page.getByLabel('Distance',{exact:true})).toHaveValue('');
});
test('leaving a practice setup keeps later changes and finished work',async({page,emptyOrigin:origin},info)=>{
 page.setDefaultTimeout(16000);
 const touch=!!info.project.use.hasTouch,press=async(target:Locator)=>touch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 await withMobileOwner(origin,async()=>{});
 await signIn(page,origin,touch);
 const visit=async(name:string)=>{if(!await button(name).isVisible())await press(button('Toggle navigation'));await press(button(name));};
 const leave=async()=>{await visit('Events');await visit('Home');await press(button('Set up a practice'));};
 const hold=async(path:RegExp)=>{
  const state={held:0,done:0,release:()=>{}},wait=new Promise<void>(resolve=>{state.release=resolve;});
  await page.route(path,async route=>{if(route.request().method()!=='POST')return route.fallback();const own=++state.held,response=await route.fetch();if(own===1)await wait;await route.fulfill({response});if(own===1)state.done++;});
  return {...state,get held(){return state.held;},get done(){return state.done;}};
 };
 // Names typed after returning outlast the first preview.
 const name=page.getByLabel('Archer 1',{exact:true});
 await press(button('Set up a practice'));await press(button('Continue without a club'));
 await name.fill('Sam Rivers');await page.getByRole('combobox',{name:'Bow for Sam Rivers',exact:true}).selectOption('Compound');
 const preview=await hold(/\/import\/preview$/);await press(button('Review names'));await expect.poll(()=>preview.held).toBe(1);
 await leave();await press(button('Edit names'));await name.fill('Alex Moss');
 preview.release();await expect.poll(()=>preview.done).toBe(1);await page.waitForTimeout(300);
 await leave();await expect(name).toHaveValue('Alex Moss');
 // A first preview that arrives during the import can't reopen the names for editing.
 const again=await hold(/\/import\/preview$/),adding=await hold(/\/admin\/import$/);await press(button('Review names'));await expect.poll(()=>again.held).toBe(1);
 await leave();await press(button('Retry review'));await press(button('Add 1 archer and continue'));await expect.poll(()=>adding.held).toBe(1);
 again.release();await expect.poll(()=>again.done).toBe(1);await page.waitForTimeout(300);
 await leave();await expect(button('Edit names')).toHaveCount(0);await press(button('Retry saving archers'));
 await expect(page.getByLabel('Distance',{exact:true})).toBeVisible();adding.release();await expect.poll(()=>adding.done).toBe(1);
 expect((await (await page.request.get(origin+'/api/bootstrap')).json() as Bootstrap).people.map(person=>person.name)).toEqual(['Alex Moss']);

 // A distance changed after returning is not replaced by the first setup.
 const distance=page.getByLabel('Distance',{exact:true});
 await distance.fill('18');await expect(button('Start scoring')).toBeEnabled();
 const scorers=await hold(/\/practice-scorers$/);await press(button('Start scoring'));await expect.poll(()=>scorers.held).toBe(1);
 await leave();await distance.fill('30');
 scorers.release();await expect.poll(()=>scorers.done).toBe(1);await page.waitForTimeout(500);
 await expect(distance).toHaveValue('30');await expect(button('Start scoring')).toBeEnabled();
 expect((await (await page.request.get(origin+'/api/bootstrap')).json() as Bootstrap).events).toHaveLength(0);

 // A finished setup stays finished when the first attempt's reply arrives.
 const first=await hold(/\/api\/(?!.*practice-scorers).*$/);await press(button('Start scoring'));await expect.poll(()=>first.held).toBe(1);
 await leave();await press(button('Retry setup'));
 await expect.poll(async()=>(await (await page.request.get(origin+'/api/bootstrap')).json() as Bootstrap).grants.length).toBe(1);
 await expect(page.getByRole('region',{name:'Club setup guide',exact:true})).toHaveCount(0);
 first.release();await expect.poll(()=>first.done).toBe(1);await page.waitForTimeout(500);
 await leave();await expect(page.getByRole('heading',{name:'Your practice is ready',exact:true})).toBeVisible();
});
test('editing a club name never changes whether the club is active',async({page,emptyOrigin:origin},info)=>{
 page.setDefaultTimeout(16000);
 const touch=!!info.project.use.hasTouch,press=async(target:Locator)=>touch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true}),clubId='status-club';
 await withMobileOwner(origin,async client=>{
  const boot=await (await client.get('/api/bootstrap')).json() as Bootstrap;
  const club=await client.post('/api/clubs',{headers:{Origin:origin},data:{commandId:crypto.randomUUID(),id:clubId,expectedGeneration:boot.generation,expectedVersion:0,definition:{name:'North Archers',active:true},reason:'Create club.'}});expect(club.status(),await club.text()).toBe(200);
 });
 await signIn(page,origin,touch);
 if(!await button('Clubs').isVisible())await press(button('Toggle navigation'));await press(button('Clubs'));await press(button('North Archers'));
 const current=async()=>(await (await page.request.get(origin+'/api/clubs/'+clubId)).json()).club as {name:string;active:boolean};
 const editor=page.getByRole('form',{name:'Club details editor',exact:true}),status=page.getByRole('form',{name:'Change club status',exact:true});
 await press(button('Deactivate club').first());await expect(status).toBeVisible();
 await editor.getByLabel('Club name',{exact:true}).fill('South Archers');await press(button('Save club name'));
 await expect.poll(current).toMatchObject({name:'South Archers',active:true});

 // A name typed before the club is deactivated is reviewed against the inactive club.
 await expect(status).toHaveCount(0);await editor.getByLabel('Club name',{exact:true}).fill('East Archers');
 await press(button('Deactivate club').first());await press(status.getByRole('button',{name:'Deactivate club',exact:true}));
 await expect.poll(current).toMatchObject({name:'South Archers',active:false});
 // History left open follows the record as it changes.
 const renamed=page.getByText('Updated club name.',{exact:true});
 await press(page.getByText('History',{exact:true}).first());await expect(renamed).toHaveCount(1);
 await press(editor.getByRole('button',{name:'Check latest details',exact:true}));await press(button('Save club name'));
 await expect.poll(current).toMatchObject({name:'East Archers',active:false});
 await expect(renamed).toHaveCount(2);

 // A status change whose reply was lost can still be confirmed after a reload.
 await press(button('Reactivate club').first());await page.route('**/api/clubs',async route=>{if(route.request().method()!=='POST')return route.fallback();await route.fetch();await route.abort('failed');});
 await press(status.getByRole('button',{name:'Reactivate club',exact:true}));await expect.poll(current).toMatchObject({active:true});await expect(status.getByRole('button',{name:'Retry change',exact:true})).toBeEnabled();await page.unroute('**/api/clubs');
 await page.reload();await expect(page.locator('.topbar')).toBeVisible();
 if(!await button('Clubs').isVisible())await press(button('Toggle navigation'));await press(button('Clubs'));await press(button('East Archers'));
 await press(button('Deactivate club').first());await press(status.getByRole('button',{name:'Retry change',exact:true}));await expect(status).toHaveCount(0);await expect.poll(current).toMatchObject({name:'East Archers',active:true});

 // An event keeps the name typed while its new format is saved.
 if(!await button('Events').isVisible())await press(button('Toggle navigation'));await press(button('Events'));await press(button('Create event').first());
 const event=page.getByRole('form',{name:'Create event',exact:true}),title=event.getByLabel('Event name',{exact:true});
 await title.fill('First name');await event.getByRole('combobox',{name:'Event format',exact:true}).selectOption('__practice__');await event.getByLabel('Distance',{exact:true}).fill('18');
 let saving=false,saved!:()=>void;const format=new Promise<void>(resolve=>{saved=resolve;});
 await page.route('**/api/admin/presets',async route=>{const response=await route.fetch();saving=true;await format;await route.fulfill({response});});
 await press(button('Save format and use it'));await expect.poll(()=>saving).toBe(true);await title.fill('Second name');saved();
 await expect(button('Save format and use it')).toHaveCount(0);await expect(title).toHaveValue('Second name');await expect(event.getByRole('button',{name:'Create event',exact:true})).toBeEnabled();
});
