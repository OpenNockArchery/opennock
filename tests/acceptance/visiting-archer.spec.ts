import {expect,request,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import type {EventDetail} from '../../src/client/event-commands';
import {defaultAnalysisMetrics} from '../../src/domain/analysis';
import type {ComparisonViewResult} from '../../src/domain/cohorts';
import type {LiveField} from '../../src/domain/live-event';
import type {PracticeLibrary} from '../../src/domain/quick-practice';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,OperationReceipt,Person,ScoreOperation} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {createFaultGateway} from '../mobile/fault-gateway';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {openSection} from './progress-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

// Written out here so the expected totals never come from the app's scoring code.
const points:Record<string,number>={X:10,M:0};
const worth=(end:string)=>end.split(' ').reduce((sum,symbol)=>sum+(points[symbol]??Number(symbol)),0);
const total=(ends:string[])=>ends.reduce((sum,end)=>sum+worth(end),0);

test('a visiting archer shoots two bows and each result counts once while their practice stays private',async({
 page,browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,emptyOrigin:origin
},info)=>{
 const id=()=>crypto.randomUUID(),date='2026-12-12',from='2026-12-01',through='2026-12-31';
 const preset={...defaultPreset,id:id(),name:'Club nine',ends:3,arrowsPerEnd:3};
 const event={id:id(),name:'Winter open'},clubId=id(),hostClub='Harbor Archers',homeClub='East Ridge Archery';
 const account=(name:string)=>({name,email:id()+'@visit.test',password:id()+'7xA!'});
 const guest=account('Nora Lake'),scorer=account('Sam Cole'),outsider=account('Kit Finch');
 const member:Person={id:id(),name:'Omar Reed',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]};
 const visits=[
  {name:guest.name,bow:'Recurve',division:'Open Recurve',ends:['X 9 7','10 8 M','9 9 6']},
  {name:guest.name,bow:'Compound',division:'Open Compound',ends:['X X 10','10 9 9','10 10 8']},
 ];
 const home={name:member.name,bow:'Recurve',division:'Open Recurve',ends:['8 7 6','9 5 5','7 7 1']};
 const cards=[...visits,home];
 // Three different totals make a swapped or doubled entry visible everywhere.
 expect(cards.map(card=>total(card.ends))).toEqual([68,86,55]);

 const press=(control:Locator)=>hasTouch?control.tap({timeout:12_000}):control.click({timeout:12_000});
 const button=(view:Page|Locator,name:string)=>view.getByRole('button',{name,exact:true});
 const box=(view:Page|Locator,name:string)=>view.getByRole('combobox',{name,exact:true});
 const tick=async(control:Locator)=>{await press(control.locator('..'));await expect(control).toBeChecked();};
 async function capture(panel:Locator,name:string){
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(el=>Math.max(document.documentElement.scrollWidth-innerWidth,el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1);
  await panel.screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
 }
 async function read<T>(client:APIRequestContext,path:string){
  const response=await client.get(origin+'/api/'+path);
  expect(response.status(),path).toBe(200);
  return await response.json() as T;
 }
 const attempt=(client:APIRequestContext,path:string,data:object)=>
  client.post(origin+'/api/'+path,{headers:{Origin:origin},data});
 async function post<T=unknown>(client:APIRequestContext,path:string,data:object){
  const response=await attempt(client,path,data);
  expect(response.status(),path+' '+(response.ok()?'':await response.text())).toBe(200);
  return await response.json() as T;
 }
 const boot=(client:APIRequestContext)=>read<Bootstrap>(client,'bootstrap');
 async function enter(view:Page,user:{email:string;password:string},address=origin){
  await view.bringToFront();
  view.setDefaultTimeout(15_000);
  await view.goto(address);
  await view.getByLabel('Email',{exact:true}).fill(user.email);
  await view.getByLabel('Password',{exact:true}).fill(user.password);
  await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
  await expect(view.locator('.topbar')).toBeVisible();
 }
 const menu=(view:Page)=>view.getByRole('navigation',{name:'Main navigation'});
 async function showMenu(view:Page){
  if(!await button(menu(view),'Results').isVisible())await press(button(view,'Toggle navigation'));
  await expect(button(menu(view),'Results')).toBeVisible();
 }
 async function nav(view:Page,name:string){
  await view.bringToFront();
  await showMenu(view);
  await press(button(menu(view),name));
 }
 const sections=(view:Page)=>view.getByRole('navigation',{name:'Event management sections'});
 async function openEvent(view:Page,section:string){
  await nav(view,'Events');
  // The Events page keeps the last event open. Start from its list.
  const list=button(view,'All events'),choice=button(view,'Open event '+event.name);
  await expect(list.or(choice).first()).toBeVisible();
  if(await list.isVisible())await press(list);
  await press(choice);
  await press(button(sections(view),section));
 }

 await withMobileOwner(origin,async admin=>{
  const {generation,siteId,user:{id:ownerId}}=await boot(admin);
  const command=(target:string,definition:object,reason:string)=>
   ({id:target,commandId:id(),expectedVersion:0,expectedGeneration:generation,definition,reason});
  await post(admin,'admin/presets',{item:preset});
  await post(admin,'clubs',command(clubId,{name:hostClub,active:true},'Host club'));
  await post(admin,'admin/people',{item:member});
  await post(admin,'clubs/'+clubId+'/membership',command(id(),{
   clubId,personId:member.id,periods:[{id:id(),joinedOn:'2026-01-01',leftOn:null}]
  },'Joined the club'));
  await post(admin,'event-management/configuration',{...command(event.id,{
   name:event.name,date,timezone:'UTC',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single'
  },'Set up the winter open'),host:{kind:'club',clubId,clubVersion:1,name:hostClub},registrationOpen:true,guestRequests:true});
  const homeEntry=id();
  await post(admin,'event-management/registration',command(id(),{
   eventId:event.id,entryId:homeEntry,personId:member.id,bow:home.bow,state:'accepted',hostRef:{id:event.id,version:1},
   representation:{kind:'club',clubId,clubVersion:1,name:hostClub},representationSource:{kind:'declared'},decisionReason:null,
   setup:{name:member.name,archerNumber:'12',division:home.division,distance:18,unit:'m',face:'40 cm',shootingOrder:false}
  },'Club entry'));
  for(const person of [guest,outsider]){
   const signup=await request.newContext();
   try{await post(signup,'archers/register',{...person,adult:true});}finally{await signup.dispose();}
  }
  const invited=await post<{token:string}>(admin,'admin/invites',{email:scorer.email,name:scorer.name,roles:['scorer']});
  const signup=await request.newContext();
  try{await post(signup,'invites/accept',{...scorer,token:invited.token});}finally{await signup.dispose();}

  const device={viewport,isMobile,hasTouch,userAgent,deviceScaleFactor};
  const gateway=await createFaultGateway(origin);
  const contexts=await Promise.all([1,2,3].map(()=>browser.newContext(device)));
  try{
   const [archer,keeper,stranger]=await Promise.all(contexts.map(context=>context.newPage()));

   // 1. The visitor asks for two bows. The organizer decides both.
   await enter(archer,guest);
   const me=await boot(archer.request);
   expect(me.user.roles).toEqual(['participant']);
   await openEvent(archer,'Registrations');
   const requests=archer.getByRole('region',{name:'Event registrations'});
   const entered=(view:Locator,bow:string)=>view.getByRole('article').filter({hasText:guest.name+' · '+bow});
   for(const [index,{bow}] of visits.entries()){
    await press(button(requests,index?'Enter another bow':'Enter as a guest'));
    await box(requests,'Bow type').selectOption(bow);
    await box(requests,'Representing').selectOption('external-club');
    await requests.getByLabel('Other club name',{exact:true}).fill(homeClub);
    // Only the organizer decides which ranking an entry joins.
    await expect(requests.getByLabel(/division/i)).toHaveCount(0);
    await press(button(requests,'Request entry'));
    await expect(entered(requests,bow).getByText('Requested',{exact:true})).toBeVisible();
   }
   await enter(page,owner);
   await openEvent(page,'Registrations');
   const review=page.getByRole('region',{name:'Event registrations'}),editor=review.getByRole('form',{name:'Registration editor'});
   for(const [index,{bow,division}] of visits.entries()){
    await press(button(review,'Review registration '+guest.name+' · '+bow));
    await box(editor,'Registration state').selectOption('accepted');
    const number=editor.getByLabel('Archer number',{exact:true});
    // The number belongs to the archer, so the second bow already has it.
    if(index)await expect(number).toHaveValue('41');else await number.fill('41');
    await editor.getByLabel('Division (optional)',{exact:true}).fill(division);
    await expect(editor).toContainText('A division is required to publish results.');
    if(!index)await capture(editor,'109-visitor-division');
    await press(button(editor,'Save registration'));
    await expect(entered(review,bow).getByText('Accepted',{exact:true})).toBeVisible();
   }
   const accepted=await boot(admin);
   const nora=accepted.people.find(person=>person.name===guest.name)!;
   expect(nora).toMatchObject({guardianIds:[me.user.id],coachIds:[],source:'event-guest'});
   const entryId=(card:typeof home)=>accepted.entries.find(e=>e.name===card.name&&e.bow===card.bow)!.id;
   expect(accepted.entries).toHaveLength(3);
   for(const {bow,division} of visits)expect(accepted.entries.find(e=>e.archerId===nora.id&&e.bow===bow)).toMatchObject({
    eventId:event.id,archerNumber:'41',division,distance:18,unit:'m',face:'40 cm',status:'accepted'
   });
   const {collections}=await read<Bundle>(admin,'export');
   expect(collections.clubMemberships.map(row=>row.personId)).toEqual([member.id]);
   for(const key of ['clubAuthorities','eventAuthorities','grants'])expect(collections[key],key).toHaveLength(0);
   for(const registration of collections.eventRegistrations.filter(row=>row.personId===nora.id))
    expect(registration.representation).toEqual({kind:'external-club',declaredName:homeClub});
   // Acceptance lets the archer see their own two entries and nothing else.
   const own=await boot(archer.request);
   expect(own.user.roles).toEqual(['participant']);
   expect(own.grants).toEqual([]);
   expect(own.entries.map(e=>e.id).sort()).toEqual(visits.map(entryId).sort());
   expect(JSON.stringify(own)).not.toContain(member.name);

   // 2. A separate scorer needs an explicit assignment.
   await openEvent(page,'Preparation');
   const preparation=page.getByRole('region',{name:'Event preparation',exact:true});
   await box(preparation,'Round action').selectOption('round-open');
   await press(button(preparation,'Open round'));
   await expect(preparation.getByText('Round opened.',{exact:true})).toBeVisible();
   await press(button(preparation,'Assignments'));
   const assign=preparation.getByRole('form',{name:'Assign tasks'});
   await expect(box(assign,'Assigned to').locator('option').filter({hasText:scorer.name})).toHaveCount(1);
   await box(assign,'Assigned to').selectOption({label:scorer.name});
   await tick(assign.getByRole('checkbox',{name:'Record scores',exact:true}));
   for(const card of cards)await tick(assign.getByRole('checkbox',{name:card.name+' · '+card.bow+' · #'+(card===home?'12':'41'),exact:true}));
   await press(button(assign,'Save assignment'));
   await expect(preparation.getByText('Assignment saved.',{exact:true})).toBeVisible();
   const prepared=await boot(admin),grant=prepared.grants[0];
   expect(prepared.grants).toHaveLength(1);
   expect(grant).toMatchObject({eventId:event.id,keeperName:scorer.name,slot:'A',mode:'digital',actions:['score'],revoked:false});
   expect([...grant.entryIds].sort()).toEqual(cards.map(entryId).sort());
   // The visitor cannot score, not even with the scorer's assignment reference.
   expect((await boot(archer.request)).grants).toEqual([]);
   await archer.bringToFront();await showMenu(archer);
   await expect(button(menu(archer),'Score')).toHaveCount(0);
   const forged=(user:string):ScoreOperation=>({id:id(),siteId,generation,deviceId:'visitor',grantId:grant.id,eventId:event.id,roundId:event.id,
    entryId:entryId(visits[0]),keeperId:user,slot:'A',end:1,baseRevision:0,predecessorId:null,
    laneVisitId:prepared.laneVisits.find(visit=>visit.entryId===entryId(visits[0]))!.id,policyDeclarationId:grant.policyDeclarationId,
    marks:[{id:id(),symbol:'10'}],orderKnown:false,outOfOrder:false,kind:'marks',source:'digital',clientAt:new Date().toISOString()});
   for(const user of [me.user.id,grant.keeperId]){
    const refused=await attempt(archer.request,'operations',{operations:[forged(user)]});
    if(refused.ok())expect((await refused.json() as {receipts:OperationReceipt[]}).receipts.map(r=>r.status)).toEqual(['rejected']);
    else expect(refused.status()).toBe(403);
   }
   expect((await boot(admin)).scores).toEqual([]);

   const compound=entryId(visits[1]);
   // Lose the reply for the last arrow of one of the visitor's ends, after the server saved it.
   gateway.dropNextMatching(r=>r.path==='/api/operations'&&r.method==='POST'&&r.upstreamStatus===200&&
    (JSON.parse(r.body).operations as ScoreOperation[]).some(op=>op.entryId===compound&&op.end===2&&op.marks.length===3));
   await enter(keeper,scorer,gateway.origin);
   await nav(keeper,'Score');
   const sheet=keeper.locator('.score-card'),start=keeper.getByRole('button',{name:/^(Open|Resume) scoring$/});
   await expect(sheet.or(start).first()).toBeVisible();
   if(await start.isVisible())await press(start);
   const heading=sheet.locator('h2'),bowName=sheet.locator('.score-setup-context');
   const saved=sheet.getByRole('status',{name:'Current end save status'}),marks=sheet.getByLabel('Current end marks').getByRole('button');
   const showing=async()=>{
    const name=(await heading.innerText()).trim();
    return name===home.name?home:visits.find(v=>v.name===name&&v.bow===bows)!;
   };
   let bows='';
   for(const end of [1,2,3]){
    await expect(keeper.getByLabel('Current end',{exact:true})).toHaveValue(String(end));
    const seen=new Set<typeof home>();
    for(let turn=0;turn<cards.length;turn++){
     await expect(marks).toHaveCount(0);
     bows=(await heading.innerText()).trim()===guest.name?(await bowName.innerText()).trim():'';
     const card=await showing();
     expect(card).toBeTruthy();expect(seen.has(card)).toBe(false);seen.add(card);
     for(const symbol of card.ends[end-1].split(' '))await press(button(sheet.getByRole('group',{name:'Arrow value keypad'}),symbol));
     await expect(sheet.locator('.end-total strong')).toHaveText(String(worth(card.ends[end-1])));
     await expect(saved).toContainText('Complete');
     await expect(saved).toContainText('Received by server',{timeout:45_000});
     if(end===3&&card===visits[1])await capture(sheet,'110-visitor-scored');
     const before=turn===0&&end===1?(await boot(admin)).scores:null;
     // Once everyone has finished, the last archer leads on to the next end.
     if(turn<cards.length-1)await press(button(keeper,'Next Archer'));
     else{
      await expect(button(keeper,'Next Archer')).toHaveCount(0);
      if(end<3)await press(button(keeper,'Go to end '+(end+1)));
      else await expect(button(keeper,'Review scorecard')).toBeVisible();
     }
     if(before)expect((await boot(admin)).scores).toEqual(before);
    }
   }
   const sent=gateway.requests('/api/operations').filter(r=>r.method==='POST'),lost=sent.find(r=>r.dropped)!;
   const again=sent.filter(r=>r!==lost&&r.bodyBytes.equals(lost.bodyBytes));
   expect(again).toHaveLength(1);
   const receipts=(body?:string)=>(JSON.parse(body!) as {receipts:OperationReceipt[]}).receipts;
   expect(receipts(again[0].upstreamBody)).toEqual(receipts(lost.upstreamBody).map(r=>({...r,status:'duplicate'})));
   const scored=(await boot(admin)).scores;
   expect(scored).toHaveLength(9);
   for(const card of cards){
    const rows=scored.filter(s=>s.entryId===entryId(card)).sort((a,b)=>a.end-b.end);
    expect(rows.map(s=>s.marks.map(m=>m.symbol).join(' '))).toEqual(card.ends);
    expect(rows.every(s=>s.keeperId===grant.keeperId&&s.actorId===grant.keeperId&&s.revision===3&&!s.conflict)).toBe(true);
   }
   expect(new Set(scored.flatMap(s=>s.marks.map(m=>m.id))).size).toBe(27);

   // 3. Team analysis needs a declared activity. The visitor's private practice never supplies one.
   const cohortId=id();
   await post(admin,'coaching/cohorts',{id:cohortId,commandId:id(),name:'Winter squad',archerIds:[nora.id,member.id],coachIds:[],expectedVersion:0});
   for(const person of [nora,member])await post(admin,'coaching/membership',{id:id(),cohortId,archerId:person.id,effectiveOn:from,member:true,
    expectedPreviousId:null,reason:'Shot the winter open',expectedRevision:(await boot(admin)).revision});
   const setup=(bow:string)=>({presetId:preset.id,presetVersion:preset.version,bow,distance:18,unit:'m' as const,face:'40 cm'});
   const views:Record<string,string>={};
   for(const [name,population] of Object.entries({
    squad:{kind:'cohort',cohortId},archer:{kind:'archers',archerIds:[nora.id]},club:{kind:'club',clubId}
   }))for(const {bow} of visits){
    const view=views[name+' '+bow]=id();
    await post(admin,'coaching/views',{id:view,commandId:id(),expectedVersion:0,name:name+' '+bow,reason:'Winter review',definition:{
     population,from,to:through,setup:setup(bow),metrics:defaultAnalysisMetrics(preset),includeProvisional:false,doubleOnly:false,
     selection:{kind:'matching'},display:{tab:'archers',sort:'date-desc',columns:['total','arrowMean','status','coverage','notes']}
    }});
   }
   const analysis=async(name:string)=>(await read<{comparison:ComparisonViewResult}>(admin,'coaching/comparison?viewId='+views[name])).comparison;
   const counted=async(name:string)=>(await analysis(name)).included.map(r=>[r.entryId,r.analysis.total]).sort();
   for(const name of Object.keys(views))expect(await counted(name),name).toEqual([]);

   const row=(card:typeof home)=>[entryId(card),total(card.ends)];
   const expected:Record<string,unknown[]>={
    'squad Recurve':[row(visits[0]),row(home)].sort(),'squad Compound':[row(visits[1])],
    'archer Recurve':[row(visits[0])],'archer Compound':[row(visits[1])],'club Recurve':[row(home)],'club Compound':[],
   };
   // Added by hand from the cards: Recurve 68 (visitor) and 55 (member), Compound 86, nine arrows each.
   const pooled:Record<string,Record<string,unknown>>={
    'squad Recurve':{rounds:2,archers:2,arrows:18,total:123,meanScore:61.5},'squad Compound':{rounds:1,archers:1,arrows:9,total:86,meanScore:86},
    'archer Recurve':{rounds:1,archers:1,arrows:9,total:68,meanScore:68},'archer Compound':{rounds:1,archers:1,arrows:9,total:86,meanScore:86},
    'club Recurve':{rounds:1,archers:1,arrows:9,total:55,meanScore:55},'club Compound':{rounds:0,archers:0,arrows:0,total:0,meanScore:null},
   };
   const everywhere=async()=>{for(const name of Object.keys(views)){
    expect(await counted(name),name).toEqual(expected[name]);
    const {comparison}=await analysis(name);
    expect(comparison.competition,name).toMatchObject({...pooled[name],duplicateRounds:0});expect(comparison.practice,name).toMatchObject({rounds:0,total:0});
   }};

   await nav(archer,'Quick practice');
   await expect(archer.locator('.quick')).toContainText('Always private');
   await press(button(archer,'Me'));
   await archer.getByLabel('Distance (optional)',{exact:true}).fill('18');
   const format=archer.locator('.quick summary').filter({hasText:'Round'});
   await press(format);await archer.getByLabel('Ends',{exact:true}).fill('1');await press(format);
   await press(button(archer,'Start scoring'));
   for(let arrow=0;arrow<3;arrow++)await press(button(archer.getByRole('group',{name:'Arrow value keypad'}),'X'));
   await expect(archer.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');
   await press(button(archer,'Finish practice'));await press(button(archer,'Finish and lock scores'));
   await press(button(archer,'View my shooting'));
   await expect(archer.locator('.private-totals dd')).toHaveText(['1','3','1']);
   await expect(archer.locator('.private-entry')).toContainText('30 pts');
   const shelf=(client:APIRequestContext,actor:string)=>
    post<PracticeLibrary>(client,'quick-practice',{action:'library',offset:0,actor,siteId,generation});
   const mine=await shelf(archer.request,me.user.id);
   expect(mine.practices).toHaveLength(1);expect(mine.cards).toHaveLength(1);
   const practiceIds=[mine.practices[0].id,mine.cards[0].id,mine.cards[0].card.guest.code];

   // While the event still takes guests, an unrelated archer can open it but sees nobody in it.
   await enter(stranger,outsider);
   const peek=stranger.request,official='event-management/'+event.id;
   const secrets=[guest.name,member.name,nora.id,...cards.map(entryId),...practiceIds];
   const detail=await read<EventDetail>(peek,official);
   expect(detail).toMatchObject({actions:[],registrations:[],people:[],authorities:[],accounts:[]});
   for(const secret of secrets)expect(JSON.stringify(detail)).not.toContain(secret);
   const quiet=async()=>{for(const text of [guest.name,member.name])await expect(stranger.locator('body')).not.toContainText(text);};
   await openEvent(stranger,'Registrations');
   const others=stranger.getByRole('region',{name:'Event registrations'});
   await expect(button(others,'Enter as a guest')).toBeVisible();
   await expect(others.getByRole('article')).toHaveCount(0);await quiet();

   // The organizer declares the activity. Team analysis then uses each complete result once.
   // Personal progress waits for the official results.
   await page.bringToFront();await page.reload();await expect(page.locator('.topbar')).toBeVisible();
   await nav(page,'Coaching');await box(page,'Archer').selectOption(nora.id);
   await openSection(page,'Round setup');await box(page,'Declared activity environment').selectOption('competition');
   await page.getByLabel('Activity occurred on',{exact:true}).fill(date);
   await press(button(page,'Save activity declaration'));
   await expect(page.getByText('Competition · Dec 12, 2026',{exact:true})).toBeVisible();
   await openSection(page,'Season');
   const season=(view:Page)=>view.getByRole('region',{name:'Season progress'});
   await expect(season(page)).toContainText('No qualifying scores');
   await everywhere();

   // 4. Publish through Results, then check the same two totals everywhere.
   await nav(page,'Results');
   await box(page,'Results event').selectOption(event.id);
   const standings=page.getByRole('table',{name:'Round standings'});
   const line=(card:typeof home)=>standings.locator('tbody tr').filter({hasText:card.name}).filter({hasText:'· '+card.bow});
   await expect(standings.locator('tbody tr')).toHaveCount(3);
   await expect(page.getByText(/review before publication/)).toHaveCount(0);
   await press(button(page,'Publish official results'));
   await expect(page.getByText(/^Official round snapshot published /)).toBeVisible();
   for(const [card,rank] of [[visits[0],'1'],[visits[1],'1'],[home,'2']] as const){
    await expect(line(card)).toHaveCount(1);
    await expect(line(card).locator('td[data-label=Rank]')).toHaveText(rank);
    await expect(line(card).locator('td[data-label=Division]')).toHaveText(card.division);
    await expect(line(card).locator('td[data-label=Score]')).toHaveText(String(total(card.ends)));
    await expect(line(card).locator('td[data-label=Ends]')).toHaveText('3');
   }
   await capture(page.locator('.result-standings'),'111-visitor-results');
   const results='events/'+event.id+'/results';
   type Audience={rows:{identity:string;bow:string;total:number|null;rank:number|null;myEntry:boolean}[]};
   // Publishing does not share anything by itself.
   expect(JSON.stringify(await read(archer.request,results))).not.toMatch(new RegExp([guest.name,member.name].join('|')));
   await openEvent(page,'Audience controls');
   const sharing=page.getByRole('form',{name:'Event audience settings'});
   await tick(sharing.getByRole('group',{name:'Published results'}).getByRole('checkbox',{name:'Participants and guardians',exact:true}));
   await press(button(sharing,'Save audience settings'));
   await expect(page.getByText('Event change received.',{exact:true})).toBeVisible();
   const shared=(await read<Audience>(archer.request,results)).rows;
   expect(shared.map(row=>[row.identity,row.bow,row.total,row.rank,row.myEntry]).sort()).toEqual([
    [guest.name,'Compound',86,1,true],[guest.name,'Recurve',68,1,true],[member.name,'Recurve',55,2,false]
   ]);
   await archer.bringToFront();await archer.reload();await expect(archer.locator('.topbar')).toBeVisible();
   await nav(archer,'Results');
   const table=archer.getByRole('table',{name:'Audience standings'});
   await expect(table.locator('tr[data-row-key]')).toHaveCount(3);
   await expect(table.getByRole('rowheader')).toHaveCount(2);
   await expect(table.getByText('My entry',{exact:true})).toHaveCount(2);
   await capture(archer.locator('.audience-table'),'112-visitor-own-results');

   const setupKey=(bow:string)=>JSON.stringify([preset.id,preset.version,bow,18,'m','40 cm']);
   async function progress(view:Page){
    const overview=season(view),chart=overview.getByRole('group',{name:'Score history'});
    await expect(box(overview,'Shooting setup').locator('option')).toHaveCount(2);
    for(const card of visits){
     await box(overview,'Shooting setup').selectOption(setupKey(card.bow));
     await expect(chart.locator('.season-point strong')).toHaveText([String(total(card.ends))]);
     await expect(chart).toContainText('1–1 of 1');
     await expect(overview.locator('.season-best')).toContainText(total(card.ends)+' / 90');
     await expect(overview.locator('.season-latest')).toContainText('Official competition · Single record');
     await expect(overview.locator('.season-ledger summary')).toHaveText('Round history · 1 included · 0 excluded');
    }
    return overview;
   }
   await nav(archer,'Progress');
   await expect(box(archer,'Archer').locator('option')).toHaveText([guest.name]);
   await capture(await progress(archer),'113-visitor-progress');
   await nav(page,'Coaching');await box(page,'Archer').selectOption(nora.id);
   await progress(page);

   await openSection(page,'Team tracker');
   const tracker=page.getByRole('region',{name:'Saved comparisons and team tracker'}),counts=tracker.locator('.tracker-counts dd');
   const team=tracker.getByRole('table',{name:'Archers overview'});
   async function teams(){
    for(const [group,bow,expected,inside,mean] of [
     ['team:'+cohortId,'Recurve',['2','2','2','0'],[visits[0],home],'61.50'],
     ['team:'+cohortId,'Compound',['2','1','1','0'],[visits[1]],'86.00'],
     // The visitor never becomes part of the host club's numbers.
     ['club:'+clubId,'Recurve',['1','1','1','0'],[home],'55.00'],
     ['club:'+clubId,'Compound',['1','0','0','0'],[],'—'],
    ] as const){
     await box(tracker,'Archer group').selectOption(group);
     await box(tracker,'Team setup').selectOption(setupKey(bow));
     await box(tracker,'Comparison period').selectOption({label:'December 2026'});
     await expect(counts).toHaveText([...expected]);
     if(group.startsWith('club'))await expect(team).not.toContainText(guest.name);
     for(const card of inside)await expect(team.getByRole('row').filter({hasText:card.name})).toContainText(total(card.ends)+'.00');
     if(group.startsWith('team')&&bow==='Recurve')await capture(tracker.getByRole('region',{name:'Comparison results'}),'114-squad');
     // The combined figures use each round once too.
     const tabs=tracker.getByRole('group',{name:'Tracker display'}),sheet=tracker.getByRole('region',{name:'Selected record comparison'});
     await press(button(tabs,'Rounds'));
     const shown=(measure:string)=>sheet.locator(`.benchmark-matrix tr:has(th:text-is("Competition")) td[data-label="${measure}"], .comparison-metrics tr:has(th:has-text("${measure}")) td[data-label="Competition"]`).filter({visible:true});
     await expect(shown('Rounds logged')).toHaveText(String(inside.length));
     await expect(shown('Mean round total')).toHaveText(mean);
     await expect(sheet.locator('.comparison-sides')).toContainText(`${inside.length} archer${inside.length===1?'':'s'} · ${inside.length*9} arrows`);
     if(group.startsWith('team')&&bow==='Recurve')await capture(sheet,'115-squad-rounds');
     await press(button(tabs,'Archers'));
    }
   }
   await teams();
   await everywhere();

   // Repeat the lost request once more, now that its result is published.
   const published=await boot(admin);
   const late=await keeper.request.post(origin+'/api/operations',{headers:{Origin:origin,'Content-Type':'application/json'},data:lost.bodyBytes});
   expect(late.status()).toBe(200);
   expect(receipts(await late.text())).toEqual(receipts(again[0].upstreamBody));
   const unchanged=await boot(admin);
   expect(unchanged.scores).toEqual(published.scores);
   expect(unchanged.rounds).toEqual(published.rounds);
   expect(unchanged.revision).toBe(published.revision);
   await everywhere();
   await page.reload();await expect(page.locator('.topbar')).toBeVisible();
   await nav(page,'Coaching');await box(page,'Archer').selectOption(nora.id);
   await progress(page);await openSection(page,'Team tracker');await teams();

   // 5. The practice is absent from every organizer view and export.
   const live=await read<LiveField>(admin,official+'/live');
   expect(live.rows.map(r=>[r.id,r.total]).sort()).toEqual(cards.map(row).sort());
   const backup=await read<Bundle>(admin,'export');
   expect(backup.collections.scores).toHaveLength(9);
   for(const [name,value] of Object.entries({
    bootstrap:unchanged,detail:await read<EventDetail>(admin,official),live,export:backup,
    results:(await read<Audience>(archer.request,results)),publication:await read(admin,official+'/operations/review?kind=publish'),
    analysis:await Promise.all(Object.keys(views).map(analysis)),
   }))for(const secret of practiceIds)expect(JSON.stringify(value),name).not.toContain(secret);
   const personal=(actor:string,extra:object)=>({actor,siteId,generation,...extra});
   expect(await shelf(admin,ownerId)).toMatchObject({practices:[],cards:[]});
   expect((await attempt(admin,'quick-practice',personal(ownerId,{action:'read',id:practiceIds[0]}))).status()).toBe(404);
   expect((await attempt(admin,'quick-practice',personal(me.user.id,{action:'read',id:practiceIds[0]}))).status()).toBe(403);

   // 6. After publication the unrelated archer has no route to the event or its records.
   const other=await boot(peek);
   for(const key of ['people','events','entries','scores','grants','laneVisits','goals','notes','cohorts'] as const)expect(other[key],key).toEqual([]);
   for(const secret of secrets)expect(JSON.stringify(other)).not.toContain(secret);
   const registration=collections.eventRegistrations.find(r=>r.entryId===compound)!;
   const closed=[official,results,'export',official+'/live',official+'/operations/review?kind=publish',
    official+'/operations/review?kind=correction&roundId='+event.id+'&entryId='+compound,
    official+'/operations/audience',official+'/operations/preparation',official+'/operations/preparation/accounts',
    official+'/operations/divisions',official+'/operations/divisions?entryId='+compound,
    official+'/relationship?'+new URLSearchParams({kind:'registration',targetId:nora.id,bow:'Compound'}),
    official+'/history?'+new URLSearchParams({kind:'registration',id:String(registration.id)}),
    'coaching/comparison?viewId='+views['archer Compound'],'coaching/club-roster?clubId='+clubId];
   for(const path of closed){
    const response=await peek.get(origin+'/api/'+path),body=await response.text();
    expect([403,404],path+' '+response.status()).toContain(response.status());
    for(const secret of secrets)expect(body,path).not.toContain(secret);
   }
   // The visitor gets no organizer access from entering either.
   for(const path of closed.filter(path=>![official,results].includes(path)&&!/relationship|history/.test(path)))
    expect([403,404],path).toContain((await archer.request.get(origin+'/api/'+path)).status());
   expect(await shelf(peek,other.user.id)).toMatchObject({practices:[],cards:[]});
   expect((await attempt(peek,'quick-practice',personal(other.user.id,{action:'read',id:practiceIds[0]}))).status()).toBe(404);
   expect((await attempt(peek,'quick-practice',personal(me.user.id,{action:'library',offset:0}))).status()).toBe(403);
   await stranger.bringToFront();await stranger.reload();await expect(stranger.locator('.topbar')).toBeVisible();
   await nav(stranger,'Results');
   await expect(stranger.getByRole('heading',{name:'No event results yet'})).toBeVisible();await quiet();
   await nav(stranger,'My shooting');
   await expect(stranger.locator('.private-entry')).toHaveCount(0);await quiet();
   await expect(button(menu(stranger),'Progress')).toHaveCount(0);
  }finally{await Promise.all(contexts.map(context=>context.close()));await gateway.close();}
 });
});
