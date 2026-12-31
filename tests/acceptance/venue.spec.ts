import {expect,type APIRequestContext,type Locator} from '@playwright/test';
import jsQR from 'jsqr';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';
import {assignmentAt} from '../../src/domain/assignments';
import {audienceSettings} from '../../src/domain/audiences';
import {audienceUrl} from '../../src/client/audience-handout';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Person,Preset,ScoreOperation} from '../../src/domain/types';

// Never save a link or a QR in test artifacts. Capture only the scoreboards.
test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();

async function fixture(client:APIRequestContext,origin:string){
 async function send<T>(path:string,data?:unknown){
  const response=data?await client.post('/api'+path,{headers:{Origin:origin},data}):await client.get('/api'+path);
  expect(response.ok(),path+' returned HTTP '+response.status()).toBeTruthy();
  return response.json() as Promise<T>;
 }
 async function create<T>(collection:string,item:T){
  return (await send<{item:T&{_version:number}}>('/admin/'+collection,{item})).item;
 }
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor 18 m',ends:2,arrowsPerEnd:1,openingEnds:1,closingEnds:1});
 const event=await create<Event>('events',{id:uuid(),name:'Autumn Indoor Classic',date:'2026-11-07',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
  recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const {event:active}=await send<{event:Event&{_version:number}}>('/events/'+event.id+'/audiences',{
  commandId:uuid(),expectedVersion:event._version,reason:'Venue daily practice',participantLive:false,spectatorLive:true,venueLive:true,spectatorIdentity:'numbers',venueIdentity:'numbers',
  settings:{...audienceSettings(event),venueSharing:true,spectatorSharing:true,pageSize:6,dwellSeconds:120}
 });
 if(!active.publicToken||!active.venueToken)throw new Error('Fixture requires separate links');
 const entries:Entry[]=[];
 for(let i=0;i<14;i++){
  const person=await create<Person>('people',{id:uuid(),name:'Hidden Archer '+(i+1),fields:{},bowTypes:['Recurve'],coachIds:[],guardianIds:[]});
  entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:String(801+i),bow:'Recurve',
   division:i<12?'Junior':i===12?'Senior':'',distance:18,groupId:null,laneId:null,status:'accepted',shootingOrder:false}));
 }
 const {user}=await send<Bootstrap>('/bootstrap');
 const permission=await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,entryIds:entries.map(e=>e.id),slot:'A',mode:'digital',
  expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
 async function record(end:number,start:number,marks:string[]){
  const state=await send<Bootstrap>('/bootstrap');
  const operations:ScoreOperation[]=marks.map((symbol,i)=>{
   const entry=entries[start+i];
   const visit=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end});
   if(visit.status!=='resolved')throw new Error('Missing fixture assignment');
   return {id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'venue-fixture',grantId:permission.id,eventId:event.id,entryId:entry.id,keeperId:user.id,slot:'A',end,
    baseRevision:0,predecessorId:null,marks:[{id:uuid(),symbol}],source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),
    laneVisitId:visit.visit.id,policyDeclarationId:permission.policyDeclarationId};
  });
  const {receipts}=await send<{receipts:{status:string}[]}>('/operations',{operations});
  expect(receipts.map(r=>r.status)).toEqual(marks.map(()=>'received'));
 }
 await record(1,0,['9','7','6','5','4','3','3','2','1','1','M','M','5']);
 return {venue:audienceUrl(origin,active.venueToken,'venue'),spectator:audienceUrl(origin,active.publicToken,'spectator'),
  leadChange:()=>record(2,1,['8']),lateScore:()=>record(2,10,['10']),
  revoke:()=>send('/events/'+active.id+'/audience-link',{commandId:uuid(),expectedVersion:active._version,reason:'End spectator access',audience:'spectator',action:'revoke'})};
}

