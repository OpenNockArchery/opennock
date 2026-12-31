import {expect,request,type APIRequestContext,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,User} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();

// One archer, one archer number, two bows. `separate` gives the keeper a task per bow.
for(const separate of [false,true])test(separate?
 'a keeper with a separate assignment for each of an archer’s bows can tell them apart':
 'a keeper tells an archer’s two bows apart and each keeps its own arrows',async({page,emptyOrigin:origin},info)=>{
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 // The archer's options stay beside the name, however long the bow and keeper are.
 const optionsBesideName=async()=>{
  const name=(await page.locator('.active-archer h2').boundingBox())!,options=(await button('Archer options').boundingBox())!;
  const details=await page.locator('.active-archer>span').evaluateAll(items=>items.map(item=>item.getBoundingClientRect().right));
  expect(Math.min(options.width,options.height)).toBeGreaterThanOrEqual(44);
  expect(options.x).toBeGreaterThanOrEqual(Math.max(name.x+name.width,...details)-1);
  expect(options.y).toBeLessThan(name.y+name.height);expect(options.y+options.height).toBeGreaterThan(name.y);
 };
 const fits=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
 };
 await withMobileOwner(origin,async admin=>{
  async function send<T>(client:APIRequestContext,path:string,data?:object){
   const response=data?await client.post(origin+'/api/'+path,{headers:{Origin:origin},data}):await client.get(origin+'/api/'+path);
   expect(response.status(),path).toBe(200);
   return response.json() as Promise<T>;
  }
  const boot=()=>send<Bootstrap>(admin,'bootstrap');
  const create=async<T,>(collection:string,item:T)=>(await send<{item:T}>(admin,'admin/'+collection,{item})).item;
  const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor practice',ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'single'});
  const event=await create<Event>('events',{id:uuid(),name:'Friday practice',date:'2026-12-18',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,
   presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const groups:Group[]=[];
  for(const number of [1,2])groups.push(await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group '+number,laneId:null,entryIds:[]}));
  const person=(name:string,bowTypes:string[])=>create<Person>('people',{id:uuid(),name,fields:{},bowTypes,coachIds:[],guardianIds:[]});
  const nora=await person('Nora Lake',['Recurve','Compound']),sam=await person('Sam Rivers',['Recurve']);
  const entry=(archer:Person,number:string,bow:string,group:number)=>create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:archer.id,name:archer.name,archerNumber:number,bow,
   division:'Open',distance:18,unit:'m',face:'40 cm',groupId:groups[group].id,laneId:null,status:'accepted',shootingOrder:false});
  const recurve=await entry(nora,'41','Recurve',0),other=await entry(sam,'12','Recurve',0),compound=await entry(nora,'41','Compound',1);
  const {user}=await boot();
  for(const entryIds of separate?[[recurve.id],[compound.id]]:[[recurve.id,other.id,compound.id]])
   await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,entryIds,slot:'A',mode:'digital',
    expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});

  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
  await press(button('Open scoring'));
  const card=page.locator('.score-card'),heading=card.locator('.active-archer');
  const keypad=card.getByRole('group',{name:'Arrow value keypad'});
  const status=card.getByRole('status',{name:'Current end save status'});
  const total=card.locator('.end-total');
  async function shoot(arrows:string[],sum:number){
   for(const arrow of arrows)await press(keypad.getByRole('button',{name:arrow,exact:true}));
   await expect(total).toContainText(String(sum));
   await expect(status).toContainText('Received by server',{timeout:20000});
  }
  async function showing(bow:'Recurve'|'Compound'){
   await expect(heading.getByRole('heading',{name:'Nora Lake',exact:true})).toBeVisible();
   await expect(heading).toContainText(bow);
   await expect(heading).not.toContainText(bow==='Recurve'?'Compound':'Recurve');
  }
  async function saved(){
   return (await boot()).scores.map(score=>[score.entryId,score.end,score.marks.map(mark=>mark.symbol).join(' ')]).sort();
  }
  const expected=[[recurve.id,1,'7 8 6'],[compound.id,1,'10 10 9']].sort();
  const context=async()=>{
   const toggle=button('Change scoring context');
   if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')==='false')await press(toggle);
   return page.locator('#scoring-context');
  };

  if(separate){
   const assignment=(await context()).getByRole('combobox',{name:/assignment/i});
   const labels=await assignment.locator('option').allTextContents();
   expect(labels.sort()).toEqual(['Nora Lake #41 · Compound · Single record','Nora Lake #41 · Recurve · Single record']);
   const choose=async(bow:'Recurve'|'Compound')=>{
    await (await context()).getByRole('combobox',{name:/assignment/i}).selectOption({label:'Nora Lake #41 · '+bow+' · Single record'});
    await showing(bow);
   };
   await choose('Compound');await fits('two-assignments-compound');
   // The record stays readable at the end of the longest assignment.
   if(info.project.name==='desktop-chromium')expect(await assignment.evaluate(element=>{
    const style=getComputedStyle(element),text=document.createElement('canvas').getContext('2d')!;
    text.font=style.font;
    // Leave room for the browser's arrow.
    return element.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)-20-text.measureText(element.querySelector('option:checked')!.textContent!).width;
   })).toBeGreaterThanOrEqual(0);
   await shoot(['10','10','9'],29);
   await choose('Recurve');await expect(total).not.toContainText('29');
   await shoot(['7','8','6'],21);
   await choose('Compound');await expect(total).toContainText('29');
   await expect.poll(saved).toEqual(expected);
   return;
  }

  // Both entries carry the same name and number. Only the bow tells them apart.
  const chooser=page.getByRole('button',{name:/^Find an archer,/});
  const pick=async(bow:'Recurve'|'Compound')=>{
   await press(chooser);
   const sheet=page.getByRole('dialog');
   await press(sheet.getByRole('button',{name:new RegExp('Nora Lake · #41 · '+bow)}));
   await expect(sheet).toHaveCount(0);
   await showing(bow);
  };
  await press(chooser);
  await expect(page.getByRole('dialog').locator('.sheet-row')).toHaveCount(3);
  const listed=(await page.getByRole('dialog').locator('.sheet-row strong').allTextContents()).map(text=>text.replace(/^\d+\. /,'')).sort();
  expect(listed).toEqual(['Nora Lake · #41 · Compound','Nora Lake · #41 · Recurve','Sam Rivers']);
  await fits('two-bows-list');
  await press(page.getByRole('dialog').getByRole('button',{name:'Back to scoring'}));
  await pick('Compound');
  await shoot(['10','10','9'],29);
  await pick('Recurve');
  await expect(total).not.toContainText('29');
  await shoot(['7','8','6'],21);
  await fits('two-bows-recurve');
  await optionsBesideName();
  const screen=page.viewportSize()!;
  if(screen.width<=430){
   for(const width of [320,360,390,430]){
    await page.setViewportSize({...screen,width});await optionsBesideName();
    await page.locator('.score-card').screenshot({path:info.outputPath('two-bows-card-'+width+'.png'),scale:'css',animations:'disabled'});
   }
   await page.setViewportSize(screen);
  }
  await pick('Compound');
  await expect(total).toContainText('29');
  await expect.poll(saved).toEqual(expected);

  // Each bow is in its own group. Choosing one group must still say which bow this is.
  const group=async(name:string)=>{await (await context()).getByRole('combobox',{name:'Scoring group',exact:true}).selectOption({label:name});};
  // Wait for the group to apply before reading the card.
  await group('Group 2');await expect(chooser).toHaveAccessibleName('Find an archer, 1 of 1');
  await showing('Compound');await expect(total).toContainText('29');
  await fits('two-bows-group');
  await group('Group 1');await expect(chooser).toHaveAccessibleName(/^Find an archer, \d of 2$/);
  await press(chooser);
  await press(page.getByRole('dialog').getByRole('button',{name:/Nora Lake/}));
  await showing('Recurve');await expect(total).toContainText('21');
 });
});

