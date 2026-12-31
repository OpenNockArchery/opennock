import {expect,test,type Page} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {Arrival,Entry,Event,Lane,Person,Preset} from '../../src/domain/types';
import {named,workspace} from './progress-fixture';
import {withMobileOwner} from '../mobile/owner-fixture';

type Versioned<T>=T&{_version:number};
// Routes hold or drop replies here, so the service worker must not own the fetches.
test.use({serviceWorkers:'block',trace:'off',screenshot:'off',video:'off',actionTimeout:20_000});
const stored=(page:Page)=>page.evaluate(()=>new Promise<number>((resolve,reject)=>{
 const open=indexedDB.open('opennock-private-v1');open.onerror=()=>reject(open.error);
 open.onsuccess=()=>{const db=open.result,count=db.transaction('drafts').objectStore('drafts').count();count.onsuccess=()=>{db.close();resolve(count.result);};count.onerror=()=>reject(count.error);};
}));

test('An unfinished check-in survives a reload and signing out, and is compared before it replaces a change',async({page,baseURL},info)=>{
 const {uuid,create,snapshot,press,button,box,nav,enter}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor round'});
 const lane=await create<Lane>('lanes',{id:uuid(),name:'Lane 7',distance:18,unit:'m',face:'40 cm'});
 const other=await create<Lane>('lanes',{id:uuid(),name:'Lane 8',distance:18,unit:'m',face:'40 cm'});
 const event=await create<Event>('events',{id:uuid(),name:named(info,'unfinished check-in'),date:'2026-11-07',timezone:'UTC',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',
  checkIn:{required:true,checklist:[{id:'string',label:'Bow and string',required:true}]}});
 const entries:Entry[]=[];
 for(const [index,name] of ['Avery Cole','Casey Lin','Finley Hart'].entries()){
  const person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(index+1),bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',
   groupId:null,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const entryOf=(name:string)=>entries.find(entry=>entry.name===name)!;
 const savedEntry=async(name:string)=>(await snapshot()).entries.find(entry=>entry.id===entryOf(name).id) as Versioned<Entry>;
 const savedArrival=async(name:string)=>(await snapshot()).arrivals!.find(row=>row.archerId===entryOf(name).archerId) as Versioned<Arrival>|undefined;
 const list=page.getByRole('list',{name:'Archers',exact:true}),row=(name:string)=>list.getByRole('button',{name:new RegExp('^'+name)});
 const card=page.locator('article:visible'),arrivalNotes=card.getByLabel('Arrival notes',{exact:true}),arrived=card.getByLabel('Arrived',{exact:true});
 const equipmentNotes=card.getByRole('textbox',{name:'Equipment notes',exact:true}),startingLane=card.getByRole('combobox',{name:'Individual starting lane',exact:true});
 const compare=(what:string)=>card.getByRole('group',{name:'Compare '+what,exact:true}),unconfirmed=card.getByText('We couldn’t confirm your last save. Save again to check it.',{exact:true});
 const checkIn=async()=>{await nav('Check-in');await box('Check-in event').selectOption(event.id);await expect(list.getByRole('listitem')).toHaveCount(3);};
 const open=async(name:string)=>{if(!await list.isVisible())await press(button('All archers'));await press(row(name));await expect(card.getByRole('heading',{level:2,name,exact:true})).toBeFocused();};
 const reload=async()=>{await page.reload();await expect(page.locator('.topbar')).toBeVisible();await checkIn();};
 const elsewhere=async(path:string,data:object)=>withMobileOwner(baseURL!,async client=>expect((await client.post('/api'+path,{headers:{Origin:baseURL!},data})).status(),path).toBe(200));
 const shot=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await page.goto('/');await enter(!!info.project.use.hasTouch);await checkIn();

 await test.step('text and choices come back after a reload and after signing out, without checking anyone in',async()=>{
  await open('Avery Cole');await press(arrived.locator('..'));await arrivalNotes.fill('Late bus');
  await card.getByLabel('Arrows brought',{exact:true}).fill('12');await press(card.getByLabel('Bow and string (required for ready)',{exact:true}).locator('..'));
  await press(card.getByLabel('Equipment ready',{exact:true}).locator('..'));await equipmentNotes.fill('Borrowed stabilizer');
  await startingLane.selectOption(lane.id);await expect.poll(()=>stored(page)).toBe(3);
  const kept=async()=>{
   await expect(row('Avery Cole')).toContainText('Not saved');await expect(row('Avery Cole')).toContainText('Not arrived');await expect(row('Casey Lin')).not.toContainText('Not saved');
   await open('Avery Cole');await expect(arrived).toBeChecked();await expect(arrivalNotes).toHaveValue('Late bus');
   await expect(card.getByLabel('Arrows brought',{exact:true})).toHaveValue('12');await expect(card.getByLabel('Bow and string (required for ready)',{exact:true})).toBeChecked();
   await expect(card.getByLabel('Equipment ready',{exact:true})).toBeChecked();await expect(equipmentNotes).toHaveValue('Borrowed stabilizer');await expect(startingLane).toHaveValue(lane.id);
   expect(await savedArrival('Avery Cole')).toBeUndefined();expect(await savedEntry('Avery Cole')).toMatchObject({laneId:null,_version:1});expect((await savedEntry('Avery Cole')).checkIn).toBeUndefined();
  };
  await reload();await kept();await shot('check-in-after-reload');
  await press(page.getByRole('button',{name:'Lock and sign out',exact:true}));await expect(page.getByLabel('Password',{exact:true})).toBeVisible();
  await enter();await checkIn();await kept();
 });
 await test.step('a change made meanwhile is shown beside the draft, which wins only when chosen and saved',async()=>{
  await elsewhere('/arrivals',{eventId:event.id,archerId:entryOf('Avery Cole').archerId,arrived:true,notes:'Here since nine',expectedVersion:0});
  await elsewhere('/check-in',{entryId:entryOf('Avery Cole').id,expectedVersion:1,bow:'Recurve',arrowsBrought:8,ready:false,checks:{string:true},notes:'Checked elsewhere'});
  await elsewhere('/starting-lane',{entryId:entryOf('Avery Cole').id,expectedVersion:2,laneId:other.id,reason:'Assign starting lane.'});
  await reload();await open('Avery Cole');
  await expect(compare('arrival')).toContainText('Arrival changed since you started. Yours is not saved.');
  await expect(compare('arrival').getByRole('row',{name:'Notes'})).toContainText('Here since nine');await expect(compare('arrival').getByRole('row',{name:'Notes'})).toContainText('Late bus');
  await expect(compare('arrival').getByRole('row',{name:'Arrived'})).toHaveCount(0);
  await expect(compare('equipment check').getByRole('row',{name:'Arrows'})).toHaveText(/8\s*12/);
  await expect(compare('starting lane').getByRole('row',{name:'Starting lane'})).toHaveText(/Lane 8\s*Lane 7/);
  for(const name of ['Save arrival','Save equipment check','Save starting lane'])await expect(button(name)).toBeDisabled();
  await shot('check-in-compare');
  await press(button('Keep my arrival'));await expect(compare('arrival')).toHaveCount(0);await expect(arrivalNotes).toHaveValue('Late bus');
  expect(await savedArrival('Avery Cole')).toMatchObject({notes:'Here since nine',_version:1});
  await press(button('Save arrival'));await expect(card.getByText('Arrival saved.',{exact:true})).toBeVisible();
  expect(await savedArrival('Avery Cole')).toMatchObject({notes:'Late bus',_version:2});
  await press(button('Load current equipment check'));await expect(equipmentNotes).toHaveValue('Checked elsewhere');
  await press(button('Keep my starting lane'));await press(button('Save starting lane'));await expect(card.getByText('Starting lane received.',{exact:true})).toBeVisible();
  expect(await savedEntry('Avery Cole')).toMatchObject({laneId:lane.id,checkIn:{notes:'Checked elsewhere',arrowsBrought:8}});
  await expect.poll(()=>stored(page)).toBe(0);await expect(card.locator('header')).not.toContainText('Not saved');
 });
 await test.step('a lost reply is confirmed by the same save after a reload',async()=>{
  await open('Casey Lin');await press(arrived.locator('..'));await arrivalNotes.fill('Parking');
  const sent:unknown[]=[];page.on('request',request=>{if(request.url().endsWith('/api/arrivals'))sent.push(request.postDataJSON());});
  await page.route('**/api/arrivals',async route=>{await route.fetch();await route.abort('failed');});
  await press(button('Save arrival'));await expect(unconfirmed).toBeVisible();await page.unroute('**/api/arrivals');
  await reload();await expect(row('Casey Lin')).toContainText('Not saved');await open('Casey Lin');await expect(arrivalNotes).toHaveValue('Parking');
  await expect(unconfirmed).toBeVisible();await expect(compare('arrival')).toHaveCount(0);await shot('check-in-unconfirmed');
  expect(sent).toHaveLength(1);
  await press(button('Save arrival'));await expect(card.getByText('Arrival saved.',{exact:true})).toBeVisible();
  expect(sent).toHaveLength(2);expect(sent[1]).toEqual(sent[0]);expect(await savedArrival('Casey Lin')).toMatchObject({arrived:true,notes:'Parking',_version:1});
  await expect(unconfirmed).toHaveCount(0);await expect.poll(()=>stored(page)).toBe(0);
 });
 await test.step('a late reply leaves newer typing alone',async()=>{
  await open('Finley Hart');await press(arrived.locator('..'));await arrivalNotes.fill('First note');
  let received=false,answered=false,release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});
  await page.route('**/api/arrivals',async route=>{const response=await route.fetch();received=true;await wait;await route.fulfill({response});answered=true;});
  await press(button('Save arrival'));await expect.poll(()=>received).toBe(true);
  await nav('Home');await checkIn();await open('Finley Hart');await expect(arrivalNotes).toHaveValue('First note');await arrivalNotes.fill('Second note');
  release();await expect.poll(()=>answered).toBe(true);await page.unroute('**/api/arrivals');
  await expect(compare('arrival').getByRole('row',{name:'Notes'})).toHaveText(/First note\s*Second note/);await expect(arrivalNotes).toHaveValue('Second note');expect(await stored(page)).toBe(1);
  await press(button('Load current arrival'));await expect(arrivalNotes).toHaveValue('First note');await expect.poll(()=>stored(page)).toBe(0);
 });
 await test.step('typing stays on screen when the device cannot keep it',async()=>{
  const failSaves=(on:boolean)=>page.evaluate(on=>{
   const w=window as any;w.__transaction??=IDBDatabase.prototype.transaction;
   IDBDatabase.prototype.transaction=on?function(this:IDBDatabase,...args:any[]){if(args[1]==='readwrite')throw new DOMException('Device storage is unavailable','UnknownError');return w.__transaction.apply(this,args);} as any:w.__transaction;
  },on);
  const failure=card.getByRole('alert').filter({hasText:'This device couldn’t keep your changes.'});
  await equipmentNotes.fill('Kept');await expect.poll(()=>stored(page)).toBe(1);
  await failSaves(true);await equipmentNotes.fill('Kept and more');await expect(failure).toBeVisible();await expect(equipmentNotes).toHaveValue('Kept and more');await shot('check-in-storage-failed');
  await press(button('Discard equipment check changes'));await expect(failure).toBeVisible();await expect(equipmentNotes).toHaveValue('Kept and more');expect(await stored(page)).toBe(1);
  await failSaves(false);await equipmentNotes.fill('Kept and more again');await expect(failure).toHaveCount(0);
  await reload();await open('Finley Hart');await expect(equipmentNotes).toHaveValue('Kept and more again');
  await press(button('Discard equipment check changes'));await expect(equipmentNotes).toHaveValue('');await expect.poll(()=>stored(page)).toBe(0);
  expect((await savedEntry('Finley Hart')).checkIn).toBeUndefined();
 });
 await test.step('setting the lane doesn’t interrupt an unsaved equipment check for the same archer',async()=>{
  await equipmentNotes.fill('New string');await startingLane.selectOption(lane.id);await press(button('Save starting lane'));
  await expect(card.getByText('Starting lane received.',{exact:true})).toBeVisible();await expect.poll(async()=>(await savedEntry('Finley Hart')).laneId).toBe(lane.id);
  await expect(compare('equipment check')).toHaveCount(0);await expect(equipmentNotes).toHaveValue('New string');await expect(equipmentNotes).toBeEnabled();
  await press(button('Save equipment check'));await expect(card.getByText('Entry equipment check received.',{exact:true})).toBeVisible();
  expect(await savedEntry('Finley Hart')).toMatchObject({laneId:lane.id,checkIn:{notes:'New string'}});await expect.poll(()=>stored(page)).toBe(0);
 });
 await test.step('a new division has to be reviewed even when the saved answers look the same',async()=>{
  await press(card.getByLabel('Bow and string (required for ready)',{exact:true}).locator('..'));await press(card.getByLabel('Equipment ready',{exact:true}).locator('..'));await expect.poll(()=>stored(page)).toBe(1);
  await elsewhere('/admin/entries',{item:{...await savedEntry('Finley Hart'),division:'Masters'},reason:'Wrong division.'});await reload();await open('Finley Hart');
  await expect(compare('equipment check')).toContainText('This entry is now Recurve · Masters and needs another equipment check.');await expect(compare('equipment check').getByRole('row',{name:'Ready'})).toHaveText(/No\s*Yes/);
  await expect(button('Save equipment check')).toBeDisabled();expect((await savedEntry('Finley Hart')).checkIn).toMatchObject({ready:false,needsReview:true});await shot('check-in-division-changed');
  await press(button('Keep my equipment check'));await press(button('Save equipment check'));await expect(card.getByText('Entry equipment check received.',{exact:true})).toBeVisible();
  expect((await savedEntry('Finley Hart')).checkIn).toMatchObject({ready:true,needsReview:false});await expect.poll(()=>stored(page)).toBe(0);
 });
});