test('venue rotation, witnessed lead change and private spectator QR',async({page,emptyOrigin},info)=>{
 await withMobileOwner(emptyOrigin,async owner=>{
  const data=await fixture(owner,emptyOrigin);
  const desktop=info.project.name==='desktop-chromium';
  // Use the input native to each profile. A mouse on emulated iPad WebKit
  // can report off-screen coordinates even for a visible footer control.
  const press=(target:Locator)=>info.project.use.hasTouch?target.tap({timeout:12_000}):target.click({timeout:12_000});
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const table=page.getByRole('table',{name:'Audience standings'});
  const highlights=page.getByRole('complementary',{name:'Division highlights'});
  const fitsWidth=async()=>expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
  const capture=async(name:string)=>page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css'});
  if(desktop)await page.setViewportSize({width:1050,height:591});
  await page.goto(data.venue);
  await expect(button('Pause rotation')).toBeVisible();
  await press(button('Pause rotation'));
  await expect(button('Resume rotation')).toBeVisible();
  await expect(table.getByRole('row')).toHaveCount(7);
  const divisions=page.getByRole('progressbar',{name:'Division progress'});
  const division=async(number:number)=>{
   await expect(page.getByText('Division '+number+' of 3',{exact:true})).toBeVisible();
   await expect(divisions).toHaveJSProperty('position',number/3);
  };
  await division(1);
  await expect(page.getByRole('status',{name:'Venue rotation'})).toContainText('Entries 1–6 of 12');
  await expect(highlights).toContainText('2 points ahead');
  await expect(page.locator('body')).not.toContainText('Hidden Archer');
  await data.leadChange();
  await expect(highlights).toContainText('2 behind to 6 ahead',{timeout:15000});
  await expect(highlights).toContainText('End 2 received');
  await expect(table.getByRole('row').nth(1)).toContainText('Archer 802');
  await capture('35-venue-lead');
  if(desktop){
   const size=page.viewportSize()!;
   for(const [width,height] of [[1280,720],[1440,900],[1920,1080]]){
    await page.setViewportSize({width,height});
    await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollHeight-innerHeight),{message:width+' × '+height}).toBeLessThanOrEqual(1);
   }
   await page.setViewportSize(size);
   await expect(page.getByRole('status',{name:'Venue rotation'})).toContainText('Entries 1–6 of 12');
  }
  await fitsWidth();
  if(desktop)expect(await page.evaluate(()=>document.documentElement.scrollHeight-innerHeight)).toBeLessThanOrEqual(1);
  await press(button('Next page'));
  await expect(page.getByRole('status',{name:'Venue rotation'})).toContainText('Entries 7–12 of 12');
  await expect(table).toContainText('Archer 812');
  // The second page of a division does not move the bar.
  await division(1);
  await expect(table.getByRole('row').filter({hasText:'Archer 811'}).getByRole('cell').nth(2)).toHaveText('0');
  await capture('36-venue-page');
  await press(button('Next page'));
  await expect(table).toContainText('Archer 813');
  await division(2);
  await press(button('Next page'));
  await expect(table).toContainText('Archer 814');
  await division(3);
  await expect(table).toContainText('No score received');
  await expect(page.getByRole('heading',{name:'Awaiting division'})).toBeVisible();
  await press(button('Next page'));
  await expect(table.getByRole('row').nth(1)).toContainText('Archer 802');
  await press(button('Display controls'));
  const selector=page.getByLabel('Featured entry');
  await selector.selectOption({label:'Archer 802 · Recurve'});
  await page.getByLabel('Comparison entry').selectOption({label:'Archer 801 · Recurve'});
  const link=page.getByLabel('Spectator link');
  await link.fill(data.venue);
  await press(button('Show spectator QR'));
  await expect(page.getByRole('alert')).toContainText('Paste a spectator link');
  await link.fill(data.spectator);
  await press(button('Show spectator QR'));
  await expect(button('Remove spectator QR')).toBeVisible();
  await press(button('Close display controls'));
  await expect(highlights).toContainText('Featured archer');
  await expect(highlights).toContainText('Comparison');
  const qr=page.getByRole('img',{name:'Spectator standings QR'});
  await expect(qr).toBeVisible();
  await press(button('Enlarge spectator QR'));
  const enlarged=page.getByRole('img',{name:'Enlarged spectator QR'});
  await expect(enlarged).toBeVisible();
  const {pixels,width}=await enlarged.evaluate(async(img:HTMLImageElement)=>{
   await img.decode();
   const canvas=document.createElement('canvas'),width=img.clientWidth;
   canvas.width=canvas.height=width;
   const ctx=canvas.getContext('2d')!;
   ctx.imageSmoothingEnabled=false;
   ctx.drawImage(img,0,0,width,width);
   return {pixels:[...ctx.getImageData(0,0,width,width).data],width};
  });
  expect(width).toBeGreaterThan(220);
  expect(jsQR(Uint8ClampedArray.from(pixels),width,width)?.data===data.spectator).toBe(true);
  await press(button('Close spectator QR'));
  if(desktop)expect(await page.evaluate(()=>document.documentElement.scrollHeight-innerHeight)).toBeLessThanOrEqual(1);
  await fitsWidth();
  const viewer=await page.context().newPage();
  try{
   await viewer.goto(data.spectator);
   const standings=viewer.getByRole('table',{name:'Audience standings'});
   const entries=standings.locator('tr[data-row-key]');
   await expect(entries).toHaveCount(14);
   await expect(standings.getByRole('rowheader')).toHaveText(['Junior','Senior','Awaiting division']);
   await expect(standings).not.toContainText(/Hidden Archer|valid|invalid|comparison/i);
   await viewer.screenshot({path:info.outputPath('37-spectator.png'),fullPage:true,scale:'css'});
   expect(await viewer.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
   const viewport=viewer.viewportSize();
   if(viewport&&viewport.width<=450){
    // Leave room below the reader even when the browser toolbar or keyboard
    // shortens the viewport. An arrival moves a lower row up to second place.
    await viewer.setViewportSize({...viewport,height:500});
    const anchor=standings.getByRole('row').filter({hasText:'Archer 801'});
    const before=await anchor.evaluate(row=>{
     row.scrollIntoView({block:'start',behavior:'instant'});window.scrollBy(0,-6);
     return row.getBoundingClientRect().top;
    });
    expect(before).toBeGreaterThan(0);expect(before).toBeLessThan(12);
    // Let intentional scrolling settle before sending the late score.
    let stable=false;
    await expect.poll(async()=>{
     const same=Math.abs(await anchor.evaluate(row=>row.getBoundingClientRect().top)-before)<2;
     const settled=stable&&same;stable=same;return settled;
    }).toBe(true);
    await data.lateScore();
    await expect(entries.nth(1)).toContainText('Archer 811',{timeout:15000});
    expect(Math.abs(await anchor.evaluate(row=>row.getBoundingClientRect().top)-before)).toBeLessThan(2);
    await viewer.setViewportSize(viewport);
   }
   await viewer.getByRole('textbox',{name:'Search entries'}).fill('802');
   await press(viewer.getByRole('button',{name:'Follow Archer 802 · Recurve',exact:true}));
   await viewer.getByRole('textbox',{name:'Search entries'}).clear();
   await viewer.getByRole('combobox',{name:'Show entries'}).selectOption('followed');
   await expect(entries).toHaveCount(1);
   await expect(standings.getByRole('rowheader')).toHaveCount(0);
   await expect(standings).toContainText('Archer 802');
   await data.revoke();
   await expect(standings).toHaveCount(0,{timeout:15000});
   await viewer.close();
   await expect(qr).toHaveCount(0,{timeout:15000});
   await expect(table).toContainText('Archer 802');
  }finally{if(!viewer.isClosed())await viewer.close();}
 });
});
