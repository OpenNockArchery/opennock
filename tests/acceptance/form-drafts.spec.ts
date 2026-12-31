import {expect,test,type Page,type TestInfo} from '@playwright/test';
import {defaultPreset} from '../../src/domain/seed';
import type {ClassificationScheme,FieldDefinition} from '../../src/domain/classification';
import type {Entry,Event,Grant,Group,Lane,LaneVisit,Person,Preset,Round} from '../../src/domain/types';
import {named,workspace} from './progress-fixture';
import {withMobileOwner} from '../mobile/owner-fixture';

type Versioned<T>=T&{_version:number};
// Routes hold or drop replies here, so the service worker must not own the fetches.
test.use({serviceWorkers:'block',trace:'off',screenshot:'off',video:'off',actionTimeout:10_000});

async function organizer(page:Page,baseURL:string|undefined,info:TestInfo,section:string){
 const site=await workspace(page,baseURL,info),{uuid,create,press,button,box,nav,enter}=site;
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor round '+uuid().slice(0,6)});
 const event=await create<Event>('events',{id:uuid(),name:named(info,'unfinished '+section.toLowerCase()),date:'2026-11-07',timezone:'UTC',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const stored=()=>page.evaluate(()=>new Promise<number>((resolve,reject)=>{
  const open=indexedDB.open('opennock-private-v1');open.onerror=()=>reject(open.error);
  open.onsuccess=()=>{const db=open.result,count=db.transaction('drafts').objectStore('drafts').count();count.onsuccess=()=>{db.close();resolve(count.result);};count.onerror=()=>reject(count.error);};
 }));
 /** The encrypted copies themselves, to tell a later save from an earlier one. */
 const copies=()=>page.evaluate(()=>new Promise<string>((resolve,reject)=>{
  const open=indexedDB.open('opennock-private-v1');open.onerror=()=>reject(open.error);
  open.onsuccess=()=>{const db=open.result,rows=db.transaction('drafts').objectStore('drafts').getAll();rows.onsuccess=()=>{db.close();resolve(JSON.stringify(rows.result.map(row=>row.cipher.iv)));};rows.onerror=()=>reject(rows.error);};
 }));
 const open=async()=>{await nav('Clubs');await press(button('Advanced settings'));await press(button(section));};
 const reload=async()=>{await page.reload();await expect(page.locator('.topbar')).toBeVisible();await open();};
 const signOutAndIn=async()=>{await press(button('Lock and sign out'));await expect(page.getByLabel('Password',{exact:true})).toBeVisible();await enter();await open();};
 const elsewhere=async(path:string,data:object)=>withMobileOwner(baseURL!,async client=>{const reply=await client.post('/api'+path,{headers:{Origin:baseURL!},data});expect(reply.status(),path).toBe(200);return reply.json();});
 const shot=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 /** The server commits, but its reply never arrives. */
 const loseReply=async(path:string,send:()=>Promise<void>)=>{
  const sent:unknown[]=[];await page.route('**'+path,async route=>{sent.push(route.request().postDataJSON());await route.fetch();await route.abort('failed');});
  await send();await expect(unconfirmed).toBeVisible();await page.unroute('**'+path);expect(sent).toHaveLength(1);return sent[0];
 };
 /** The reply arrives only when released. */
 const holdReply=async(path:string)=>{
  let received=false,answered=false,release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});
  await page.route('**'+path,async route=>{const response=await route.fetch();received=true;await wait;await route.fulfill({response});answered=true;});
  return {received:()=>expect.poll(()=>received).toBe(true),release:async()=>{release();await expect.poll(()=>answered).toBe(true);await page.unroute('**'+path);}};
 };
 const nextRequest=(path:string)=>page.waitForRequest(request=>new URL(request.url()).pathname===path).then(request=>request.postDataJSON());
 const failSaves=(on:boolean)=>page.evaluate(on=>{
  const w=window as any;w.__transaction??=IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction=on?function(this:IDBDatabase,...args:any[]){if(args[1]==='readwrite')throw new DOMException('Device storage is unavailable','UnknownError');return w.__transaction.apply(this,args);} as any:w.__transaction;
 },on);
 const unconfirmed=page.getByText('We couldn’t confirm your last save. Save again to check it.',{exact:true}),storageFailure=page.getByRole('alert').filter({hasText:'This device couldn’t keep your changes.'}),notSaved=page.locator('.badge.unsaved');
 const compare=(what:string)=>page.getByRole('group',{name:'Compare '+what,exact:true}),field=(name:string)=>page.getByRole('textbox',{name,exact:true});
 await page.goto('/');await enter(!!info.project.use.hasTouch);await open();
 return {...site,preset,event,stored,copies,open,reload,signOutAndIn,elsewhere,shot,loseReply,holdReply,nextRequest,failSaves,unconfirmed,storageFailure,notSaved,compare,field,box};
}

