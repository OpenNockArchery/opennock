import {expect,request,test,type Locator} from '@playwright/test';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {Arrival,Bootstrap,Entry,Event,Grant,Group,Lane,Person,Preset} from '../../src/domain/types';
import {named,workspace} from './progress-fixture';
import {owner,withMobileOwner} from '../mobile/owner-fixture';

type Versioned<T>=T&{_version:number};
test.use({trace:'off',screenshot:'off',video:'off',actionTimeout:20_000});

test('A check-in desk works through a searchable list one archer at a time',async({page,baseURL,context},info)=>{
 const {boot,uuid,create,snapshot,press,button,box,nav,enter}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor round'});
 const base={date:'2026-11-07',timezone:'UTC',status:'active' as const,presetId:preset.id,presetVersion:preset.version,recordPolicy:'single' as const,
  participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers' as const,venueIdentity:'numbers' as const};
 const event=await create<Event>('events',{...base,id:uuid(),name:named(info,'check-in'),
  checkIn:{required:true,checklist:[{id:'string',label:'Bow and string',required:true},{id:'spare',label:'Spare arrows',required:false}]}});
 const groups:Group[]=[];
 for(const number of [3,4])groups.push(await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group '+number,laneId:null,entryIds:[]}));
 const entries:Entry[]=[],names=['Avery Cole','Casey Lin','Finley Hart','Maya Reed','Owen King','Robin Hall'];
 for(const [index,name] of names.entries()){
  const bows=name==='Maya Reed'?['Recurve','Compound']:['Recurve'];
  const person=await create<Person>('people',{id:uuid(),name,bowTypes:bows,fields:{},coachIds:[],guardianIds:[]});
  for(const bow of bows)entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(index+1),bow,
   division:'Open',distance:18,unit:'m',face:'40 cm',groupId:groups[index%2].id,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const entryOf=(name:string,bow='Recurve')=>entries.find(entry=>entry.name===name&&entry.bow===bow)!;
 const stored=async(name:string,bow?:string)=>(await snapshot()).entries.find(entry=>entry.id===entryOf(name,bow).id) as Versioned<Entry>;
 const list=page.getByRole('list',{name:'Archers',exact:true}),row=(name:string)=>list.getByRole('button',{name:new RegExp('^'+name)});
 const card=page.locator('article:visible'),back=button('All archers');
 const bow=(name:string)=>card.locator('section').filter({has:page.getByRole('heading',{level:3,name:new RegExp('^'+name+' · #')})});
 const summary=(text:string)=>expect(page.getByRole('status').getByText(text,{exact:true}).or(page.locator('[role=status]',{hasText:new RegExp('^'+text+'$')})).first()).toBeAttached();
 const toList=async()=>{if(await back.isVisible())await press(back);await expect(list).toBeVisible();};
 const open=async(name:string)=>{
  if(!await list.isVisible())await toList();
  await press(row(name));
  await expect(card).toHaveCount(1);await expect(card.getByRole('heading',{level:2,name,exact:true})).toBeFocused();
  if(await back.isVisible())await expect(card.getByText(event.name,{exact:true})).toBeInViewport();
  else await expect(box('Check-in event')).toBeVisible();
 };
 const tick=async(field:Locator)=>{await press(field.locator('..'));await expect(field).toBeChecked();};
 const arrive=async()=>{
  await tick(card.getByLabel('Arrived',{exact:true}));await press(button('Save arrival'));
  await expect(card.getByText('Arrival saved.',{exact:true})).toBeVisible();
 };
 const ready=async(name:string,arrows:string)=>{
  const form=bow(name);
  await form.getByLabel('Arrows brought',{exact:true}).fill(arrows);
  await tick(form.getByLabel('Bow and string (required for ready)',{exact:true}));
  await tick(form.getByLabel('Equipment ready',{exact:true}));
  await press(form.getByRole('button',{name:'Save equipment check',exact:true}));
  await expect(form.getByText('Entry equipment check received.',{exact:true})).toBeVisible();
 };
 async function layout(name:string){
  const found=await page.locator('.check-in').evaluate(root=>{
   const shown=(el:Element)=>{const box=el.getBoundingClientRect();return box.width>0&&box.height>0;};
   const checks=[...root.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].filter(shown).map(input=>{
    const range=document.createRange();range.selectNodeContents(input.parentElement!);
    const text=[...range.getClientRects()].at(-1)!,box=input.getBoundingClientRect();
    return Math.abs(box.top+box.height/2-(text.top+text.height/2))<text.height&&text.right>box.right;
   });
   const coarse=matchMedia('(pointer:coarse)').matches||innerWidth<=640;
   const small=[...root.querySelectorAll('button,select,input:not([type=checkbox]),label:has(>input[type=checkbox])')].filter(shown).filter(el=>{
    const box=el.getBoundingClientRect();return coarse&&(box.height<43.5||box.width<43.5);}).map(el=>el.textContent);
   return {over:document.documentElement.scrollWidth-innerWidth,checks,small};
  });
  expect(found.over).toBeLessThanOrEqual(1);expect(found.checks.every(Boolean)).toBe(true);expect(found.small).toEqual([]);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 }

 await page.goto('/');await enter(!!info.project.use.hasTouch);await nav('Check-in');
 await box('Check-in event').selectOption(event.id);
 await expect(list.getByRole('listitem')).toHaveCount(6);await summary('0 of 6 ready');
 await expect(row('Maya Reed')).toContainText('#4 · Recurve · Group 4 · Not checked');
 await expect(row('Maya Reed')).toContainText('#4 · Compound · Group 4 · Not checked');
 await expect(card).toHaveCount(0);
 expect(await page.locator('.check-in').innerText()).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
 await layout('check-in-list');

 await test.step('several archers, with one arrival and two equipment checks for two bows',async()=>{
  await open('Avery Cole');await arrive();await ready('Recurve','12');
  await expect(card.getByText(/^Checked by Jordan C\. · \d/)).toHaveCount(2);
  await layout('check-in-archer');
  await toList();
  if(await page.evaluate(()=>!document.querySelector('article:not([hidden])')))await expect(row('Avery Cole')).toBeFocused();
  await expect(row('Avery Cole')).toContainText('Ready');
  await open('Maya Reed');await arrive();
  await expect(card.getByRole('heading',{name:'Arrival',exact:true})).toHaveCount(1);
  await ready('Recurve','12');
  await expect(card.locator('header')).toContainText('Arrived');
  await toList();await summary('1 of 6 ready');
  await expect(row('Maya Reed')).toContainText('Recurve · Group 4 · Ready');await expect(row('Maya Reed')).toContainText('Compound · Group 4 · Not checked');
  await open('Maya Reed');await ready('Compound','9');await layout('check-in-two-bows');
  await toList();await summary('2 of 6 ready');
  const state=await snapshot();
  expect(state.arrivals!.filter(item=>item.eventId===event.id&&item.archerId===entryOf('Maya Reed').archerId)).toHaveLength(1);
  expect((await stored('Maya Reed')).checkIn).toMatchObject({arrowsBrought:12,ready:true,actorId:boot.user.id});
  expect((await stored('Maya Reed','Compound')).checkIn).toMatchObject({arrowsBrought:9,ready:true});
 });
 await test.step('filter and search',async()=>{
  await press(button('Still needed · 4'));await expect(list.getByRole('listitem')).toHaveCount(4);
  await expect(row('Avery Cole')).toHaveCount(0);
  const find=page.getByLabel('Find archer',{exact:true});
  await find.fill('group 3');await expect(list.getByRole('listitem')).toHaveCount(2);
  await press(button('All · 6'));await expect(list.getByRole('listitem')).toHaveCount(3);
  await find.fill('compound');await expect(list.getByRole('listitem')).toHaveCount(1);
  await find.fill('nobody');await press(button('Clear search'));await expect(list.getByRole('listitem')).toHaveCount(6);
 });
 await test.step('an unsaved draft survives another archer and a change by a second organizer',async()=>{
  await open('Casey Lin');
  const notes=card.getByRole('textbox',{name:'Equipment notes',exact:true});
  await notes.fill('Borrowed stabilizer');
  await card.getByLabel('Arrival notes',{exact:true}).fill('Parking');
  await toList();await expect(row('Casey Lin')).toContainText('Not saved');
  await open('Finley Hart');await arrive();
  // The owner checks Casey and Robin from another device.
  await withMobileOwner(baseURL!,async client=>{
   const post=async(path:string,data:object)=>expect((await client.post('/api'+path,{headers:{Origin:baseURL!},data})).status(),path).toBe(200);
   for(const name of ['Casey Lin','Robin Hall']){
    await post('/arrivals',{eventId:event.id,archerId:entryOf(name).archerId,arrived:true,notes:'',expectedVersion:0});
    await post('/check-in',{entryId:entryOf(name).id,expectedVersion:(await stored(name))._version,bow:'Recurve',arrowsBrought:8,ready:false,checks:{string:true},notes:'Checked elsewhere'});
   }
  });
  await toList();
  await expect(row('Robin Hall')).toContainText('Equipment needs attention',{timeout:15000});
  await open('Casey Lin');
  await expect(notes).toHaveValue('Borrowed stabilizer');await expect(card.getByLabel('Arrival notes',{exact:true})).toHaveValue('Parking');
  await expect(button('Save equipment check')).toBeDisabled();await expect(button('Save arrival')).toBeDisabled();
  await layout('check-in-changed-elsewhere');
  await press(button('Load current arrival'));await press(button('Load current equipment check'));
  await expect(notes).toHaveValue('Checked elsewhere');
  await expect(card.getByText(new RegExp('^Checked by '+owner.name+' · '))).toHaveCount(2);
  await tick(card.getByLabel('Equipment ready',{exact:true}));await press(button('Save equipment check'));
  await expect(card.getByText('Entry equipment check received.',{exact:true})).toBeVisible();
  // An untouched form follows the other organizer without a warning.
  await toList();await open('Robin Hall');await expect(notes).toHaveValue('Checked elsewhere');await expect(card.locator('.notice')).toHaveCount(0);
  await toList();await summary('3 of 6 ready');
 });
 await test.step('offline work stays on screen and saves after reconnecting',async()=>{
  await open('Owen King');
  await tick(card.getByLabel('Arrived',{exact:true}));await card.getByLabel('Arrival notes',{exact:true}).fill('Late bus');
  await context.setOffline(true);
  try{
   await press(button('Save arrival'));
   await expect(card.getByRole('alert')).toBeVisible({timeout:25000});
   await toList();await expect(row('Owen King')).toContainText('Not saved');await expect(row('Owen King')).toContainText('Not arrived');
   await open('Avery Cole');await toList();await open('Owen King');
   await expect(card.getByLabel('Arrived',{exact:true})).toBeChecked();await expect(card.getByLabel('Arrival notes',{exact:true})).toHaveValue('Late bus');
   await expect(card.getByRole('alert')).toBeVisible();
   expect((await snapshot().catch(()=>null) as Bootstrap|null)?.arrivals?.some((item:Arrival)=>item.archerId===entryOf('Owen King').archerId)??false).toBe(false);
  }finally{await context.setOffline(false);}
  await press(button('Save arrival'));await expect(card.getByText('Arrival saved.',{exact:true})).toBeVisible();
  await expect(card.getByLabel('Arrival notes',{exact:true})).toHaveValue('Late bus');
  await toList();await expect(row('Owen King')).not.toContainText('Not saved');
  const saved=(await snapshot()).arrivals!.filter(item=>item.archerId===entryOf('Owen King').archerId);
  expect(saved).toMatchObject([{arrived:true,notes:'Late bus',actorId:boot.user.id}]);
 });
});

test('A helper with check-in access only can work through 200 entries',async({page,baseURL},info)=>{
 test.setTimeout(90_000);
 const {uuid,send,create,press,button,nav}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor round'});
 const event=await create<Event>('events',{id:uuid(),name:named(info,'large check-in'),date:'2026-11-08',timezone:'UTC',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',checkIn:{required:true,checklist:[]}});
 const entries:Entry[]=[];
 for(let number=1;number<=200;number++){
  const name='Archer '+String(number).padStart(3,'0'),person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(number),bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',
   groupId:null,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const helper={name:'Sam Helper',email:uuid()+'@desk.test',password:uuid()+'84Af!'};
 const {token}=await send<{token:string}>('/admin/invites',{email:helper.email,name:helper.name,roles:['scorer']});
 const client=await request.newContext({baseURL}),post=async(path:string,data:object)=>{
  const response=await client.post('/api'+path,{headers:{Origin:baseURL!},data});expect(response.status(),path).toBe(200);
 };
 await post('/invites/accept',{...helper,token});
 const helperId=((await (await client.get('/api/bootstrap')).json()) as Bootstrap).user.id;
 await client.dispose();
 await create<Grant>('grants',{id:uuid(),eventId:event.id,roundId:event.id,userId:helperId,keeperId:helperId,keeperName:helper.name,slot:'A',mode:'digital',
  entryIds:entries.map(entry=>entry.id),actions:['check-in'],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false});
 await page.context().clearCookies();await page.goto('/');
 await page.getByLabel('Email',{exact:true}).fill(helper.email);await page.getByLabel('Password',{exact:true}).fill(helper.password);
 await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
 await expect(page.locator('.topbar')).toBeVisible();await nav('Check-in');
 const list=page.getByRole('list',{name:'Archers',exact:true}),card=page.locator('article:visible'),find=page.getByLabel('Find archer',{exact:true});
 await expect(list.getByRole('listitem')).toHaveCount(200);
 // Time from input to the next painted frame, inside the page.
 await page.evaluate(()=>{
  const times:number[]=[];Object.assign(window,{interactions:times});
  for(const type of ['input','click'])document.addEventListener(type,()=>{const start=performance.now();requestAnimationFrame(()=>setTimeout(()=>times.push(performance.now()-start)));},true);
 });
 await find.pressSequentially('archer 17');await expect(list.getByRole('listitem')).toHaveCount(10);
 await find.fill('');await expect(list.getByRole('listitem')).toHaveCount(200);
 const target=list.getByRole('button',{name:/^Archer 173/});
 await target.scrollIntoViewIfNeeded();const before=await page.evaluate(()=>scrollY);
 await press(target);await expect(card.getByRole('heading',{level:2,name:'Archer 173',exact:true})).toBeFocused();
 await expect(card.getByRole('heading',{level:2})).toBeInViewport();
 // This access can check in, but not move archers or change groups.
 await expect(page.getByRole('button',{name:/Change (assignment|group lane)|Save starting lane/})).toHaveCount(0);
 await press(card.getByLabel('Arrived',{exact:true}).locator('..'));await press(button('Save arrival'));
 await expect(card.getByText('Arrival saved.',{exact:true})).toBeVisible();
 await press(card.getByLabel('Equipment ready',{exact:true}).locator('..'));await press(button('Save equipment check'));
 await expect(card.getByText('Entry equipment check received.',{exact:true})).toBeVisible();
 await expect(card.getByText(/^Checked by Sam Helper · /)).toHaveCount(2);
 if(await button('All archers').isVisible()){
  await press(button('All archers'));await expect(target).toBeFocused();await expect(target).toBeInViewport();
  expect(Math.abs(await page.evaluate(()=>scrollY)-before)).toBeLessThan(150);
 }
 await expect(target).toContainText('Ready');await expect(page.locator('.check-in-summary')).toContainText('1 of 200 ready');
 await press(button('Still needed · 199'));await expect(list.getByRole('listitem')).toHaveCount(199);
 const times=await page.evaluate(()=>(window as unknown as {interactions:number[]}).interactions);
 const slowest=Math.round(Math.max(...times));
 console.log('200 entries, '+info.project.name+': '+times.length+' interactions, slowest '+slowest+' ms');
 expect(slowest).toBeLessThan(1000);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
 await page.screenshot({path:info.outputPath('check-in-200.png'),scale:'css',animations:'disabled'});
});

test('A helper who can only move archers changes groups and lanes, never an archer’s setup',async({page,baseURL},info)=>{
 const {uuid,send,create,press,button,box,nav}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor round'});
 const event=await create<Event>('events',{id:uuid(),name:named(info,'moving archers'),date:'2026-11-09',timezone:'UTC',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',checkIn:{required:true,checklist:[]}});
 const lanes:Lane[]=[];for(const name of ['Lane 1','Lane 2'])lanes.push(await create<Lane>('lanes',{id:uuid(),name:named(info,name),distance:18,unit:'m',face:'40 cm'}));
 const groups:Group[]=[];for(const [index,name] of ['Group 1','Group 2'].entries())groups.push(await create<Group>('groups',{id:uuid(),eventId:event.id,name,laneId:lanes[index].id,entryIds:[]}));
 const person=await create<Person>('people',{id:uuid(),name:'Maya Reed',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
 const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:'1',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',
  groupId:groups[0].id,laneId:null,status:'accepted',shootingOrder:false});
 const helper={name:'Sam Helper',email:uuid()+'@move.test',password:uuid()+'84Af!'};
 const {token}=await send<{token:string}>('/admin/invites',{email:helper.email,name:helper.name,roles:['scorer']});
 const client=await request.newContext({baseURL});
 expect((await client.post('/api/invites/accept',{headers:{Origin:baseURL!},data:{...helper,token}})).status()).toBe(200);
 const mine=async()=>await (await client.get('/api/bootstrap')).json() as Bootstrap,helperId=(await mine()).user.id;
 await create<Grant>('grants',{id:uuid(),eventId:event.id,roundId:event.id,userId:helperId,keeperId:helperId,keeperName:helper.name,slot:'A',mode:'digital',
  entryIds:[entry.id],actions:['assign-lane'],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false});
 await page.context().clearCookies();await page.goto('/');
 await page.getByLabel('Email',{exact:true}).fill(helper.email);await page.getByLabel('Password',{exact:true}).fill(helper.password);
 await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
 await expect(page.locator('.topbar')).toBeVisible();await nav('Check-in');
 await press(page.getByRole('list',{name:'Archers',exact:true}).getByRole('button',{name:/^Maya Reed/}));
 const editor=page.getByRole('region',{name:'Groups and lanes'}),setup=editor.getByLabel(/^(Bow|Division|Distance|Unit|Target face) for /);
 await press(button('Change group lane'));
 await expect(box('Action').getByRole('option')).toHaveText(['Change group','Change group lane']);
 await expect(editor.getByText('Maya Reed · #1 · Recurve')).toBeVisible();await expect(setup).toHaveCount(0);
 await box('Destination lane').selectOption(lanes[1].id);await press(button('Save assignment'));
 await expect(editor.getByRole('status').filter({hasText:'Assignment saved.'})).toBeVisible();
 await box('Action').selectOption('entry-assignment');await box('From end').selectOption('2');await box('New group').selectOption('__unassigned');
 await expect(setup).toHaveCount(0);await press(button('Save assignment'));
 await expect.poll(async()=>(await mine()).laneVisits.filter(visit=>visit.movementId).map(visit=>[visit.firstEnd,visit.laneId,visit.distance,visit.setup?.bow]).sort()).toEqual([[1,lanes[1].id,18,'Recurve'],[2,null,18,'Recurve']]);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
 await page.screenshot({path:info.outputPath('move-archers.png'),fullPage:true,scale:'css',animations:'disabled'});
 await client.dispose();
});
