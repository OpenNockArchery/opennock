import {expect,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Group,Lane,Person,Preset} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
const id=()=>crypto.randomUUID();

async function prepare(client:APIRequestContext,origin:string){
 async function save<T>(collection:string,item:T){
  const response=await client.post('/api/admin/'+collection,{headers:{Origin:origin},data:{item}});
  expect(response.status(),collection).toBe(200);
  return (await response.json()).item as T;
 }
 const preset=await save<Preset>('presets',{...defaultPreset,id:id(),name:'Indoor practice'});
 const event=(name:string)=>save<Event>('events',{id:id(),name,date:'2026-12-12',timezone:'America/Los_Angeles',status:'active',
  presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,
  spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const lane=(name:string)=>save<Lane>('lanes',{id:id(),name,distance:18,unit:'m',face:'40 cm'});
 const group=(event:Event,n:number)=>save<Group>('groups',{id:id(),eventId:event.id,name:'Group '+n,laneId:null,entryIds:[]});
 const person=(name:string)=>save<Person>('people',{id:id(),name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
 const snapshot=async()=>await (await client.get('/api/bootstrap')).json() as Bootstrap;
 return {save,event,lane,group,person,snapshot};
}

async function signIn(page:Page,origin:string,hasTouch:boolean){
 await page.goto(origin);
 await page.getByLabel('Email',{exact:true}).fill(owner.email);
 await page.getByLabel('Password',{exact:true}).fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
 await expect(page.locator('.topbar')).toBeVisible();
 return (control:Locator)=>hasTouch?control.tap():control.click();
}

test('An entry uses only groups in its own event and inherits its group’s lane',async({page,emptyOrigin:origin,hasTouch})=>{
 await withMobileOwner(origin,async client=>{
  const f=await prepare(client,origin);
  const first=await f.event('Morning practice'),second=await f.event('Evening practice');
  const morning=await f.group(first,1),evening=await f.group(second,1);
  await f.group(second,10);await f.group(second,2);
  const north=await f.lane('North'),archer=await f.person('Riley Vale');
  const previous=await f.person('Jules Fox');
  const existing=await f.save<Entry>('entries',{id:id(),eventId:first.id,archerId:previous.id,name:previous.name,
   archerNumber:'12',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:morning.id,laneId:null,
   status:'accepted',shootingOrder:false});
  // Moving a group to a lane records its inherited lane on existing entries.
  const memberGroup=(await f.snapshot()).groups.find(g=>g.id===morning.id)!;
  await f.save('groups',{...memberGroup,laneId:north.id});
  expect((await f.snapshot()).entries.find(e=>e.id===existing.id)?.laneId).toBe(north.id);
  const press=await signIn(page,origin,hasTouch);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const tab=(section:string,name:string)=>page.getByRole('navigation',{name:section,exact:true}).getByRole('button',{name,exact:true});
  const box=(name:string)=>page.getByRole('combobox',{name,exact:true});
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(tab('Main navigation','Clubs'));await press(tab('Administration sections','Advanced settings'));
  await press(tab('Advanced administration sections','Entries'));
  const event=box('Event'),group=box('Group'),lane=box('Ungrouped starting lane');
  await event.selectOption(first.id);
  await expect(group.locator('option')).toHaveText(['No group','Group 1']);
  await lane.selectOption(north.id);
  await group.selectOption({label:'Group 1'});
  await expect(group).toHaveValue(morning.id);
  await expect(lane).toHaveCount(0);
  await event.selectOption(second.id);
  await expect(group).toHaveValue('');
  await expect(group.locator('option')).toHaveText(['No group','Group 1','Group 2','Group 10']);
  await expect(lane).toHaveValue('');
  await lane.selectOption(north.id);
  await event.selectOption(first.id);
  await expect(lane).toHaveValue('');
  await event.selectOption(second.id);
  await box('Archer profile').selectOption(archer.id);
  await lane.selectOption(north.id);
  await group.selectOption({label:'Group 1'});
  await expect(group).toHaveValue(evening.id);
  await expect(lane).toHaveCount(0);
  const saving=page.waitForResponse(r=>r.url()===origin+'/api/admin/entries'&&r.request().method()==='POST');
  await press(button('Save entries'));
  expect((await saving).status()).toBe(200);
  await expect(event).toBeDisabled();
  const persisted=await f.snapshot();
  expect(persisted.entries).toHaveLength(2);
  const entry=persisted.entries.find(e=>e.archerId===archer.id)!;
  expect(entry).toMatchObject({eventId:second.id,archerId:archer.id,groupId:evening.id,laneId:null});
  expect(persisted.groups.find(g=>g.id===morning.id)?.entryIds).toEqual([existing.id]);
  expect(persisted.groups.find(g=>g.id===evening.id)?.entryIds).toEqual([entry.id]);
  await box('Choose entries').selectOption(entry.id);
  await expect(group).toHaveValue(evening.id);
  await expect(lane).toHaveCount(0);
  await box('Choose entries').selectOption(existing.id);
  await expect(event).toBeDisabled();await expect(event).toHaveValue(first.id);
  await expect(group).toHaveValue(morning.id);
  await expect(lane).toHaveCount(0);
  await page.getByRole('textbox',{name:'Division',exact:true}).fill('Senior');
  const editing=page.waitForResponse(r=>r.url()===origin+'/api/admin/entries'&&r.request().method()==='POST');
  await press(button('Save entries'));
  expect((await editing).status()).toBe(200);
  expect((await f.snapshot()).entries.find(e=>e.id===existing.id)).toMatchObject({groupId:morning.id,laneId:north.id,division:'Senior'});
 });
});

test('Live scoring drops vanished group and lane choices while preserving the other filters',async({page,emptyOrigin:origin,hasTouch})=>{
 await withMobileOwner(origin,async client=>{
  const f=await prepare(client,origin),event=await f.event('Afternoon practice');
  const north=await f.lane('North'),south=await f.lane('South'),group=await f.group(event,4);
  async function enter(name:string,number:string,lane:Lane|null){
   const person=await f.person(name);
   return f.save<Entry>('entries',{id:id(),eventId:event.id,archerId:person.id,name,archerNumber:number,bow:'Recurve',division:number==='18'?'Senior':'Open',
    distance:18,unit:'m',face:'40 cm',groupId:lane?null:group.id,laneId:lane?.id??null,status:'accepted',shootingOrder:false});
  }
  let alex=await enter('Alex Moss','18',north);
  const lee=await enter('Lee Park','19',south);
  const sam=await enter('Sam Reed','20',null);
  const press=await signIn(page,origin,hasTouch);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  await press(button('Open events'));await press(button('Open event '+event.name));await press(button('Live scoring'));
  const live=page.getByRole('region',{name:'Live scoring',exact:true});
  const rows=live.locator('tbody tr'),toggle=live.locator('.live-toggle');
  await expect(rows).toHaveCount(3);
  if(await toggle.isVisible())await press(toggle);
  const search=live.getByRole('searchbox',{name:'Find an archer'});
  const lanes=live.getByRole('combobox',{name:'Lane',exact:true}),groups=live.getByRole('combobox',{name:'Group',exact:true});
  await search.fill('Alex');
  await groups.selectOption({label:'Individual'});await lanes.selectOption({label:'North'});
  await expect(rows).toHaveCount(1);
  // The organizer on a separate connection changes the assignments. Use
  // fresh Worker responses, never reload the page or reset the UI by hand.
  alex=await f.save('entries',{...alex,laneId:null});
  await press(button('Refresh scores'));
  await expect(lanes).toHaveValue('');
  await expect(groups.locator('option:checked')).toHaveText('Individual');
  await expect(search).toHaveValue('Alex');await expect(rows.first()).toContainText(alex.name);
  await lanes.selectOption({label:'No lane'});
  await f.save('entries',{...lee,laneId:null});
  await press(button('Refresh scores'));
  await expect(lanes).toHaveCount(0);
  await expect(rows.first()).toContainText(alex.name);
  // A now-hidden 'No lane' choice must not return with the lane picker.
  alex=await f.save('entries',{...alex,laneId:north.id});
  await press(button('Refresh scores'));
  await expect(lanes).toHaveValue('');
  await expect(rows.first()).toContainText(alex.name);
  // When the last archer leaves a division, keep valid filters and
  // remove that invisible choice before it can hide all new arrivals.
  const divisions=live.getByRole('combobox',{name:'Division',exact:true});
  await divisions.selectOption({label:'Senior'});
  await f.save('entries',{...alex,laneId:north.id,division:'Open'});
  await press(button('Refresh scores'));
  await expect(divisions).toHaveValue('');
  await expect(search).toHaveValue('Alex');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator('[data-label="Division"]')).toContainText('Open');
  await search.clear();await groups.selectOption({label:'Group 4'});
  await expect(rows).toHaveCount(1);await expect(rows.first()).toContainText(sam.name);
  await f.save('entries',{...sam,groupId:null});
  await press(button('Refresh scores'));
  await expect(groups).toHaveValue('');await expect(rows).toHaveCount(3);
  await expect(live.getByRole('button',{name:'Clear filters'})).toHaveCount(0);
 });
});

test('Change group defaults to a numbered group even with a lane in another event',async({page,emptyOrigin:origin,hasTouch},info)=>{
 await withMobileOwner(origin,async client=>{
  const f=await prepare(client,origin),north=await f.lane('North');
  const other=await f.event('Early practice'),otherGroup=await f.group(other,1);
  await f.save('groups',{...otherGroup,laneId:north.id});
  const event=await f.event('Saturday practice'),start=await f.group(event,1);
  await f.group(event,10);
  const next=await f.group(event,2),archer=await f.person('Riley Vale');
  const entry=await f.save<Entry>('entries',{id:id(),eventId:event.id,archerId:archer.id,name:archer.name,
   archerNumber:'12',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:start.id,laneId:null,
   status:'accepted',shootingOrder:false});
  const press=await signIn(page,origin,hasTouch);
  const go=async(section:string,name:string)=>press(page.getByRole('navigation',{name:section,exact:true}).getByRole('button',{name,exact:true}));
  const toggle=page.getByRole('button',{name:'Toggle navigation',exact:true});
  if(await toggle.isVisible())await press(toggle);
  await go('Main navigation','Clubs');
  await go('Administration sections','Advanced settings');
  await go('Advanced administration sections','Groups & lanes');
  const panel=page.getByRole('region',{name:'Groups and lanes'});
  const field=(name:string)=>panel.getByRole('combobox',{name,exact:true});
  const save=panel.getByRole('button',{name:'Save assignment',exact:true});
  await field('Event').selectOption(event.id);
  await expect(field('Action')).toHaveValue('entry-assignment');
  await expect(field('Archer')).toHaveValue(entry.id);
  await expect(field('Destination lane')).toHaveCount(0);
  await expect(panel.getByRole('spinbutton')).toHaveCount(0);
  await expect(save).toBeDisabled();
  await expect(field('New group').locator('option')).toHaveText(['Choose a group','Group 1','Group 2','Group 10','No group','Individual lane']);
  await field('Action').selectOption('group-move');
  await expect(field('Destination lane')).toBeVisible();
  await field('Event').selectOption(other.id);
  await expect(panel).toContainText('Add an archer');
  await field('Event').selectOption(event.id);
  await expect(field('Action')).toHaveValue('entry-assignment');
  await field('From end').selectOption('3');
  await field('New group').selectOption(next.id);
  await expect(save).toBeEnabled();
  await expect(field('Destination lane')).toHaveCount(0);
  expect(await panel.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth))).toBeLessThanOrEqual(1);
  await panel.screenshot({path:info.outputPath('87-change-group.png'),animations:'disabled',scale:'css'});
  const result=page.waitForResponse(r=>r.url()===origin+'/api/movements'&&r.request().method()==='POST');
  await press(save);
  expect((await result).status()).toBe(200);
  await expect(panel.getByRole('status').filter({hasText:'Assignment saved.'})).toBeVisible();
  await expect(field('New group')).toHaveValue('');
  await expect(panel).not.toContainText('Reload assignments');
  await expect(panel).toContainText('Current assignment Group 2');
  const history=panel.getByRole('list',{name:'Assignment history'});
  const rows=history.getByRole('listitem');
  await expect(rows).toHaveCount(2);
  for(const [index,group,ends] of [[0,'Group 1','Ends 1–2'],[1,'Group 2','Ends 3–10']] as const){
   const row=rows.nth(index);
   await expect(row).toContainText(group);
   await expect(row).toContainText(ends);
   await expect(row).toContainText('Riley Vale · #12');
   await expect(row).toContainText('Recurve · Open · 18 m · 40 cm');
  }
  expect(await history.innerText()).not.toMatch(/lane|time slot|visit|capture access|[a-f0-9]{8}-[a-f0-9]{4}-/i);
  expect(await history.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth))).toBeLessThanOrEqual(1);
  await history.screenshot({path:info.outputPath('88-group-history.png'),animations:'disabled',scale:'css'});
  await field('New group').selectOption(next.id);
  await expect(save).toBeDisabled();
  const after=await f.snapshot();
  for(const [end,groupId] of [[2,start.id],[3,next.id]] as const){
   const assignment=assignmentAt(after,{eventId:event.id,roundId:event.id,entryId:entry.id,end});
   expect(assignment).toMatchObject({status:'resolved',visit:{entryId:entry.id,groupId,laneId:null,distance:18,unit:'m',face:'40 cm'}});
  }
  expect(after.movements).toHaveLength(1);
  expect(after.scores).toHaveLength(0);
 });
});

