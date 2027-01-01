import {postFixtureLogin,submitOnlineAuthentication} from '../auth-browser';
import {test,expect,type APIRequestContext,type Page} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {PDFDocument} from 'pdf-lib';
import {defaultPreset} from '../../src/domain/seed';
import {assignmentAt} from '../../src/domain/assignments';
import type {Bootstrap,Entry,Event,Grant,Person,Preset,ScoreOperation} from '../../src/domain/types';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4173}`;
const password='Local-test-password-18349';
type Versioned<T>=T&{_version:number};
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
 const response=body===undefined?await client.get('/api'+path):path==='/login'?await postFixtureLogin(client,{headers:{Origin:origin},data:body}):await client.post('/api'+path,{headers:{Origin:origin},data:body});
 expect(response.ok(),`${path}: HTTP ${response.status()} ${await response.text()}`).toBe(true);return response.json() as Promise<T>;
}
async function create<T extends {id:string}>(client:APIRequestContext,collection:string,item:T){return (await json<{item:Versioned<T>}>(client,`/admin/${collection}`,{item})).item;}
async function enterAdmin(page:Page){
 const initialized=(await json<{initialized:boolean}>(page.request,'/session')).initialized;
 await json(page.request,initialized?'/login':'/setup',{name:'Local Test Owner',email:'owner@local-club.test',password});
 const uid=crypto.randomUUID(),email=`audience-admin-${uid}@local-club.test`,invite=await json<{token:string}>(page.request,'/admin/invites',{name:'Audience Organizer',email,roles:['admin']});
 await page.goto('/?invite='+invite.token);await page.getByLabel('Your name',{exact:true}).fill('Audience Organizer');await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);await page.getByRole('button',{name:'Create account',exact:true}).click();await expect(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true})).toBeVisible();
}
async function capture(client:APIRequestContext,event:Event,entries:Entry[],symbols:string[],grant?:Grant){
 let state=await json<Bootstrap>(client,'/bootstrap');
 const permission=grant??await create<Grant>(client,'grants',{id:crypto.randomUUID(),userId:state.user.id,keeperId:state.user.id,keeperName:state.user.name,eventId:event.id,entryIds:entries.map(e=>e.id),slot:'A',mode:'digital',expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
 state=await json<Bootstrap>(client,'/bootstrap');
 const operations:ScoreOperation[]=entries.map((entry,i)=>{const visit=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end:1});if(visit.status!=='resolved')throw Error('Expected captured fixture setup');const previous=state.scores.find(s=>s.entryId===entry.id&&s.keeperId===permission.keeperId&&s.end===1);return {id:crypto.randomUUID(),siteId:state.siteId,generation:state.generation,deviceId:'audience-fixture',grantId:permission.id,eventId:event.id,entryId:entry.id,keeperId:permission.keeperId,slot:'A',end:1,baseRevision:previous?.revision??0,predecessorId:previous?.lastOperationId??null,marks:[{id:crypto.randomUUID(),symbol:symbols[i]}],source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),laneVisitId:visit.visit.id,policyDeclarationId:permission.policyDeclarationId};});
 expect((await json<{receipts:{status:string}[]}>(client,'/operations',{operations})).receipts.map(r=>r.status)).toEqual(entries.map(()=> 'received'));return permission;
}

test('audience links isolate identities, preserve a full venue cycle, and work before live scoring',async({page,browser},testInfo)=>{
 test.setTimeout(180000);await enterAdmin(page);const uid=crypto.randomUUID(),client=page.request;
 const preset=await create<Preset>(client,'presets',{...defaultPreset,id:'private-rule-'+uid,name:'Audience one-arrow format',ends:1,arrowsPerEnd:1,openingEnds:1,closingEnds:1});
 const event=await create<Event>(client,'events',{id:'private-event-identity-'+uid,name:'Club audience trial',date:'2026-11-24',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'names'});
 const entries:Entry[]=[];
 for(let i=0;i<9;i++){
  const person=await create<Person>(client,'people',{id:`private-person-${i}-${uid}`,name:`Private Archer ${i+1}`,fields:{},bowTypes:['Recurve'],coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>(client,'entries',{id:`private-entry-${i}-${uid}`,eventId:event.id,archerId:person.id,name:person.name,archerNumber:String(801+i),bow:'Recurve',division:i<5?'Junior':i<8?'Senior':'',groupId:null,laneId:null,distance:18,status:'accepted',shootingOrder:false}));
 }
 await page.getByRole('button',{name:'Results',exact:true}).click();await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(event.id);
 const spectatorLink=page.getByRole('textbox',{name:'spectator link',exact:true}),venueLink=page.getByRole('textbox',{name:'venue link',exact:true});
 await expect(spectatorLink).toBeVisible();const spectatorUrl=await spectatorLink.inputValue();expect(spectatorUrl).not.toContain(event.id);expect(spectatorUrl).not.toContain('round=');
 // Check the copy affordance without sending either capability to the system clipboard.
 const handout=page.getByRole('region',{name:'Spectator handout',exact:true});
 await page.evaluate(expected=>{
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async(value:string)=>{
   if(value!==expected)throw Error('The wrong link would have been copied.');
  }}});
 },spectatorUrl);
 try{
  await handout.getByRole('button',{name:'Copy link',exact:true}).click();
  await expect(handout.getByText('Link copied.',{exact:true})).toBeVisible();
 }finally{await page.evaluate(()=>Reflect.deleteProperty(navigator,'clipboard'));}
 const downloadEvent=page.waitForEvent('download');await page.getByRole('button',{name:'Download spectator handout PDF',exact:true}).click();const download=await downloadEvent;await download.saveAs(testInfo.outputPath('spectator-handout.pdf'));const file=await download.path();expect(file).toBeTruthy();const pdf=await PDFDocument.load(await readFile(file!));expect(pdf.getPageCount()).toBe(1);
 const spectatorContext=await browser.newContext({baseURL:origin,viewport:{width:390,height:844}}),venueContext=await browser.newContext({baseURL:origin});
 try{
  const spectator=await spectatorContext.newPage();await spectator.goto(spectatorUrl);await expect(spectator.getByRole('heading',{name:/Club audience trial/})).toBeVisible();await expect(spectator.getByRole('table',{name:'Audience standings'})).toHaveCount(0);
  const settings=page.getByRole('form',{name:'Audience settings'});
  const saveAudience=async()=>{const response=page.waitForResponse(r=>r.url().endsWith('/events/'+event.id+'/audiences')&&r.request().method()==='POST');await settings.getByRole('button',{name:'Save audience settings',exact:true}).click();expect((await response).status()).toBe(200);};
  await settings.getByLabel('Spectator sharing',{exact:true}).check();await settings.getByLabel('Venue sharing',{exact:true}).check();
  await settings.getByLabel('Participant live',{exact:true}).check();await settings.getByLabel('Spectator live',{exact:true}).check();await settings.getByLabel('Venue live',{exact:true}).check();
  await settings.getByLabel('Entries per page',{exact:true}).fill('4');await settings.getByLabel('Seconds per page',{exact:true}).fill('120');
  // Let the server commit, then hold its receipt until a background refresh has observed it.
  // The same draft controller must finish the command instead of remounting a stale retry.
  let reportCommit!:(version:number)=>void,releaseReceipt!:()=>void;
  const committed=new Promise<number>(resolve=>{reportCommit=resolve;}),released=new Promise<void>(resolve=>{releaseReceipt=resolve;});
  const settingsPath='**/api/events/'+event.id+'/audiences';
  await page.route(settingsPath,async route=>{const response=await route.fetch();expect(response.status()).toBe(200);const body=await response.json();reportCommit(body.event._version);await released;await route.fulfill({response});},{times:1});
  const saving=saveAudience(),committedVersion=await committed;
  await page.waitForResponse(async response=>response.url().endsWith('/api/bootstrap')&&response.ok()&&(await response.json()).events.some((item:Versioned<Event>)=>item.id===event.id&&item._version===committedVersion));
  releaseReceipt();await saving;await page.unroute(settingsPath);
  await expect(settings.getByRole('button',{name:'Retry saving settings',exact:true})).toHaveCount(0);
  const spectatorTable=spectator.getByRole('table',{name:'Audience standings'});
  await expect(spectatorTable.locator('tr[data-row-key]')).toHaveCount(9);await expect(spectatorTable.getByRole('columnheader',{name:'Notes'})).toHaveCount(0);await expect(spectatorTable).not.toContainText(/valid|invalid|comparison/i);
  const venueUrl=await venueLink.inputValue();expect(new URL(venueUrl).searchParams.get('public')).not.toBe(new URL(spectatorUrl).searchParams.get('public'));
  const token=new URL(spectatorUrl).searchParams.get('public')!;
  const denied=await spectator.request.get(`/api/public/${token}?audience=venue`);expect([403,404]).toContain(denied.status());
  const publicBody=await (await spectator.request.get(`/api/public/${token}`)).text();for(const privateValue of ['Private Archer','private-entry-','private-person-','private-event-','private-rule-'])expect(publicBody).not.toContain(privateValue);
  const grant=await capture(client,event,entries,['9','8','7','6','5','9','8','7','6']);
  await spectator.getByRole('textbox',{name:'Search entries',exact:true}).fill('801');await expect(spectator.getByRole('table',{name:'Audience standings'}).getByRole('row')).toHaveCount(2);await spectator.getByRole('button',{name:'Follow Archer 801 · Recurve',exact:true}).click();
  await capture(client,event,[entries[0]],['10'],grant);await expect(spectator.getByRole('row').filter({hasText:'Archer 801'})).toContainText('10');await expect(spectator.getByRole('textbox',{name:'Search entries',exact:true})).toHaveValue('801');
  await spectator.getByRole('textbox',{name:'Search entries',exact:true}).fill('');await spectator.getByRole('combobox',{name:'Show entries',exact:true}).selectOption({label:'Followed entries'});await expect(spectator.getByRole('table',{name:'Audience standings'}).getByRole('row')).toHaveCount(2);
  await spectator.screenshot({path:testInfo.outputPath('spectator-phone.png'),fullPage:true});expect(await spectator.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  const venue=await venueContext.newPage();await venue.goto(venueUrl);await venue.getByRole('button',{name:'Pause rotation',exact:true}).click();const table=venue.getByRole('table',{name:'Audience standings'}),rotation=venue.getByRole('status',{name:'Venue rotation',exact:true});
  await expect(table).toContainText('Private Archer 1');await expect(table).not.toContainText('Private Archer 5');
  // Exercise the real view/controller contract under same-policy pressure,
  // then a policy reset. Server admission and fresh gates are tested separately.
  const pressurePath='**/api/public/'+new URL(venueUrl).searchParams.get('public')+'*';
  // Simulate only the pending response. The browser must revalidate the same
  // view with the real Worker, without losing the table or stopping rotation.
  const pending=venue.waitForResponse(response=>response.status()===202&&response.url().includes('/api/public/'));
  await venue.route(pressurePath,async route=>{
   const headers=route.request().headers();
   expect(headers.prefer).toBe('respond-async');
   expect(headers['if-none-match']).toMatch(/^"[a-f0-9]{64}"$/);
   expect(headers['x-opennock-audience-access']).toMatch(/^[a-f0-9]{64}$/);
   await route.fulfill({status:202,headers:{'Preference-Applied':'respond-async','Cache-Control':'no-store','X-OpenNock-Projection':'preparing',
    'X-OpenNock-Audience-Access':headers['x-opennock-audience-access']},body:''});
  },{times:1});
  const preparing=await pending;
  const completed=venue.waitForResponse(response=>response.url()===preparing.url()&&response.status()===304);
  await expect(table).toContainText('Private Archer 1');await expect(venue.getByRole('alert')).toHaveCount(0);
  const validated=await completed;
  expect(validated.request().headers()['if-none-match']).toBe(preparing.request().headers()['if-none-match']);
  expect(validated.headers()['x-opennock-audience-access']).toBe(preparing.headers()['x-opennock-audience-access']);
  let pressure:'retain'|'reset'|'none'='retain';const pressured:{at:number;etag:string|undefined;accessTag:string|undefined;reset:boolean}[]=[];
  await venue.route(pressurePath,async route=>{
   if(pressure==='none'){await route.continue();return;}
   const headers=route.request().headers(),reset=pressure==='reset';
   pressured.push({at:Date.now(),etag:headers['if-none-match'],accessTag:headers['x-opennock-audience-access'],reset});
   await route.fulfill({status:503,contentType:'application/json',headers:{'Retry-After':'3','X-OpenNock-Audience-Access':reset?'f'.repeat(64):headers['x-opennock-audience-access']??'',...(reset?{'X-OpenNock-Projection-Reset':'1'}:{})},body:JSON.stringify({error:reset?'Synthetic audience policy changed.':'Synthetic audience refresh is busy.'})});
  });
  await expect(venue.getByRole('alert')).toContainText('Results are temporarily unavailable.');
  await expect(venue.getByRole('alert')).toContainText('These scores may be out of date.');
  await expect(venue.getByRole('alert')).not.toContainText('Synthetic');
  await expect(table).toContainText('Private Archer 1');expect(pressured[0].accessTag).toMatch(/^[0-9a-f]{64}$/);
  for(let attempt=0;attempt<3;attempt++){await venue.getByRole('button',{name:'Refresh audience results',exact:true}).click();await venue.evaluate(()=>{window.dispatchEvent(new Event('online'));window.dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});}
  await expect.poll(()=>Date.now()-pressured[0].at).toBeGreaterThanOrEqual(1500);expect(pressured).toHaveLength(1);
  pressure='reset';await expect(table).toHaveCount(0);
  await expect(venue.getByRole('alert')).toContainText('Results are temporarily unavailable.');
  await expect(venue.getByRole('alert')).not.toContainText(/Synthetic|may be out of date/);
  expect(pressured[1].at-pressured[0].at).toBeGreaterThanOrEqual(3000);expect(pressured[1].etag).toBe(pressured[0].etag);
  const nextRequest=venue.waitForRequest(request=>new URL(request.url()).pathname==='/api/public/'+new URL(venueUrl).searchParams.get('public'));
  pressure='none';const fullRefresh=await nextRequest;expect(fullRefresh.headers()['if-none-match']).toBeUndefined();expect(fullRefresh.headers()['x-opennock-audience-access']).toBeUndefined();
  await expect(table).toContainText('Private Archer 1');await venue.unroute(pressurePath);
  const addedPerson=await create<Person>(client,'people',{id:'new-person-'+uid,name:'New next-cycle Archer',fields:{},bowTypes:['Recurve'],coachIds:[],guardianIds:[]});
  const added=await create<Entry>(client,'entries',{...entries[0],id:'new-entry-'+uid,archerId:addedPerson.id,name:addedPerson.name,archerNumber:'899'});
  await capture(client,event,[added],['10']);await capture(client,event,[entries[4]],['10'],grant);
  // The live rank change is received on the current page, but its row membership stays frozen.
  await expect.poll(async()=>{const result=await venue.request.get(`/api/public/${new URL(venueUrl).searchParams.get('public')}?audience=venue`);return (await result.text()).includes(addedPerson.name);}).toBe(true);
  await expect(rotation).toContainText('10 entries');
  await expect(table).not.toContainText(addedPerson.name);
  await venue.getByRole('button',{name:'Next page',exact:true}).click();await expect(table).toContainText('Private Archer 5');await expect(table).not.toContainText(addedPerson.name);
  await venue.getByRole('button',{name:'Next page',exact:true}).click();await expect(table).toContainText('Private Archer 6');await expect(table).toContainText('Private Archer 8');
  await venue.getByRole('button',{name:'Next page',exact:true}).click();await expect(table).toContainText('Private Archer 9');await expect(rotation).toContainText(/awaiting|unclassified/i);
  await venue.getByRole('button',{name:'Next page',exact:true}).click();await expect(table).toContainText(addedPerson.name);await venue.screenshot({path:testInfo.outputPath('venue-cycle.png'),fullPage:true});
  const handout=page.getByRole('region',{name:'Spectator handout'});await expect(handout.getByText('Replacing or revoking disables the old link.')).toBeVisible();await expect(handout.getByLabel('I understand old printed links will stop working')).toHaveCount(0);await handout.getByRole('button',{name:'Replace spectator link',exact:true}).click();await expect(spectatorLink).not.toHaveValue(spectatorUrl);
  await expect(spectator.getByRole('alert')).toBeVisible();await expect(spectator.getByRole('table',{name:'Audience standings'})).toHaveCount(0);expect((await spectator.request.get(`/api/public/${token}`)).status()).toBe(404);
  // Participant access stays independent of both public switches and never widens private bootstrap data.
  await settings.getByLabel('Spectator live',{exact:true}).uncheck();await settings.getByLabel('Venue live',{exact:true}).uncheck();await saveAudience();
  const guardianContext=await browser.newContext({baseURL:origin});
  try{
   const email=`audience-guardian-${uid}@local-club.test`,invite=await json<{token:string}>(client,'/admin/invites',{email,name:'Audience Guardian',roles:['participant']});
   const accepted=await json<{user:{id:string}}>(guardianContext.request,'/invites/accept',{token:invite.token,email,name:'Audience Guardian',password});
   const state=await json<Bootstrap>(client,'/bootstrap'),person=state.people.find(p=>p.id===entries[0].archerId)!;await create(client,'people',{...person,guardianIds:[accepted.user.id]});
   await create<Entry>(client,'entries',{...entries[0],id:'second-bow-'+uid,bow:'Barebow'});
   const privateBoot=await json<Bootstrap>(guardianContext.request,'/bootstrap');expect(privateBoot.people.map(p=>p.id)).toEqual([person.id]);expect(privateBoot.entries).toHaveLength(2);expect(privateBoot.notes).toEqual([]);
   const guardian=await guardianContext.newPage();await guardian.goto('/');await guardian.getByLabel('Email',{exact:true}).fill(email);await guardian.getByLabel('Password',{exact:true}).fill(password);await submitOnlineAuthentication(guardian);await guardian.getByRole('button',{name:'Results',exact:true}).click();
   const participantTable=guardian.getByRole('table',{name:'Audience standings'});await expect(participantTable.locator('tr[data-row-key]')).toHaveCount(11);await expect(participantTable).toContainText('Private Archer 8');await guardian.getByRole('combobox',{name:'Show entries',exact:true}).selectOption({label:'My entries'});await expect(participantTable.getByRole('row')).toHaveCount(3);await expect(participantTable).toContainText('Recurve');await expect(participantTable).toContainText('Barebow');await expect(participantTable).not.toContainText('Private Archer 8');
   expect((await guardian.request.get('/api/evidence/not-permitted/file')).status()).toBe(404);
  }finally{await guardianContext.close();}
 }finally{await spectatorContext.close();await venueContext.close();}
});
