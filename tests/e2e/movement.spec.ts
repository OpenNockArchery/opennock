import {submitOnlineAuthentication} from '../auth-browser';
import {test,expect,type APIRequestContext,type Page} from '@playwright/test';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Lane,Movement,Person,Preset} from '../../src/domain/types';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4173}`;
const password='Local-test-password-18349';
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
 const response=body===undefined?await client.get('/api'+path):await client.post('/api'+path,{headers:{Origin:origin},data:body});
 expect(response.ok(),`${path}: ${response.status()} ${await response.text()}`).toBe(true);
 return response.json() as Promise<T>;
}
async function create<T extends {id:string}>(client:APIRequestContext,collection:string,item:T):Promise<T>{return (await json<{item:T}>(client,`/admin/${collection}`,{item})).item;}
async function unlock(page:Page,offline=false){
 await page.getByLabel('Email',{exact:true}).fill('owner@local-club.test');
 await page.getByLabel('Password',{exact:true}).fill(password);
 if(offline)await page.getByRole('button',{name:'Sign in',exact:true}).click();else await submitOnlineAuthentication(page);
 await expect(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true})).toBeVisible();
}
async function prepare(page:Page){
 const initialized=(await json<{initialized:boolean}>(page.request,'/session')).initialized;
 await page.goto('/');
 if(initialized)await unlock(page);else{
  await page.getByLabel('Your name').fill('Local Test Owner');
  await page.getByLabel('Email',{exact:true}).fill('owner@local-club.test');
  await page.getByLabel('Password',{exact:true}).fill(password);
  await page.getByRole('button',{name:'Create account',exact:true}).click();
  await expect(page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true})).toBeVisible();
 }
}

test('effective group movement, individual setup and late offline records retain actual history',async({page,context,browser},testInfo)=>{
 test.setTimeout(150000);
 await prepare(page);
 const client=page.request,uid=crypto.randomUUID(),suffix=uid.slice(0,8),boot=await json<Bootstrap>(client,'/bootstrap');
 const preset=await create<Preset>(client,'presets',{...defaultPreset,id:'movement-rules-'+uid,name:'Movement four ends '+suffix,ends:4,arrowsPerEnd:1,openingEnds:1,closingEnds:1});
 const event=await create<Event>(client,'events',{id:'movement-event-'+uid,name:'Movement browser fixture '+suffix,date:'2026-11-25',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const lanes:Lane[]=[];
 for(const number of [1,2,3])lanes.push(await create<Lane>(client,'lanes',{id:`movement-lane-${number}-${uid}`,name:`Movement lane ${number} ${suffix}`,distance:18,unit:'m',face:'40 cm'}));
 const groupA=await create<Group>(client,'groups',{id:'movement-group-a-'+uid,eventId:event.id,name:'Movement Group 3 '+suffix,laneId:lanes[0].id,entryIds:[]});
 const groupB=await create<Group>(client,'groups',{id:'movement-group-b-'+uid,eventId:event.id,name:'Movement Group 4 '+suffix,laneId:lanes[0].id,entryIds:[]});
 const people:Person[]=[];
 for(const label of ['Alex','Blair','Casey'])people.push(await create<Person>(client,'people',{id:`movement-${label}-${uid}`,name:`${label} Movement ${suffix}`,bowTypes:['Recurve','Barebow','Compound'],fields:{},coachIds:[boot.user.id],guardianIds:[]}));
 const base={eventId:event.id,status:'accepted' as const,shootingOrder:false,laneId:null,distance:18,unit:'m' as const,face:'40 cm'};
 const alex=await create<Entry>(client,'entries',{...base,id:'movement-alex-'+uid,archerId:people[0].id,name:people[0].name,archerNumber:'501',bow:'Recurve',division:'Adult',groupId:groupA.id});
 const blair=await create<Entry>(client,'entries',{...base,id:'movement-blair-'+uid,archerId:people[1].id,name:people[1].name,archerNumber:'502',bow:'Barebow',division:'Junior',distance:12,groupId:groupA.id});
 const sibling=await create<Entry>(client,'entries',{...base,id:'movement-sibling-'+uid,archerId:people[0].id,name:people[0].name,archerNumber:'999',bow:'Compound',division:'Adult',groupId:groupB.id});
 const joiner=await create<Entry>(client,'entries',{...base,id:'movement-joiner-'+uid,archerId:people[2].id,name:people[2].name,archerNumber:'503',bow:'Recurve',division:'Adult',groupId:null,laneId:lanes[2].id});
 expect(sibling.archerNumber).toBe(alex.archerNumber);
 const grant=await create<Grant>(client,'grants',{id:'movement-grant-'+uid,userId:boot.user.id,keeperId:boot.user.id,keeperName:boot.user.name,eventId:event.id,roundId:event.id,entryIds:[alex.id,blair.id,sibling.id],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
 const snapshot=()=>json<Bootstrap>(client,'/bootstrap');
 const initial=await snapshot(),at=(data:Bootstrap,entryId:string,end:number)=>{const found=assignmentAt(data,{eventId:event.id,roundId:event.id,entryId,end});expect(found.status).toBe('resolved');if(found.status!=='resolved')throw Error(found.reason);return found.visit;};
 const originalAlex=at(initial,alex.id,1),originalBlair=at(initial,blair.id,1);
 expect(originalAlex.distance).toBe(18);expect(originalBlair.distance).toBe(12);
 const organizerContext=await browser.newContext({baseURL:origin,storageState:await context.storageState()});
 try{
  const organizer=await organizerContext.newPage();await organizer.goto('/');await unlock(organizer);
  await organizer.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true}).click();
  await organizer.getByRole('navigation',{name:'Administration sections',exact:true}).getByRole('button',{name:'Advanced settings',exact:true}).click();
  await organizer.getByRole('navigation',{name:'Advanced administration sections',exact:true}).getByRole('button',{name:'Groups & lanes',exact:true}).click();
  await organizer.getByRole('combobox',{name:'Event',exact:true}).selectOption(event.id);
  const action=organizer.getByRole('combobox',{name:'Action',exact:true});
  await expect(action).toHaveValue('entry-assignment');
  await expect(organizer.getByRole('combobox',{name:'Destination lane',exact:true})).toHaveCount(0);
  await action.selectOption('group-move');
  await organizer.getByRole('combobox',{name:'Group',exact:true}).selectOption(groupA.id);
  await organizer.getByRole('combobox',{name:'From end',exact:true}).selectOption('2');
  await expect(organizer.getByRole('spinbutton',{name:`Distance for ${blair.name} (${blair.bow})`,exact:true})).toHaveValue('12');
  // Workspace selection is view-only and survives offline switching and a reload.
  await page.getByRole('button',{name:'Score',exact:true}).click();
  await page.getByRole('combobox',{name:'Scoring event',exact:true}).selectOption(event.id);
  await page.getByRole('combobox',{name:'Scoring group',exact:true}).selectOption(groupA.id);
  await page.evaluate(async()=>{await navigator.serviceWorker.ready;});
  await page.locator('.connection').click();
  await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
  await page.getByRole('button',{name:'Close device status'}).click();
  await context.setOffline(true);
  await page.locator('.archer-option').filter({hasText:alex.name}).click();
  await page.getByRole('button',{name:'9',exact:true}).click();
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
  await page.getByRole('combobox',{name:'Scoring group',exact:true}).selectOption(groupB.id);
  await expect(page.getByText('No arrows yet',{exact:true})).toBeVisible();
  await page.getByRole('combobox',{name:'Scoring group',exact:true}).selectOption(groupA.id);
  await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['9']);
  await page.getByRole('combobox',{name:'Current end',exact:true}).selectOption('2');
  await page.getByRole('button',{name:'8',exact:true}).click();
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Saved on this device'})).toBeVisible();
  await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['8']);
  // Chromium can drop its offline setting from a page that is being reloaded, so that page must not send.
  await page.evaluate(()=>{window.fetch=()=>Promise.reject(new TypeError('Failed to fetch'));});
  await page.reload();await unlock(page,true);
  await expect(page.getByRole('combobox',{name:'Scoring group',exact:true})).toHaveValue(groupA.id);
  await expect(page.getByRole('combobox',{name:'Current end',exact:true})).toHaveValue('2');
  await expect(page.getByLabel('Current end marks').getByRole('button')).toHaveText(['8']);
  // The organizer moves a mixed-distance group while old capture is still offline.
  expect((await snapshot()).scores.filter(score=>score.eventId===event.id)).toEqual([]);
  await organizer.getByRole('combobox',{name:'Destination lane',exact:true}).selectOption(lanes[1].id);
  const requestPromise=organizer.waitForRequest(request=>request.url().endsWith('/api/movements')&&request.method()==='POST');
  await organizer.getByRole('button',{name:'Save assignment',exact:true}).click();
  const movementRequest=(await requestPromise).postDataJSON() as Record<string,unknown>;
  await expect(organizer.getByRole('status').filter({hasText:'Assignment saved.'})).toBeVisible();
  await expect(organizer.getByText(/Archer #501 has another entry on a different lane for this end/).first()).toBeVisible();
  const replay=await json<{movement:Movement}>(client,'/movements',movementRequest);
  let state=await snapshot();expect(state.movements?.filter(m=>m.id===replay.movement.id)).toHaveLength(1);
  const end2Alex=at(state,alex.id,2),end2Blair=at(state,blair.id,2);
  expect(end2Alex).toMatchObject({laneId:lanes[1].id,previousVisitId:originalAlex.id,distance:18});
  expect(end2Blair).toMatchObject({laneId:lanes[1].id,previousVisitId:originalBlair.id,distance:12});
  expect(at(state,alex.id,1).id).toBe(originalAlex.id);
  const stale=await client.post('/api/movements',{headers:{Origin:origin},data:{...movementRequest,id:crypto.randomUUID(),reason:'A competing stale movement must be refused.'}});
  expect(stale.status()).toBe(409);
  // Leaving explicitly chooses an individual lane; joining inherits the group's effective lane.
  await organizer.getByRole('combobox',{name:'Action',exact:true}).selectOption('entry-assignment');
  await organizer.getByRole('combobox',{name:'Archer',exact:true}).selectOption(blair.id);
  await organizer.getByRole('combobox',{name:'From end',exact:true}).selectOption('3');
  await organizer.getByRole('combobox',{name:'New group',exact:true}).selectOption('__individual');
  await expect(organizer.getByRole('button',{name:'Save assignment',exact:true})).toBeDisabled();
  await organizer.getByRole('combobox',{name:'Destination lane',exact:true}).selectOption(lanes[2].id);
  await organizer.getByRole('button',{name:'Save assignment',exact:true}).click();
  await expect(organizer.getByRole('status').filter({hasText:'Assignment saved.'})).toBeVisible();
  await organizer.getByRole('combobox',{name:'Archer',exact:true}).selectOption(joiner.id);
  await organizer.getByRole('combobox',{name:'New group',exact:true}).selectOption(groupA.id);
  await organizer.getByRole('button',{name:'Save assignment',exact:true}).click();
  await expect(organizer.getByRole('status').filter({hasText:'Assignment saved.'})).toBeVisible();
  await organizer.getByRole('combobox',{name:'Action',exact:true}).selectOption('group-move');
  await organizer.getByRole('combobox',{name:'From end',exact:true}).selectOption('4');
  await organizer.getByRole('combobox',{name:'Destination lane',exact:true}).selectOption(lanes[0].id);
  await expect(organizer.getByRole('spinbutton',{name:`Distance for ${blair.name} (${blair.bow})`,exact:true})).toHaveCount(0);
  await expect(organizer.getByRole('spinbutton',{name:`Distance for ${joiner.name} (${joiner.bow})`,exact:true})).toBeVisible();
  await organizer.getByRole('button',{name:'Save assignment',exact:true}).click();
  await expect(organizer.getByRole('status').filter({hasText:'Assignment saved.'})).toBeVisible();
  // Sharing a lane again still leaves the two bows in different groups.
  await expect(organizer.getByText('Archer #501 has another entry in a different group for this end.',{exact:true})).toBeVisible();
  expect((await snapshot()).movements!.find(m=>m.firstEnd===4&&m.kind==='group-move')!.warnings.filter(warning=>warning.includes('another entry'))).toEqual(['Archer #501 has another entry in a different group for this end.']);
  // A setup change uses its own effective declaration without moving the individual.
  await organizer.getByRole('combobox',{name:'Action',exact:true}).selectOption('entry-setup');
  await organizer.getByRole('combobox',{name:'Archer',exact:true}).selectOption(blair.id);
  await organizer.getByRole('spinbutton',{name:`Distance for ${blair.name} (${blair.bow})`,exact:true}).fill('15');
  await organizer.getByRole('combobox',{name:`Unit for ${blair.name} (${blair.bow})`,exact:true}).selectOption('yd');
  await organizer.getByRole('textbox',{name:`Target face for ${blair.name} (${blair.bow})`,exact:true}).fill('60 cm');
  await organizer.getByRole('button',{name:'Save assignment',exact:true}).click();
  await expect(organizer.getByRole('status').filter({hasText:'Assignment saved.'})).toBeVisible();
  state=await snapshot();
  const returnAlex=at(state,alex.id,4);expect(returnAlex).toMatchObject({laneId:lanes[0].id,previousVisitId:end2Alex.id});expect(returnAlex.id).not.toBe(originalAlex.id);
  expect(at(state,blair.id,3)).toMatchObject({groupId:null,laneId:lanes[2].id,distance:12,unit:'m'});
  expect(at(state,blair.id,4)).toMatchObject({groupId:null,laneId:lanes[2].id,distance:15,unit:'yd',face:'60 cm'});
  expect(at(state,joiner.id,4)).toMatchObject({groupId:groupA.id,laneId:lanes[0].id});
  expect(state.grants.find(item=>item.id===grant.id)?.entryIds).toEqual(grant.entryIds);
  expect(state.entries.find(item=>item.id===blair.id)).toMatchObject({division:'Junior',shootingOrder:false});
  // Late end 1 remains valid. Late end 2 is received with its original context and needs review.
  await context.setOffline(false);
  await expect(page.getByText('Needs review',{exact:true})).toBeVisible();
  await expect.poll(async()=>{const latest=await snapshot();return latest.scores.filter(score=>score.entryId===alex.id).length;}).toBe(2);
  state=await snapshot();const late=state.scores.find(score=>score.entryId===alex.id&&score.end===2)!;
  expect(state.scores.find(score=>score.entryId===alex.id&&score.end===1)).toMatchObject({laneVisitId:originalAlex.id});
  expect(late).toMatchObject({laneVisitId:originalAlex.id,contextReview:{expectedVisitId:end2Alex.id},marks:[{symbol:'8'}]});
  await page.getByRole('button',{name:'Paper & photos',exact:true}).click();
  await page.getByRole('combobox',{name:'Event',exact:true}).selectOption(event.id);
  await page.getByRole('combobox',{name:'Received record to correct',exact:true}).selectOption(late.id);
  await page.getByRole('combobox',{name:'Reviewed shooting context',exact:true}).selectOption(end2Alex.id);
  await page.getByRole('textbox',{name:'Correction reason',exact:true}).fill('Organizer confirmed the end was shot after the move to lane two. Retain the original marks.');
  await page.getByRole('button',{name:'Apply correction',exact:true}).click();
  await expect(page.getByText('Correction applied with an audit record.',{exact:true})).toBeVisible();
  state=await snapshot();expect(state.scores.find(score=>score.id===late.id)).toMatchObject({laneVisitId:end2Alex.id,marks:[{symbol:'8'}]});expect(state.scores.find(score=>score.id===late.id)?.contextReview).toBeUndefined();
  // Membership cannot expand an existing keeper grant, even after receiving the movement.
  await page.getByRole('button',{name:'Score',exact:true}).click();
  await page.getByRole('combobox',{name:'Current end',exact:true}).selectOption('4');
  await expect(page.locator('.archer-option')).toHaveCount(1);
  await expect(page.locator('.archer-option')).toContainText(alex.name);
  await expect(page.locator('.archer-option').filter({hasText:joiner.name})).toHaveCount(0);
  await page.getByRole('button',{name:'7',exact:true}).click();
  await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  await page.getByRole('combobox',{name:'Scoring group',exact:true}).selectOption('ungrouped');
  await expect(page.locator('.archer-option')).toHaveCount(1);
  await expect(page.locator('.archer-option')).toContainText(blair.name);
  await page.getByRole('combobox',{name:'Current end',exact:true}).selectOption('3');
  await page.getByRole('button',{name:'6',exact:true}).click();await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  await page.getByRole('combobox',{name:'Current end',exact:true}).selectOption('4');
  await page.getByRole('button',{name:'5',exact:true}).click();await expect(page.getByRole('status',{name:'Current end save status'}).filter({hasText:'Received by server'})).toBeVisible();
  const person=(await snapshot()).people.find(item=>item.id===people[1].id)!;
  await json(client,'/admin/people',{item:{...person,bowTypes:['Compound'],fields:{preferredDistance:'99 m'}}});
  await page.getByRole('button',{name:'Coaching',exact:true}).click();
  await page.getByRole('combobox',{name:'Archer',exact:true}).selectOption(people[1].id);
  await page.getByRole('combobox',{name:'Individual entry',exact:true}).selectOption(blair.id);
  const history=page.getByRole('table',{name:'Recorded shooting history',exact:true});
  await expect(history.getByRole('row').filter({hasText:'3 · A'})).toContainText('12 m · 40 cm');
  await expect(history.getByRole('row').filter({hasText:'4 · A'})).toContainText('15 yd · 60 cm');
  await expect(history).toContainText('Barebow · Junior');
  await expect(history.getByRole('cell').filter({hasText:/\b99\s+m\b/})).toHaveCount(0);
  await page.screenshot({path:testInfo.outputPath('movement-shooting-history.png'),fullPage:true});
 }finally{await context.setOffline(false);await organizerContext.close();}
});

test('two bows in different numbered groups are flagged without lanes, and sharing a group clears it',async({page},testInfo)=>{
 await prepare(page);
 const client=page.request,uid=crypto.randomUUID(),suffix=uid.slice(0,8);
 const preset=await create<Preset>(client,'presets',{...defaultPreset,id:'group-rules-'+uid,name:'Group two ends '+suffix,ends:2,arrowsPerEnd:1,openingEnds:1,closingEnds:1});
 const event=await create<Event>(client,'events',{id:'group-event-'+uid,name:'Group warning fixture '+suffix,date:'2026-11-25',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const groups:Group[]=[];
 for(const number of [1,2])groups.push(await create<Group>(client,'groups',{id:`warning-group-${number}-${uid}`,eventId:event.id,name:'Group '+number,laneId:null,entryIds:[]}));
 const person=await create<Person>(client,'people',{id:'warning-person-'+uid,name:'Dana Groups '+suffix,bowTypes:['Recurve','Compound'],fields:{},coachIds:[],guardianIds:[]});
 const entries:Entry[]=[];
 for(const bow of ['Recurve','Compound'])entries.push(await create<Entry>(client,'entries',{id:`warning-${bow}-${uid}`,eventId:event.id,archerId:person.id,name:person.name,archerNumber:'601',bow,division:'Adult',distance:18,unit:'m',face:'40 cm',groupId:groups[0].id,laneId:null,status:'accepted',shootingOrder:false}));
 await page.reload();
 await page.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:'Clubs',exact:true}).click();
 await page.getByRole('navigation',{name:'Administration sections',exact:true}).getByRole('button',{name:'Advanced settings',exact:true}).click();
 await page.getByRole('navigation',{name:'Advanced administration sections',exact:true}).getByRole('button',{name:'Groups & lanes',exact:true}).click();
 const form=page.getByRole('region',{name:'Groups and lanes'});
 await form.getByRole('combobox',{name:'Event',exact:true}).selectOption(event.id);
 await form.getByRole('combobox',{name:'Archer',exact:true}).selectOption(entries[1].id);
 const move=async(group:Group)=>{await form.getByRole('combobox',{name:'New group',exact:true}).selectOption(group.id);const saved=page.waitForResponse(response=>response.url().endsWith('/api/movements')&&response.request().method()==='POST');await form.getByRole('button',{name:'Save assignment',exact:true}).click();const response=await saved;expect(response.status()).toBe(200);await expect(form.getByRole('status').filter({hasText:'Assignment saved.'})).toBeVisible();return (await response.json() as {movement:Movement}).movement;};
 const warning='Archer #601 has another entry in a different group for this end.';
 const apart=await move(groups[1]);
 expect(apart.laneId).toBeNull();expect(apart.warnings.filter(text=>text.includes('another entry'))).toEqual([warning]);
 await expect(form.getByText(warning,{exact:true})).toBeVisible();
 await expect(form.getByText(`Recorded at end 1: ${warning}`,{exact:true})).toBeVisible();
 await page.screenshot({path:testInfo.outputPath('group-warning.png'),fullPage:true});
 const together=await move(groups[0]);
 expect(together.warnings.filter(text=>text.includes('another entry'))).toEqual([]);
 await expect(form.getByText(warning,{exact:true})).toHaveCount(0);
});
