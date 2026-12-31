import {postFixtureLogin,submitOnlineAuthentication} from '../auth-browser';
import {test,expect,type APIRequestContext,type Page} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import {assignmentAt} from '../../src/domain/assignments';
import type {Bootstrap,Entry,Event,Grant,Person,Preset,ScoreOperation,Note} from '../../src/domain/types';
import {reloadOffline} from '../offline-reload';
const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4173}`,password='Local-test-password-18349';
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
 const response=body===undefined?await client.get('/api'+path):path==='/login'?await postFixtureLogin(client,{headers:{Origin:origin},data:body}):await client.post('/api'+path,{headers:{Origin:origin},data:body});
 expect(response.ok(),`${path}: ${response.status()} ${await response.text()}`).toBe(true);return response.json() as Promise<T>;
}
async function create<T extends {id:string}>(client:APIRequestContext,collection:string,item:T){return (await json<{item:T}>(client,`/admin/${collection}`,{item})).item;}
async function unlock(page:Page,email:string,offline=false){await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);if(offline)await page.getByRole('button',{name:'Sign in',exact:true}).click();else await submitOnlineAuthentication(page);await expect(page.getByRole('button',{name:'Account security',exact:true})).toBeVisible();}

test('private live round worksheet, explicit diagnostics and round notes retain honest coverage through offline restart and correction',async({page,context,browser},testInfo)=>{
 test.setTimeout(180000);
 await page.clock.install();
 const adminContext=await browser.newContext({baseURL:origin}),admin=adminContext.request;
 try{
  const initialized=(await json<{initialized:boolean}>(admin,'/session')).initialized;
  await json(admin,initialized?'/login':'/setup',{email:'owner@local-club.test',password,...(initialized?{}:{name:'Local Test Owner'})});
  const uid=crypto.randomUUID(),short=uid.slice(0,8),email=`review-coach-${uid}@local-club.test`,name='Round Review Coach '+short;
  const invite=await json<{token:string}>(admin,'/admin/invites',{email,name,roles:['coach']});
  const coach=await json<{user:{id:string}}>(page.request,'/invites/accept',{token:invite.token,email,name,password});
  const snapshot=()=>json<Bootstrap>(admin,'/bootstrap'),boot=await snapshot();
  const preset=await create<Preset>(admin,'presets',{...defaultPreset,id:'review-preset-'+uid,name:'Five-end diagnostic rules '+short,ends:5,arrowsPerEnd:3,openingEnds:2,closingEnds:2});
  const event=await create<Event>(admin,'events',{id:'review-event-'+uid,name:'Private live review '+short,date:'2026-11-21',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const person=await create<Person>(admin,'people',{id:'review-person-'+uid,name:'Review Archer '+short,bowTypes:['Recurve'],fields:{},coachIds:[coach.user.id],guardianIds:[]});
  const entry=await create<Entry>(admin,'entries',{id:'review-entry-'+uid,eventId:event.id,archerId:person.id,name:person.name,archerNumber:'921',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:true});
  const grant=await create<Grant>(admin,'grants',{id:'review-grant-'+uid,userId:boot.user.id,keeperId:boot.user.id,keeperName:boot.user.name,eventId:event.id,roundId:event.id,entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
  await json(admin,'/coaching/activity',{id:crypto.randomUUID(),eventId:event.id,roundId:event.id,environment:'practice',occurredOn:'2026-11-21',reason:'Declare this private live practice.',expectedPreviousId:null,expectedRevision:(await snapshot()).revision});
  const record=async(end:number,symbols:string[],outOfOrder=false)=>{
   const state=await snapshot(),previous=state.scores.find(score=>score.entryId===entry.id&&score.end===end),visit=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end});if(visit.status!=='resolved')throw Error('Prepared context missing');
   const operation:ScoreOperation={id:crypto.randomUUID(),siteId:state.siteId,generation:state.generation,deviceId:'review-fixture',grantId:grant.id,eventId:event.id,roundId:event.id,entryId:entry.id,keeperId:grant.keeperId,slot:'A',end,baseRevision:previous?.revision??0,predecessorId:previous?.lastOperationId??null,laneVisitId:visit.visit.id,policyDeclarationId:grant.policyDeclarationId,marks:symbols.map((symbol,index)=>({id:previous?.marks[index]?.id??crypto.randomUUID(),symbol})),orderKnown:true,outOfOrder,kind:'marks',source:'digital',clientAt:new Date().toISOString()};
   expect((await json<{receipts:{status:string}[]}>(admin,'/operations',{operations:[operation]})).receipts[0].status).toBe('received');return operation;
  };
  await page.goto('/');await unlock(page,email);
  const open=async()=>{await page.getByRole('button',{name:'Coaching',exact:true}).click();await page.getByRole('combobox',{name:'Archer',exact:true}).selectOption(person.id);};await open();
  await expect(page.getByRole('button',{name:'Score',exact:true})).toHaveCount(0);
  const review=page.getByRole('region',{name:'Individual round review',exact:true}),worksheet=review.getByRole('table',{name:'Received end worksheet',exact:true}),diagnostics=review.getByRole('table',{name:'Round diagnostics',exact:true});
  const row=(end:number)=>worksheet.getByRole('row').filter({has:page.getByRole('button',{name:`End ${end}`,exact:true})});
  const measure=(name:string)=>diagnostics.getByRole('row').filter({has:page.getByRole('rowheader',{name,exact:true})});
  const value=(name:string)=>measure(name).getByRole('cell').first();
  await expect(value('First-half score')).toHaveText('Pending');await expect(value('Second-half score')).toHaveText('Pending');
  await expect(value('Average arrow score')).toHaveText('Unavailable');await expect(value('Low arrows')).toHaveText('Pending');
  await record(1,['M','M','M']);
  await expect(value('Average arrow score')).toHaveText('0.00');await expect(value('First-half score')).toHaveText('Partial 0');
  await expect(row(1).locator('[data-label="End total"]')).toHaveText('0');await expect(value('Second-half score')).toHaveText('Pending');await expect(value('Low arrows')).toHaveText('3');
  await expect(review.getByRole('button',{name:'Inspect end 1 · 0 points'})).toBeVisible();
  await expect(review.getByRole('region',{name:'Round overview'})).toContainText('0 / 150');
  await record(1,['10','10','10']);await expect(value('Low arrows')).toHaveText('0');
  await record(1,['6','8','X']);await record(2,['9','9','8'],true);await record(3,['M','10']);
  await expect(worksheet.getByRole('row')).toHaveCount(6);
  await expect(row(1)).toContainText('Shot 1');await expect(row(1).locator('[data-label="X"]')).toHaveText('1');
  await expect(row(2)).toContainText('Out of order for this end');await expect(row(2)).not.toContainText('Shot 1');
  await expect(row(3).locator('[data-label="Running total"]')).toHaveText('Partial 60');
  await expect(row(4).locator('[data-label="End total"]')).toHaveText('Pending');
  await expect(value('Average arrow score')).toHaveText('7.50');
  await expect(value('Closing mean end score')).toHaveText('Unavailable');await expect(measure('Closing mean end score')).toContainText('Ends 4–5');
  await expect(value('Second half minus first half')).toHaveText('Pending');
  await expect(review.getByRole('status',{name:'Round review freshness'})).toContainText('Last received');
  await page.getByRole('textbox',{name:'Round note',exact:true}).fill('Keep the whole-round observation separate from score patterns.');
  await expect(page.getByRole('status',{name:'Round note draft status'})).toContainText('Round note draft saved on this device.');
  await page.getByRole('combobox',{name:'End',exact:true}).selectOption('3');
  await page.getByRole('textbox',{name:'Round note',exact:true}).scrollIntoViewIfNeeded();
  const readingTop=(await page.getByRole('textbox',{name:'Round note',exact:true}).boundingBox())!.y;
  // Another authorized keeper completes the round; the coach neither navigates nor receives scoring authority.
  await record(3,['M','10','10']);await record(4,['8','7','6']);await record(5,['10','10','10']);
  await expect(value('Average arrow score')).toHaveText('8.07',{timeout:2000});
  expect(Math.abs((await page.getByRole('textbox',{name:'Round note',exact:true}).boundingBox())!.y-readingTop)).toBeLessThanOrEqual(2);
  await expect(row(5).locator('[data-label="Running total"]')).toHaveText('121');
  await expect(value('Position 3 minus 1')).toHaveText('+3.00');await expect(measure('Position 3 minus 1')).toContainText('4 eligible paired ends');
  await expect(value('First-half score')).toHaveText('50');await expect(value('Second-half score')).toHaveText('71');
  await expect(value('Second half minus first half')).toHaveText('Pending');await expect(measure('Second half minus first half')).toContainText('Unequal half ranges');
  await expect(review.getByRole('region',{name:'Recovery',exact:true})).toContainText('3 successes / 3 eligible opportunities');
  await expect(page.getByRole('combobox',{name:'End',exact:true})).toHaveValue('3');
  await expect(page.getByRole('textbox',{name:'Round note',exact:true})).toHaveValue('Keep the whole-round observation separate from score patterns.');
  await review.getByText('Diagnostic definitions and ranges',{exact:true}).click();
  const controls=review.getByRole('form',{name:'Individual diagnostic definitions'});
  await controls.getByRole('combobox',{name:'Half comparison method'}).selectOption('mean-end');
  await controls.getByRole('spinbutton',{name:'Opening start end',exact:true}).fill('2');await controls.getByRole('spinbutton',{name:'Opening finish end',exact:true}).fill('3');
  await controls.getByRole('button',{name:'Apply diagnostic definitions',exact:true}).click();await expect(controls.getByRole('status',{name:'Diagnostic settings status'})).toHaveText('Diagnostic definitions applied and saved on this device.');
  await expect(value('Second half minus first half')).toHaveText('-1.33');await expect(measure('Second half minus first half')).toContainText('points per end');
  await expect(value('Opening mean end score')).toHaveText('23.00');await expect(value('Closing mean end score')).toHaveText('25.50');
  await expect(value('End-score range')).toHaveText('10');
  await controls.getByRole('button',{name:'Use defaults for current format',exact:true}).click();
  await expect(controls.getByRole('status',{name:'Diagnostic settings status'})).toHaveText('Current format defaults saved in the draft. Apply diagnostic definitions to use them.');
  await expect(controls.getByRole('combobox',{name:'Half comparison method'})).toHaveValue('total');await expect(controls.getByRole('spinbutton',{name:'Opening start end',exact:true})).toHaveValue('1');
  await expect(value('Second half minus first half')).toHaveText('-1.33');await expect(value('Opening mean end score')).toHaveText('23.00');
  // A success-shaped but unrelated receipt must leave the exact committed round note retryable.
  let command:Record<string,unknown>|undefined;
  await page.route('**/api/notes',async route=>{command=route.request().postDataJSON();const response=await route.fetch();expect(response.status()).toBe(200);await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({note:{id:'unrelated'}})});});
  await page.getByRole('button',{name:'Add private round note',exact:true}).click();await expect(page.getByRole('alert').filter({hasText:'note receipt could not be verified'})).toBeVisible();await page.unroute('**/api/notes');
  expect(command?.end).toBeNull();await expect(page.getByRole('button',{name:'Retry round note receipt',exact:true})).toBeVisible();
  const originalNote=(await snapshot()).notes.find(note=>note.id===command!.id)!;expect(originalNote.history![0].context.total).toBe(121);
  await page.evaluate(async()=>{await navigator.serviceWorker.ready;});await page.locator('.connection').click();await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');await page.getByRole('button',{name:'Close device status'}).click();
  const received=review.getByRole('status',{name:'Round review freshness'});
  await expect(received).not.toContainText(/connected|checking for updates/i);
  await context.setOffline(true);
  // Wait until the offline event actually reached the app before advancing
  // browser time. The detailed device panel always reports real connectivity.
  await page.locator('.connection').click();
  await expect(page.getByRole('status',{name:'Delivery status'})).toContainText('Offline');
  await page.getByRole('button',{name:'Close device status'}).click();
  await page.clock.fastForward(110000);
  await expect(received).not.toContainText(/Offline|Sync delayed/);
  await page.clock.fastForward(12000);
  await expect(received).toContainText('Offline');
  await reloadOffline(page);await unlock(page,email,true);await open();
  await expect(value('Second half minus first half')).toHaveText('-1.33');await expect(page.getByRole('textbox',{name:'Round note',exact:true})).toBeDisabled();await context.setOffline(false);
  const retry=page.waitForRequest(request=>request.url().endsWith('/api/notes')&&request.method()==='POST');await page.getByRole('button',{name:'Retry round note receipt',exact:true}).click();expect((await retry).postDataJSON()).toEqual(command);
  await expect(page.getByText('Private round note saved.',{exact:true})).toBeVisible();expect((await snapshot()).notes.filter(note=>note.id===command!.id)).toHaveLength(1);
  await page.getByRole('combobox',{name:'Round note to write or revise',exact:true}).selectOption(originalNote.id);
  await page.getByRole('textbox',{name:'Round note',exact:true}).fill('The whole-round reflection includes a next-practice routine.');await page.getByRole('textbox',{name:'Round note revision reason',exact:true}).fill('Clarify the intended next practice without inferring a cause.');await page.getByRole('button',{name:'Save round note revision',exact:true}).click();await expect(page.getByText('Note updated.',{exact:true})).toBeVisible();
  const before=(await snapshot()).scores.find(score=>score.entryId===entry.id&&score.end===1)!;
  await json(admin,'/corrections',{operationId:crypto.randomUUID(),scoreId:before.id,expectedRevision:before.revision,marks:before.marks.map(mark=>({...mark,symbol:'10'})),orderKnown:true,outOfOrder:false,reason:'Review the original first-end marks.'});
  await expect(value('Average arrow score')).toHaveText('8.47');
  const note=(await snapshot()).notes.find(note=>note.id===originalNote.id) as Note;expect(note.history).toHaveLength(2);expect(note.history![0].context.total).toBe(121);
  await review.getByRole('heading',{name:'Received end worksheet',exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:testInfo.outputPath('round-worksheet-desktop.png'),fullPage:false});
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('navigation',{name:'Coaching sections'}).getByRole('button',{name:'Round',exact:true}).click();await review.getByRole('heading',{name:'Received end worksheet',exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:testInfo.outputPath('round-worksheet-phone.png'),fullPage:false});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await row(1).screenshot({path:testInfo.outputPath('round-end-card-phone.png')});
  await expect(row(1).getByRole('button',{name:'End 1',exact:true})).toBeVisible();await row(1).getByRole('button',{name:'End 1',exact:true}).click();await expect(page.locator('#end-detail select').first()).toHaveValue('1');
  const denied=await page.request.post('/api/corrections',{headers:{Origin:origin},data:{operationId:crypto.randomUUID(),scoreId:before.id,expectedRevision:before.revision,marks:before.marks,orderKnown:true,outOfOrder:false,reason:'Coaching cannot correct scores.'}});expect(denied.status()).toBe(403);
 }finally{await adminContext.close();}
});