test('Two groups can share a lane and keep independent filters without a schedule',async({page,emptyOrigin:origin,hasTouch})=>{
 await withMobileOwner(origin,async client=>{
  const f=await prepare(client,origin),event=await f.event('Indoor shoot'),lane=await f.lane('North');
  for(const [number,name] of [[10,'Lee Park'],[2,'Alex Moss']] as const){
   const group=await f.group(event,number),person=await f.person(name);
   await f.save<Entry>('entries',{id:id(),eventId:event.id,archerId:person.id,name,archerNumber:String(number),
    bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:group.id,laneId:null,status:'accepted',shootingOrder:false});
  }
  const before=await f.snapshot();
  for(const group of before.groups)await f.save<Group>('groups',{...group,laneId:lane.id});
  const after=await f.snapshot();
  expect(after.entries.map(entry=>entry.laneId)).toEqual([lane.id,lane.id]);
  const press=await signIn(page,origin,hasTouch);
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  await press(button('Open events'));await press(button('Open event '+event.name));await press(button('Live scoring'));
  const live=page.getByRole('region',{name:'Live scoring',exact:true}),rows=live.locator('tbody tr');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Alex Moss');
  await expect(rows.last()).toContainText('Lee Park');
  await expect(live.getByText('Check assignment',{exact:true})).toHaveCount(0);
  const toggle=live.locator('.live-toggle');
  if(await toggle.isVisible())await press(toggle);
  await expect(live.getByLabel(/session|time slot|group time|lane time/i)).toHaveCount(0);
  const lanes=live.getByRole('combobox',{name:'Lane',exact:true}),groups=live.getByRole('combobox',{name:'Group',exact:true});
  await lanes.selectOption({label:'North'});
  await expect(rows).toHaveCount(2);
  await groups.selectOption({label:'Group 2'});
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Alex Moss');
  await groups.selectOption({label:'Group 10'});
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Lee Park');
  // Removing the shared lane preserves the selected group and its archer.
  for(const group of after.groups)await f.save<Group>('groups',{...group,laneId:null});
  await press(button('Refresh scores'));
  await expect(lanes).toHaveCount(0);
  await expect(groups.locator('option:checked')).toHaveText('Group 10');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Lee Park');
  await expect(live.getByText('Check assignment',{exact:true})).toHaveCount(0);
 });
});
