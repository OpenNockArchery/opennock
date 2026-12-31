import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,Entry,Event,Grant,Group,Person,Preset,ScoreOperation} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
const uuid=()=>crypto.randomUUID();
test('an organizer follows two groups without lanes, keeps their place and reviews a correction',async({page,emptyOrigin:origin},info)=>{
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const snap=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await withMobileOwner(origin,async client=>{
  async function send<T>(path:string,data?:unknown){
   const response=data?await client.post('/api'+path,{headers:{Origin:origin},data}):await client.get('/api'+path);
   expect(response.ok(),path+' returned HTTP '+response.status()).toBeTruthy();
   return response.json() as Promise<T>;
  }
  async function create<T>(collection:string,item:T){
   return (await send<{item:T}>('/admin/'+collection,{item})).item;
  }
  const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor 18 m',ends:3,arrowsPerEnd:3,openingEnds:1,closingEnds:1});
  const event=await create<Event>('events',{id:uuid(),name:'Saturday practice',date:'2026-11-07',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,
   recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const groups:Group[]=[];
  for(const number of [2,10])groups.push(await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group '+number,laneId:null,entryIds:[]}));
  const entries:Entry[]=[];
  const names=['Ali Park','Blair Hall','Chris Cole','Dee Lewis','Eli Grant','Finn Reid','Gale Ray','Hari Webb','Indy Stone','Jordan Gray','Kai Lane','Lee Bell','Mara Ross','Noah Tran','Ola Davis','Pia Hill','Robin West','Sam Wu','Toni Lake','Zoe North'];
  for(const [i,name] of names.entries()){
   const bow=i%2?'Compound':'Recurve';
   const person=await create<Person>('people',{id:uuid(),name,fields:{},bowTypes:[bow],coachIds:[],guardianIds:[]});
   entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(101+i),bow,
    division:i%3?'Open':'Junior',distance:18,unit:'m',face:'40 cm',groupId:groups[i%2].id,laneId:null,status:'accepted',shootingOrder:false}));
   if(i!==19)await send('/arrivals',{eventId:event.id,archerId:person.id,arrived:true,notes:'',expectedVersion:0});
  }
  const {user}=await send<Bootstrap>('/bootstrap');
  const grant=await create<Grant>('grants',{id:uuid(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,entryIds:entries.map(e=>e.id),slot:'A',mode:'digital',
   expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
  async function record(end:number,arrows:[number,string[]][]){
   const state=await send<Bootstrap>('/bootstrap');
   const operations:ScoreOperation[]=arrows.map(([index,values])=>{
    const entry=entries[index];
    const visit=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end});
    if(visit.status!=='resolved'||visit.visit.laneId!==null||visit.visit.groupId!==entry.groupId)throw Error('Expected just a group');
    return {id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'live-test',grantId:grant.id,eventId:event.id,entryId:entry.id,keeperId:user.id,slot:'A',end,
     baseRevision:0,predecessorId:null,marks:values.map(symbol=>({id:uuid(),symbol})),source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:new Date().toISOString(),
     laneVisitId:visit.visit.id,policyDeclarationId:grant.policyDeclarationId};
   });
   const {receipts}=await send<{receipts:{status:string}[]}>('/operations',{operations});
   expect(receipts.map(r=>r.status)).toEqual(arrows.map(()=>'received'));
  }
  await record(1,[[0,['9','7','8']],[1,['10','9','8']],[2,['M','M','M']],[4,['10','9']],[6,['8','8','9']],[8,['5','9','6']]]);
  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
  await press(button('Open events'));
  await press(button('Open event '+event.name));await press(button('Live scoring'));
  const field=page.getByRole('region',{name:'Live scoring',exact:true});
  const list=field.getByRole('region',{name:'Live scores',exact:true});
  const rows=list.locator('tbody tr');
  const first=rows.filter({hasText:names[0]});
  await expect(rows).toHaveCount(20);
  await expect(rows.first()).toContainText('Group 2');
  await expect(rows.last()).toContainText('Group 10');
  await expect(rows.filter({hasText:names[2]}).locator('[data-label="Total"]')).toHaveText('0');
  await expect(rows.last().locator('[data-label="Total"]')).toHaveText('—');
  await expect(first).toContainText('24');
  await expect(field.getByRole('combobox',{name:/session|lane/i})).toHaveCount(0);
  await expect(field.getByText(/unassigned|lane conflict/i)).toHaveCount(0);
  const height=await field.locator('.live-pick').evaluate(el=>el.clientHeight);
  expect(height).toBeLessThan(142);
  await snap('live-field');
  const count=field.locator('.live-title p'),scope=field.getByText('Alerts count the whole event.',{exact:true});
  await expect(count).toHaveText(/^20 entries · Updated /);await expect(scope).toHaveCount(0);
  await press(button('Awaiting arrival · 1'));
  await expect(rows).toHaveCount(1);await expect(rows.first()).toContainText('Zoe North');
  await expect(count).toHaveText(/^1 of 20 entries · Updated /);await expect(scope).toBeVisible();
  await press(button('Clear filters'));
  const toggle=field.locator('.live-toggle');
  await expect(toggle).toHaveText('Filters');await expect(scope).toHaveCount(0);
  if(await toggle.isVisible())await press(toggle);
  await field.getByRole('combobox',{name:'Group',exact:true}).selectOption({label:'Group 2'});
  await expect(rows).toHaveCount(10);
  await expect(toggle).toHaveText('Filters · Group 2');await expect(count).toHaveText(/^10 of 20 entries · Updated /);
  const picks=['Division','Status'].map(name=>field.getByRole('combobox',{name,exact:true}));
  await picks[0].selectOption({index:1});await picks[1].selectOption('partial');
  await expect(toggle).toHaveText(/^Filters · Group 2, .+ \+1$/);
  if(await toggle.isVisible())await press(toggle);
  await snap('live-several-filters');
  if(await toggle.isVisible())await press(toggle);
  for(const pick of picks)await pick.selectOption('');
  await expect(rows).toHaveCount(10);
  if(await toggle.isVisible())await press(toggle);
  await press(button('Inspect Ali Park 101'));
  const detail=field.getByRole('region',{name:'Ali Park records'});
  await expect(detail.locator('.live-arrows').getByText('7 / 8 / 9',{exact:true})).toBeVisible();
  await detail.getByLabel('Arrow order').selectOption({label:'Entered order'});
  await expect(detail.locator('.live-arrows').getByText('9 / 7 / 8',{exact:true})).toBeVisible();
  await expect(detail.getByRole('option',{name:'Card order'})).toHaveCount(0);
  await snap('live-inspect');
  const offset=await list.evaluate(el=>{el.scrollTop=134;return el.scrollTop;});
  expect(offset).toBeGreaterThan(0);
  await record(2,[[0,['10','9','8']]]);
  await expect(first.locator('[data-label="Total"]')).toHaveText('51',{timeout:18000});
  expect(Math.abs(await list.evaluate(el=>el.scrollTop)-offset)).toBeLessThan(2);
  await expect(rows).toHaveCount(10);
  await expect(detail.getByRole('heading',{name:'Ali Park · End 1'})).toBeVisible();
  await expect(detail.locator('.live-arrows').getByText('9 / 7 / 8',{exact:true})).toBeVisible();
  await press(button('Correct score'));
  const form=detail.getByRole('form',{name:'Score correction editor'});
  await form.getByRole('combobox',{name:'Corrected arrow 1',exact:true}).selectOption('10');
  await form.getByRole('textbox',{name:'Reason',exact:true}).fill('First arrow checked at the target.');
  await press(form.getByRole('button',{name:'Apply correction'}));
  await expect(first.locator('[data-label="Total"]')).toHaveText('52',{timeout:18000});
  await press(button('View history'));
  await expect(detail.getByText('First arrow checked at the target.')).toBeVisible();
  await expect(detail.getByText(/Revision 1 · 9 \/ 7 \/ 8/)).toBeVisible();
  await snap('live-history');
  await press(button('Clear filters'));
  if(await toggle.isVisible()){
   await press(toggle);
   await field.getByLabel('Sort by').selectOption('total');
  }else await press(field.getByRole('button',{name:'Total',exact:true}));
  await expect(rows.first()).toContainText('Ali Park');
  await expect(rows.nth(1)).toContainText('Blair Hall');
  const groupFilter=field.getByRole('combobox',{name:'Group',exact:true});
  await groupFilter.selectOption({label:'Group 2'});
  await expect(rows).toHaveCount(10);
  await expect(detail.getByText('First arrow checked at the target.')).toBeVisible();
  const earlier=assignmentAt(await send<Bootstrap>('/bootstrap'),{eventId:event.id,entryId:entries[0].id,end:2});
  if(earlier.status!=='resolved')throw Error('Missing original group');
  await send('/movements',{id:uuid(),eventId:event.id,roundId:event.id,entryId:entries[0].id,kind:'entry-assignment',firstEnd:3,
   groupId:groups[1].id,laneId:null,reason:'Join the next group',entries:[{entryId:entries[0].id,expectedVisitId:earlier.visit.id,
    bow:'Recurve',division:'Junior',distance:18,unit:'m',face:'40 cm'}]});
  await press(button('Refresh scores'));
  await expect(rows).toHaveCount(9);
  await expect(first).toHaveCount(0);
  await expect(groupFilter.locator('option:checked')).toHaveText('Group 2');
  await expect(field.getByText('Ali Park is outside your filters.',{exact:true})).toBeVisible();
  await expect(detail.getByRole('heading',{name:'Ali Park · End 1'})).toBeVisible();
  await expect(detail.getByText('First arrow checked at the target.')).toBeVisible();
  await expect(detail.getByLabel('Arrow order')).toHaveValue('entered');
  await press(button('Clear filters'));
  await expect(rows.first()).toContainText('Ali Park');
  await expect(first.locator('[data-label="Group"]')).toHaveText('Group 10');
  await expect(first).not.toContainText('Check assignment');
  await expect(detail.locator('.live-record-heading')).toContainText('Group 2');
  await expect(detail.locator('.live-visits')).toContainText('Ends 1–2 · Group 2');
  await expect(detail.locator('.live-visits')).toContainText('End 3 · Group 10');
  await snap('live-change-group');
  await expect(first.locator('[data-label="Total"]')).toHaveText('52');
  await press(button('Manage assignments'));
  await expect(page.getByRole('region',{name:'Event preparation'})).toBeVisible();
 });
});