test('Unfinished rounds stay on the device and never revise another round',async({page,baseURL},info)=>{
 const site=await organizer(page,baseURL,info,'Rounds'),{event,preset,snapshot,press,button,box,field,stored,reload,shot,compare,notSaved,unconfirmed}=site;
 const events=box('Rounds event'),rounds=box('Choose round to manage'),name=field('Round name');
 const saved=async(title:string)=>(await snapshot()).rounds!.filter(round=>round.eventId===event.id&&round.name===title) as Versioned<Round>[];
 const choose=async(id='')=>{await events.selectOption(event.id);await rounds.selectOption(id);};
 let round!:Versioned<Round>;
 await choose();
 await test.step('a new round comes back after a reload and after signing out, and is not created by itself',async()=>{
  await name.fill('Afternoon');await box('Round recording policy').selectOption('double');await expect.poll(stored).toBe(1);await expect(notSaved).toBeVisible();
  for(const again of [reload,site.signOutAndIn]){
   await again();await choose();await expect(name).toHaveValue('Afternoon');await expect(box('Round recording policy')).toHaveValue('double');await expect(notSaved).toBeVisible();
  }
  await expect(rounds.locator('option:checked')).toContainText('Not saved');expect(await saved('Afternoon')).toHaveLength(0);await shot('round-after-reload');
 });
 await test.step('a lost reply is confirmed by the same request, and the next new round is another record',async()=>{
  const first=await site.loseReply('/api/rounds',()=>press(button('Create round')));
  await reload();await choose();await expect(name).toHaveValue('Afternoon');await expect(unconfirmed).toBeVisible();
  const second=site.nextRequest('/api/rounds');await press(button('Create round'));expect(await second).toEqual(first);
  await expect(button('Save draft round')).toBeVisible();await expect.poll(stored).toBe(0);
  [round]=await saved('Afternoon');expect(round._version).toBe(1);expect(await rounds.inputValue()).toBe(round.id);
  await rounds.selectOption('');await expect(name).toHaveValue('');await name.fill('Evening');await press(button('Create round'));await expect(button('Save draft round')).toBeVisible();
  const [evening]=await saved('Evening');expect(evening.id).not.toBe(round.id);expect((await saved('Afternoon'))[0]).toMatchObject({id:round.id,_version:1});
 });
 await test.step('a late reply leaves newer typing alone and says the first round exists',async()=>{
  await rounds.selectOption('');await name.fill('Late one');const reply=await site.holdReply('/api/rounds');await press(button('Create round'));await reply.received();
  await rounds.selectOption(round.id);await rounds.selectOption('');await expect(name).toHaveValue('Late one');await name.fill('Late two');
  await reply.release();const exists=page.getByRole('group',{name:'Round already created',exact:true});await expect(exists).toContainText('Late one was already created.');
  await expect(name).toHaveValue('Late two');expect(await stored()).toBe(1);await shot('round-already-created');
  await press(button('Keep mine as another round'));await expect(exists).toHaveCount(0);await press(button('Create round'));await expect(button('Save draft round')).toBeVisible();
  expect(await saved('Late one')).toHaveLength(1);expect(await saved('Late two')).toHaveLength(1);
 });
 await test.step('a round changed meanwhile is compared before either version is used',async()=>{
  await rounds.selectOption(round.id);await name.fill('Afternoon shoot');await expect.poll(stored).toBe(1);await expect(button('Open round')).toBeDisabled();
  await site.elsewhere('/rounds',{id:round.id,eventId:event.id,name:'Late afternoon',presetId:preset.id,presetVersion:preset.version,recordPolicy:'double',expectedVersion:1});
  await reload();await choose(round.id);await expect(compare('round').getByRole('row',{name:'Name'})).toHaveText(/Late afternoon\s*Afternoon shoot/);await expect(button('Save draft round')).toBeDisabled();await shot('round-compare');
  await press(button('Keep my round'));await expect(name).toHaveValue('Afternoon shoot');expect(await saved('Late afternoon')).toHaveLength(1);
  await press(button('Save draft round'));await expect(page.getByText('Draft round saved.',{exact:true})).toBeVisible();expect((await saved('Afternoon shoot'))[0]).toMatchObject({id:round.id,_version:3});await expect.poll(stored).toBe(0);
 });
 await test.step('a policy reason comes back in view and is compared once the rules are fixed',async()=>{
  await press(page.getByText('Change scoring policy',{exact:true}));await box('Declared recording policy').selectOption('single');await field('Policy override reason').fill('Only one keeper today.');await expect.poll(stored).toBe(1);
  await reload();await choose(round.id);await expect(field('Policy override reason')).toHaveValue('Only one keeper today.');await expect(box('Declared recording policy')).toHaveValue('single');
  await site.elsewhere('/rounds/'+round.id+'/open',{expectedVersion:3});await reload();await choose(round.id);
  await expect(compare('policy').getByRole('row',{name:'Rules'})).toHaveText(/Fixed\s*Not fixed/);await expect(button('Record pre-start override')).toBeDisabled();
  await press(button('Load latest round'));await expect(compare('policy')).toHaveCount(0);await expect(button('Record whole-round ruling')).toBeDisabled();await expect.poll(stored).toBe(0);expect((await saved('Afternoon shoot'))[0].policyDeclarations).toHaveLength(1);
 });
 await test.step('typing stays on screen when the device can’t keep it, and can be discarded',async()=>{
  await press(button('Close round'));const reason=field('Round reopening reason');await reason.fill('One card');await expect.poll(stored).toBe(1);
  await site.failSaves(true);await reason.fill('One card was missing');await expect(site.storageFailure).toBeVisible();await expect(reason).toHaveValue('One card was missing');await shot('round-storage-failed');
  await site.failSaves(false);await reason.fill('One card was missing.');await expect(site.storageFailure).toHaveCount(0);
  await reload();await choose(round.id);await expect(reason).toHaveValue('One card was missing.');
  await press(button('Discard reason changes'));await expect(reason).toHaveValue('');await expect.poll(stored).toBe(0);expect((await saved('Afternoon shoot'))[0].status).toBe('closed');
 });
});

