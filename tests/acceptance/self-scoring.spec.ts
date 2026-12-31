import {expect,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Person,Preset} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';

test.use({trace:'off',screenshot:'off',video:'off',timezoneId:'America/Los_Angeles'});

for(const double of [false,true])test(double?'a two-bow archer scores only their assigned second record':'the organizer lets a linked archer score just their own entry',async({page,browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,emptyOrigin:origin},info)=>{
 const id=()=>crypto.randomUUID();
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const button=(name:string,view:Page|Locator=page)=>view.getByRole('button',{name,exact:true});
 async function nav(view:Page,name:string){
  if(await button('Toggle navigation',view).isVisible())await press(button('Toggle navigation',view));
  await press(button(name,view.getByRole('navigation',{name:'Main navigation',exact:true})));
 }
 async function screenshot(panel:Locator,name:string){
  await expect(panel).toBeVisible();
  expect(await panel.innerText()).not.toMatch(/@|[a-f0-9]{8}-[a-f0-9]{4}-|time slot|grant id|keeper id/i);
  expect(await panel.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth,
    -el.getBoundingClientRect().left,el.getBoundingClientRect().right-innerWidth))).toBeLessThanOrEqual(1);
  if(await panel.evaluate(el=>el.matches('form'))){
   expect(await panel.evaluate(el=>[...el.querySelectorAll('button,input,select,summary')]
    .map(node=>node.matches('[type=checkbox]')?node.closest('label')!:node)
    .filter(node=>node.getClientRects().length&&(node.getBoundingClientRect().height<43.99||node.getBoundingClientRect().width<43.99))
    .map(node=>node.tagName))).toEqual([]);
  }
  await panel.screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
 }
 async function post<T>(api:APIRequestContext,path:string,data:object):Promise<T>{
  const response=await api.post(origin+'/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return response.json();
 }
 async function boot(api:APIRequestContext){
  const response=await api.get(origin+'/api/bootstrap');
  expect(response.status()).toBe(200);
  return await response.json() as Bootstrap;
 }
 await withMobileOwner(origin,async admin=>{
  const device=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,timezoneId:'America/Los_Angeles'});
  try{
   const archer=await device.newPage(),name='Mae Parker';
   for(const view of [page,archer])view.setDefaultTimeout(10000);
   const create=async<T,>(collection:string,item:T)=>(await post<{item:T}>(admin,'admin/'+collection,{item})).item;
   const manager=await boot(admin),clubId=id();
   await post(admin,'clubs',{id:clubId,commandId:id(),expectedVersion:0,expectedGeneration:manager.generation,
    definition:{name:'Sage Archery',active:true},reason:'Club practice'});
   await archer.goto(origin);
   await press(button('Create an archer account',archer));
   await archer.getByLabel('Your name').fill(name);
   await archer.getByLabel('Email',{exact:true}).fill('mae@example.test');
   await archer.getByLabel('Password',{exact:true}).fill(id()+'7xA!');
   await archer.getByRole('checkbox',{name:/18 or older/}).check();
   await press(button('Create account',archer));
   await expect(archer.locator('.topbar')).toBeVisible();
   const me=await boot(archer.request);
   expect(me.user.roles).toEqual(['participant']);
   const {siteId,generation}=me;
   const {token}=await post<{token:string}>(archer.request,'archer-profile',{siteId,generation,actor:me.user.id,action:'issue',kind:'CLUB',bow:'Recurve'});
   const join='clubs/'+clubId+'/archer',ticket={siteId,generation,actor:manager.user.id,token};
   const preview=await post<{name:string;code:string}>(admin,join,{...ticket,confirm:false});
   expect(preview.name).toBe(name);
   await post(admin,join,{...ticket,confirm:true,code:preview.code});
   const linked=(await boot(admin)).people.find(p=>p.name===name)!;
   expect(linked.guardianIds).toContain(me.user.id);
   if(double)await create<Person>('people',{...linked,bowTypes:['Recurve','Compound']});
   const recordPolicy=double?'double':'single',slot=double?'B':'A';
   const peer=await create<Person>('people',{id:id(),name:'Sam Rivers',bowTypes:['Compound'],fields:{},coachIds:[],guardianIds:[]});
   const preset=await create<Preset>('presets',{...defaultPreset,id:id(),name:'Indoor practice',ends:3,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy});
   const command=()=>({id:id(),commandId:id(),expectedVersion:0,expectedGeneration:generation,reason:'Friday practice'});
   const event={id:id(),name:'Friday practice'};
   await post(admin,'event-management/configuration',{...command(),id:event.id,
    definition:{name:event.name,date:'2026-12-18',timezone:'America/Los_Angeles',presetId:preset.id,presetVersion:preset.version,recordPolicy},
    host:{kind:'club',clubId,clubVersion:1,name:'Sage Archery'},registrationOpen:false});
   const entries=[linked,peer].map(person=>({id:id(),name:person.name,person,bow:person.bowTypes[0]}));
   if(double)entries.push({...entries[0],bow:'Compound',id:id()});
   for(const entry of entries)await post(admin,'event-management/registration',{...command(),
    definition:{eventId:event.id,entryId:entry.id,personId:entry.person.id,bow:entry.bow,state:'accepted',
     hostRef:{id:event.id,version:1},representation:{kind:'independent'},representationSource:{kind:'declared'},
     setup:{name:entry.name,archerNumber:entry.person.id===linked.id?'17':'18',division:'Open',distance:18,unit:'m',face:'40 cm',shootingOrder:false},decisionReason:'Attending'}});
   const own=double?entries[2]:entries[0],other=entries[1];
   await page.bringToFront();await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(owner.email);
   await page.getByLabel('Password',{exact:true}).fill(owner.password);
   await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
   await expect(page.locator('.topbar')).toBeVisible();
   await nav(page,'Events');
   await press(button('Open event '+event.name));
   const editor=page.getByRole('form',{name:'Event details'});
   const policy=editor.getByRole('checkbox',{name:'Allow self-scoring',exact:true});
   await expect(policy).toBeVisible();await expect(policy).not.toBeChecked();
   await expect(editor.getByRole('combobox',{name:'Event host',exact:true})).toHaveValue('club:'+clubId);
   await press(policy.locator('..'));await expect(policy).toBeChecked();
   await screenshot(editor,'60-self-policy');
   await press(button('Save event details'));
   await expect.poll(async()=>(await boot(admin)).events[0].allowSelfScoring).toBe(true);
   expect((await boot(archer.request)).grants).toHaveLength(0);
   await press(button('Preparation'));
   const region=page.getByRole('region',{name:'Event preparation',exact:true});
   await press(button('Assignments',region));
   const form=region.getByRole('form',{name:'Assign tasks'});
   await press(form.getByRole('checkbox',{name:'Self-scoring',exact:true}).locator('..'));
   const selector=form.getByRole('combobox',{name:'Archer',exact:true});
   const choices=entries.filter(entry=>entry.person.id===linked.id).map(entry=>name+' · '+entry.bow+' · #17');
   expect((await selector.locator('option').allTextContents()).sort()).toEqual(['Choose an archer',...choices].sort());
   await selector.selectOption(own.id);
   // The only round and record are implicit. A double-scored round offers both records.
   await expect(form.getByRole('combobox')).toHaveCount(double?2:1);
   if(double){
    const record=form.getByRole('combobox',{name:'Scorecard'});
    await expect(record.locator('option')).toHaveText(['Record A','Record B']);
    await record.selectOption('B');
   }
   await expect(button('Save assignment',form)).toBeEnabled();
   await screenshot(form,'61-self-assignment');
   await press(button('Save assignment',form));
   await expect.poll(async()=>(await boot(admin)).grants.length).toBe(1);
   const grant=(await boot(admin)).grants[0];
   expect(grant).toMatchObject({selfScoring:true,eventId:event.id,roundId:event.id,userId:me.user.id,keeperId:me.user.id,entryIds:[own.id],actions:['score'],revoked:false,slot,mode:'digital'});
   const archerView=await boot(archer.request);
   expect(archerView.grants.map(g=>g.id)).toEqual([grant.id]);
   expect(archerView.entries.map(e=>e.id).sort()).toEqual(entries.filter(entry=>entry.person.id===linked.id).map(entry=>entry.id).sort());
   expect(JSON.stringify(archerView)).not.toContain(other.name);
   await archer.bringToFront();await archer.reload();
   await expect(archer.locator('.topbar')).toBeVisible();
   const open=archer.getByRole('button',{name:/^(Open|Resume) scoring$/});
   const card=archer.locator('.score-card'),keypad=card.getByRole('group',{name:'Arrow value keypad'});
   const status=card.getByRole('status',{name:'Current end save status'});
   await expect(open.or(card)).toBeVisible();
   if(await open.isVisible())await press(open);
   await expect(card.locator('h2')).toHaveText(name);
   const heading=card.locator('.active-archer');
   await expect(heading).toContainText(own.bow+' · #17'+(double?' · Record B':' · Single record'));
   expect((await heading.innerText()).split(name).length).toBe(2);
   if(double)await expect(heading).not.toContainText('Recurve');
   await press(button('9',keypad));
   await expect(status).toContainText('Received by server',{timeout:20000});
   await device.setOffline(true);
   for(const arrow of ['8','10'])await press(button(arrow,keypad));
   await expect(status).toContainText('Saved on this device');
   expect((await boot(admin)).scores[0].marks.map(m=>m.symbol)).toEqual(['9']);
   await device.setOffline(false);
   await expect(status).toContainText('Received by server',{timeout:20000});
   const first=(await boot(admin)).scores[0];
   expect(first).toMatchObject({entryId:own.id,actorId:me.user.id,keeperId:me.user.id,revision:3,slot,end:1});
   expect(first.marks.map(m=>m.symbol)).toEqual(['9','8','10']);
   await screenshot(card,'62-self-end');
   await press(button('Next end',archer));
   await device.setOffline(true);
   await press(button('7',keypad));await expect(status).toContainText('Saved on this device');
   await page.bringToFront();
   await region.getByRole('combobox',{name:'Assignment',exact:true}).selectOption(grant.id);
   await press(button('Remove assignment',region));
   await press(button('Confirm removal',region));
   await expect.poll(async()=>(await boot(admin)).grants[0].revoked).toBe(true);
   await archer.bringToFront();await device.setOffline(false);
   await expect(keypad).toHaveCount(0,{timeout:22000});
   await press(archer.locator('.connection'));
   await expect(archer.locator('.device-health')).toContainText('Your scoring access ended.');
   await press(button('Review saved work',archer));
   const pending=archer.getByRole('region',{name:'Saved work review'}).getByRole('article');
   await expect(pending).toContainText('7');await expect(pending).toContainText(name);
   const after=await boot(admin);
   expect(after.scores).toEqual([first]);
   expect(after.grants[0].entryIds).toEqual([own.id]);
   expect((await boot(archer.request)).grants.every(g=>g.revoked)).toBe(true);
   await page.bringToFront();
   await press(button('Event details'));await expect(policy).toBeChecked();
   await press(policy.locator('..'));await expect(policy).not.toBeChecked();
   await press(button('Save event details'));
   await expect.poll(async()=>(await boot(admin)).events[0].allowSelfScoring).toBe(false);
   await press(button('Preparation'));await press(button('Assignments',region));
   await expect(form).toBeVisible();
   await expect(form.getByRole('checkbox',{name:'Self-scoring',exact:true})).toHaveCount(0);
   expect((await boot(admin)).scores).toEqual([first]);
  }finally{await device.close();}
 });
});
