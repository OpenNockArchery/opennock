import {expect,request,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import type {EventAuthorityDefinition} from '../../src/domain/event-management';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Grant,OperationReceipt,Person,ScoreOperation} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {openSection} from './progress-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

/** Changes one POST from inside the page. WebKit skips page.route once the app's service worker controls the page. */
async function interfere(page:Page,path:string,fault:{before?:()=>Promise<void>;dropReply?:boolean}){
 const seen:number[]=[],name='fault'+crypto.randomUUID().replaceAll('-','');
 await page.exposeFunction(name+'before',async()=>{await fault.before?.();});
 await page.exposeFunction(name+'after',(status:number)=>{seen.push(status);});
 await page.evaluate(({path,name,drop})=>{
  const real=window.fetch,call=window as unknown as Record<string,(status?:number)=>Promise<void>>;
  window.fetch=async(input,init)=>{
   if(init?.method!=='POST'||!String(input).endsWith(path))return real(input,init);
   window.fetch=real;await call[name+'before']();
   const response=await real(input,init);await call[name+'after'](response.status);
   if(drop)throw new TypeError('The connection was lost.');
   return response;
  };
 },{path,name,drop:!!fault.dropReply});
 return seen;
}

test('an entry accepted without a division gets one before or after scoring, and its results can then be published',async({
 page,browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,emptyOrigin:origin
},info)=>{
 const id=()=>crypto.randomUUID(),date='2026-12-12';
 const preset={...defaultPreset,id:id(),name:'Club six',ends:2,arrowsPerEnd:3},event={id:id(),name:'Frost shoot'};
 // Totals added up by hand: 9+8+7+10+9+6 = 49, 10+10+9+9+9+8 = 55, 7+7+6+8+5+5 = 38, 8+8+8+7+7+7 = 45, 6+6+5+7+4+3 = 31.
 const card=(name:string,bow:string,number:string,recorded:string,added:string,ends:string[],total:number)=>({entryId:id(),personId:id(),name,bow,number,recorded,added,ends,total});
 const omar=card('Omar Reed','Compound','11','','Open Compound',['9 8 7','10 9 6'],49);
 const nora=card('Nora Lake','Recurve','12','','Open Recurve',['10 10 9','9 9 8'],55);
 const ivy=card('Ivy Stone','Barebow','13','','Open Barebow',['7 7 6','8 5 5'],38);
 const kit=card('Kit Finch','Recurve','14','Open Recurve','',['8 8 8','7 7 7'],45);
 // Tess's division was added too, but an official then recorded a different one for the round.
 const tess=card('Tess Moor','Longbow','16','','Open Longbow',['6 6 5','7 4 3'],31),senior='Senior Longbow';
 const late=card('Lee Marsh','Recurve','15','Open Recurve','',[],0);
 const cards=[omar,nora,ivy,kit,tess],first='Open Cmpound',reason='Left blank at registration',mistyped=new Map([[omar,'Open Compund'],[nora,'Opne Recurve'],[ivy,'Open Barebw']]);

 const press=(control:Locator)=>hasTouch?control.tap({timeout:12_000}):control.click({timeout:12_000});
 const button=(view:Page|Locator,name:string)=>view.getByRole('button',{name,exact:true});
 const named=(entry:typeof omar)=>`${entry.name} · ${entry.bow} · #${entry.number}`;
 async function capture(panel:Locator,name:string){
  await expect(panel).toBeVisible();
  expect(await panel.evaluate(el=>Math.max(document.documentElement.scrollWidth-innerWidth,el.scrollWidth-el.clientWidth))).toBeLessThanOrEqual(1);
  await panel.screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
 }
 /** Fixes a typing mistake where the official sees it. `before` runs once the form is filled. */
 async function correct(place:Locator,entry:typeof omar,before?:(form:Locator)=>Promise<void>){
  const list=place.locator('summary',{hasText:'Divisions added after acceptance'});
  if(await list.count())await press(list);
  await press(button(place,'Change division for '+named(entry)));
  const form=place.getByRole('form',{name:'Change division',exact:true}),field=form.getByLabel(named(entry),{exact:true});
  await expect(field).toHaveValue(mistyped.get(entry)!);
  await form.getByLabel('Reason',{exact:true}).fill('Spelling');
  await expect(button(form,'Save change')).toBeDisabled();
  await field.fill(entry.added);
  await before?.(form);
  await press(button(form,'Save change'));
  return form;
 }
 async function read<T>(client:APIRequestContext,path:string){
  const response=await client.get(origin+'/api/'+path);
  expect(response.status(),path).toBe(200);
  return await response.json() as T;
 }
 async function post<T=unknown>(client:APIRequestContext,path:string,data:object){
  const response=await client.post(origin+'/api/'+path,{headers:{Origin:origin},data});
  expect(response.status(),path+' '+(response.ok()?'':await response.text())).toBe(200);
  return await response.json() as T;
 }
 const boot=(client:APIRequestContext)=>read<Bootstrap>(client,'bootstrap');
 async function enter(view:Page,user:{email:string;password:string},address:string){
  await view.bringToFront();view.setDefaultTimeout(15_000);
  await view.goto(address);
  await view.getByLabel('Email',{exact:true}).fill(user.email);
  await view.getByLabel('Password',{exact:true}).fill(user.password);
  await submitOnlineAuthentication(view,'Sign in',false,hasTouch);
  await expect(view.locator('.topbar')).toBeVisible();
 }
 async function nav(view:Page,name:string){
  await view.bringToFront();
  const menu=view.getByRole('navigation',{name:'Main navigation'});
  if(!await button(menu,name).isVisible())await press(button(view,'Toggle navigation'));
  await press(button(menu,name));
 }
 async function openEvent(view:Page,section:string){
  await nav(view,'Events');
  const list=button(view,'All events'),choice=button(view,'Open event '+event.name);
  await expect(list.or(choice).first()).toBeVisible();
  if(await list.isVisible())await press(list);
  await press(choice);
  await press(button(view.getByRole('navigation',{name:'Event management sections'}),section));
 }

 await withMobileOwner(origin,async admin=>{
  const {generation,siteId,user:{id:ownerId,name:ownerName}}=await boot(admin);
  const command=(target:string,definition:object,why:string,expectedVersion=0)=>({id:target,commandId:id(),expectedVersion,expectedGeneration:generation,definition,reason:why});
  await post(admin,'admin/presets',{item:preset});
  for(const {personId,name,bow} of [...cards,late])await post(admin,'admin/people',{item:{id:personId,name,bowTypes:[bow],fields:{},coachIds:[],guardianIds:[]} satisfies Person});
  await post(admin,'event-management/configuration',{...command(event.id,{name:event.name,date,timezone:'UTC',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single'},'Set up the shoot'),
   host:{kind:'independent',name:'Frost Archers'},registrationOpen:true});
  const lateRegistration=id();
  const register=(entry:typeof omar,registrationId=id(),state='accepted',version=0)=>post(admin,'event-management/registration',command(registrationId,{
   eventId:event.id,entryId:entry.entryId,personId:entry.personId,bow:entry.bow,state,hostRef:{id:event.id,version:1},representation:{kind:'independent'},representationSource:{kind:'declared'},decisionReason:null,
   setup:{name:entry.name,archerNumber:entry.number,division:entry.recorded,distance:18,unit:'m',face:'40 cm',shootingOrder:false}},'Entry list',version));
  for(const entry of cards)await register(entry);
  // One helper may publish and nothing else.
  const helper={name:'Pat Hale',email:id()+'@frost.test',password:id()+'7xA!'},signup=await request.newContext();
  try{await post(signup,'archers/register',{...helper,adult:true});}finally{await signup.dispose();}
  const users=await read<{users:{id:string;email:string}[]}>(admin,'admin/users'),helperId=users.users.find(user=>user.email===helper.email)!.id;
  await post(admin,'event-management/authority',command(id(),{eventId:event.id,userId:helperId,actions:['publish'],revoked:false,expiresAt:null} satisfies Omit<EventAuthorityDefinition,'issuedSiteId'|'issuedGeneration'>,'Results helper'));

  const second=await browser.newContext({viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
  const saves:string[]=[];
  page.on('request',sent=>{if(sent.method()==='POST'&&sent.url().endsWith('/operations/divisions'))saves.push(sent.postData()!);});
  try{
   await enter(page,owner,origin);

   // 1. Before scoring. Registration is locked, so the division has its own control. The first reply is lost.
   await openEvent(page,'Registrations');
   const region=page.getByRole('region',{name:'Event registrations'});
   await press(button(region,'Review registration '+omar.name+' · '+omar.bow));
   await expect(region.getByText('Entry details are locked after acceptance.')).toBeVisible();
   await expect(region.getByLabel('Division (optional)')).toHaveCount(0);
   const early=region.getByRole('form',{name:'Missing division',exact:true});
   await early.getByLabel(named(omar),{exact:true}).fill(first);
   await expect(button(early,'Save division')).toBeDisabled();
   await early.getByLabel('Reason',{exact:true}).fill(reason);
   await capture(early,'120-division-before-scoring');
   const blank=(await boot(admin)).entries.find(row=>row.id===omar.entryId)!;
   // The server saves it, then the connection drops before the reply arrives.
   const dropped=await interfere(page,'/operations/divisions',{dropReply:true});
   await press(button(early,'Save division'));
   await expect(button(early,'Retry event change')).toBeEnabled();
   await expect(early).toContainText('The last save wasn’t confirmed. Retry to check it.');
   expect(dropped).toEqual([200]);
   const stored=await boot(admin);
   await press(button(early,'Retry event change'));
   await expect(region.getByText('Added after acceptance')).toBeVisible();
   await expect(region).toContainText('Division · '+first);
   await expect(early).toHaveCount(0);
   expect(saves).toHaveLength(2);expect(saves[1]).toBe(saves[0]);
   const early1=await boot(admin);
   expect(early1.revision).toBe(stored.revision);
   expect(early1.entries.find(row=>row.id===omar.entryId)).toEqual({...blank,division:first,divisionAdded:true,_version:2});

   // 2. The scorer is assigned. Added divisions stay out of the setups prepared for the round.
   const divide=async(kind:'add-division'|'correct-division',entry:typeof omar,division:string,why:string)=>post(admin,'event-management/'+event.id+'/operations/divisions',{commandId:id(),eventId:event.id,expectedGeneration:generation,kind,
    input:{entries:[{entryId:entry.entryId,division,expectedVersion:(await boot(admin) as unknown as {entries:{id:string;_version:number}[]}).entries.find(row=>row.id===entry.entryId)!._version}],afterScoring:false,reason:why}});
   await divide('add-division',tess,tess.added,reason);
   const grant=(await post<{item:Grant}>(admin,'admin/grants',{item:{id:id(),userId:ownerId,keeperId:ownerId,keeperName:ownerName,eventId:event.id,roundId:event.id,
    entryIds:cards.map(entry=>entry.entryId),slot:'A',mode:'digital',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}})).item;
   const current=async(entry:typeof omar)=>{const {laneVisits}=await boot(admin);return laneVisits.find(visit=>visit.entryId===entry.entryId&&!laneVisits.some(next=>next.previousVisitId===visit.id))!;};
   for(const entry of cards)expect((await current(entry)).setup!.division).toBe(entry.recorded);

   // Shooting details show the added division. One is corrected while this form is open, and saving the form must not bring the mistake back.
   await nav(page,'Results');await press(button(page,'Refresh'));
   await nav(page,'Clubs');
   for(const [section,name] of [['Administration sections','Advanced settings'],['Advanced administration sections','Groups & lanes']])await press(button(page.getByRole('navigation',{name:section,exact:true}),name));
   const places=page.getByRole('region',{name:'Groups and lanes'}),choose=(label:string,value:string)=>places.getByRole('combobox',{name:label,exact:true}).selectOption(value);
   const detail=(label:string,entry:typeof omar)=>places.getByLabel(`${label} for ${entry.name} (${entry.bow})`,{exact:true});
   await choose('Event',event.id);await choose('Archer',omar.entryId);
   await expect(places.getByRole('list',{name:'Assignment history'}).getByRole('listitem')).toHaveCount(1);
   await choose('Action','entry-setup');
   await expect(detail('Division',omar)).toHaveValue(first);
   await expect(places.getByText('Check the equipment again after this change.')).toHaveCount(0);
   await divide('correct-division',omar,mistyped.get(omar)!,'First look');
   await detail('Target face',omar).fill('60 cm');
   await press(button(places,'Save assignment'));
   await expect(places.getByText('Assignment saved.',{exact:true})).toBeVisible();
   await expect(detail('Division',omar)).toHaveValue(mistyped.get(omar)!);
   await expect(places.getByRole('list',{name:'Assignment history'}).getByRole('listitem').last()).toContainText('Compound · '+mistyped.get(omar)+' · 18 m · 60 cm');
   expect((await current(omar)).setup!.division).toBe('');expect((await current(omar)).face).toBe('60 cm');
   // Typing a different division records what this archer shot under.
   await choose('Archer',tess.entryId);
   await expect(detail('Division',tess)).toHaveValue(tess.added);
   await detail('Division',tess).fill(senior);
   await expect(places.getByText('Check the equipment again after this change.')).toBeVisible();
   await press(button(places,'Save assignment'));
   await expect(places.getByText('Assignment saved.',{exact:true})).toBeVisible();
   await expect(places.getByRole('list',{name:'Assignment history'}).getByRole('listitem').first()).toContainText('Longbow · '+tess.added);
   await expect(places.getByRole('list',{name:'Assignment history'}).getByRole('listitem').last()).toContainText('Longbow · '+senior);
   expect((await current(tess)).setup!.division).toBe(senior);
   await capture(places,'129-division-lane-setup');

   // The scorer saves the first end on the scoring page, which names the division as it stands.
   const summary=page.locator('.entry-summary');
   const openScore=async()=>{
    await nav(page,'Score');
    await press(page.locator('.archer-option').filter({hasText:omar.name}));
    await expect(page.locator('.active-archer')).toContainText(omar.name);
    await press(summary.locator('summary'));
   };
   await openScore();
   await expect(summary).toContainText('#11 · '+mistyped.get(omar)+' · Compound');
   for(const symbol of omar.ends[0].split(' '))await press(button(page,symbol));
   await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');

   // Everyone else's arrows arrive. Three entries still differ only in what was recorded about them.
   const visits=new Map(await Promise.all(cards.map(async entry=>[entry.entryId,(await current(entry)).id] as const)));
   const operations=cards.flatMap(entry=>entry.ends.map((end,index):ScoreOperation=>({id:id(),siteId,generation,deviceId:'field-phone',grantId:grant.id,eventId:event.id,roundId:event.id,entryId:entry.entryId,
    keeperId:ownerId,slot:'A',end:index+1,baseRevision:0,predecessorId:null,laneVisitId:visits.get(entry.entryId)!,policyDeclarationId:grant.policyDeclarationId,
    marks:end.split(' ').map(symbol=>({id:id(),symbol})),orderKnown:false,outOfOrder:false,kind:'marks',source:'digital',clientAt:new Date().toISOString()}))).filter(item=>item.entryId!==omar.entryId||item.end>1);
   const {receipts}=await post<{receipts:OperationReceipt[]}>(admin,'operations',{operations});
   expect(receipts.map(receipt=>receipt.status)).toEqual(operations.map(()=>'received'));
   const scored=await boot(admin);
   const untouched=async()=>{
    const now=await boot(admin);
    for(const key of ['scores','laneVisits','grants'] as const)expect(now[key],key).toEqual(scored[key]);
    return now;
   };

   // An official recorded Tess's division in the setup itself, so nothing offers to change it.
   await openEvent(page,'Registrations');
   await press(button(region,'Review registration '+tess.name+' · '+tess.bow));
   await expect(region.getByText('The recorded setup already names a division, so this can’t be changed.')).toBeVisible();
   await expect(button(region,'Change division for '+named(tess))).toHaveCount(0);
   await capture(region,'130-division-recorded');
   // Omar's mistake is noticed now, with the scorer assigned and arrows received. The reply is lost too.
   await nav(page,'Results');await openEvent(page,'Registrations');
   await press(button(region,'Review registration '+omar.name+' · '+omar.bow));
   let again:number[]=[];
   const change=await correct(region,omar,async form=>{await capture(form,'126-division-change');again=await interfere(page,'/operations/divisions',{dropReply:true});});
   await expect(change).toContainText('The last save wasn’t confirmed. Retry to check it.');
   expect(again).toEqual([200]);
   await press(button(change,'Retry event change'));
   await expect(change).toHaveCount(0);
   await expect(region).toContainText('Division · '+omar.added);
   expect(saves).toHaveLength(4);expect(saves[3]).toBe(saves[2]);
   expect((await boot(admin)).entries.find(row=>row.id===omar.entryId)).toEqual({...scored.entries.find(row=>row.id===omar.entryId)!,division:omar.added,_version:4});
   await untouched();
   // The scorer sees the corrected division beside the same arrows.
   await openScore();
   await expect(summary).toContainText('#11 · '+omar.added+' · Compound');
   // Arrows are listed low to high. The stored order is the one that was entered.
   await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7','8','9']);
   expect(scored.scores.find(row=>row.entryId===omar.entryId&&row.end===1)!.marks.map(mark=>mark.symbol)).toEqual(['9','8','7']);
   await capture(summary,'131-division-scorer');
   // Coaching history for those arrows names it as well.
   await nav(page,'Coaching');
   await page.getByRole('combobox',{name:'Archer',exact:true}).selectOption(omar.personId);
   await openSection(page,'Round setup');
   const record=page.getByRole('table',{name:'Recorded shooting history',exact:true});
   await expect(record.getByRole('cell',{name:'Compound · '+omar.added,exact:true})).toHaveCount(2);
   await expect(page.locator('#end-detail .coaching-end-source')).toContainText('Compound · '+omar.added+' · 18 m · 60 cm');

   // 3. The event's own publication review names both entries. A publish-only helper sees them but cannot change them.
   const reviewRound=async(view:Page)=>{
    await openEvent(view,'Review and publication');
    const panel=view.getByRole('region',{name:'Event review and publication'}),kind=button(panel,'Publication');
    await press(kind);
    await panel.getByRole('combobox',{name:'Review round',exact:true}).selectOption(event.id);
    await press(button(panel,'Review round for publication'));
    await expect(panel.getByText('5 accepted entries · 2 requiring review.')).toBeVisible();
    return panel;
   };
   const limited=await second.newPage();
   await enter(limited,helper,origin);
   const theirs=await reviewRound(limited),waiting=theirs.getByRole('listitem');
   await expect(waiting.filter({hasText:named(ivy)})).toContainText('Needs an organizer who can manage entries and correct records.');
   await expect(waiting.filter({hasText:named(nora)})).toBeVisible();
   await expect(theirs.getByRole('form',{name:'Missing divisions',exact:true})).toHaveCount(0);
   await capture(theirs,'121-division-publisher-only');

   const review=await reviewRound(page),list=review.getByRole('form',{name:'Missing divisions',exact:true});
   await expect(list.locator('input')).toHaveCount(2);
   await list.getByLabel(named(ivy),{exact:true}).fill(mistyped.get(ivy)!);
   await list.getByLabel('Reason',{exact:true}).fill(reason);
   await capture(list,'122-division-event-review');
   await press(button(list,'Save division'));
   await expect(review.getByText('Division saved. Review the round again.',{exact:true})).toBeVisible();
   await expect(review.getByLabel(named(ivy),{exact:true})).toHaveCount(0);
   await expect(review.getByLabel(named(nora),{exact:true})).toHaveValue('');
   await correct(review,ivy,()=>capture(review,'127-division-change-review'));
   await expect(review.getByText('Division changed. Review the round again.',{exact:true})).toBeVisible();
   await untouched();

   const row=(entry:typeof omar)=>page.getByRole('table',{name:'Round standings'}).locator('tbody tr').filter({hasText:entry.name});
   // 4. Results names the last one beside a publish button that stays off until it is fixed.
   await nav(page,'Results');
   const official=page.getByRole('region',{name:'Official publication'}),publish=button(official,'Publish official results');
   await expect(official).toContainText('1 entry needs review before publication.');
   await expect(official).toContainText('1 needs a division.');
   await expect(publish).toBeDisabled();
   const last=official.getByRole('form',{name:'Missing divisions',exact:true});
   await expect(official.locator('datalist option')).toHaveCount(4);
   await last.getByLabel(named(nora),{exact:true}).fill(mistyped.get(nora)!);
   await last.getByLabel('Reason',{exact:true}).fill(reason);
   await capture(official,'123-division-results');
   await press(button(last,'Save division'));
   await expect(official.getByText('Division saved.',{exact:true})).toBeVisible();
   await expect(official).not.toContainText('review before publication');
   await expect(publish).toBeEnabled();
   // The typing mistake puts Nora alone in a division of its own. The correction moves the result, and Kit drops to second.
   const rank=(entry:typeof omar)=>row(entry).locator('td[data-label=Rank]'),placed=(entry:typeof omar)=>row(entry).locator('td[data-label=Division]');
   await expect(placed(nora)).toHaveText(mistyped.get(nora)!);
   await expect(rank(nora)).toHaveText('1');await expect(rank(kit)).toHaveText('1');
   await correct(official,nora,()=>capture(official,'128-division-change-results'));
   await expect(official.getByText('Division changed.',{exact:true})).toBeVisible();
   await expect(placed(nora)).toHaveText(nora.added);
   await expect(rank(nora)).toHaveText('1');await expect(rank(kit)).toHaveText('2');
   await untouched();

   // 5. The server still decides. Another official accepts a late entry as the request leaves, and the refusal appears here.
   const refused=await interfere(page,'/api/publish',{before:async()=>{await register(late,lateRegistration);}});
   await press(publish);
   await expect(official.getByRole('alert')).toContainText('1 accepted entry needs complete, agreed scores');
   expect(refused).toEqual([409]);
   await expect(official.getByRole('alert')).toBeInViewport();
   await capture(official,'124-publish-refused');
   expect((await boot(admin)).rounds!.every(round=>!round.publication)).toBe(true);
   await register(late,lateRegistration,'withdrawn',1);
   await press(button(page,'Refresh'));
   await expect(official).not.toContainText('review before publication');
   await press(publish);
   await expect(official.getByText('Official round snapshot published.',{exact:true})).toBeVisible();
   await expect(publish).toBeDisabled();

   // 6. Each result is ranked once in its division, with the same total as before.
   await expect(official.getByText('Divisions added after acceptance')).toHaveCount(0);
   for(const [entry,rank] of [[omar,'1'],[nora,'1'],[ivy,'1'],[kit,'2'],[tess,'1']] as const){
    await expect(row(entry)).toHaveCount(1);
    await expect(row(entry).locator('td[data-label=Rank]')).toHaveText(rank);
    await expect(row(entry).locator('td[data-label=Division]')).toHaveText(entry===tess?senior:entry.added||entry.recorded);
    await expect(row(entry).locator('td[data-label=Score]')).toHaveText(String(entry.total));
   }
   await capture(page.locator('.result-standings'),'125-division-standings');
   await untouched();
   const {audit}=await read<Bundle>(admin,'export');
   expect(audit.filter(item=>item.kind==='division-added').map(item=>[item.entry_id,item.actor_id,item.reason,item.before_json,JSON.parse(item.after_json!).division]).sort())
    .toEqual([[omar,first],[tess,tess.added],...[nora,ivy].map(entry=>[entry,mistyped.get(entry)!] as const)].map(([entry,division])=>[(entry as typeof omar).entryId,ownerId,reason,'{"division":""}',division]).sort());
   expect(audit.filter(item=>item.kind==='division-corrected').map(item=>[item.entry_id,item.actor_id,item.reason,JSON.parse(item.before_json!).division,JSON.parse(item.after_json!).division]).sort())
    .toEqual([[omar.entryId,ownerId,'First look',first,mistyped.get(omar)!],...[omar,nora,ivy].map(entry=>[entry.entryId,ownerId,'Spelling',mistyped.get(entry)!,entry.added])].sort());
  }finally{await second.close();}
 });
});
