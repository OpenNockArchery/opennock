import {expect,test,type Locator} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {Entry,Event,Grant,Group,Lane,Person,Preset} from '../../src/domain/types';
import type {Preparation,PreparationCommand} from '../../src/client/event-operations';
import {workspace} from './progress-fixture';
import {withMobileOwner} from '../mobile/owner-fixture';

test.use({timezoneId:'America/New_York',trace:'off',screenshot:'off',video:'off'});

test('numbered groups and assignment removal keep the saved access separate from the draft',async({page,baseURL},info)=>{
 const {boot,uuid,send,create,press,button,box,nav,enter}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor round'});
 const event=await create<Event>('events',{id:uuid(),name:'Indoor practice '+uuid().slice(0,5),date:'2026-11-21',timezone:'UTC',status:'active',
  presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const lane=await create<Lane>('lanes',{id:uuid(),name:'East lane',distance:18,unit:'m',face:'40 cm'});
 const named=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Morning archers',laneId:lane.id,entryIds:[]});
 const entries:Entry[]=[];
 for(const name of ['Robin Hall','Avery Reed']){
  const person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],coachIds:[],guardianIds:[],fields:{}});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,name,archerId:person.id,bow:'Recurve',archerNumber:String(entries.length+1),
   division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const year=new Date().getUTCFullYear()+1;
 const expiresAt=year+'-01-20T15:04:27.891Z';
 const existing=await create<Grant>('grants',{id:uuid(),eventId:event.id,roundId:event.id,userId:boot.user.id,keeperId:boot.user.id,
  keeperName:boot.user.name,slot:'A',mode:'digital',entryIds:[entries[0].id],actions:['check-in'],expiresAt,revoked:false});
 const path='/event-management/'+event.id+'/operations/preparation';
 const read=()=>send<Preparation>(path),writes:PreparationCommand[]=[];
 page.on('request',request=>{
  if(request.method()==='POST'&&new URL(request.url()).pathname==='/api'+path)writes.push(request.postDataJSON() as PreparationCommand);
 });
 const getGrant=async()=> (await read()).grants.find(g=>g.id===existing.id)!;
 const region=page.getByRole('region',{name:'Event preparation',exact:true});
 const form=(name:string)=>region.getByRole('form',{name,exact:true});
 const act=(label:string)=>press(region.getByRole('button',{name:label,exact:true}));
 const archer=(index:number)=>region.getByRole('checkbox',{name:entries[index].name+' · Recurve · #'+entries[index].archerNumber,exact:true});
 const check=async(field:Locator)=>{await press(field.locator('..'));await expect(field).toBeChecked();};
 async function fits(view:Locator,name:string){
  const text=await view.innerText();
  expect([boot.user.id,event.id,existing.id,entries[0].id].some(value=>text.includes(value))).toBe(false);
  expect(text).not.toMatch(/\d{4}-\d\d-\d\dT\d\d:|Revoke this task assignment/);
  const overflow=await view.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth));
  expect(overflow).toBeLessThanOrEqual(1);
  await view.screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
 }

 await page.goto('/');await enter(!!info.project.use.hasTouch);await nav('Events');
 await press(button('Open event '+event.name));await press(button('Preparation'));
 await act('Groups');
 const number=region.getByLabel('Group number',{exact:true});
 await expect(number).toHaveValue('1');
 await expect(region.getByLabel(/lane|time slot|group name/i)).toHaveCount(0);
 await number.fill('6');await check(archer(0));
 await fits(form('Create group'),'numbered-group');
 await act('Save group');
 await expect(region.getByText('Group saved.',{exact:true})).toBeVisible();
 const group=(await read()).groups.find(row=>row.name==='Group 6')!;
 expect(group).toMatchObject({entryIds:[entries[0].id],laneId:null});
 const selector=box('Group');
 await expect(selector).toHaveValue(group.id);
 await selector.selectOption('');await number.fill('6');
 await expect(region.getByText('Group 6 already exists.',{exact:true})).toBeVisible();
 await expect(button('Save group')).toBeDisabled();
 await selector.selectOption(named.id);
 await expect(number).toHaveCount(0);
 await check(archer(1));await act('Save group');
 await expect.poll(async()=>(await read()).groups.find(g=>g.id===named.id)?.entryIds).toEqual([entries[1].id]);
 expect((await read()).groups.find(g=>g.id===named.id)).toMatchObject({name:named.name,laneId:lane.id});

 await act('Assignments');
 await expect(form('Assign tasks')).toBeVisible();
 await expect(button('Remove assignment')).toHaveCount(0);
 await expect(region.getByRole('checkbox',{name:/revoke|remove/i})).toHaveCount(0);
 const assignment=box('Assignment'),expiry=region.getByLabel('Expires (local time)',{exact:true});
 await assignment.selectOption(existing.id);
 await expect(expiry).toHaveValue(year+'-01-20T10:04');
 await check(region.getByLabel('Move archers and groups',{exact:true}));
 await act('Save assignment');
 await expect.poll(async()=>(await getGrant()).actions).toEqual(['check-in','assign-lane']);
 expect((await getGrant()).expiresAt).toBe(expiresAt);
 const summer=year+'-07-10T17:30';
 await expiry.fill(summer);await act('Save assignment');
 await expect.poll(async()=>(await getGrant()).expiresAt).toBe(year+'-07-10T21:30:00.000Z');
 const prior=await getGrant();
 const draft=year+'-11-23T23:55';
 await expiry.fill(draft);
 await check(archer(1));
 await check(region.getByLabel('Correct scores',{exact:true}));
 await fits(form('Edit assignment'),'assignment');
 // Another organizer changes the saved expiry while this editor has an
 // unsaved draft. Require a review before either editing or removing it.
 const revised=year+'-09-10T10:25:49.150Z';
 await withMobileOwner(baseURL!,async owner=>{
  const response=await owner.post('/api'+path,{headers:{Origin:baseURL!},data:{
   commandId:uuid(),eventId:event.id,expectedGeneration:boot.generation,kind:'task-save',
   input:{id:existing.id,expectedVersion:prior.version,roundId:event.id,userId:prior.userId,keeperId:prior.keeperId,
    entryIds:prior.entryIds,slot:prior.slot,mode:prior.mode,actions:prior.actions,expiresAt:revised,revoked:false,reason:'Extend the shift.'},
  }});
  expect(response.status()).toBe(200);
 });
 await act('Refresh preparation');
 await expect(button('Review current record')).toBeVisible();
 await expect(button('Save assignment')).toBeDisabled();
 await expect(button('Remove assignment')).toBeDisabled();
 await act('Review current record');
 await expect(button('Remove assignment')).toBeEnabled();
 await expect(expiry).toHaveValue(draft);
 const saved=await getGrant();
 expect(saved).toMatchObject({version:prior.version+1,expiresAt:revised});
 const count=writes.length;
 await act('Remove assignment');
 const removal=region.getByRole('region',{name:'Remove assignment'});
 await expect(removal).toContainText(entries[0].name);
 await expect(removal).not.toContainText(entries[1].name);
 await expect(removal).not.toContainText('Correct scores');
 await expect(button('Save assignment')).toHaveCount(0);
 await fits(removal,'remove-assignment');
 await act('Cancel');
 await expect(expiry).toHaveValue(draft);
 await expect(archer(1)).toBeChecked();
 await expect(region.getByLabel('Correct scores',{exact:true})).toBeChecked();
 expect(await getGrant()).toEqual(saved);
 expect(writes).toHaveLength(count);
 await act('Remove assignment');
 // Losing the connection cannot turn removal into a regular edit on retry.
 await page.context().setOffline(true);
 try{
  await act('Confirm removal');
  await expect(button('Retry event change')).toBeEnabled({timeout:26_000});
  await expect(region.getByText('Removal hasn’t been confirmed.',{exact:true})).toBeVisible();
  await expect(button('Save assignment')).toHaveCount(0);
 }finally{await page.context().setOffline(false);}
 expect(await getGrant()).toEqual(saved);
 const retries=writes.length;
 await act('Retry event change');
 await expect(region.getByRole('region',{name:'Assignment details'})).toContainText('Assignment removed');
 await expect(button('Remove assignment')).toHaveCount(0);
 await expect(button('Save assignment')).toHaveCount(0);
 await expect(expiry).toHaveCount(0);
 expect(writes).toHaveLength(retries+1);
 for(const request of writes.slice(count))expect(request).toEqual(writes.at(-1));
 expect(writes.at(-1)?.input).toMatchObject({id:existing.id,revoked:true,expiresAt:saved.expiresAt,actions:saved.actions,entryIds:saved.entryIds,expectedVersion:saved.version});
 expect(await getGrant()).toEqual({...saved,version:saved.version+1,revoked:true});
 await assignment.selectOption('');
 await expect(form('Assign tasks')).toBeVisible();
 await expect(button('Remove assignment')).toHaveCount(0);
});

