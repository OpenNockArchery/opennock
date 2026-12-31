import {expect,request,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import type {EventDetail} from '../../src/client/event-commands';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});
test('guests request their own entries without joining a club or gaining scoring access',async({
 page,browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,emptyOrigin:origin
})=>{
 const id=()=>crypto.randomUUID(),preset={...defaultPreset,id:id()};
 const open={id:id(),name:'Autumn shoot'},closed={id:id(),name:'Private practice'};
 const guest={name:'Nora Lake',email:'nora@archer.test',password:id()+'7xA!',bow:'Recurve'};
 const visitor={name:'Kit Finch',email:'kit@archer.test',password:id()+'7xA!',bow:'Compound'};
 const club='East Ridge Archery',decision='Reserved a place for the morning group';
 const eventPath='event-management/'+open.id;
 const press=(control:Locator)=>hasTouch?control.tap({timeout:12_000}):control.click({timeout:12_000});
 const button=(view:Page|Locator,name:string)=>view.getByRole('button',{name,exact:true});
 const capture=(panel:Locator,name:string)=>panel.screenshot({path:test.info().outputPath(name+'.png'),scale:'css',animations:'disabled'});
 const card=(region:Locator,name:string)=>region.getByRole('article').filter({hasText:name});

 async function read<T>(client:APIRequestContext,path:string){
  const response=await client.get(origin+'/api/'+path);
  expect(response.status(),path).toBe(200);
  return await response.json() as T;
 }
 const boot=(client:APIRequestContext)=>read<Bootstrap>(client,'bootstrap');
 async function post(client:APIRequestContext,path:string,data:object){
  const response=await client.post(origin+'/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
 }
 async function fits(panel:Locator){
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(el=>Math.max(document.documentElement.scrollWidth-innerWidth,
   el.scrollWidth-el.clientWidth,-el.getBoundingClientRect().left,el.getBoundingClientRect().right-innerWidth))).toBeLessThanOrEqual(1);
 }
 async function enter(view:Page,user:{email:string;password:string}){
  await view.bringToFront();
  view.setDefaultTimeout(12_000);
  await view.goto(origin);
  await view.getByLabel('Email',{exact:true}).fill(user.email);
  await view.getByLabel('Password',{exact:true}).fill(user.password);
  await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
  await expect(view.locator('.topbar')).toBeVisible();
 }
 async function registrations(view:Page){
  await expect(view.locator('.topbar')).toBeVisible();
  const menu=button(view,'Toggle navigation');
  if(await menu.isVisible())await press(menu);
  await press(button(view.getByRole('navigation',{name:'Main navigation'}),'Events'));
  const events=view.getByRole('region',{name:'Available events'});
  await expect(button(events,'Open event '+open.name)).toBeVisible();
  if(view!==page)await expect(events).not.toContainText(closed.name);
  else await expect(events).toContainText(closed.name);
  await press(button(events,'Open event '+open.name));
  await press(button(view.getByRole('navigation',{name:'Event management sections'}),'Registrations'));
  const region=view.getByRole('region',{name:'Event registrations'});
  await fits(region);
  return region;
 }
 async function submit(view:Page,action:Locator){
  const saved=view.waitForResponse(r=>r.request().method()==='POST'&&r.url()===origin+'/api/event-management/registration');
  await press(action);
  expect((await saved).status()).toBe(200);
 }
 async function apply(view:Page,user:typeof guest,otherClub?:string){
  await enter(view,user);
  const profile=await boot(view.request);
  expect(profile.user.roles).toEqual(['participant']);
  const region=await registrations(view);
  await expect(region.getByRole('article')).toHaveCount(0);
  expect((await read<EventDetail>(view.request,eventPath)).registrations).toHaveLength(0);
  expect((await view.request.get(origin+'/api/event-management/'+closed.id)).status()).toBe(403);
  await press(button(region,'Enter as a guest'));
  await region.getByRole('combobox',{name:'Bow type',exact:true}).selectOption(user.bow);
  const represents=region.getByRole('combobox',{name:'Representing',exact:true});
  await expect(represents).toHaveValue('independent');
  if(otherClub){
   await represents.selectOption('external-club');
   await region.getByLabel('Other club name',{exact:true}).fill(otherClub);
  }
  await expect(region.getByLabel(/reason/i)).toHaveCount(0);
  await expect(region.getByRole('checkbox')).toHaveCount(0);
  await fits(region);
  if(otherClub)await capture(region,'107-guest-entry');
  await submit(view,button(region,'Request entry'));
  await expect(card(region,user.name).getByText('Requested',{exact:true})).toBeVisible();
  await fits(region);
  return profile.user.id;
 }
 async function revisit(view:Page){
  await view.bringToFront();
  await view.reload();
  return registrations(view);
 }

 await withMobileOwner(origin,async admin=>{
  const {generation}=await boot(admin);
  await post(admin,'admin/presets',{item:preset});
  // Both accept requests from linked archers. Only one invites guests.
  for(const event of [open,closed])await post(admin,'event-management/configuration',{
   id:event.id,commandId:id(),expectedVersion:0,expectedGeneration:generation,reason:'Set up guest registration',
   definition:{name:event.name,date:'2027-10-12',timezone:'UTC',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single'},
   host:{kind:'independent',name:'Range organizer'},registrationOpen:true,...(event===open?{guestRequests:true}:{}),
  });
  // Each signup returns its own session. The browser still signs in on a fresh device.
  for(const {name,email,password} of [guest,visitor]){
   const signup=await request.newContext();
   try{await post(signup,'archers/register',{name,email,password,adult:true});}
   finally{await signup.dispose();}
  }
  const device={viewport,isMobile,hasTouch,userAgent,deviceScaleFactor};
  const first=await browser.newContext(device),second=await browser.newContext(device);
  try{
   const archer=await first.newPage(),peer=await second.newPage();
   const guestId=await apply(archer,guest);
   await expect(card(await revisit(archer),guest.name).getByText('Requested',{exact:true})).toBeVisible();
   const peerId=await apply(peer,visitor,club);
   const pending=await read<EventDetail>(admin,eventPath);
   expect(pending.registrations).toHaveLength(2);
   const original=pending.registrations.find(r=>r.setup.name===guest.name)!;
   expect(original).toMatchObject({state:'requested',bow:guest.bow,representation:{kind:'independent'}});
   expect(pending.registrations.find(r=>r.setup.name===visitor.name)).toMatchObject({
    state:'requested',bow:visitor.bow,representation:{kind:'external-club',declaredName:club}
   });
   expect((await boot(admin)).entries).toHaveLength(0);

   await enter(page,owner);
   const review=await registrations(page);
   await press(button(review,'Review registration '+guest.name+' · '+guest.bow));
   const editor=review.getByRole('form',{name:'Registration editor'});
   await editor.getByRole('combobox',{name:'Registration state',exact:true}).selectOption('accepted');
   await expect(editor.getByRole('combobox',{name:'Registration state',exact:true})).toHaveValue('accepted');
   await editor.getByLabel('Archer number',{exact:true}).fill('41');
   await editor.getByLabel('Private registration decision',{exact:true}).fill(decision);
   await fits(editor);
   await submit(page,button(editor,'Save registration'));
   await expect(card(review,guest.name).getByText('Accepted',{exact:true})).toBeVisible();
   await expect(card(review,visitor.name).getByText('Requested',{exact:true})).toBeVisible();
   const accepted=await revisit(archer);
   await expect(card(accepted,guest.name).getByText('Accepted',{exact:true})).toBeVisible();
   await capture(accepted,'108-guest-accepted');
   const theirs=await revisit(peer);
   await expect(card(theirs,visitor.name).getByText('Requested',{exact:true})).toBeVisible();
   await expect(theirs).not.toContainText(guest.name);
   await expect(theirs).not.toContainText(decision);
   const isolated=await read<EventDetail>(peer.request,eventPath);
   expect(isolated.registrations).toMatchObject([{state:'requested',setup:{name:visitor.name}}]);
   expect(JSON.stringify(isolated)).not.toContain(decision);
   expect(JSON.stringify(await boot(peer.request))).not.toContain(decision);
   expect((await boot(peer.request)).people.map(row=>row.id)).not.toContain(original.personId);
   const confirmed=await boot(admin);
   expect(confirmed.entries).toMatchObject([{id:original.entryId,archerId:original.personId,eventId:open.id,
    name:guest.name,archerNumber:'41',bow:guest.bow,status:'accepted'}]);
   for(const [name,account] of [[guest.name,guestId],[visitor.name,peerId]]){
    expect(confirmed.people.find(p=>p.name===name)?.guardianIds).toEqual([account]);
   }
   for(const client of [admin,archer.request,peer.request])expect((await boot(client)).grants).toHaveLength(0);
   // Bootstrap deliberately omits club rosters. Check the authoritative collections.
   const {collections}=await read<Bundle>(admin,'export');
   expect(collections.eventRegistrations.find(r=>r.id===original.id)).toMatchObject({state:'accepted',decisionReason:decision});
   for(const key of ['clubMemberships','clubAuthorities','grants'])expect(collections[key],key).toHaveLength(0);
   // Close requests in the organizer UI. This must not strand a pending guest.
   await page.bringToFront();
   await press(button(page.getByRole('navigation',{name:'Event management sections'}),'Event details'));
   const settings=page.getByRole('form',{name:'Event details'});
   await press(settings.getByText('Advanced event settings',{exact:true}));
   const allow=settings.getByRole('checkbox',{name:'Allow registration requests',exact:true});
   const guests=settings.getByRole('checkbox',{name:'Allow guest requests',exact:true});
   await expect(guests).toBeChecked();
   await capture(settings.getByRole('group',{name:'Registration',exact:true}),'106-guest-settings');
   await press(allow);
   await expect(guests).toHaveCount(0);
   await press(allow);
   await expect(guests).not.toBeChecked();
   await press(guests);
   await expect(guests).toBeChecked();
   await press(allow);
   const closing=page.waitForResponse(r=>r.request().method()==='POST'&&r.url()===origin+'/api/event-management/configuration');
   await press(button(settings,'Save event details'));
   expect((await closing).status()).toBe(200);
   const after=await read<EventDetail>(admin,eventPath);
   expect(after.host?.registrationOpen).toBe(false);
   expect(after.host?.guestRequests).toBeUndefined();
   const pendingAgain=await revisit(peer);
   await expect(button(pendingAgain,'Enter as a guest')).toHaveCount(0);
   await expect(button(pendingAgain,'Enter another bow')).toHaveCount(0);
   await press(button(pendingAgain,'View entry '+visitor.name+' · '+visitor.bow));
   await press(button(pendingAgain,'Withdraw entry'));
   await press(button(pendingAgain,'Cancel'));
   await expect(card(pendingAgain,visitor.name).getByText('Requested',{exact:true})).toBeVisible();
   await press(button(pendingAgain,'Withdraw entry'));
   await submit(peer,button(pendingAgain,'Confirm withdrawal'));
   await expect(card(pendingAgain,visitor.name).getByText('Withdrawn',{exact:true})).toBeVisible();
   expect((await boot(admin)).entries).toEqual(confirmed.entries);
  }finally{await Promise.all([first.close(),second.close()]);}
 });
});
