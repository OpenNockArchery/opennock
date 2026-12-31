import {submitOnlineAuthentication} from '../auth-browser';
import {test,expect,type APIRequestContext,type Page} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import {assignmentAt} from '../../src/domain/assignments';
import {roundIdOf} from '../../src/domain/types';
import type {Bootstrap,Entry,Event,Grant,OperationReceipt,Person,Preset,Round,ScoreOperation,User} from '../../src/domain/types';
import type {AudienceResults} from '../../src/domain/audiences';
import {reloadOffline} from '../offline-reload';

type Versioned<T>=T&{_version:number};
const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4173}`;
const password='Local-test-password-18349';
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
 const response=body===undefined?await client.get('/api'+path):await client.post('/api'+path,{headers:{Origin:origin},data:body});
 expect(response.ok(),`${path}: ${response.status()} ${await response.text()}`).toBe(true);
 return response.json() as Promise<T>;
}
async function create<T extends {id:string}>(client:APIRequestContext,collection:string,item:T):Promise<Versioned<T>>{
 return (await json<{item:Versioned<T>}>(client,`/admin/${collection}`,{item})).item;
}
async function unlock(page:Page,offline=false){
 await page.getByLabel('Email',{exact:true}).fill('owner@local-club.test');
 await page.getByLabel('Password',{exact:true}).fill(password);
 if(offline)await page.getByRole('button',{name:'Sign in',exact:true}).click();else await submitOnlineAuthentication(page);
 await expect(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true})).toBeVisible();
}

test('round rules, offline records, policy rulings, analysis and publication remain separately scoped',async({page,context,playwright},testInfo)=>{
 test.setTimeout(120000);
 const initialized=(await json<{initialized:boolean}>(page.request,'/session')).initialized;
 await page.goto('/');
 await expect(page.getByRole('heading',{name:initialized?'Welcome back':'Create your account'})).toBeVisible();
 if(initialized)await unlock(page);else{
  await page.getByLabel('Your name').fill('Local Test Owner');
  await page.getByLabel('Email',{exact:true}).fill('owner@local-club.test');
  await page.getByLabel('Password',{exact:true}).fill(password);
  await page.getByRole('button',{name:'Create account',exact:true}).click();
  await expect(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true})).toBeVisible();
 }
 const client=page.request,uid=crypto.randomUUID(),boot=await json<Bootstrap>(client,'/bootstrap');
 const presetA=await create<Preset>(client,'presets',{...defaultPreset,id:'round-three-'+uid,name:'Three arrow round rules '+uid.slice(0,8),ends:1,arrowsPerEnd:3,openingEnds:1,closingEnds:1});
 const presetB=await create<Preset>(client,'presets',{...defaultPreset,id:'round-two-'+uid,name:'Two arrow round rules '+uid.slice(0,8),ends:1,arrowsPerEnd:2,openingEnds:1,closingEnds:1});
 const event=await create<Event>(client,'events',{id:'round-event-'+uid,name:'Two round browser fixture '+uid.slice(0,8),date:'2026-11-24',timezone:'America/Los_Angeles',status:'active',presetId:presetA.id,presetVersion:presetA.version,recordPolicy:'single',participantLive:false,spectatorLive:true,venueLive:true,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const person=await create<Person>(client,'people',{id:'round-person-'+uid,name:'Round Archer '+uid.slice(0,8),bowTypes:['Recurve'],fields:{},coachIds:[boot.user.id],guardianIds:[]});
 const entry=await create<Entry>(client,'entries',{id:'round-entry-'+uid,eventId:event.id,archerId:person.id,name:person.name,archerNumber:'501',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,status:'accepted',shootingOrder:false});
 const grantA=await create<Grant>(client,'grants',{id:'round-one-grant-'+uid,userId:boot.user.id,keeperId:boot.user.id,keeperName:boot.user.name,eventId:event.id,roundId:event.id,entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
 const snapshot=()=>json<Bootstrap>(client,'/bootstrap');
 const roundFrom=(data:Bootstrap,id:string)=>data.rounds!.find(r=>r.id===id)! as Versioned<Round>;
 page.setDefaultTimeout(16000);
 const openPolicy=async()=>{
  const disclosure=page.getByText('Change scoring policy',{exact:true});
  if(!await page.getByRole('combobox',{name:'Declared recording policy',exact:true}).isVisible())await disclosure.click();
 };
 const openRounds=async()=>{
  await page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true}).click();
  await page.getByRole('navigation',{name:'Administration sections',exact:true}).getByRole('button',{name:'Advanced settings',exact:true}).click();
  await page.getByRole('navigation',{name:'Advanced administration sections',exact:true}).getByRole('button',{name:'Rounds',exact:true}).click();
  await page.getByRole('combobox',{name:'Rounds event',exact:true}).selectOption(event.id);
 };
 await openRounds();
 await page.getByRole('textbox',{name:'Round name',exact:true}).fill('Afternoon two-arrow round');
 await page.getByRole('combobox',{name:'Round scoring preset',exact:true}).selectOption(`${presetB.id}@${presetB.version}`);
 await page.getByRole('button',{name:'Create round',exact:true}).click();
 await expect(page.getByRole('combobox',{name:'Choose round to manage',exact:true})).not.toHaveValue('');
 const roundId=await page.getByRole('combobox',{name:'Choose round to manage',exact:true}).inputValue();
 await expect(page.getByRole('button',{name:'Save draft round',exact:true})).toBeVisible();
 await openPolicy();
 await page.getByRole('combobox',{name:'Declared recording policy',exact:true}).selectOption('double');
 await page.getByRole('textbox',{name:'Policy override reason',exact:true}).fill('Prepare two independently kept records before the afternoon session.');
 await page.getByRole('button',{name:'Record pre-start override',exact:true}).click();
 await expect(page.getByText('Pre-start policy override recorded.',{exact:true})).toBeVisible();
 let state=await snapshot();
 const beforePrepared=roundFrom(state,roundId);
 expect(beforePrepared).toMatchObject({presetId:presetB.id,status:'draft'});
 expect(beforePrepared.policyDeclarations.map(p=>p.kind)).toEqual(['initial','override']);
 expect(beforePrepared.policyDeclarations.at(-1)?.policy).toBe('double');
 for(const [declaredRound,environment] of [[event.id,'practice'],[roundId,'competition']] as const){const fresh=await snapshot();await json(client,'/coaching/activity',{id:crypto.randomUUID(),eventId:event.id,roundId:declaredRound,environment,occurredOn:'2026-11-24',reason:'Organizer explicitly declares this round’s activity context.',expectedPreviousId:null,expectedRevision:fresh.revision});}
 // An external preparation seals rules without discarding a draft review reason in this browser.
 await page.getByRole('textbox',{name:'Policy override reason',exact:true}).fill('Retained review draft during another preparation.');
 const grantB=await create<Grant>(client,'grants',{...grantA,id:'round-two-grant-'+uid,roundId,policyDeclarationId:undefined});
 await expect(page.getByRole('button',{name:'Load latest round',exact:true})).toBeVisible();
 await expect(page.getByRole('textbox',{name:'Policy override reason',exact:true})).toHaveValue('Retained review draft during another preparation.');
 await page.getByRole('button',{name:'Load latest round',exact:true}).click();
 await expect(page.getByRole('textbox',{name:'Round name',exact:true})).toBeDisabled();
 await openPolicy();
 await expect(page.getByRole('heading',{name:'Official policy ruling',exact:true})).toBeVisible();
 state=await snapshot();
 expect(roundFrom(state,roundId).sealedAt).toBeTruthy();
 expect(grantB.policyDeclarationId).toBe(beforePrepared.policyDeclarations.at(-1)?.id);
 const eventVersion=state.events.find(e=>e.id===event.id)!;
 await json(client,'/admin/events',{item:{...eventVersion,presetId:presetB.id,presetVersion:presetB.version,recordPolicy:'double'}});
 state=await snapshot();
 expect(roundFrom(state,event.id)).toMatchObject({presetId:presetA.id,presetVersion:presetA.version});
 expect(roundFrom(state,event.id).policyDeclarations.at(-1)?.policy).toBe('single');
 expect(roundFrom(state,roundId).presetId).toBe(presetB.id);
 // The same entry, keeper and end have different durable records in each round.
 await page.getByRole('button',{name:'Score',exact:true}).click();
 await page.getByRole('combobox',{name:'Scoring event',exact:true}).selectOption(event.id);
 await page.getByRole('combobox',{name:'Scoring round',exact:true}).selectOption(event.id);
 for(const symbol of ['9','8','7'])await page.getByRole('button',{name:symbol,exact:true}).click();
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
 await expect(page.locator('.end-total strong')).toHaveText('24');
 await page.getByRole('combobox',{name:'Scoring round',exact:true}).selectOption(roundId);
 await expect(page.getByText('No arrows yet',{exact:true})).toBeVisible();
 const entryDetails=page.getByText('Entry and shooting details',{exact:true});
 await entryDetails.click();
 await expect(page.locator('.scoring .entry-summary')).toContainText(/1 ends? × 2 arrows/);
 await expect(page.locator('.scoring .entry-summary')).toContainText('Two independent records');
 await entryDetails.click();
 await page.evaluate(async()=>{await navigator.serviceWorker.ready;});
 await page.locator('.connection').click();
 await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
 await page.getByRole('button',{name:'Close device status'}).click();
 await context.setOffline(true);
 for(const symbol of ['10','10'])await page.getByRole('button',{name:symbol,exact:true}).click();
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
 await page.getByRole('combobox',{name:'Scoring round',exact:true}).selectOption(event.id);
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['7','8','9']);
 await page.getByRole('combobox',{name:'Scoring round',exact:true}).selectOption(roundId);
 await reloadOffline(page);
 await unlock(page,true);
 await expect(page.getByRole('combobox',{name:'Scoring round',exact:true})).toHaveValue(roundId);
 await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['10','10']);
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
 await context.setOffline(false);
 await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
 state=await snapshot();
 const records=state.scores.filter(s=>s.entryId===entry.id&&s.keeperId===boot.user.id&&s.end===1);
 expect(records).toHaveLength(2);
 expect(new Set(records.map(s=>s.id)).size).toBe(2);
 expect(records.find(s=>roundIdOf(s)===event.id)?.marks.map(m=>m.symbol)).toEqual(['9','8','7']);
 expect(records.find(s=>roundIdOf(s)===roundId)).toMatchObject({policyDeclarationId:grantB.policyDeclarationId,marks:[{symbol:'10'},{symbol:'10'}]});
 const spectator=await playwright.request.newContext({baseURL:origin});
 try{
  const firstPublic=await json<AudienceResults>(spectator,`/public/${event.publicToken}?round=${encodeURIComponent(event.id)}`);
  const secondPublic=await json<AudienceResults>(spectator,`/public/${event.publicToken}?round=${encodeURIComponent(roundId)}`);
  expect(firstPublic.rows.find(row=>row.archerNumber===entry.archerNumber)?.total).toBe(24);
  expect(secondPublic.rows.find(row=>row.archerNumber===entry.archerNumber)?.total).toBeNull();
 }finally{await spectator.dispose();}
 await page.getByRole('button',{name:'Results',exact:true}).click();
 await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(event.id);
 const resultRow=page.getByRole('row').filter({hasText:person.name});
 await page.getByRole('combobox',{name:'Results round',exact:true}).selectOption(event.id);
 await expect(resultRow.getByRole('cell').nth(3)).toHaveText('24');
 await expect(resultRow).toContainText('Complete');
 await page.getByRole('combobox',{name:'Results round',exact:true}).selectOption(roundId);
 await expect(resultRow.getByRole('cell').nth(3)).toHaveText('20');
 await expect(resultRow).toContainText('Awaiting second record');
 await page.getByRole('button',{name:'Coaching',exact:true}).click();
 await page.getByRole('combobox',{name:'Archer',exact:true}).selectOption(person.id);
 await page.getByRole('combobox',{name:'Individual round',exact:true}).selectOption(event.id);
 await expect(page.getByText('Received total · 3/3 arrows',{exact:true})).toBeVisible();
 await page.getByRole('combobox',{name:'Individual round',exact:true}).selectOption(roundId);
 await expect(page.getByRole('heading',{name:'Individual analysis unavailable',exact:true})).toBeVisible();
 await expect(page.getByText('Received total · 2/2 arrows',{exact:true})).toHaveCount(0);
 await page.getByRole('textbox',{name:'Note',exact:true}).fill('Afternoon round note only.');
 await expect(page.getByRole('status',{name:'Note draft status',exact:true})).toContainText('Note draft saved on this device.');
 await expect(page.getByRole('button',{name:'Add private note',exact:true})).toBeDisabled();
 await page.getByRole('combobox',{name:'Individual round',exact:true}).selectOption(event.id);
 await expect(page.getByRole('textbox',{name:'Note',exact:true})).toBeEmpty();
 // A reasoned ruling changes assessment but preserves the declaration used for capture.
 await openRounds();
 await page.getByRole('combobox',{name:'Choose round to manage',exact:true}).selectOption(roundId);
 await openPolicy();
 await page.getByRole('combobox',{name:'Declared recording policy',exact:true}).selectOption('single');
 await expect(page.getByRole('button',{name:'Record whole-round ruling',exact:true})).toBeDisabled();
 await page.getByRole('textbox',{name:'Policy ruling reason',exact:true}).fill('Official trial ruling accepts the original single record for this whole round.');
 await expect(page.getByText(/A ruling changes how existing and future records in this whole round are assessed/)).toBeVisible();
 await expect(page.getByRole('button',{name:'Record whole-round ruling',exact:true})).toBeEnabled();
 await page.getByRole('button',{name:'Record whole-round ruling',exact:true}).click();
 await expect(page.getByText('Whole-round policy ruling recorded.',{exact:true})).toBeVisible();
 state=await snapshot();
 expect(roundFrom(state,roundId).policyDeclarations.map(p=>p.kind)).toEqual(['initial','override','ruling']);
 expect(state.grants.find(g=>g.id===grantB.id)?.policyDeclarationId).toBe(grantB.policyDeclarationId);
 expect(state.scores.find(s=>s.entryId===entry.id&&roundIdOf(s)===roundId)?.policyDeclarationId).toBe(grantB.policyDeclarationId);
 await page.getByRole('button',{name:'Results',exact:true}).click();
 await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(event.id);
 await page.getByRole('combobox',{name:'Results round',exact:true}).selectOption(roundId);
 await expect(resultRow).toContainText('Complete');
 await page.getByRole('button',{name:'Publish official results',exact:true}).click();
 await expect(page.getByText('Official round snapshot published.',{exact:true})).toBeVisible();
 expect(roundFrom(await snapshot(),roundId).publication).toBeTruthy();
 await openRounds();
 await page.getByRole('combobox',{name:'Choose round to manage',exact:true}).selectOption(roundId);
 await openPolicy();
 await page.getByRole('combobox',{name:'Declared recording policy',exact:true}).selectOption('double');
 await expect(page.getByRole('button',{name:'Record whole-round ruling',exact:true})).toBeDisabled();
 await page.getByRole('textbox',{name:'Policy ruling reason',exact:true}).fill('Reopen the whole round for comparison with the separately kept second record.');
 await expect(page.getByText(/A ruling changes how existing and future records in this whole round are assessed/)).toBeVisible();
 await expect(page.getByRole('button',{name:'Record whole-round ruling',exact:true})).toBeEnabled();
 await page.getByRole('button',{name:'Record whole-round ruling',exact:true}).click();
 await expect(page.getByText('Whole-round policy ruling recorded.',{exact:true})).toBeVisible();
 state=await snapshot();
 const reopened=roundFrom(state,roundId);
 expect(reopened).toMatchObject({status:'open'});
 expect(reopened.publication).toBeUndefined();
 expect(reopened.policyDeclarations.map(p=>p.kind)).toEqual(['initial','override','ruling','ruling']);
 const premature=await client.post('/api/publish',{headers:{Origin:origin},data:{eventId:event.id,roundId}});
 expect(premature.status()).toBe(409);
 // Independent completion must be real; the ruling cannot synthesize a partner record.
 const keeper=await playwright.request.newContext({baseURL:origin,extraHTTPHeaders:{Origin:origin}});
 try{
  const email=`round-keeper-${uid}@local-club.test`;
  const invitation=await json<{token:string}>(client,'/admin/invites',{email,name:'Independent Round Keeper',roles:['scorer']});
  const enrolled=await json<{user:User}>(keeper,'/invites/accept',{token:invitation.token,email,name:'Independent Round Keeper',password});
  const partnerGrant=await create<Grant>(client,'grants',{...grantB,id:'round-partner-'+uid,userId:enrolled.user.id,keeperId:enrolled.user.id,keeperName:enrolled.user.name,slot:'B',policyDeclarationId:undefined});
  const prepared=assignmentAt(await snapshot(),{eventId:event.id,roundId,entryId:entry.id,end:1});
  expect(prepared.status).toBe('resolved');
  if(prepared.status!=='resolved')throw Error(prepared.reason);
  expect(prepared.visit.roundId).toBe(roundId);
  const operation:ScoreOperation={laneVisitId:prepared.visit.id,id:crypto.randomUUID(),siteId:boot.siteId,generation:boot.generation,deviceId:'round-fixture-partner',grantId:partnerGrant.id,eventId:event.id,roundId,policyDeclarationId:partnerGrant.policyDeclarationId,entryId:entry.id,keeperId:partnerGrant.keeperId,slot:'B',end:1,baseRevision:0,predecessorId:null,marks:['10','10'].map(symbol=>({id:crypto.randomUUID(),symbol})),orderKnown:false,outOfOrder:false,kind:'marks',source:'digital',clientAt:new Date().toISOString()};
  const response=await json<{receipts:OperationReceipt[]}>(keeper,'/operations',{operations:[operation]});
  expect(response.receipts[0]).toMatchObject({status:'received'});
  const final=await snapshot();
  expect(final.scores.filter(s=>s.entryId===entry.id&&roundIdOf(s)===roundId)).toHaveLength(2);
  expect(final.scores.find(s=>s.entryId===entry.id&&roundIdOf(s)===roundId&&s.slot==='B')).toMatchObject({laneVisitId:prepared.visit.id});
  expect(final.scores.find(s=>s.entryId===entry.id&&roundIdOf(s)===roundId&&s.slot==='B')?.contextReview).toBeUndefined();
  expect(final.scores.filter(s=>s.entryId===entry.id&&roundIdOf(s)===event.id)).toHaveLength(1);
  // The retained round-scoped draft becomes receivable once both records are complete.
  await page.getByRole('button',{name:'Coaching',exact:true}).click();
  await page.getByRole('combobox',{name:'Archer',exact:true}).selectOption(person.id);
  await page.getByRole('combobox',{name:'Individual round',exact:true}).selectOption(roundId);
  await expect(page.getByText('Received total · 2/2 arrows',{exact:true})).toBeVisible();
  await expect(page.getByRole('textbox',{name:'Note',exact:true})).toHaveValue('Afternoon round note only.');
  await page.getByRole('button',{name:'Add private note',exact:true}).click();
  await expect(page.getByText('Private note saved.',{exact:true})).toBeVisible();
  for(const scope of [page.getByRole('table',{name:'Received end worksheet'}),page.getByRole('region',{name:'End notes',exact:true})]){
   await expect(scope.getByText('Afternoon round note only.',{exact:true}).filter({visible:true})).toBeVisible();
  }
  await page.getByRole('combobox',{name:'Individual round',exact:true}).selectOption(event.id);
  await expect(page.getByText('Afternoon round note only.',{exact:true})).toHaveCount(0);

  await page.screenshot({path:testInfo.outputPath('round-policy-history.png'),fullPage:true});
  await page.getByRole('button',{name:'Results',exact:true}).click();
  await page.getByRole('combobox',{name:'Results event',exact:true}).selectOption(event.id);
  await page.getByRole('combobox',{name:'Results round',exact:true}).selectOption(roundId);
  await expect(resultRow).toContainText('Complete');
  await expect(resultRow.getByRole('cell').nth(3)).toHaveText('20');
  await page.getByRole('button',{name:'Publish official results',exact:true}).click();
  await expect(page.getByText('Official round snapshot published.',{exact:true})).toBeVisible();
  expect(roundFrom(await snapshot(),roundId).publication).toBeTruthy();
  // Closing the entire event must still permit ending access and assigning formal corrections.
  await json(client,'/publish',{eventId:event.id,roundId:event.id});
  expect((await snapshot()).events.find(e=>e.id===event.id)?.status).toBe('published');
  const prohibitedGrant=await client.post('/api/admin/grants',{headers:{Origin:origin},data:{item:{...grantB,id:'closed-score-'+uid}}});
  expect(prohibitedGrant.status()).toBe(409);
  await create<Grant>(client,'grants',{...partnerGrant,id:'published-correction-'+uid,actions:['correct']});
  const toRevoke=(await snapshot()).grants.find(g=>g.id===grantB.id)!;
  await json(client,'/admin/grants',{item:{...toRevoke,revoked:true}});
  expect((await snapshot()).grants.find(g=>g.id===grantB.id)?.revoked).toBe(true);
  await openRounds();
  await page.getByRole('combobox',{name:'Choose round to manage',exact:true}).selectOption(roundId);
  await page.getByRole('textbox',{name:'Round reopening reason',exact:true}).fill('Reopen the published round for an additional official review without changing its policy.');
  await page.getByRole('button',{name:'Reopen round for review',exact:true}).click();
  await expect(page.getByText('Round reopened for review.',{exact:true})).toBeVisible();
  const unchangedPolicy=roundFrom(await snapshot(),roundId);
  expect(unchangedPolicy.status).toBe('open');
  expect(unchangedPolicy.publication).toBeUndefined();
  expect(unchangedPolicy.policyDeclarations).toEqual(reopened.policyDeclarations);
 }finally{await keeper.dispose();}
});