test('an archer grouped by someone else after being picked is moved only on purpose',async({page,baseURL},info)=>{
 const {boot,uuid,send,create,press,button,box,nav,enter}=await workspace(page,baseURL,info),preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor round'});
 const event=await create<Event>('events',{id:uuid(),name:'Regrouped practice '+uuid().slice(0,5),date:'2026-11-21',timezone:'UTC',status:'active',
  presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const person=await create<Person>('people',{id:uuid(),name:'Robin Hall',bowTypes:['Recurve'],coachIds:[],guardianIds:[],fields:{}});
 const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,name:person.name,archerId:person.id,bow:'Recurve',archerNumber:'1',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false});
 const path='/event-management/'+event.id+'/operations/preparation',groups=async()=>Object.fromEntries((await send<Preparation>(path)).groups.map(group=>[group.name,group.entryIds.length]));
 const elsewhere=(name:string)=>withMobileOwner(baseURL!,async owner=>expect((await owner.post('/api'+path,{headers:{Origin:baseURL!},data:{commandId:uuid(),eventId:event.id,expectedGeneration:boot.generation,kind:'group-save',
  input:{id:uuid(),expectedVersion:0,name,laneId:null,entryIds:[entry.id],reason:'Prepare groups.'}}})).status()).toBe(200));
 const region=page.getByRole('region',{name:'Event preparation',exact:true}),robin=region.getByRole('checkbox',{name:/^Robin Hall/}),moved=region.getByRole('group',{name:'Assignment of Robin Hall',exact:true});
 const save=button('Save group'),review=button('Review current record');
 await page.goto('/');await enter(!!info.project.use.hasTouch);await nav('Events');await press(button('Open event '+event.name));await press(button('Preparation'));await press(region.getByRole('button',{name:'Groups',exact:true}));
 await region.getByLabel('Group number',{exact:true}).fill('5');await press(robin.locator('..'));await expect(robin).toBeChecked();
 // The form follows the regular sync. Hold it, so that saving is what finds the first change.
 await page.evaluate(()=>{const w=window as any,send=window.fetch,open=new Promise<void>(resolve=>{w.releaseSync=resolve;});
  window.fetch=async(...args)=>{if(String(args[0]).startsWith('/api/changes')){w.syncHeld=true;await open;}return send(...args);};});
 await expect.poll(()=>page.evaluate(()=>!!(window as any).syncHeld)).toBe(true);await elsewhere('Group 1');
 await press(save);await expect(region.getByText('Robin Hall was assigned somewhere else. Review the group before saving.',{exact:true})).toBeVisible();expect(await groups()).toEqual({'Group 1':1});
 await press(review);await expect(moved).toContainText('is now in Group 1. Saving would replace that.');await expect(save).toBeDisabled();
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);await region.screenshot({path:info.outputPath('group-moved.png'),scale:'css',animations:'disabled'});
 await press(moved.getByRole('button',{name:'Move to this group',exact:true}));await expect(moved).toHaveCount(0);await expect(robin).toBeChecked();
 // Another change after that answer is a new question. This time the sync brings it before a save.
 await page.evaluate(()=>(window as any).releaseSync());await elsewhere('Group 2');await expect(moved).toContainText('is now in Group 2.');await expect(save).toBeDisabled();
 await press(moved.getByRole('button',{name:'Leave them there',exact:true}));await expect(robin).not.toBeChecked();await press(robin.locator('..'));await press(save);
 await expect(region.getByText('Group saved.',{exact:true})).toBeVisible();expect(await groups()).toEqual({'Group 1':0,'Group 2':0,'Group 5':1});await expect(box('Group').locator('option:checked')).toHaveText('Group 5');
});
