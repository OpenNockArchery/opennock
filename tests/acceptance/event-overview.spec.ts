import {expect,request,test,type APIRequestContext,type Locator} from '@playwright/test';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,Round,ScoreOperation} from '../../src/domain/types';
import {named,workspace} from './progress-fixture';
import {backTab} from '../webkit';

test.use({serviceWorkers:'block',trace:'off',screenshot:'off',video:'off',actionTimeout:20_000});
test('An event overview leads from what needs attention to where it is handled',async({page,baseURL},info)=>{
 test.setTimeout(90_000);
 const {boot,uuid,send,create,snapshot,press,button,box,nav,enter}=await workspace(page,baseURL,info);
 const origin=baseURL!,preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'One arrow',ends:1,arrowsPerEnd:1,openingEnds:1,closingEnds:1,recordPolicy:'double'});
 const base={date:'2026-11-14',timezone:'UTC',status:'active' as const,presetId:preset.id,presetVersion:preset.version,recordPolicy:'double' as const,participantLive:false,
  spectatorLive:false,venueLive:false,spectatorIdentity:'numbers' as const,venueIdentity:'numbers' as const,checkIn:{required:true,checklist:[]}};
 const longName=named(info,'Counties Indoor Championship and Club Team Final');
 const event=await create<Event>('events',{...base,id:uuid(),name:named(info,'shoot')});
 await create<Event>('events',{...base,id:uuid(),name:longName});
 const group=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group 3',laneId:null,entryIds:[]});
 const entries:Entry[]=[];
 for(const [index,name] of ['Avery Cole','Casey Lin','Finley Hart'].entries()){
  const person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(index+1),bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',
   groupId:index?group.id:null,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const guest=await create<Person>('people',{id:uuid(),name:'Morgan West',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
 const registration={id:uuid(),definition:{eventId:event.id,entryId:uuid(),personId:guest.id,bow:'Recurve',state:'requested',hostRef:null,representation:{kind:'unknown'},representationSource:{kind:'declared'},
  setup:{name:guest.name,archerNumber:'9',division:'Open',distance:18,unit:'m',face:'40 cm',shootingOrder:false},decisionReason:null as string|null}};
 const command=(expectedVersion:number)=>({commandId:uuid(),expectedGeneration:boot.generation,expectedVersion,reason:'Review this request.'});
 await send('/event-management/registration',{...registration,...command(0)});

 const overview=page.getByRole('region',{name:'Event overview',exact:true}),item=(title:string)=>overview.getByRole('button',{name:new RegExp('^'+title)});
 const status=overview.getByRole('status');
 const openEvent=async()=>{await nav('Events');await press(button('Open event '+event.name));await expect(overview).toBeVisible();};
 const capture=async(name:string)=>{
  const result=await overview.evaluate(root=>({over:Math.max(root.scrollWidth-root.clientWidth,document.documentElement.scrollWidth-innerWidth),small:[...root.querySelectorAll('button')].filter(el=>el.getBoundingClientRect().height<43.5).length}));
  expect(result).toEqual({over:expect.any(Number),small:0});expect(result.over).toBeLessThanOrEqual(1);
  expect(await overview.innerText()).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  await page.evaluate(()=>scrollTo(0,0));await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await page.goto('/');await enter(!!info.project.use.hasTouch);await openEvent();
 await expect(status).toHaveText('4 things need attention.');
 await expect(item('Registrations')).toContainText('1 waiting');await expect(item('Groups')).toContainText('1 archer has no group');
 await expect(item('Check-in')).toContainText('0 of 3 ready');await expect(item('Scorers')).toContainText('Avery Cole, Casey Lin, Finley Hart need a scorer');
 await capture('overview-attention');
 // Slow news must not move the section buttons out from under a tap.
 await nav('Events');await press(button('All events'));
 let release=()=>{};const held=new Promise<void>(resolve=>{release=resolve;});
 await page.route('**/api/event-management/*/overview*',async route=>{await held;await route.continue();});
 await press(button('Open event '+event.name));
 const tab=page.getByRole('navigation',{name:'Event management sections',exact:true}).getByRole('button',{name:'Event details',exact:true});
 await expect(tab).toBeVisible();await expect(item('Registrations')).toHaveCount(0);
 const top=()=>tab.evaluate(el=>Math.round(el.getBoundingClientRect().top+scrollY)),before=await top();
 release();await expect(item('Registrations')).toBeVisible();expect(await top()).toBe(before);
 await page.unrouteAll({behavior:'wait'});
 // The event names the page once, beside the way back. The sections keep to one row on a phone.
 await expect(page.getByRole('heading',{level:1})).toHaveText(event.name);await expect(page.getByRole('heading',{name:event.name,exact:true})).toHaveCount(1);
 const controls=['All events','Refresh events'],bar=await Promise.all([...controls.map(button),page.getByRole('heading',{level:1})].map(async item=>(await item.boundingBox())!));
 for(const [index,box] of bar.entries()){expect(Math.abs(box.y+box.height/2-bar[0].y-bar[0].height/2)).toBeLessThan(2);if(index<controls.length)expect(Math.min(box.width,box.height)).toBeGreaterThanOrEqual(43.5);}
 const sections=page.getByRole('navigation',{name:'Event management sections',exact:true}),current=sections.locator('[aria-pressed=true]');
 const inside=(row:Locator)=>row.evaluate(el=>{const box=el.getBoundingClientRect(),nav=el.closest('nav')!.getBoundingClientRect();return box.left>=nav.left-1&&box.right<=nav.right+1;});
 const phone=page.viewportSize()!.width<=640;
 expect(await sections.getByRole('button').evaluateAll(all=>all.filter(el=>el.getBoundingClientRect().height<43.5).length)).toBe(0);
 if(phone)expect((await sections.boundingBox())!.height).toBeLessThan(75);
 await press(button('Audience controls'));await expect(current).toHaveText('Audience controls');expect(await inside(current)).toBe(true);
 await page.evaluate(()=>scrollTo(0,0));await page.screenshot({path:info.outputPath('sections-last.png'),scale:'css',animations:'disabled'});
 const last=sections.getByRole('button').last(),start=sections.getByRole('button').first();
 // Linux WebKit keeps Shift+Tab on a button that was just pressed, so focus another one first.
 await start.focus();await last.focus();for(let step=await sections.getByRole('button').count();step>1;step--)await page.keyboard.press(backTab(info.project.name.includes('webkit')));
 await expect(start).toBeFocused();expect(await inside(start)).toBe(true);
 await press(button('Event details'));await expect(overview).toBeVisible();expect(await inside(current)).toBe(true);
 await press(button('All events'));await press(button('Open event '+longName));await expect(overview).toBeVisible();await capture('overview-long-name');
 await press(button('All events'));await press(button('Open event '+event.name));await expect(item('Registrations')).toBeVisible();
 await press(item('Registrations'));await expect(button('Registrations')).toHaveAttribute('aria-pressed','true');
 await press(button('Event details'));await press(item('Scorers'));await expect(page.getByRole('form',{name:'Assign tasks',exact:true})).toBeVisible();
 await press(button('Event details'));await press(item('Check-in'));
 await expect(box('Check-in event')).toHaveValue(event.id);await expect(page.getByRole('list',{name:'Archers',exact:true}).getByRole('listitem')).toHaveCount(3);

 // Handle each item, then score with two other accounts so the organizer stays independent.
 await send('/event-management/registration',{...registration,...command(1),definition:{...registration.definition,state:'declined',decisionReason:'The shoot is full.'}});
 const clients:{client:APIRequestContext;grant:Grant}[]=[];
 try{
  const current=(await snapshot()).entries.find(entry=>entry.id===entries[0].id)!;
  await send('/admin/entries',{item:{...current,groupId:group.id}});
  for(const entry of (await snapshot()).entries.filter(row=>row.eventId===event.id)){
   await send('/arrivals',{eventId:event.id,archerId:entry.archerId,arrived:true,notes:'',expectedVersion:0});
   await send('/check-in',{entryId:entry.id,expectedVersion:(entry as Entry&{_version:number})._version,bow:'Recurve',arrowsBrought:6,ready:true,checks:{},notes:''});
  }
  for(const slot of ['A','B'] as const){
   const account={name:'Keeper '+slot,email:uuid()+'@overview.test',password:uuid()+'84Af!'};
   const {token}=await send<{token:string}>('/admin/invites',{email:account.email,name:account.name,roles:['scorer']});
   const client=await request.newContext({baseURL:origin});
   expect((await client.post('/api/invites/accept',{headers:{Origin:origin},data:{...account,token}})).status()).toBe(200);
   const user=(await (await client.get('/api/bootstrap')).json() as Bootstrap).user;
   clients.push({client,grant:await create<Grant>('grants',{id:uuid(),eventId:event.id,roundId:event.id,userId:user.id,keeperId:user.id,keeperName:account.name,slot,mode:'digital',
    entryIds:entries.map(entry=>entry.id),actions:['score'],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false})});
  }
  await openEvent();await expect(status).toHaveText('Nothing needs attention.');
  await expect(item('Check-in')).toContainText('3 of 3 ready');await expect(item('Scorers')).toContainText('Every archer has a scorer');
  await capture('overview-settled');
  for(const {client,grant} of clients){
   const state=await (await client.get('/api/bootstrap')).json() as Bootstrap;
   const operations=entries.map((entry,index):ScoreOperation=>{
    const visit=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end:1});if(visit.status!=='resolved')throw Error('Missing position');
    return {id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'overview-'+grant.slot,grantId:grant.id,eventId:event.id,roundId:event.id,policyDeclarationId:grant.policyDeclarationId,entryId:entry.id,
     keeperId:grant.keeperId,slot:grant.slot,end:1,baseRevision:0,predecessorId:null,marks:[{id:uuid(),symbol:grant.slot==='B'&&index===1?'9':'10'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',
     clientAt:new Date().toISOString(),laneVisitId:visit.visit.id};
   });
   const response=await client.post('/api/operations',{headers:{Origin:origin},data:{operations}});
   expect((await response.json()).receipts.map((row:{status:string})=>row.status)).toEqual(['received','received','received']);
  }
 }finally{for(const {client} of clients)await client.dispose();}
 await expect(item('Score review')).toContainText('1 scorecard needs review',{timeout:30_000});
 await expect(item('Scoring')).toContainText('2 of 3 scorecards complete');await expect(status).toHaveText('1 thing needs attention.');
 await capture('overview-review');
 await press(item('Score review'));
 await expect(box('Review round')).toHaveValue(event.id);await expect(box('Review entry')).toHaveValue(entries[1].id);
 await expect(box('Record to correct').locator('option')).toHaveCount(3);
 const wrong=(await snapshot()).scores.find(score=>score.entryId===entries[1].id&&score.slot==='B')!;
 await send('/event-management/'+event.id+'/operations/review',{commandId:uuid(),eventId:event.id,expectedGeneration:boot.generation,kind:'correction',input:{scoreId:wrong.id,expectedVersion:wrong.revision,
  marks:[{id:wrong.marks[0].id,symbol:'10'}],orderKnown:true,outOfOrder:false,laneVisitId:wrong.laneVisitId??null,reason:'Checked with both keepers.'}});
 // Opening the section directly still offers the only round, and the archer remains a choice.
 await press(button('Review and publication'));await expect(box('Review round')).toHaveValue(event.id);await expect(box('Review entry')).toHaveValue('');
 await press(button('Event details'));await expect(item('Results')).toContainText('Ready to review and publish',{timeout:30_000});
 await press(item('Results'));await expect(box('Review round')).toHaveValue(event.id);
 // The review is read again while it still runs. That older answer arrives last and must not undo the finished review.
 let advance=()=>{},answer=()=>{},started=false,since=Infinity,early=0;const advancing=new Promise<void>(resolve=>{advance=resolve;}),answering=new Promise<void>(resolve=>{answer=resolve;}),late:Promise<void>[]=[],reviews=/\/publication-reviews\/[^/]+(\/advance)?$/;
 await page.route(reviews,async route=>{
  if(route.request().method()==='POST'){started=true;await advancing;await route.continue();return;}
  const response=await route.fetch(),read=await response.json() as {status:string;revision:number};
  if(read.status==='building'){early=Math.max(early,read.revision);const sent=answering.then(()=>route.fulfill({response})).catch(()=>{});late.push(sent);await sent;}else await route.fulfill({response});
 });
 await press(button('Review round for publication'));await expect.poll(()=>started).toBe(true);
 await create<Person>('people',{id:uuid(),name:'Wren Moss',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});since=(await snapshot()).revision;
 await expect.poll(()=>early>=since,{timeout:20_000}).toBe(true);advance();await expect(button('Publish this round')).toBeEnabled({timeout:20_000});
 answer();await Promise.all(late);await page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,300)));await expect(button('Publish this round')).toBeEnabled({timeout:1000});await page.unroute(reviews);
 // The request never arrives and a score changes meanwhile, so the retry is refused and the round can be reviewed again.
 await page.route('**/publish',route=>route.abort('failed'));await press(button('Publish this round'));await expect(button('Retry event change')).toBeEnabled();await page.unroute('**/publish');
 const latest=(await snapshot()).scores.find(score=>score.id===wrong.id)!;
 await send('/event-management/'+event.id+'/operations/review',{commandId:uuid(),eventId:event.id,expectedGeneration:boot.generation,kind:'correction',input:{scoreId:latest.id,expectedVersion:latest.revision,
  marks:[{id:latest.marks[0].id,symbol:'9'}],orderKnown:true,outOfOrder:false,laneVisitId:latest.laneVisitId??null,reason:'Checked again.'}});
 const other=(await snapshot()).scores.find(score=>score.entryId===latest.entryId&&score.slot==='A')!;
 await send('/event-management/'+event.id+'/operations/review',{commandId:uuid(),eventId:event.id,expectedGeneration:boot.generation,kind:'correction',input:{scoreId:other.id,expectedVersion:other.revision,
  marks:[{id:other.marks[0].id,symbol:'9'}],orderKnown:true,outOfOrder:false,laneVisitId:other.laneVisitId??null,reason:'Checked again.'}});
 await press(button('Retry event change'));await expect(page.getByRole('alert').filter({hasText:'This event changed during review'}).first()).toBeVisible();
 await press(button('Review current record'));await expect(button('Publish this round')).toBeEnabled({timeout:20_000});
 // A change elsewhere in the club reads the review again. Publish stays ready meanwhile, so a tap isn't lost.
 let reread=()=>{},reading=0;const slow=new Promise<void>(resolve=>{reread=resolve;});
 await page.route(/\/publication-reviews\/[^/]+$/,async route=>{if(route.request().method()==='GET'){reading++;await slow;}await route.continue().catch(()=>{});});
 await create<Person>('people',{id:uuid(),name:'Robin Hale',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
 await expect.poll(()=>reading,{timeout:20_000}).toBeGreaterThan(0);await expect(button('Publish this round')).toBeEnabled({timeout:1000});
 await press(button('Publish this round'));reread();
 await expect.poll(async()=>!!(await snapshot()).rounds?.find(round=>round.id===event.id)?.publication).toBe(true);
 await press(button('Event details'));await expect(item('Results')).toContainText('Published',{timeout:30_000});await expect(status).toHaveText('Nothing needs attention.');
});

test('With two open rounds, every overview link opens the round and section it names',async({page,baseURL},info)=>{
 test.setTimeout(120_000);
 const {uuid,send,create,snapshot,press,button,box,nav,enter}=await workspace(page,baseURL,info),origin=baseURL!;
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'One arrow',ends:1,arrowsPerEnd:1,openingEnds:1,closingEnds:1,recordPolicy:'double'});
 const event=await create<Event>('events',{id:uuid(),name:named(info,'heats'),date:'2026-11-14',timezone:'UTC',status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'double',participantLive:false,
  spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',checkIn:{required:true,checklist:[]}});
 const addGroup=(name:string)=>create<Group>('groups',{id:uuid(),eventId:event.id,name,laneId:null,entryIds:[]});
 const group=await addGroup('Group 3'),other=await addGroup('Group 4');
 const entries:Entry[]=[];
 for(const [index,name] of ['Avery Cole','Casey Lin','Finley Hart'].entries()){
  const person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(index+1),bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',
   groupId:index<2?group.id:null,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const [avery,casey,finley]=entries;
 const heat=(await send<{round:Round&{_version:number}}>('/rounds',{id:uuid(),eventId:event.id,name:'Second heat',presetId:preset.id,presetVersion:preset.version,recordPolicy:'double',expectedVersion:0})).round;
 await send('/rounds/'+heat.id+'/open',{expectedVersion:heat._version});
 const first=(await snapshot()).rounds!.find(round=>round.id===event.id)!;
 // Two scorers, both rounds. Finley has nobody in the second heat.
 const scorers:{client:APIRequestContext;grants:Record<string,Grant>}[]=[];
 async function submit(slot:0|1,round:string,entry:Entry,symbol:string,visitId?:string){
  const {client,grants}=scorers[slot],grant=grants[round],state=await (await client.get('/api/bootstrap')).json() as Bootstrap;
  const visit=assignmentAt(await snapshot(),{eventId:event.id,roundId:round,entryId:entry.id,end:1});if(!visitId&&visit.status!=='resolved')throw Error('Missing position');
  const op:ScoreOperation={id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'two-heats-'+grant.slot,grantId:grant.id,eventId:event.id,roundId:round,policyDeclarationId:grant.policyDeclarationId,entryId:entry.id,
   keeperId:grant.keeperId,slot:grant.slot,end:1,baseRevision:0,predecessorId:null,marks:[{id:uuid(),symbol}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:new Date().toISOString(),
   laneVisitId:visitId??(visit.status==='resolved'?visit.visit.id:undefined)};
  const response=await client.post('/api/operations',{headers:{Origin:origin},data:{operations:[op]}});
  return ((await response.json()).receipts as {status:string}[])[0].status;
 }
 try{
  for(const slot of ['A','B'] as const){
   const account={name:'Keeper '+slot,email:uuid()+'@overview.test',password:uuid()+'84Af!'};
   const {token}=await send<{token:string}>('/admin/invites',{email:account.email,name:account.name,roles:['scorer']});
   const client=await request.newContext({baseURL:origin});
   expect((await client.post('/api/invites/accept',{headers:{Origin:origin},data:{...account,token}})).status()).toBe(200);
   const user=(await (await client.get('/api/bootstrap')).json() as Bootstrap).user,grants:Record<string,Grant>={};
   for(const [round,rows] of [[event.id,entries],[heat.id,[avery,casey]]] as const)grants[round]=await create<Grant>('grants',{id:uuid(),eventId:event.id,roundId:round,userId:user.id,keeperId:user.id,keeperName:account.name,slot,
    mode:'digital',entryIds:rows.map(entry=>entry.id),actions:['score'],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false});
   scorers.push({client,grants});
  }
  // Second heat: Avery's records agree. Casey's score was captured before a move was recorded, so it needs review and a position check.
  expect(await submit(0,heat.id,avery,'10')).toBe('received');expect(await submit(1,heat.id,avery,'10')).toBe('received');
  const place=assignmentAt(await snapshot(),{eventId:event.id,roundId:heat.id,entryId:casey.id,end:1});if(place.status!=='resolved')throw Error('Missing position');
  await send('/movements',{id:uuid(),eventId:event.id,roundId:heat.id,kind:'entry-assignment',firstEnd:1,entryId:casey.id,groupId:other.id,laneId:null,reason:'Moved before the heat.',
   entries:[{entryId:casey.id,expectedVisitId:place.visit.id,bow:casey.bow,division:casey.division,distance:place.visit.distance,unit:place.visit.unit,face:place.visit.face}]});
  await submit(0,heat.id,casey,'8',place.visit.id);
  // First round: a score reaches the server after its scorer's access ended.
  const ended=scorers[0].grants[event.id];await create<Grant>('grants',{...ended,revoked:true});
  expect(await submit(0,event.id,finley,'7')).not.toBe('received');

  const overview=page.getByRole('region',{name:'Event overview',exact:true}),links=overview.getByRole('button');
  const pressed=(name:string)=>expect(button(name)).toHaveAttribute('aria-pressed','true');
  const tasks=async(round:string)=>{await expect(page.getByRole('form',{name:'Assign tasks',exact:true}).getByRole('combobox',{name:'Round',exact:true})).toHaveValue(round);};
  const live=async(round:string)=>{await expect(page.getByRole('region',{name:'Live scoring',exact:true}).getByRole('combobox',{name:'Round',exact:true})).toHaveValue(round);};
  const review=async(round:string,entry:string)=>{await expect(box('Review round')).toHaveValue(round);await expect(box('Review entry')).toHaveValue(entry);await pressed('Corrections');};
  const publish=async(round:string)=>{await expect(box('Review round')).toHaveValue(round);await pressed('Publication');};
  const opens:[string,()=>Promise<void>][]=[
   ['Registrations',()=>pressed('Registrations')],
   ['Groups',async()=>{await expect(page.getByRole('region',{name:'Groups',exact:true})).toBeVisible();await expect(page.getByRole('form',{name:'Create group',exact:true})).toBeVisible();}],
   ['Check-in',()=>expect(box('Check-in event')).toHaveValue(event.id)],
   // An unfinished assignment for one round does not follow the link to the other.
   ['Scorers · '+first.name,async()=>{await tasks(event.id);await box('Scorecard').selectOption({label:'Record B'});await expect(box('Scorecard')).toHaveValue('B');}],
   ['Scorers · Second heat',async()=>{await tasks(heat.id);await expect(box('Scorecard')).toHaveValue('A');}],
   ['Scoring · '+first.name,()=>live(event.id)],['Scoring · Second heat',()=>live(heat.id)],
   ['Score review · '+first.name,()=>review(event.id,'')],['Score review · Second heat',()=>review(heat.id,casey.id)],
   ['Positions · Second heat',async()=>{
    const positions=page.getByRole('region',{name:'Starting positions',exact:true});
    await expect(positions).toContainText('Second heat: check Casey Lin.');await expect(positions.getByRole('combobox',{name:'Archer',exact:true})).toHaveValue(casey.id);await expect(positions).toContainText('An administrator can move the archer in Clubs, under Advanced settings.');
   }],
   ['Unaccepted scores',()=>expect(page.getByRole('region',{name:'Unaccepted scores',exact:true}).getByRole('article',{name:'Finley Hart · End 1',exact:true})).toBeVisible()],
   ['Results · '+first.name,()=>publish(event.id)],['Results · Second heat',()=>publish(heat.id)]
  ];
  const capture=async(name:string)=>{
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth),name).toBeLessThanOrEqual(1);
   await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
  };
  await page.goto('/');await enter(!!info.project.use.hasTouch);
  const openEvent=async()=>{await nav('Events');await press(button('Open event '+event.name));await expect(links.filter({hasText:'Unaccepted scores'})).toBeVisible();};
  await openEvent();await capture('two-rounds');
  // The list below names every link, so a new one cannot be added without saying where it leads.
  expect((await links.locator('strong').allInnerTexts()).sort()).toEqual(opens.map(([title])=>title).sort());
  // Leaving a linked form on another round does not change where the link leads next time.
  const again=links.filter({has:page.getByText('Scorers · '+first.name,{exact:true})}),round=page.getByRole('form',{name:'Assign tasks',exact:true}).getByRole('combobox',{name:'Round',exact:true});
  await press(again);await tasks(event.id);await round.selectOption(heat.id);await expect(round).toHaveValue(heat.id);
  await press(button('Event details'));await expect(overview).toBeVisible();await press(again);await tasks(event.id);
  await press(button('Event details'));await expect(overview).toBeVisible();
  for(const [title,arrived] of opens)await test.step(title,async()=>{
   await press(links.filter({has:page.getByText(title,{exact:true})}));await arrived();
   if(/Second heat|Late|Groups/.test(title))await capture('link-'+title.toLowerCase().replace(/[^a-z]+/g,'-'));
   if(title==='Check-in')await openEvent();else await press(button('Event details'));
   await expect(overview).toBeVisible();
  });
 }finally{for(const {client} of scorers)await client.dispose();}
});