test('Unfinished fields, divisions and classifications stay on the device',async({page,baseURL},info)=>{
 const site=await organizer(page,baseURL,info,'Fields & divisions'),{event,uuid,create,snapshot,press,button,box,field,stored,shot,compare,notSaved,unconfirmed}=site,tag=uuid().slice(0,6);
 const person=await create<Person>('people',{id:uuid(),name:'Avery '+tag,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
 const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:'1',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false});
 const reload=async(section:string)=>{await site.reload();await press(button(section));};
 const fields=async(name:string)=>(await snapshot()).fieldDefinitions!.filter(item=>item.name===name),schemes=async(name:string)=>(await snapshot()).classificationSchemes!.filter(item=>item.name===name);
 const choose=box('Choose participant field'),name=field('Field name'),band='Age band '+tag;let age!:FieldDefinition;
 await test.step('a new field comes back, a lost reply is confirmed by the same request, and the next field is another one',async()=>{
  await name.fill(band);await field('Field description').fill('An attested band');await box('Field type').selectOption('choice');
  for(const [index,label] of ['Junior','Senior'].entries()){await press(button('Add choice'));await field(`Choice ${index+1} label`).fill(label);}
  await expect.poll(stored).toBe(1);await site.signOutAndIn();await expect(name).toHaveValue(band);await expect(field('Choice 2 label')).toHaveValue('Senior');await expect(notSaved).toBeVisible();expect(await fields(band)).toHaveLength(0);await shot('field-after-reload');
  const first=await site.loseReply('/api/classification/fields',()=>press(button('Save field')));await reload('Field definitions');await expect(unconfirmed).toBeVisible();
  const second=site.nextRequest('/api/classification/fields');await press(button('Save field'));expect(await second).toEqual(first);await expect(page.getByText('Field saved.',{exact:true})).toBeVisible();await expect.poll(stored).toBe(0);
  [age]=await fields(band);expect(age.version).toBe(1);await choose.selectOption('');await expect(name).toHaveValue('');await name.fill('Club '+tag);await field('Field description').fill('Second');await press(button('Save field'));
  await expect(page.getByText('Field saved.',{exact:true})).toBeVisible();expect((await fields('Club '+tag))[0]).toMatchObject({version:1});expect((await fields('Club '+tag))[0].id).not.toBe(age.id);expect(await fields(band)).toHaveLength(1);
 });
 await test.step('a field saved elsewhere is compared before the next version is saved',async()=>{
  await choose.selectOption(age.id+'@1');await press(button('Edit field'));await field('Field description').fill('Mine');await expect.poll(stored).toBe(1);
  const {_version,...original}=age as Versioned<FieldDefinition>;await site.elsewhere('/classification/fields',{field:{...original,version:2,description:'Theirs'}});
  await reload('Field definitions');await choose.selectOption(age.id+'@1');await expect(button('Open unsaved changes')).toBeVisible();await expect(field('Field description')).toHaveValue('An attested band');await press(button('Open unsaved changes'));
  await expect(compare('field').getByRole('row',{name:'Description'})).toHaveText(/Theirs\s*Mine/);await expect(button('Save field')).toBeDisabled();await shot('field-compare');
  await press(button('Keep my field'));await press(button('Save field'));await expect(page.getByText('Field saved.',{exact:true})).toBeVisible();
  expect((await fields(band)).map(item=>[item.version,item.description])).toEqual([[1,'An attested band'],[2,'Theirs'],[3,'Mine']]);await expect.poll(stored).toBe(0);
 });
 await test.step('a profile value stays on screen when the device can’t keep it and is compared with a newer one',async()=>{
  const open=async()=>{await box('Profile person').selectOption(person.id);await box('Profile field').selectOption(age.id+'@3');},value=box('Profile field value');
  await press(button('Profile values'));await open();await site.failSaves(true);await value.selectOption({label:'Senior'});await expect(site.storageFailure).toBeVisible();await expect(value.locator('option:checked')).toHaveText('Senior');expect(await stored()).toBe(0);
  await site.failSaves(false);await value.selectOption({label:'Junior'});await expect(site.storageFailure).toHaveCount(0);await expect.poll(stored).toBe(1);
  await site.elsewhere('/classification/profile',{personId:person.id,fieldId:age.id,fieldVersion:3,value:age.options[1].id,expectedVersion:0});await reload('Profile values');await open();
  await expect(compare('value').getByRole('row',{name:band})).toHaveText(/Senior\s*Junior/);await press(button('Keep my value'));
  const first=await site.loseReply('/api/classification/profile',()=>press(button('Save profile value')));await reload('Profile values');await open();const second=site.nextRequest('/api/classification/profile');await press(button('Save profile value'));expect(await second).toEqual(first);
  await expect(page.getByText('Profile value saved. Captured classifications are unchanged.',{exact:true})).toBeVisible();expect((await snapshot()).profileFieldValues!.find(item=>item.personId===person.id)).toMatchObject({value:age.options[0].id,_version:2});await expect.poll(stored).toBe(0);
 });
 await test.step('unfinished divisions come back and conditions are compared',async()=>{
  await press(button('Division templates'));await field('Scheme name').fill('Juniors '+tag);await press(button('Add field binding'));await box('Binding 1 target field').selectOption(age.id+'@3');await box('Binding 1 profile source').selectOption(age.id+'@3');await press(button('Add division node'));await field('Division label').fill('Junior');
  await expect.poll(stored).toBe(1);await reload('Division templates');await expect(field('Scheme name')).toHaveValue('Juniors '+tag);await expect(field('Division label')).toHaveValue('Junior');await expect(notSaved).toBeVisible();expect(await schemes('Juniors '+tag)).toHaveLength(0);
  await press(button('Save divisions'));await expect(page.getByText('Divisions saved.',{exact:true})).toBeVisible();const [{_version,...scheme}]=await schemes('Juniors '+tag) as Versioned<ClassificationScheme>[];
  await press(button('Edit divisions'));await press(button('Add eligibility condition'));await box('Condition 1 field').selectOption('$bow');await field('Condition 1 value').fill('Recurve');await expect.poll(stored).toBe(1);
  await site.elsewhere('/classification/schemes',{scheme:{...scheme,version:2,name:'Juniors again '+tag}});await reload('Division templates');await box('Choose division scheme').selectOption(scheme.id+'@2');
  await expect(compare('scheme').getByRole('row',{name:'Divisions'})).toContainText('Entry bow equals Recurve');await expect(button('Save divisions')).toBeDisabled();await shot('divisions-compare');
  await press(button('Load current scheme'));await expect(field('Scheme name')).toHaveValue('Juniors again '+tag);await expect.poll(stored).toBe(0);
  const eventScheme={...scheme,id:uuid(),eventId:event.id,name:'Event '+tag};await site.elsewhere('/classification/schemes',{scheme:eventScheme});
  await site.elsewhere('/classification/round-policy',{eventId:event.id,roundId:event.id,scheme:{id:eventScheme.id,version:1},expectedRevision:(await snapshot()).revision});
 });
 await test.step('a returned classification has to be previewed again, and a lost reply is confirmed by the same request',async()=>{
  const open=async()=>{await box('Classification event').selectOption(event.id);await box('Classification entry').selectOption(entry.id);},reason=field('Classification reason'),apply=button('Apply reviewed classification');
  await reload('Event classification');await open();await press(button('Preview classification impact'));await reason.fill('Band confirmed by the club');await expect.poll(stored).toBe(1);
  await reload('Event classification');await open();await expect(reason).toHaveValue('Band confirmed by the club');await expect(apply).toHaveCount(0);await expect(page.getByText('Preview the impact again before applying this change.',{exact:true})).toBeVisible();await shot('classification-after-reload');
  await press(button('Preview classification impact'));await expect(apply).toBeEnabled();const first=await site.loseReply('/api/classification/assign',()=>press(apply));
  await reload('Event classification');await open();const second=site.nextRequest('/api/classification/assign');await press(button('Retry reviewed classification'));expect(await second).toEqual(first);
  await expect(page.getByText('Reviewed classification saved. Original captured history is retained.',{exact:true})).toBeVisible();expect((await snapshot()).classificationAssignments!.filter(item=>item.entryId===entry.id)).toHaveLength(1);await expect.poll(stored).toBe(0);
  await press(button('Preview classification impact'));await reason.fill('Second look');await expect.poll(stored).toBe(1);const scope={eventId:event.id,roundId:event.id,entryId:entry.id,values:{}};
  const seen=await site.elsewhere('/classification/preview',scope);await site.elsewhere('/classification/assign',{...scope,id:uuid(),expectedRevision:seen.revision,expectedPreviousId:seen.previousId,previewHash:seen.previewHash,reason:'Reviewed by another organizer'});
  await reload('Event classification');await open();await expect(compare('classification').getByRole('row',{name:'Classification'})).toHaveText(/revision 2\s*.*revision 1/);await press(button('Load current classification'));await expect.poll(stored).toBe(0);
 });
});

