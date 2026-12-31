import {expect,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import type {Bootstrap} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';

test.use({trace:'off',screenshot:'off',video:'off',timezoneId:'America/Los_Angeles'});

test('a participant and the organizer independently score the participant’s guided practice',async({
 page,browser,request,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,emptyOrigin:origin
})=>{
 const id=()=>crypto.randomUUID();
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const button=(view:Page|Locator,name:string)=>view.getByRole('button',{name,exact:true});
 async function post<T>(client:APIRequestContext,path:string,data:object):Promise<T>{
  const response=await client.post(origin+'/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return response.json();
 }
 async function boot(client:APIRequestContext){
  const response=await client.get(origin+'/api/bootstrap');
  expect(response.status()).toBe(200);
  return await response.json() as Bootstrap;
 }
 await withMobileOwner(origin,async admin=>{
  const device=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,timezoneId:'America/Los_Angeles'});
  try{
   const archer=await device.newPage(),name='Mae Parker';
   for(const view of [page,archer])view.setDefaultTimeout(16000);
   const {siteId,generation,user:organizer}=await boot(admin),clubId=id();
   await post(admin,'clubs',{id:clubId,commandId:id(),expectedVersion:0,expectedGeneration:generation,
    definition:{name:'Sage Archery',active:true},reason:'Club practice'});

   // A real alternative lets us change Record A without changing Record B or the policy.
   const alternate={name:'Kit Quinn',email:'kit@example.test'};
   const invite=await post<{token:string}>(admin,'admin/invites',{...alternate,roles:['scorer']});
   await post(request,'invites/accept',{...alternate,token:invite.token,password:id()+'9xA!'});
   const {user:substitute}=await boot(request);

   await archer.goto(origin);
   await press(button(archer,'Create an archer account'));
   await archer.getByLabel('Your name').fill(name);
   await archer.getByLabel('Email',{exact:true}).fill('mae@example.test');
   await archer.getByLabel('Password',{exact:true}).fill(id()+'7xA!');
   await archer.getByRole('checkbox',{name:/18 or older/}).check();
   await press(button(archer,'Create account'));
   await expect(archer.locator('.topbar')).toBeVisible();
   const {user:participant}=await boot(archer.request);
   expect(participant.roles).toEqual(['participant']);
   const {token}=await post<{token:string}>(archer.request,'archer-profile',{siteId,generation,actor:participant.id,action:'issue',kind:'CLUB',bow:'Recurve'});
   const join='clubs/'+clubId+'/archer',ticket={siteId,generation,actor:organizer.id,token};
   const preview=await post<{name:string;code:string}>(admin,join,{...ticket,confirm:false});
   expect(preview.name).toBe(name);
   await post(admin,join,{...ticket,confirm:true,code:preview.code});
   const initial=await boot(admin),person=initial.people.find(row=>row.name===name)!;
   expect(person.guardianIds).toContain(participant.id);

   await page.bringToFront();
   await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(owner.email);
   await page.getByLabel('Password',{exact:true}).fill(owner.password);
   await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
   await press(button(page,'Set up a practice'));
   const guide=page.getByRole('region',{name:'Club setup guide'});
   const select=(name:string)=>guide.getByRole('combobox',{name,exact:true});
   await select('Club').selectOption(clubId);
   await press(button(guide,'Continue to archers'));
   await press(guide.getByRole('checkbox',{name,exact:true}));
   await expect(select('Bow for '+name)).toHaveValue('Recurve');
   await press(button(guide,'Continue with 1 archer'));
   const distance=guide.getByLabel('Distance',{exact:true});
   await distance.fill('18');
   const edit=guide.getByText('Edit scorers',{exact:true});
   await press(edit);
   await expect(guide.getByRole('checkbox',{name,exact:true})).toHaveCount(0);
   await press(guide.getByRole('checkbox',{name:alternate.name,exact:true}));
   await select('Scoring records').selectOption({label:'Two independent scorecards'});
   const first=select('Scorer for '+name),second=select('Second scorer for every archer');
   await second.selectOption({label:organizer.name});
   const self={label:name+' (self)'};
   await first.selectOption(self);
   await expect(first).toHaveValue(participant.id);
   await expect(second).toHaveValue(organizer.id);
   const allow=guide.getByRole('checkbox',{name:'Allow self-scoring',exact:true}),start=button(guide,'Start scoring');
   await expect(allow).toHaveAccessibleDescription(name+' · Recurve · Record A');
   await expect(allow).not.toBeChecked();
   await expect(start).toBeDisabled();
   await press(allow);
   await expect(start).toBeEnabled();
   await first.selectOption({label:alternate.name});
   await expect(first).toHaveValue(substitute.id);
   await expect(allow).toHaveCount(0);
   await expect(start).toBeEnabled();
   await first.selectOption(self);
   await expect(allow).not.toBeChecked();
   await expect(start).toBeDisabled();
   await press(edit);
   await press(allow);
   await expect(start).toBeEnabled();

   // Losing connectivity during the last account check must leave an editable draft.
   const retry=button(guide,'Retry scorer check');
   await page.context().setOffline(true);
   try{
    await press(start);
    await expect(retry).toBeVisible({timeout:25000});
    await expect(button(guide,'Retry setup')).toHaveCount(0);
    await expect(distance).toBeEditable();
    await distance.fill('20');
   }finally{await page.context().setOffline(false);}
   const untouched=await boot(admin);
   expect(untouched.presets.map(p=>p.id)).toEqual(initial.presets.map(p=>p.id));
   expect(untouched.events).toHaveLength(0);
   expect(untouched.grants).toHaveLength(0);
   await press(retry);
   await expect(allow).not.toBeChecked();
   await expect(distance).toHaveValue('20');
   await expect(start).toBeDisabled();
   await press(allow);
   await press(start);

   const card=(view:Page)=>view.locator('.score-card');
   await expect(card(page).locator('.active-archer')).toContainText('Record B',{timeout:30000});
   const created=await boot(admin);
   expect(created.events).toHaveLength(1);
   const [event]=created.events,[entry]=created.entries;
   expect(event).toMatchObject({recordPolicy:'double',allowSelfScoring:true});
   expect(created.entries).toHaveLength(1);
   expect(entry).toMatchObject({archerId:person.id,eventId:event.id,bow:'Recurve',distance:20});
   const scope={eventId:event.id,roundId:event.id,entryIds:[entry.id],actions:['score'],mode:'digital',revoked:false};
   expect(created.grants).toHaveLength(2);
   const a=created.grants.find(g=>g.slot==='A')!,b=created.grants.find(g=>g.slot==='B')!;
   expect(a).toMatchObject({...scope,selfScoring:true,userId:participant.id,keeperId:participant.id});
   expect(b).toMatchObject({...scope,userId:organizer.id,keeperId:organizer.id});
   expect(b.selfScoring).toBeUndefined();
   const mine=await boot(archer.request);
   expect(mine.user.roles).toEqual(['participant']);
   expect(mine.grants.map(g=>g.id)).toEqual([a.id]);
   expect((await boot(request)).grants).toHaveLength(0);

   const marks=(view:Page)=>card(view).getByLabel('Current end marks').getByRole('button');
   const compare=(view:Page)=>card(view).locator('.receipt-line');
   async function blind(view:Page,slot:'A'|'B',arrows:string[]){
    await expect(compare(view)).toContainText('Awaiting comparison');
    await expect(view.getByRole('region',{name:'Arrow differences'})).toHaveCount(0);
    const {scores}=await boot(view.request);
    expect(scores).toHaveLength(arrows.length?1:0);
    if(arrows.length){
     expect(scores[0].slot).toBe(slot);
     expect(scores[0].marks.map(m=>m.symbol)).toEqual(arrows);
    }
   }
   async function score(view:Page,arrows:string[]){
    const keys=card(view).getByRole('group',{name:'Arrow value keypad'});
    for(const arrow of arrows)await press(button(keys,arrow));
    await expect(card(view).getByRole('status',{name:'Current end save status'})).toContainText('Received by server',{timeout:20000});
   }
   await score(page,['8','10']);
   await blind(page,'B',['8','10']);
   await archer.bringToFront();
   await archer.reload();
   const open=archer.getByRole('button',{name:/^(Open|Resume) scoring$/});
   await expect(open.or(card(archer))).toBeVisible();
   if(await open.isVisible())await press(open);
   await expect(card(archer).locator('.active-archer')).toContainText('Record A');
   await expect(marks(archer)).toHaveCount(0);
   await blind(archer,'A',[]);
   await score(archer,['10','9','8']);
   await blind(archer,'A',['10','9','8']);
   await page.bringToFront();
   await expect(marks(page)).toHaveText(['8','10']);
   await blind(page,'B',['8','10']);
   await score(page,['9']);
   await expect(compare(page)).toContainText('Matched',{timeout:20000});
   await archer.bringToFront();
   await expect(compare(archer)).toContainText('Matched',{timeout:20000});
   const {scores}=await boot(admin);
   expect(scores).toHaveLength(2);
   for(const [grant,sequence] of [[a,['10','9','8']],[b,['8','10','9']]] as const){
    const row=scores.find(s=>s.slot===grant.slot)!;
    expect(row).toMatchObject({entryId:entry.id,end:1,source:'digital',actorId:grant.userId,keeperId:grant.userId,revision:3});
    expect(row.marks.map(mark=>mark.symbol)).toEqual(sequence);
   }
  }finally{await device.close();}
 });
});
