import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,ScoreEnd} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();

test('score five archers, correct one of two 9s and return to the skipped card',async({page,emptyOrigin:origin,hasTouch},info)=>{
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const heading=page.locator('.score-card h2');
 const marks=page.getByLabel('Current end marks').getByRole('button');
 const end=page.getByLabel('Current end',{exact:true});
 const total=page.locator('.end-total strong');
 const keypad=page.getByRole('group',{name:'Arrow value keypad'});
 const picker=page.getByRole('button',{name:/^Find an archer,/});
 const dialog=page.getByRole('dialog');

 // This second session reads only what the Worker has actually committed.
 await withMobileOwner(origin,async client=>{
  async function create<T>(collection:string,item:T){
   const result=await client.post('/api/admin/'+collection,{headers:{Origin:origin},data:{item}});
   expect(result.status(),collection).toBe(200);
   return (await result.json() as {item:T}).item;
  }
  async function bootstrap():Promise<Bootstrap>{
   const result=await client.get('/api/bootstrap');
   expect(result.status()).toBe(200);
   return result.json();
  }
  const {user}=await bootstrap();
  const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor 18 m',ends:3,arrowsPerEnd:3,openingEnds:1,closingEnds:1});
  const event=await create<Event>('events',{id:uuid(),name:'Saturday practice',date:'2026-11-07',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
   recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const group=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group 7',laneId:null,entryIds:[]});
  const ids:string[]=[];
  for(const [i,name] of ['Alex Bell','Blair Cole','Casey Davis','Devon Lee','Eli Park'].entries()){
   const bow=i%2?'Compound':'Recurve';
   const person=await create<Person>('people',{id:uuid(),name,fields:{},bowTypes:[bow],coachIds:[],guardianIds:[]});
   const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(i+21),bow,
    division:'Open',distance:18,unit:'m',face:'40 cm',groupId:group.id,laneId:null,status:'accepted',shootingOrder:false});
   ids.push(entry.id);
  }
  await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,entryIds:ids,slot:'A',mode:'digital',
   actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});

  const initial=await bootstrap();
  const entries=initial.entries.filter(e=>e.eventId===event.id);
  expect(entries).toHaveLength(5);
  expect(new Set(entries.map(e=>e.bow))).toEqual(new Set(['Compound','Recurve']));
  expect(initial.lanes).toHaveLength(0);
  const visits=entries.map(entry=>{
   const current=assignmentAt(initial,{eventId:event.id,roundId:event.id,entryId:entry.id,end:1});
   if(current.status!=='resolved')throw Error('Missing assignment for '+entry.name);
   expect(current.visit).toMatchObject({groupId:group.id,laneId:null});
   expect(current.setup?.bow).toBe(entry.bow);
   return current.visit.id;
  });

  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
  const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(heading)).toBeVisible({timeout:16000});
  if(await open.isVisible())await press(open);
  await press(page.getByRole('button',{name:/^Change group,/}));
  await press(dialog.getByRole('button').filter({hasText:group.name}));
  await expect(button('Change group, '+group.name)).toBeVisible();

  const received=new Map<string,ScoreEnd>();
  const records=async()=>(await bootstrap()).scores.filter(s=>s.eventId===event.id);
  async function unchanged(){
   const scores=await records();
   expect(scores).toHaveLength(received.size);
   for(const score of scores)expect(score).toEqual(received.get(score.entryId));
  }
  async function blank(index:number,number=1){
   await expect(heading).toHaveText(entries[index].name);
   await expect(picker).toHaveAccessibleName('Find an archer, '+(index+1)+' of 5');
   await expect(end).toHaveValue(String(number));
   await expect(marks).toHaveCount(0);
   await expect(total).toHaveText('—');
   await unchanged();
  }
  async function choose(index:number){
   await press(picker);
   await press(dialog.getByRole('button').filter({hasText:entries[index].name}));
   await blank(index);
  }
  async function arrow(index:number,value:string,position?:number){
   const entry=entries[index],last=received.get(entry.id);
   const expected=last?.marks.map(m=>m.symbol)??[];
   expected[position??expected.length]=value;
   await expect(heading).toHaveText(entry.name);
   await press(keypad.getByRole('button',{name:value,exact:true}));
   await verifyDelivery(index,expected);
  }
  async function verifyDelivery(index:number,expected:string[],outOfOrder=false){
   const entry=entries[index],last=received.get(entry.id);
   // Never navigate or tap Save to trigger delivery, even on the last arrow.
   const revision=(last?.revision??0)+1;
   let committed:ScoreEnd|undefined;
   await expect.poll(async()=>{
    const snapshot=await client.get('/api/bootstrap');
    // A read spanning the write must retry the server's revision guard.
    if(snapshot.status()===409)return 'refresh';
    expect(snapshot.status()).toBe(200);
    const data=await snapshot.json() as Bootstrap;
    committed=data.scores.find(s=>s.eventId===event.id&&s.entryId===entry.id);
    return committed?.revision;
   },{timeout:16000,intervals:[150,300,600]}).toBe(revision);
   if(!committed)throw Error('Missing score after delivery');
   expect(committed).toMatchObject({entryId:entry.id,keeperId:user.id,actorId:user.id,slot:'A',source:'digital',
    end:1,orderKnown:false,outOfOrder,laneVisitId:visits[index],receivedAt:expect.any(String)});
   expect(committed.marks.map(m=>m.symbol)).toEqual(expected);
   expect(new Set(committed.marks.map(m=>m.id)).size).toBe(expected.length);
   for(const [i,mark] of (last?.marks??[]).entries())expect(committed.marks[i].id).toBe(mark.id);
   received.set(entry.id,committed);
   await expect(heading).toHaveText(entry.name);
   await expect(end).toHaveValue('1');
   await expect(marks).toHaveCount(expected.length);
   await expect(button('Change group, '+group.name)).toBeVisible();
  }
  async function score(index:number,values:string[]){
   for(const value of values)await arrow(index,value);
  }

  await blank(0);
  await score(0,['9','9','7']);

  // The third displayed arrow is the second in the entered sequence.
  async function correctSecondNine(){
   await expect(marks).toHaveText(['7','9','9']);
   await expect(marks.nth(2)).toHaveAccessibleName('Edit mark 9, entered position 2');
   await press(marks.nth(2));
   await expect(marks.nth(2)).toHaveAttribute('aria-pressed','true');
   await arrow(0,'8',1);
   await expect(marks).toHaveText(['7','8','9']);
   await expect(marks.nth(1)).toHaveAccessibleName('Edit mark 8, entered position 2');
   await expect(total).toHaveText('24');
  }
  await correctSecondNine();
  await press(button('Undo'));
  await verifyDelivery(0,['9','9','7']);
  await correctSecondNine();
  await press(button('Out of order for this end'));
  await verifyDelivery(0,['9','8','7'],true);
  await press(button('Out of order declared'));
  await verifyDelivery(0,['9','8','7']);

  const first=received.get(entries[0].id)!;
  const response=await client.get('/api/paper-review?scoreId='+encodeURIComponent(first.id));
  expect(response.status()).toBe(200);
  const {rows}=await response.json() as ScoreHistoryPage;
  expect(rows.map(r=>r.revision)).toEqual([8,7,6,5,4,3,2,1]);
  expect(rows.every(r=>r.keeper===user.name&&r.actor===user.name)).toBe(true);
  const original=['9','9','7'],corrected=['9','8','7'];
  expect(rows.map(r=>r.symbols)).toEqual([corrected,corrected,corrected,original,corrected,original,['9','9'],['9']]);

  await press(button('Next Archer'));
  await blank(1);
  await press(button('Next Archer'));
  await blank(2);
  await choose(4);
  await score(4,['X','8','6']);
  await choose(2);
  await score(2,['9','8','5']);
  await press(button('Next Archer'));
  await blank(3);
  await score(3,['10','9','8']);
  await expect(page.getByLabel('Group progress')).toContainText('4/5 complete · 4 received');
  await press(button('Next end'));

  await expect(dialog).toHaveAccessibleName('Finish end 1');
  await expect(dialog).toContainText(group.name);
  await expect(dialog).not.toContainText('selected');
  await expect(dialog).toContainText('4/5 complete');
  const missing=dialog.getByRole('button').filter({hasText:entries[1].name});
  await expect(missing).toContainText('0 of 3 arrows');
  expect((await missing.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  for(const entry of entries.filter((_,i)=>i!==1))await expect(dialog).not.toContainText(entry.name);
  await expect(dialog.getByRole('button',{name:'Continue to end 2',exact:true})).toBeEnabled();
  expect(await dialog.innerText()).not.toMatch(/@|[a-f0-9]{8}-[a-f0-9]{4}-/i);
  expect(await dialog.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth))).toBeLessThanOrEqual(1);
  // With one archer left, keep the last action near the bottom of the prompt.
  const continueButton=dialog.getByRole('button',{name:'Continue to end 2',exact:true});
  const promptBox=await dialog.boundingBox(),buttonBox=await continueButton.boundingBox();
  expect(promptBox!.y+promptBox!.height-buttonBox!.y-buttonBox!.height).toBeLessThanOrEqual(32);
  await dialog.screenshot({path:info.outputPath('86-unfinished-group.png'),scale:'css',animations:'disabled'});
  await press(missing);
  await blank(1);
  await score(1,['X','5','M']);
  await expect(total).toHaveText('15');
  await expect(page.getByLabel('Group progress')).toContainText('5/5 complete · 5 received');
  expect(received.size).toBe(5);
  await press(button('Next end'));
  await blank(0,2);
 });
});
