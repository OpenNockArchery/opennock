import {expect,request,type APIRequestContext,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,ScoreOperation} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();
// Consecutive pairs tie. Numbered names provide a known secondary ordering.
const nameFor=(number:number)=>'Archer '+String(number-1000).padStart(3,'0');
const totalFor=(number:number)=>45+Math.floor((number-1001)/2);
function arrows(number:number,end:number){
 const total=totalFor(number);
 return [0,1,2].map(i=>String(Math.floor(total/18)+Number((end-1)*3+i<total%18)));
}

test('Live scoring keeps a 200-entry field in place through scores and arrivals',async({page,emptyOrigin:origin},info)=>{
 test.setTimeout(120_000);
 page.setDefaultTimeout(18_000);
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 async function send<T>(client:APIRequestContext,path:string,data?:object){
  // Transport exceptions include request headers. Keep them out of test reports.
  const response=await (data?client.post('/api'+path,{headers:{Origin:origin},data,timeout:15_000}):
   client.get('/api'+path,{timeout:15_000})).catch(()=>{throw Error('Local request failed for '+path);});
  expect(response.status(),path+' returned HTTP '+response.status()).toBe(200);
  return response.json() as Promise<T>;
 }
 await withMobileOwner(origin,async admin=>{
  async function create<T>(collection:string,item:T){
   return (await send<{item:T}>(admin,'/admin/'+collection,{item})).item;
  }
  const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor 60 arrows',ends:20,arrowsPerEnd:3});
  const event=await create<Event>('events',{id:uuid(),name:'Winter field',date:'2026-11-07',timezone:'UTC',status:'active',
   presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,
   venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const eventId=event.id,entries:Entry[]=[];
  for(let group=1;group<=50;group++){
   const {id:groupId}=await create<Group>('groups',{id:uuid(),eventId,name:'Group '+group,laneId:null,entryIds:[]});
   for(let position=1;position<=4;position++){
    const number=1001+entries.length,name=nameFor(number),bow=position%2?'Recurve':'Compound';
    const person=await create<Person>('people',{id:uuid(),name,fields:{},bowTypes:[bow],coachIds:[],guardianIds:[]});
    entries.push(await create<Entry>('entries',{id:uuid(),eventId,archerId:person.id,name,archerNumber:String(number),bow,
     division:position%2?'Open':'Junior',distance:18,unit:'m',face:'40 cm',groupId,laneId:null,status:'accepted',shootingOrder:false}));
   }
  }
  // Separate, assigned keepers stay under the normal 600 operations per minute per account.
  const sessions:APIRequestContext[]=[];
  try{
   const scorers:{client:APIRequestContext;grant:Grant;entries:Entry[]}[]=[];
   for(let i=0;i<3;i++){
    const client=await request.newContext({baseURL:origin});
    sessions.push(client);
    const email=uuid()+'@field.test',name='Keeper '+(i+1);
    const {token}=await send<{token:string}>(admin,'/admin/invites',{email,name,roles:['scorer']});
    await send(client,'/invites/accept',{email,name,token,password:uuid()+'X4!'});
    const {user}=await send<Bootstrap>(client,'/bootstrap');
    const assigned=entries.slice(i*68,i*68+68);
    const grant=await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,
     eventId,roundId:eventId,entryIds:assigned.map(entry=>entry.id),slot:'A',mode:'digital',actions:['score','check-in'],
     expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
    scorers.push({client,grant,entries:assigned});
   }
   const state=await send<Bootstrap>(admin,'/bootstrap');
   function operation(grant:Grant,entry:Entry,end:number,values:string[]):ScoreOperation{
    const assignment=assignmentAt(state,{eventId,roundId:eventId,entryId:entry.id,end});
    if(assignment.status!=='resolved'||assignment.visit.laneId!==null||assignment.visit.groupId!==entry.groupId)
     throw Error('Expected a group without a lane.');
    return {id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'field-test',grantId:grant.id,
     eventId,roundId:eventId,entryId:entry.id,keeperId:grant.keeperId,slot:'A',end,baseRevision:0,predecessorId:null,
     marks:values.map(symbol=>({id:uuid(),symbol})),source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,
     clientAt:new Date().toISOString(),laneVisitId:assignment.visit.id,policyDeclarationId:grant.policyDeclarationId};
   }
   async function record(client:APIRequestContext,operations:ScoreOperation[]){
    const {receipts}=await send<{receipts:{status:string}[]}>(client,'/operations',{operations});
    expect(receipts.map(receipt=>receipt.status)).toEqual(operations.map(()=>'received'));
   }
   for(const scorer of scorers){
    const operations=scorer.entries.flatMap(entry=>Array.from({length:6},(_,index)=>
     operation(scorer.grant,entry,index+1,arrows(Number(entry.archerNumber),index+1))));
    for(let i=0;i<operations.length;i+=24)await record(scorer.client,operations.slice(i,i+24));
   }
   const {scores}=await send<Bootstrap>(admin,'/bootstrap');
   expect(scores).toHaveLength(1200);
   // Match the SQL read budget. The snapshot adds _version to each persisted body.
   const charged=scores.reduce((sum,score)=>sum+2*Buffer.byteLength(JSON.stringify(score,(key,v)=>key==='_version'?undefined:v)),0);
   info.annotations.push({type:'Charged score bytes',description:String(charged)});
   expect(charged).toBeGreaterThan(2*1024*1024);
   const assigned=scorers[2],allowed=new Set(assigned.entries.map(entry=>entry.id));
   const workspace=await send<Bootstrap>(assigned.client,'/bootstrap');
   expect(workspace.scores.map(score=>score.id)).toEqual(scores.filter(score=>allowed.has(score.entryId)).map(score=>score.id));
   // An official can watch this event without receiving the field in the
   // offline scoring workspace. Even the unchanged response requires access.
   const monitor=await request.newContext({baseURL:origin});
   sessions.push(monitor);
   const email=uuid()+'@field.test',name='Field official';
   const {token}=await send<{token:string}>(admin,'/admin/invites',{email,name,roles:['participant']});
   await send(monitor,'/invites/accept',{email,name,token,password:uuid()+'X4!'});
   const identity=await send<Bootstrap>(monitor,'/bootstrap'),authorityId=uuid();
   const access=(revoked:boolean)=>send(admin,'/event-management/authority',{
    id:authorityId,commandId:uuid(),expectedGeneration:state.generation,expectedVersion:revoked?1:0,
    reason:revoked?'Shift finished':'Watch the first shift',
    definition:{eventId,userId:identity.user.id,actions:['monitor'],revoked,expiresAt:null},
   });
   await access(false);
   const restricted=await send<Bootstrap>(monitor,'/bootstrap');
   expect(restricted).toMatchObject({hasEventAccess:true,scores:[],entries:[],grants:[],people:[]});
   const path='/event-management/'+eventId+'/live';
   const live=await send<{rows:unknown[];revision:number}>(monitor,path);
   expect(live.rows).toHaveLength(200);
   expect(await send(monitor,path+'?since='+live.revision)).toMatchObject({unchanged:true});
   await access(true);
   const after=await send<Bootstrap>(monitor,'/bootstrap');
   expect(after).toMatchObject({hasEventAccess:false,scores:[],entries:[],grants:[],people:[]});
   const denied=await monitor.get('/api'+path+'?since='+after.revision).catch(()=>{throw Error('Local access check failed');});
   expect(denied.status()).toBe(403);
   const entryFor=(number:number)=>entries[number-1001];
   const arrival=(number:number)=>send(scorers[Math.floor((number-1001)/68)].client,'/arrivals',{
    eventId,archerId:entryFor(number).archerId,arrived:true,notes:'',expectedVersion:0});
   await arrival(1001);

   await page.goto(origin);
   await page.getByLabel('Email',{exact:true}).fill(owner.email);
   await page.getByLabel('Password',{exact:true}).fill(owner.password);
   await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
   const button=(name:string)=>page.getByRole('button',{name,exact:true});
   await press(button('Open events'));
   await press(button('Open event '+event.name));
   await press(button('Live scoring'));
   const field=page.getByRole('region',{name:'Live scoring',exact:true});
   const list=field.getByRole('region',{name:'Live scores',exact:true});
   const rows=list.locator('tbody tr');
   await expect(rows).toHaveCount(200);
   const search=field.getByRole('searchbox',{name:'Find an archer'});
   const inspect=(number:number)=>button('Inspect '+nameFor(number)+' '+number);
   const row=(number:number)=>rows.filter({has:inspect(number)});
   const toggle=field.locator('.live-toggle');
   const filters=async(open:boolean)=>{
    if(await toggle.isVisible()&&(await toggle.getAttribute('aria-expanded')==='true')!==open)await press(toggle);
   };
   const combo=(name:string)=>field.getByRole('combobox',{name,exact:true});
   const expected=entries.map(entry=>Number(entry.archerNumber));
   const displayed=async()=>rows.evaluateAll(elements=>elements.map(element=>[
    element.querySelector('th button')?.getAttribute('aria-label'),element.querySelector('[data-label="Total"]')?.textContent,
    element.querySelector('[data-label="Ends"]')?.textContent,element.querySelector('[data-label="Group"]')?.textContent,
   ]));
   expect(await displayed()).toEqual(expected.map(n=>['Inspect '+nameFor(n)+' '+n,String(totalFor(n)),'6/20','Group '+Math.ceil((n-1000)/4)]));
   await expect(button('Awaiting arrival · 199')).toBeVisible();
   await search.fill('1180');
   await expect(rows).toHaveCount(1);
   await expect(rows.first()).toContainText(nameFor(1180));
   await search.fill('Archer 18');
   await expect(rows).toHaveCount(10);
   await search.clear();
   await filters(true);
   await expect(field.getByRole('combobox',{name:/session|lane/i})).toHaveCount(0);
   await combo('Group').selectOption({label:'Group 45'});
   await expect(rows).toHaveCount(4);
   await expect(rows.first()).toContainText(nameFor(1177));
   await expect(rows.last()).toContainText(nameFor(1180));
   await combo('Group').selectOption('');
   await combo('Status').selectOption({label:'Received'});
   if(await toggle.isVisible())await combo('Sort by').selectOption('total');
   else await press(field.getByRole('button',{name:'Total',exact:true}));
   await filters(false);
   await expect(rows).toHaveCount(200);
   const descending=expected.slice().sort((a,b)=>totalFor(b)-totalFor(a)||a-b);
   expect((await displayed()).map(values=>values[0])).toEqual(descending.map(n=>'Inspect '+nameFor(n)+' '+n));

   async function target(control:Locator){
    const size=await control.boundingBox();
    expect(size?.width,'Minimum button width').toBeGreaterThanOrEqual(44);
    expect(size?.height,'Minimum button height').toBeGreaterThanOrEqual(44);
   }
   await target(button('Refresh scores'));
   await target(inspect(1180));
   await page.screenshot({path:info.outputPath('live-overview.png'),fullPage:true,animations:'disabled',scale:'css'});
   await press(inspect(1180));
   const detail=field.getByRole('region',{name:nameFor(1180)+' records'});
   await detail.getByRole('combobox',{name:'End',exact:true}).selectOption('3');
   await detail.getByLabel('Arrow order').selectOption({label:'Entered order'});
   async function checkSelection(){
    await expect(inspect(1180)).toHaveAttribute('aria-expanded','true');
    await expect(detail.getByRole('heading',{name:'Archer 180 · End 3'})).toBeVisible();
    await expect(detail.getByRole('heading',{name:'Record A · Keeper 3'})).toBeVisible();
    await expect(detail.getByText(/^Digital · Received/)).toBeVisible();
    await expect(detail.locator('.live-arrows').getByText('8 / 8 / 7',{exact:true})).toBeVisible();
    await expect(detail.locator('.live-arrows strong')).toHaveText('23');
    await expect(detail.getByLabel('Arrow order')).toHaveValue('entered');
   }
   await checkSelection();
   await expect(row(1180)).toContainText('Awaiting arrival');
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
   await detail.screenshot({path:info.outputPath('live-detail.png'),animations:'disabled',scale:'css'});

   // Anchor an unrelated row deep in the list. The first visible row must stay in
   // place even if a row above it is reordered, resized by check-in, or removed.
   await list.scrollIntoViewIfNeeded();
   const marker=row(1150);
   const position=()=>marker.evaluate(el=>el.getBoundingClientRect().top-el.closest('[aria-label="Live scores"]')!.getBoundingClientRect().top);
   await list.evaluate((el,delta)=>{el.scrollTop+=delta;},await position()-45);
   const before=await position();
   expect(Math.abs(before-45)).toBeLessThan(2);
   expect(await list.evaluate(el=>el.scrollTop)).toBeGreaterThan(1000);
   const checkPlace=async()=>{
    await checkSelection();
    expect(Math.abs(await position()-before)).toBeLessThan(2);
   };
   const remote=scorers[2];
   await record(remote.client,[operation(remote.grant,entryFor(1180),7,['10','9','8'])]);
   await arrival(1180);
   await expect(row(1180).locator('[data-label="Total"]')).toHaveText('161',{timeout:18_000});
   await expect(rows.first()).toContainText(nameFor(1180));
   await expect(button('Awaiting arrival · 198')).toBeVisible({timeout:18_000});
   await expect(row(1180)).not.toContainText('Awaiting arrival');
   await checkPlace();

   // An unfinished end moves the other entry out of the active Received filter.
   await record(remote.client,[operation(remote.grant,entryFor(1200),7,['8'])]);
   await expect(rows).toHaveCount(199,{timeout:18_000});
   await expect(row(1200)).toHaveCount(0);
   await checkPlace();
   await list.screenshot({path:info.outputPath('live-field.png'),animations:'disabled',scale:'css'});
   await filters(true);
   await expect(combo('Status')).toHaveValue('received');
   await combo('Status').selectOption({label:'In progress'});
   await expect(rows).toHaveCount(1);
   await expect(rows.first()).toContainText(nameFor(1200));
   await press(button('Clear filters'));
   await expect(rows).toHaveCount(200);
   await expect(rows.first()).toContainText(nameFor(1180));
  }finally{
   await Promise.all(sessions.map(client=>client.dispose()));
  }
 });
});