test('an archer self-scoring both bows picks one, then the other',async({page,emptyOrigin:origin},info)=>{
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 await withMobileOwner(origin,async admin=>{
  async function send<T>(client:APIRequestContext,path:string,data?:object){
   const response=data?await client.post(origin+'/api/'+path,{headers:{Origin:origin},data}):await client.get(origin+'/api/'+path);
   expect(response.status(),path).toBe(200);
   return response.json() as Promise<T>;
  }
  const boot=(client=admin)=>send<Bootstrap>(client,'bootstrap');
  const create=async<T,>(collection:string,item:T)=>(await send<{item:T}>(admin,'admin/'+collection,{item})).item;
  const signup=await request.newContext({baseURL:origin});
  try{
   const account={name:'Mae Parker',email:'mae@two-bows.test',password:uuid()+'7xA!'};
   await send(signup,'archers/register',{...account,adult:true});
   const me=await boot(signup),manager=await boot(),{siteId,generation}=me,club=uuid(),event=uuid();
   const command=(id:string,definition:object)=>({id,commandId:uuid(),expectedVersion:0,expectedGeneration:generation,reason:'Friday practice',definition});
   await send(admin,'clubs',command(club,{name:'Sage Archery',active:true}));
   const {token}=await send<{token:string}>(signup,'archer-profile',{siteId,generation,actor:me.user.id,action:'issue',kind:'CLUB',bow:'Recurve'});
   const join={siteId,generation,actor:manager.user.id,token},path='clubs/'+club+'/archer';
   const {code}=await send<{code:string}>(admin,path,{...join,confirm:false});
   await send(admin,path,{...join,confirm:true,code});
   const linked=(await boot()).people.find(p=>p.guardianIds.includes(me.user.id))!;
   await create<Person>('people',{...linked,bowTypes:['Recurve','Compound']});
   const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor practice',ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1,recordPolicy:'single'});
   await send(admin,'event-management/configuration',{...command(event,{name:'Friday practice',date:'2026-12-18',timezone:'America/Los_Angeles',
    presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',allowSelfScoring:true}),host:{kind:'club',clubId:club,clubVersion:1,name:'Sage Archery'},registrationOpen:false});
   const bows=['Recurve','Compound'] as const,entries=bows.map(()=>uuid());
   for(const [index,bow] of bows.entries())await send(admin,'event-management/registration',command(uuid(),{eventId:event,entryId:entries[index],personId:linked.id,bow,
    state:'accepted',hostRef:{id:event,version:1},representation:{kind:'independent'},representationSource:{kind:'declared'},decisionReason:'Attending',
    setup:{name:linked.name,archerNumber:'17',division:'Open',distance:18,unit:'m',face:'40 cm',shootingOrder:false}}));
   const user=me.user as User;
   for(const id of entries)await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event,roundId:event,entryIds:[id],slot:'A',
    mode:'digital',actions:['score'],selfScoring:true,expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});

   await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(account.email);
   await page.getByLabel('Password',{exact:true}).fill(account.password);
   await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
   await press(button('Open scoring'));
   const card=page.locator('.score-card'),heading=card.locator('.active-archer'),total=card.locator('.end-total');
   const toggle=button('Change scoring context');
   async function choose(bow:'Recurve'|'Compound'){
    if(await toggle.isVisible()&&await toggle.getAttribute('aria-expanded')==='false')await press(toggle);
    const picker=page.locator('#scoring-context').getByRole('combobox',{name:'Scoring assignment',exact:true});
    await expect(picker.locator('option').filter({hasText:bow+' · #17 · Single record'})).toHaveCount(1);
    await picker.selectOption({label:bow+' · #17 · Single record'});
    await expect(heading).toContainText(bow+' · #17');
    await expect(heading.getByRole('heading',{name:account.name,exact:true})).toBeVisible();
   }
   async function shoot(arrows:string[],sum:number){
    for(const arrow of arrows)await press(card.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:arrow,exact:true}));
    await expect(total).toContainText(String(sum));
    await expect(card.getByRole('status',{name:'Current end save status'})).toContainText('Received by server',{timeout:20000});
   }
   await choose('Compound');await shoot(['10','9','9'],28);
   await choose('Recurve');await expect(total).not.toContainText('28');
   await shoot(['6','5','7'],18);
   await choose('Compound');await expect(total).toContainText('28');
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
   await page.screenshot({path:info.outputPath('self-two-bows.png'),scale:'css',animations:'disabled'});
   expect((await boot()).scores.map(score=>[score.entryId,score.keeperId,score.marks.map(mark=>mark.symbol).join(' ')]).sort())
    .toEqual([[entries[0],user.id,'6 5 7'],[entries[1],user.id,'10 9 9']].sort());
  }finally{await signup.dispose();}
 });
});