test('An unfinished move is checked against the current assignments before it can be saved',async({page,baseURL},info)=>{
 const site=await organizer(page,baseURL,info,'Groups & lanes'),{event,uuid,create,snapshot,press,button,box,field,stored,shot,unconfirmed}=site;
 const lanes:Lane[]=[];for(const name of ['Lane 1','Lane 2','Lane 3'])lanes.push(await create<Lane>('lanes',{id:uuid(),name:name+' '+uuid().slice(0,4),distance:18,unit:'m',face:'40 cm'}));
 const groups:Group[]=[];for(const [index,name] of ['Group 1','Group 2'].entries())groups.push(await create<Group>('groups',{id:uuid(),eventId:event.id,name,laneId:lanes[index].id,entryIds:[]}));
 const entries:Entry[]=[];for(const [index,name] of ['Avery Cole','Blair Moss','Casey Lin'].entries()){
  const person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(index+1),bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:groups[index===2?1:0].id,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const [avery,blair,casey]=entries,panel=page.getByRole('region',{name:'Groups and lanes'}),review=page.getByRole('group',{name:'Review this change',exact:true}),save=button('Save assignment'),saved=page.getByText('Assignment saved.',{exact:true});
 const moves=async()=>((await snapshot()).movements??[]).filter(item=>item.eventId===event.id),visits=async(entry:Entry)=>(await snapshot()).laneVisits.filter(item=>item.entryId===entry.id).sort((a,b)=>(a.sequence??0)-(b.sequence??0));
 const pick=async(action:string,target:Entry|Group,end='1')=>{await box('Event').selectOption(event.id);await box('Action').selectOption(action);await box(action==='group-move'?'Group':'Archer').selectOption(target.id);await box('From end').selectOption(end);};
 const resume=async(text:string)=>press(panel.getByRole('button',{name:new RegExp('^Open '+text+' · '+event.name)}));
 const setup=(entry:Entry,visit:LaneVisit|undefined,patch:object={})=>({entryId:entry.id,expectedVisitId:visit?.id??null,bow:'Recurve',division:'Open',distance:visit?.distance??18,unit:visit?.unit??'m',face:visit?.face??'40 cm',...patch});
 await site.reload();
 await test.step('a returning change of group is reviewed, and never sent by itself',async()=>{
  await pick('entry-assignment',avery,'3');await box('New group').selectOption(groups[1].id);await expect(save).toBeEnabled();await expect(review).toHaveCount(0);await expect.poll(stored).toBe(1);
  for(const again of [site.reload,site.signOutAndIn]){
   await again();await resume('Avery Cole');await expect(box('From end')).toHaveValue('3');await expect(box('New group')).toHaveValue(groups[1].id);
   await expect(review.getByRole('row',{name:'Assignment'})).toHaveText(new RegExp(`Group 1 · ${lanes[0].name}\\s*Group 2 · ${lanes[1].name}`));await expect(save).toBeDisabled();
  }
  expect(await moves()).toHaveLength(0);await shot('movement-review');
  await press(button('Keep my change'));await expect(save).toBeEnabled();await press(save);await expect(saved).toBeVisible();await expect.poll(stored).toBe(0);
  expect((await visits(avery)).at(-1)).toMatchObject({groupId:groups[1].id,laneId:lanes[1].id,firstEnd:3});
 });
 await test.step('a change made meanwhile stays, except where this person changed the same thing',async()=>{
  await pick('group-move',groups[0],'3');await box('Destination lane').selectOption(lanes[2].id);const distance=page.getByRole('spinbutton',{name:'Distance for Blair Moss (Recurve)',exact:true});await distance.fill('15');await expect.poll(stored).toBe(1);
  await site.elsewhere('/movements',{id:uuid(),eventId:event.id,roundId:event.id,kind:'entry-setup',firstEnd:3,groupId:groups[0].id,entryId:blair.id,laneId:lanes[0].id,reason:'Update shooting setup.',entries:[setup(blair,(await visits(blair)).at(-1),{face:'60 cm'})]});
  await site.reload();await resume('Group 1');await expect(review.getByRole('row',{name:'Lane'})).toContainText(lanes[2].name);await expect(review.getByRole('row',{name:'Distance'})).toHaveText(/18 m\s*15 m/);await expect(review.getByRole('row',{name:'Face'})).toHaveCount(0);await expect(distance).toBeDisabled();
  await press(button('Keep my change'));await expect(field('Target face for Blair Moss (Recurve)')).toHaveValue('60 cm');await expect(distance).toHaveValue('15');await press(save);
  await expect.poll(async()=>(await visits(blair)).at(-1)).toMatchObject({laneId:lanes[2].id,distance:15,face:'60 cm'});await expect.poll(stored).toBe(0);
 });
 await test.step('a lost reply is confirmed by the same request',async()=>{
  await pick('entry-setup',casey);await field('Target face for Casey Lin (Recurve)').fill('Triple');const before=(await moves()).length;
  const first=await site.loseReply('/api/movements',()=>press(save));await site.reload();await resume('Casey Lin');await expect(unconfirmed).toBeVisible();await expect(review).toHaveCount(0);
  const second=site.nextRequest('/api/movements');await press(save);expect(await second).toEqual(first);await expect(saved).toBeVisible();expect(await moves()).toHaveLength(before+1);await expect.poll(stored).toBe(0);
 });
 await test.step('a destination that moved is reviewed again before anyone joins it',async()=>{
  await pick('entry-assignment',blair,'5');await box('New group').selectOption(groups[1].id);await expect.poll(stored).toBe(1);const casey1=(await visits(casey)).at(-1)!;
  await site.elsewhere('/movements',{id:uuid(),eventId:event.id,roundId:event.id,kind:'entry-assignment',firstEnd:5,groupId:null,entryId:avery.id,laneId:null,reason:'Change archer assignment.',entries:[setup(avery,(await visits(avery)).at(-1))]});
  await site.elsewhere('/movements',{id:uuid(),eventId:event.id,roundId:event.id,kind:'group-move',firstEnd:5,groupId:groups[1].id,laneId:lanes[0].id,reason:'Move shooting group.',entries:[setup(casey,casey1)]});
  // The page may show the change before this press or refuse the press itself. Either way it's reviewed first.
  await save.click({timeout:2000}).catch(()=>{});
  await expect(review.getByRole('row',{name:'Assignment'})).toContainText('Group 2 · '+lanes[0].name);await expect(save).toBeDisabled();expect((await visits(blair)).at(-1)).toMatchObject({groupId:groups[0].id});
  await press(button('Keep my change'));await press(save);await expect.poll(async()=>(await visits(blair)).at(-1)).toMatchObject({groupId:groups[1].id,laneId:lanes[0].id,firstEnd:5});await expect.poll(stored).toBe(0);
 });
 await test.step('a change stays on screen when the device can’t keep it, and can be discarded',async()=>{
  await pick('entry-setup',casey,'6');const face=field('Target face for Casey Lin (Recurve)');await site.failSaves(true);await face.fill('80 cm');await expect(site.storageFailure).toBeVisible();await expect(face).toHaveValue('80 cm');expect(await stored()).toBe(0);await shot('movement-storage-failed');
  await site.failSaves(false);await face.fill('90 cm');await expect(site.storageFailure).toHaveCount(0);await expect.poll(stored).toBe(1);const before=(await moves()).length;
  await press(button('Discard assignment changes'));await expect(face).toHaveValue('Triple');await expect.poll(stored).toBe(0);expect(await moves()).toHaveLength(before);
 });
});

test('Unfinished groups and scoring access stay on the device and never revise the one just made',async({page,baseURL},info)=>{
 const site=await organizer(page,baseURL,info,'Scoring access'),{event,uuid,create,snapshot,press,button,box,stored,reload,shot,compare,notSaved,unconfirmed}=site;
 const entries:Entry[]=[];for(const [index,name] of ['Avery Cole','Blair Moss','Casey Lin'].entries()){
  const person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(index+1),bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const [avery,blair]=entries,year=new Date().getUTCFullYear()+1,assignment=box('Assignment'),ends=page.getByLabel('Access ends',{exact:true}),save=button('Save access'),saved=page.getByText('Access saved.',{exact:true});
 const tick=(name:string)=>page.getByRole('checkbox',{name:new RegExp('^'+name)}),grants=async()=>(await snapshot()).grants.filter(item=>item.eventId===event.id) as Versioned<Grant>[],grantOf=async(id:string)=>(await grants()).find(item=>item.id===id)!;
 const local=(value:string)=>page.evaluate(value=>new Date(value).toISOString(),value),chooseEvent=async()=>{await box('Event').selectOption(event.id);};
 let grant!:Versioned<Grant>;
 await reload();
 await test.step('new access comes back after a reload and after signing out, and gives nobody access by itself',async()=>{
  await chooseEvent();await press(tick('Avery Cole'));await press(tick('Check in archers'));await ends.fill(year+'-05-02T09:30');await expect.poll(stored).toBe(1);
  for(const again of [reload,site.signOutAndIn]){
   await again();await expect(tick('Avery Cole')).toBeChecked();await expect(tick('Check in archers')).toBeChecked();await expect(ends).toHaveValue(year+'-05-02T09:30');await expect(notSaved).toBeVisible();
  }
  await expect(assignment.locator('option:checked')).toHaveText('New assignment · Not saved');expect(await grants()).toHaveLength(0);await shot('access-after-reload');
 });
 await test.step('a lost reply is confirmed by the same request, and the next new one is another assignment',async()=>{
  const first=await site.loseReply('/api/admin/grants',()=>press(save));await reload();await expect(unconfirmed).toBeVisible();await expect(tick('Avery Cole')).toBeChecked();
  const second=site.nextRequest('/api/admin/grants');await press(save);expect(await second).toEqual(first);await expect(saved).toBeVisible();await expect.poll(stored).toBe(0);
  [grant]=await grants();expect(grant).toMatchObject({_version:1,entryIds:[avery.id],actions:['score','check-in'],expiresAt:await local(year+'-05-02T09:30')});
  await expect(assignment).toHaveValue('');await chooseEvent();await expect(tick('Avery Cole')).not.toBeChecked();await press(tick('Casey Lin'));await press(save);
  await expect.poll(async()=>(await grants()).length).toBe(2);expect(await grantOf(grant.id)).toEqual(grant);await expect.poll(stored).toBe(0);
 });
 await test.step('a late reply leaves newer typing alone and says the first assignment exists',async()=>{
  await expect(saved).toBeVisible();await chooseEvent();await press(tick('Record scores'));await press(tick('Check in archers'));await press(tick('Avery Cole'));const reply=await site.holdReply('/api/admin/grants');await press(save);await reply.received();
  await assignment.selectOption(grant.id);await assignment.selectOption('');await expect(tick('Avery Cole')).toBeChecked();await press(tick('Casey Lin'));await reply.release();
  const exists=page.getByRole('group',{name:'Saved assignment',exact:true});await expect(exists).toBeVisible();await expect(tick('Casey Lin')).toBeChecked();expect(await stored()).toBe(1);await expect(save).toBeDisabled();
  await press(button('Keep mine as another assignment'));await expect(exists).toHaveCount(0);await press(save);await expect.poll(async()=>(await grants()).map(item=>item.entryIds.length)).toEqual(expect.arrayContaining([1,1,1,2]));await expect.poll(stored).toBe(0);
 });
 await test.step('an assignment changed elsewhere is compared before it can be saved',async()=>{
  await assignment.selectOption(grant.id);await press(tick('Blair Moss'));await expect.poll(stored).toBe(1);
  await site.elsewhere('/admin/grants',{item:{...grant,expiresAt:await local(year+'-06-03T10:00')}});await reload();await assignment.selectOption(grant.id);
  await expect(compare('assignment').getByRole('row',{name:'Archers'})).toHaveText(/Avery Cole\s*Avery Cole\s*Blair Moss/);await expect(compare('assignment').getByRole('row',{name:'Access ends'})).toBeVisible();await expect(save).toBeDisabled();await shot('access-compare');
  await press(button('Keep my assignment'));await expect(save).toBeEnabled();expect((await grantOf(grant.id)).entryIds).toEqual([avery.id]);await press(save);await expect(saved).toBeVisible();
  expect(await grantOf(grant.id)).toMatchObject({_version:3,entryIds:[avery.id,blair.id],expiresAt:grant.expiresAt});await expect.poll(stored).toBe(0);
 });
 await test.step('access removed elsewhere is never given back',async()=>{
  await press(tick('Casey Lin'));await expect.poll(stored).toBe(1);await site.elsewhere('/admin/grants',{item:{...await grantOf(grant.id),revoked:true}});await reload();await assignment.selectOption(grant.id);
  await expect(compare('assignment').getByRole('row',{name:'Status'})).toHaveText(/Access removed\s*Active/);await expect(button('Keep my assignment')).toHaveCount(0);await expect(save).toHaveCount(0);
  await press(button('Load current assignment'));await expect.poll(stored).toBe(0);await expect(tick('Casey Lin')).not.toBeChecked();
 });
 await test.step('access stays on screen when the device can’t keep it, and can be discarded',async()=>{
  await press(button('New assignment'));await site.failSaves(true);await press(tick('Correct scores'));await expect(site.storageFailure).toBeVisible();await expect(tick('Correct scores')).toBeChecked();expect(await stored()).toBe(0);
  await site.failSaves(false);await ends.fill(year+'-08-01T08:00');await expect(site.storageFailure).toHaveCount(0);await expect.poll(stored).toBe(1);await press(button('Discard assignment changes'));await expect(tick('Correct scores')).not.toBeChecked();await expect.poll(stored).toBe(0);
 });
 await test.step('groups come back too, and only added archers carry over to a changed group',async()=>{
  const groups=async()=>(await snapshot()).groups.filter(item=>item.eventId===event.id) as Versioned<Group>[],number=page.getByRole('spinbutton',{name:'Group number',exact:true}),done=page.getByText('Group saved.',{exact:true}),back=async()=>{await site.reload();await press(button('Groups'));};
  await press(button('Groups'));if(await box('Event').inputValue()!==event.id){await chooseEvent();await expect.poll(stored).toBe(1);}
   // Choosing the event is one save and the number another. Wait for the second.
   const chosen=await site.copies();await number.fill('6');await expect(number).toHaveValue('6');await expect.poll(site.copies).not.toBe(chosen);await back();await expect(number).toHaveValue('6');await expect(notSaved).toBeVisible();expect(await groups()).toHaveLength(0);
  const first=await site.loseReply('/api/admin/groups',()=>press(button('Save group')));await back();const second=site.nextRequest('/api/admin/groups');await press(button('Save group'));expect(await second).toEqual(first);await expect(done).toBeVisible();
  await expect(box('Group')).toHaveValue('');await chooseEvent();await expect(number).toHaveValue('1');await press(button('Save group'));await expect.poll(async()=>(await groups()).map(item=>item.name).sort()).toEqual(['Group 1','Group 6']);
  const six=(await groups()).find(item=>item.name==='Group 6')!,free:Entry[]=[];
  for(const [index,name] of ['Drew Park','Emery Fox'].entries()){const person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]});free.push(await create<Entry>('entries',{...avery,id:uuid(),archerId:person.id,name,archerNumber:String(index+4)}));}
  await back();await box('Group').selectOption(six.id);await press(tick('Drew Park'));await expect.poll(stored).toBe(1);await site.elsewhere('/admin/groups',{item:{...six,name:'Group 7',entryIds:[free[1].id]}});await back();await box('Group').selectOption(six.id);
  await expect(compare('group').getByRole('row',{name:'Archers'})).toHaveText(/Emery Fox\s*Drew Park\s*Emery Fox/);await expect(compare('group').getByRole('row',{name:'Name'})).toHaveText(/Group 7\s*Group 6/);await shot('group-compare');
  await press(button('Keep my group'));await press(button('Save group'));await expect(done).toBeVisible();const kept=(await groups()).find(item=>item.id===six.id)!;expect(kept.name).toBe('Group 6');expect([...kept.entryIds].sort()).toEqual(free.map(item=>item.id).sort());await expect.poll(stored).toBe(0);
  // An archer picked here and then grouped elsewhere stays there unless someone decides otherwise.
  const person=await create<Person>('people',{id:uuid(),name:'Gray Holt',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]}),gray=await create<Entry>('entries',{...avery,id:uuid(),archerId:person.id,name:'Gray Holt',archerNumber:'9'}),one=(await groups()).find(item=>item.name==='Group 1')!;
  const groupOf=async()=>(await snapshot()).entries.find(item=>item.id===gray.id)!.groupId,moved=page.getByRole('group',{name:'Assignment of Gray Holt',exact:true});
  await back();await box('Group').selectOption(six.id);await press(tick('Gray Holt'));await expect.poll(stored).toBe(1);
  // Keep the app from hearing about it before the save, so the server has to refuse.
  await page.route('**/api/changes?*',async route=>{const reply=await route.fetch();await route.fulfill({response:reply,json:{...await reply.json(),changed:false}});});
  await site.elsewhere('/admin/groups',{item:{...one,entryIds:[gray.id]}});await press(button('Save group'));await page.unroute('**/api/changes?*');await expect(moved).toContainText('Gray Holt was assigned after you chose them and is now in Group 1.');expect(await groupOf()).toBe(one.id);
  await back();await box('Group').selectOption(six.id);await expect(moved).toBeVisible();await expect(button('Save group')).toBeDisabled();await shot('group-archer-moved');
  await press(button('Leave them there'));await expect(moved).toHaveCount(0);await expect(tick('Gray Holt')).not.toBeChecked();await expect.poll(stored).toBe(0);
  await press(tick('Gray Holt'));await expect(moved).toHaveCount(0);await press(button('Save group'));await expect(done).toBeVisible();await expect.poll(groupOf).toBe(six.id);await expect.poll(stored).toBe(0);
 });
});
