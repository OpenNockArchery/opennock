import {expect,type Locator,type Page} from '@playwright/test';
import type {Bootstrap,Event,Grant,ScoreOperation} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {createFaultGateway} from '../mobile/fault-gateway';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {prepareFieldDay} from './field-day-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

test('postponing shows whose scoring access ends too early, and keeps it only when asked',async({
 page,context,browser,emptyOrigin:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 const {entries,event:{id:eventId,name:eventName}}=await prepareFieldDay(origin,'tournament');
 const gateway=await createFaultGateway(origin),office=await createFaultGateway(origin),newDate=new Date(Date.now()+14*86_400_000).toISOString().slice(0,10),nextDay=new Date(Date.parse(newDate)+86_400_000).toISOString().slice(0,10),until=nextDay+'T23:59:59.000Z';
 const [day,last]=[newDate,nextDay].map(date=>new Date(date+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric'}));
 const other=await browser.newContext({viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,locale:'en-US'}),official=await other.newPage();
 const errors:string[]=[];for(const view of [page,official])view.on('pageerror',error=>errors.push(error.name+': '+error.message));
 const press=(control:Locator)=>hasTouch?control.tap({timeout:12_000}):control.click({timeout:12_000});
 const button=(view:Page|Locator,name:string)=>view.getByRole('button',{name,exact:true});
 async function capture(view:Page,name:string,panel?:Locator){
  expect(await view.evaluate(()=>document.documentElement.scrollWidth-innerWidth),name).toBeLessThanOrEqual(1);
  await (panel??view).screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
 }
 const boot=()=>withMobileOwner(origin,async client=>(await client.get('/api/bootstrap')).json() as Promise<Bootstrap>);
 const stored=async()=>(await boot()).events.find(row=>row.id===eventId) as Event&{_version:number};
 const saved=async()=>(await boot()).scores.map(row=>[row.entryId,row.end,row.marks.map(mark=>mark.symbol).join(' ')]).sort();
 const send=async(path:string,data:object)=>withMobileOwner(origin,async client=>{const reply=await client.post('/api/'+path,{headers:{Origin:origin},data});expect(reply.status(),path).toBe(200);return reply.json();});
 async function enter(view:Page,address:string){
  await view.bringToFront();view.setDefaultTimeout(15_000);await view.goto(address);
  await view.getByLabel('Email',{exact:true}).fill(owner.email);await view.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(view,'Sign in',false,!!hasTouch);await expect(view.locator('.topbar')).toBeVisible();
 }
 try{
  // The owner scores in the morning, and helps with check-in in a second round.
  const {user,generation}=await boot(),scoring=(await boot()).grants[0];
  const round=await send(`event-management/${eventId}/operations/preparation`,{commandId:crypto.randomUUID(),eventId,expectedGeneration:generation,kind:'round-save',
   input:{id:'afternoon',expectedVersion:0,name:'Afternoon',presetId:(await stored()).presetId,presetVersion:1,recordPolicy:'single',reason:'Second round'}}) as {result:{round:{id:string}}};
  const helper=(await send('admin/grants',{item:{id:crypto.randomUUID(),userId:user.id,keeperId:user.id,keeperName:user.name,eventId,roundId:round.result.round.id,entryIds:[entries[0].id],slot:'A',mode:'digital',actions:['check-in'],revoked:false,expiresAt:new Date(Date.now()+3*86_400_000).toISOString()}})).item as Grant&{_version:number};

  // 1. A phone loses its connection with an unfinished end on it.
  await enter(page,gateway.origin);
  const heading=page.locator('.score-card h2'),keypad=page.getByRole('group',{name:'Arrow value keypad'}),status=page.getByRole('status',{name:'Current end save status'}),open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(heading)).toBeVisible({timeout:18_000});if(await open.isVisible())await press(open);
  await expect(heading).toHaveText(entries[0].name);gateway.setFault('*','offline');await context.setOffline(true);
  for(const symbol of ['10','9'])await press(button(keypad,symbol));await expect(status).toContainText('Saved on this device');

  // 2. The organizer picks a new day and sees who is affected.
  await enter(official,office.origin);
  const menu=official.getByRole('navigation',{name:'Main navigation'}),panel=official.getByRole('region',{name:'Event',exact:true}),form=panel.locator('form');
  if(!await button(menu,'Events').isVisible())await press(button(official,'Toggle navigation'));
  await press(button(menu,'Events'));await press(button(official,'Open event '+eventName));
  await press(button(panel,'Pause, postpone or cancel'));await form.getByLabel('Event status').selectOption({label:'Postponed'});
  // If the list can't be read, that is said plainly and nothing is offered.
  const check=`/api/event-management/${eventId}/operations/hold/access`;office.setFault(check,'offline');
  await form.getByLabel('New date (optional)').fill(newDate);
  await expect(form).toContainText('Couldn’t check scoring access.');await expect(form.getByRole('checkbox')).toHaveCount(0);
  await capture(official,'150-access-check-failed',panel);
  office.setFault(check,null);await press(button(form,'Check again'));
  const access=form.getByRole('group',{name:'Scoring access'}),extend=access.getByRole('checkbox');
  await expect(access.getByRole('listitem')).toHaveCount(2);await expect(access).toContainText('Afternoon');await expect(extend).not.toBeChecked();
  await capture(official,'151-access-ending',panel);
  await expect(access.getByText('Extend all of these tasks to the end of '+last)).toBeVisible();
  const target=await access.locator('.check-label').boundingBox();expect(target!.height).toBeGreaterThanOrEqual(44);
  await press(extend);await expect(extend).toBeChecked();await capture(official,'152-access-extend',panel);

  // 3. Someone shortens one of them first. Neither part is saved, and the choice starts off again.
  await send('admin/grants',{item:{...helper,expiresAt:new Date(Date.now()+2*86_400_000).toISOString()}});
  await press(button(form,'Postpone event'));
  await expect(form.getByRole('alert')).toHaveCount(1);await expect(form.getByRole('alert')).toContainText('Nothing was saved');
  expect(await stored()).not.toHaveProperty('hold');expect((await boot()).grants.find(grant=>grant.id===scoring.id)!.expiresAt).toBe(scoring.expiresAt);
  await capture(official,'153-access-changed',panel);
  await press(button(form,'Review current record'));await expect(extend).toBeVisible();await expect(extend).not.toBeChecked();
  // Leaving the page keeps the draft. Choosing another day asks again.
  await press(extend);await expect(extend).toBeChecked();await form.getByLabel('New date (optional)').fill(new Date(Date.now()+15*86_400_000).toISOString().slice(0,10));
  await expect(extend).toBeVisible();await expect(extend).not.toBeChecked();
  await form.getByLabel('New date (optional)').fill(newDate);await expect(access.getByText('Extend all of these tasks to the end of '+last)).toBeVisible();await press(extend);await expect(extend).toBeChecked();
  await press(button(form,'Postpone event'));
  await expect(panel.locator('.event-hold')).toContainText('Postponed to '+day);await expect(panel.getByText('Scoring access now lasts to the end of '+last+', '+nextDay.slice(0,4)+' for 2 assignments.')).toBeVisible();
  await capture(official,'154-postponed-access-kept',panel);
  const after=await boot();
  expect((await stored()).date).toBe(newDate);expect(after.grants.map(grant=>grant.expiresAt)).toEqual([until,until]);
  expect(after.grants.find(grant=>grant.id===scoring.id)).toMatchObject({entryIds:scoring.entryIds,actions:scoring.actions,slot:scoring.slot,userId:scoring.userId,revoked:false});

  // 4. The phone comes back with its arrows, which count once.
  await page.bringToFront();await press(button(keypad,'8'));await expect(status).toContainText('Saved on this device');expect(await saved()).toEqual([]);
  gateway.setFault('*',null);await context.setOffline(false);
  await expect(page.locator('.event-hold')).toContainText('Postponed to '+day,{timeout:75_000});await expect(status).toContainText('Received by server');
  expect(await saved()).toEqual([[entries[0].id,1,'10 9 8']]);
  const sent=gateway.requests('/api/operations').filter(row=>row.method==='POST'&&row.upstreamStatus===200).flatMap(row=>JSON.parse(row.body).operations as ScoreOperation[]);
  expect(new Set(sent.map(row=>row.grantId))).toEqual(new Set([scoring.id]));
  // Nothing is left to extend on that day.
  await official.bringToFront();await press(button(panel,'Change'));await expect(form).toContainText('No scoring access ends before '+day+' is over.');
  expect(errors).toEqual([]);
 }finally{await other.close();await gateway.close();await office.close();}
});
