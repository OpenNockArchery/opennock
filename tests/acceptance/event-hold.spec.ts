import {expect,type Locator,type Page} from '@playwright/test';
import {audienceSettings} from '../../src/domain/audiences';
import type {Bootstrap,Event,ScoreOperation} from '../../src/domain/types';
import {audienceUrl} from '../../src/client/audience-handout';
import type {Bundle} from '../../src/server/portability';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {createFaultGateway} from '../mobile/fault-gateway';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {prepareFieldDay} from './field-day-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

test('an event is paused, postponed, cancelled and restored without losing an offline score or a shared link',async({
 page,context,browser,emptyOrigin:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 const {entries,event:{id:eventId,name:eventName}}=await prepareFieldDay(origin,'tournament');
 const gateway=await createFaultGateway(origin),note='Lightning nearby. Wait in the clubhouse until we call you back.';
 const newDate=new Date(Date.now()+14*86_400_000).toISOString().slice(0,10),day=new Date(newDate+'T12:00:00').toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'});
 const other=await browser.newContext({viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,locale:'en-US'}),official=await other.newPage();
 const visitors=await browser.newContext({viewport,isMobile,hasTouch,userAgent,deviceScaleFactor,locale:'en-US'}),viewer=await visitors.newPage(),venue=await visitors.newPage();
 const errors:string[]=[];for(const view of [page,official,viewer,venue])view.on('pageerror',error=>errors.push(error.name+': '+error.message));

 const press=(control:Locator)=>hasTouch?control.tap({timeout:12_000}):control.click({timeout:12_000});
 const button=(view:Page|Locator,name:string)=>view.getByRole('button',{name,exact:true});
 const notice=(view:Page|Locator)=>view.locator('.event-hold');
 async function capture(view:Page,name:string,panel?:Locator){
  expect(await view.evaluate(()=>document.documentElement.scrollWidth-innerWidth),name).toBeLessThanOrEqual(1);
  await (panel??view).screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
 }
 const boot=()=>withMobileOwner(origin,async client=>(await client.get('/api/bootstrap')).json() as Promise<Bootstrap>);
 const stored=async()=>(await boot()).events.find(row=>row.id===eventId) as Event&{_version:number};
 const saved=async()=>(await boot()).scores.map(row=>[row.entryId,row.end,row.marks.map(mark=>mark.symbol).join(' ')]).sort();
 async function enter(view:Page,address:string){
  await view.bringToFront();view.setDefaultTimeout(15_000);await view.goto(address);
  await view.getByLabel('Email',{exact:true}).fill(owner.email);await view.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(view,'Sign in',false,!!hasTouch);await expect(view.locator('.topbar')).toBeVisible();
 }
 const heading=page.locator('.score-card h2'),status=page.getByRole('status',{name:'Current end save status'}),keypad=page.getByRole('group',{name:'Arrow value keypad'});
 async function shoot(index:number,symbols:string[]){
  await expect(heading).toHaveText(entries[index].name);
  for(const symbol of symbols)await press(button(keypad,symbol));
 }

 try{
  // Everything below is reached through the same links the organizer shared at the start.
  const shared=await withMobileOwner(origin,async client=>{
   const before=await stored(),response=await client.post(`/api/events/${eventId}/audiences`,{headers:{Origin:origin},data:{commandId:crypto.randomUUID(),expectedVersion:before._version,reason:'Venue screen',
    participantLive:false,spectatorLive:true,venueLive:true,spectatorIdentity:'numbers',venueIdentity:'numbers',settings:{...audienceSettings(before),spectatorSharing:true,venueSharing:true}}});
   expect(response.status()).toBe(200);return (await response.json() as {event:Event}).event;
  });
  const links={spectator:audienceUrl(origin,shared.publicToken!,'spectator'),venue:audienceUrl(origin,shared.venueToken!,'venue')};
  await viewer.goto(links.spectator);await venue.goto(links.venue);
  for(const view of [viewer,venue]){await expect(view.getByRole('table',{name:'Audience standings'})).toBeVisible();await expect(notice(view)).toHaveCount(0);}
  await venue.bringToFront();
  await press(button(venue,'Display controls'));await venue.getByLabel('Spectator link').fill(links.spectator);await press(button(venue,'Show spectator QR'));
  await expect(button(venue,'Remove spectator QR')).toBeVisible();await press(button(venue,'Close display controls'));
  const code=venue.getByRole('img',{name:'Spectator standings QR'}),picture=await code.getAttribute('src');

  // 1. One end is on the server. Then the phone loses its connection part way through the next archer.
  await enter(page,gateway.origin);
  const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
  await expect(open.or(heading)).toBeVisible({timeout:18_000});if(await open.isVisible())await press(open);
  await shoot(0,['10','9','8']);await expect(status).toContainText('Received by server');
  gateway.setFault('*','offline');await context.setOffline(true);
  await press(button(page,'Next Archer'));await shoot(1,['9','9']);await expect(status).toContainText('Saved on this device');

  // 2. An organizer pauses the event on another device, with a note.
  await enter(official,origin);
  const menu=official.getByRole('navigation',{name:'Main navigation'});
  if(!await button(menu,'Events').isVisible())await press(button(official,'Toggle navigation'));
  await press(button(menu,'Events'));await press(button(official,'Open event '+eventName));
  const panel=official.getByRole('region',{name:'Event',exact:true}),form=panel.locator('form');
  await expect(button(panel,'Pause, postpone or cancel')).toBeVisible();await expect(notice(panel)).toHaveCount(0);
  await capture(official,'130-event-running',panel);
  await press(button(panel,'Pause, postpone or cancel'));
  await form.getByLabel('Public note (optional)').fill(note);
  await expect(form).toContainText('Archers, scorers and anyone with a results link can read this.');
  await capture(official,'131-pause-form',panel);
  await press(button(form,'Pause event'));
  await expect(notice(panel)).toContainText('Paused');await expect(notice(panel)).toContainText(note);
  await expect(official.getByRole('region',{name:'Event overview'})).toContainText('Paused ·');
  await capture(official,'132-event-paused');
  await viewer.bringToFront();await expect(notice(viewer)).toContainText(note,{timeout:20_000});await expect(viewer.locator('.audience-state')).toHaveText('Paused');await capture(viewer,'133-spectator-paused');
  await venue.bringToFront();await expect(notice(venue)).toContainText(note,{timeout:20_000});await expect(venue.locator('.venue-brand span')).toHaveText('Paused');
  // The code beside the standings is the same one people already scanned.
  await expect(code).toBeVisible({timeout:20_000});expect(await code.getAttribute('src')).toBe(picture);
  await capture(venue,'134-venue-paused');

  // Every other screen the organizer opens for this event carries the same notice, once.
  await official.bringToFront();
  const go=async(name:string)=>{if(!await button(menu,name).isVisible())await press(button(official,'Toggle navigation'));await press(button(menu,name));};
  const tools=official.getByRole('navigation',{name:'Advanced administration sections'}),pick=(name:string,value:string)=>official.getByRole('combobox',{name,exact:true}).selectOption(value);
  const advanced=async(name:string)=>{await go('Clubs');await press(button(official.getByRole('navigation',{name:'Administration sections',exact:true}),'Advanced settings'));await press(button(tools,name));};
  const screens:[string,()=>Promise<unknown>][]=[
   ['check-in',()=>go('Check-in')],['results',()=>go('Results')],['paper',()=>go('Paper & photos')],
   ['advanced-events',async()=>{await advanced('Events');await pick('Choose an event',eventId);}],
   ['advanced-entries',async()=>{await advanced('Entries');await pick('Choose entries',entries[0].id);}],
   ['advanced-groups',()=>advanced('Groups')],['advanced-access',()=>advanced('Scoring access')],['advanced-lanes',()=>advanced('Groups & lanes')],['advanced-rounds',()=>advanced('Rounds')],
   ['advanced-divisions',async()=>{await advanced('Fields & divisions');await press(button(official,'Event classification'));}],
   ['round-review',async()=>{
    await go('Score');const resume=official.getByRole('button',{name:/^(Open|Resume) scoring$/}),card=button(official,'View full scorecard');
    await expect(resume.or(card)).toBeVisible();if(await resume.isVisible())await press(resume);await press(card);
    await press(button(official,'Open round review'));await expect(official.getByRole('region',{name:'Individual round review'})).toBeVisible();
   }]
  ];
  for(const [name,arrive] of screens){
   await arrive();await expect(notice(official),name).toHaveCount(1);await expect(notice(official),name).toContainText('Paused');await expect(notice(official),name).toContainText(note);
   await notice(official).evaluate(el=>el.scrollIntoView({block:'center'}));await capture(official,'paused-'+name);
  }
  // A new date is refused where the event is edited directly. Entries are accepted, so only Postpone may move it.
  await advanced('Events');await pick('Choose an event',eventId);
  await official.getByLabel('Date',{exact:true}).fill(newDate);await press(button(official,'Save event'));
  const refused=official.getByRole('alert').filter({hasText:'To move the event, postpone it and choose the new date.'});
  await expect(refused).toBeVisible();expect((await stored()).date).not.toBe(newDate);
  await refused.scrollIntoViewIfNeeded();await capture(official,'paused-date-refused');
  await go('Events');await press(button(official,'Open event '+eventName));await expect(notice(panel)).toContainText('Paused');

  // 3. The phone does not know yet. The archer's last arrow is still saved, and the notice arrives with the connection.
  await page.bringToFront();await expect(notice(page)).toHaveCount(0);
  await press(button(keypad,'7'));await expect(status).toContainText('Saved on this device');
  expect(await saved()).toEqual([[entries[0].id,1,'10 9 8']]);
  const before=(await keypad.boundingBox())!,room=await page.evaluate(()=>document.documentElement.scrollHeight>innerHeight);
  gateway.setFault('*',null);await context.setOffline(false);
  await expect(notice(page)).toContainText('Paused',{timeout:75_000});await expect(notice(page)).toContainText(note);
  await expect(page.getByText('You can still finish and save scores.',{exact:true})).toHaveCount(1);
  await expect(notice(page)).toBeInViewport();
  if(room)expect(Math.abs((await keypad.boundingBox())!.y-before.y),'The keypad stays under the finger').toBeLessThanOrEqual(1);
  await expect(status).toContainText('Received by server');
  const first=[[entries[0].id,1,'10 9 8'],[entries[1].id,1,'9 9 7']].sort();
  expect(await saved()).toEqual(first);
  await capture(page,'135-scoring-paused');
  // Finishing the group's end works as usual during the pause.
  await press(button(page,'Next Archer'));await shoot(2,['6','6','5']);await expect(status).toContainText('Received by server');
  const second=[...first,[entries[2].id,1,'6 6 5']].sort();expect(await saved()).toEqual(second);
  const sent=gateway.requests('/api/operations').filter(row=>row.method==='POST'&&row.upstreamStatus===200).flatMap(row=>JSON.parse(row.body).operations as ScoreOperation[]);
  expect(new Set(sent.map(row=>row.id)).size).toBe(9);
  const scores=viewer.getByRole('table',{name:'Audience standings'}).locator('td[data-label="Score"]');
  await viewer.bringToFront();
  await expect.poll(async()=>(await scores.evaluateAll(cells=>cells.map(cell=>cell.firstChild?.textContent))).sort(),{timeout:20_000}).toEqual(['17','25','27','—']);

  // 4. Resume clears it for everyone.
  await official.bringToFront();await press(button(panel,'Resume event'));
  await expect(button(panel,'Pause, postpone or cancel')).toBeVisible();await expect(notice(panel)).toHaveCount(0);
  for(const view of [page,viewer,venue]){await view.bringToFront();await expect(notice(view)).toHaveCount(0,{timeout:20_000});}
  await official.bringToFront();
  for(const [name,arrive] of screens){await arrive();await expect(notice(official),name).toHaveCount(0);}
  await go('Events');await press(button(official,'Open event '+eventName));

  // 5. Postpone to a new day. The link, assignment and captured scores stay as they were.
  const grants=(await boot()).grants,captured=(await boot()).scores;
  await official.bringToFront();await press(button(panel,'Pause, postpone or cancel'));
  await form.getByLabel('Event status').selectOption({label:'Postponed'});await form.getByLabel('New date (optional)').fill(newDate);
  await capture(official,'136-postpone-form',panel);
  await press(button(form,'Postpone event'));
  await expect(notice(panel)).toContainText('Postponed to '+day);await expect(panel).toContainText(day+' · ');
  await expect(official.getByLabel('Event date')).toHaveValue(newDate);await expect(official.getByLabel('Event date')).toBeDisabled();
  await capture(official,'137-event-postponed',panel);
  const moved=await stored();
  expect(moved).toMatchObject({date:newDate,publicToken:shared.publicToken,venueToken:shared.venueToken,hold:{state:'postponed',newDate}});
  expect((await boot()).grants).toEqual(grants);expect((await boot()).scores).toEqual(captured);
  await viewer.bringToFront();await viewer.goto(links.spectator);await expect(notice(viewer)).toContainText('Postponed to '+day);
  await expect(viewer.locator('.audience-subtitle')).toContainText(day);await expect(scores).toHaveCount(4);
  await capture(viewer,'138-spectator-postponed');

  // 6. Cancelling asks once. Stepping back changes nothing.
  await official.bringToFront();await press(button(panel,'Change'));
  await form.getByLabel('Event status').selectOption({label:'Cancelled'});await form.getByLabel('Public note (optional)').fill('The range is flooded.');
  await form.getByLabel('Reason',{exact:true}).fill('Flooding reported by the landowner');
  await press(button(form,'Continue'));
  await expect(form).toContainText('Cancel this event?');await expect(form).toContainText('Existing entries, scores and results are kept.');
  await capture(official,'139-cancel-confirm',panel);
  await press(button(form,'Keep event'));await expect(form.locator('textarea').last()).toHaveValue('Flooding reported by the landowner');
  expect((await stored()).hold!.state).toBe('postponed');
  await press(button(form,'Continue'));await press(button(form,'Cancel event'));
  await expect(notice(panel)).toContainText('Cancelled');await expect(notice(panel)).toContainText('The range is flooded.');
  await expect(panel).toContainText('New entries are closed.');await expect(panel).not.toContainText('Flooding reported');
  await press(button(official.getByRole('navigation',{name:'Event management sections'}),'Registrations'));
  const registrations=official.getByRole('region',{name:'Event registrations'});
  await expect(registrations).toContainText('New entries are closed because this event is cancelled.');
  await expect(button(registrations,'Register new archer')).toHaveCount(0);await expect(registrations.getByLabel('Existing archer')).toHaveCount(0);
  await capture(official,'140-event-cancelled');
  await press(button(official,'All events'));
  await expect(official.getByRole('region',{name:'Available events'})).toContainText(day+' · Cancelled');
  await capture(official,'141-events-list');
  await press(button(official,'Open event '+eventName));
  // Arrows already shot still reach the server.
  await page.bringToFront();await expect(notice(page)).toContainText('Cancelled',{timeout:20_000});
  await press(button(page,'Next Archer'));await shoot(3,['5','4','3']);await expect(status).toContainText('Received by server');
  const all=[...second,[entries[3].id,1,'5 4 3']].sort();expect(await saved()).toEqual(all);
  await viewer.bringToFront();await expect(notice(viewer)).toContainText('The range is flooded.',{timeout:20_000});await expect(viewer.locator('body')).not.toContainText('Flooding reported');

  // 7. Restoring brings the same event back.
  await official.bringToFront();await press(button(panel,'Restore event'));
  await form.getByLabel('Reason',{exact:true}).fill('The water went down');await capture(official,'142-restore-form',panel);
  await press(button(form,'Restore event'));
  await expect(button(panel,'Pause, postpone or cancel')).toBeVisible();await expect(notice(panel)).toHaveCount(0);
  for(const view of [page,viewer,venue]){await view.bringToFront();await expect(notice(view)).toHaveCount(0,{timeout:20_000});}
  const {hold,...back}=await stored();
  expect(hold).toBeUndefined();expect(back).toMatchObject({date:newDate,publicToken:shared.publicToken,venueToken:shared.venueToken});
  expect(await saved()).toEqual(all);
  const audit=await withMobileOwner(origin,async client=>(await (await client.get('/api/export')).json() as Bundle).audit.filter(row=>row.kind==='event-hold-changed'));
  expect(audit.map(row=>[JSON.parse(row.after_json!).hold?.state??null,row.reason])).toEqual([['paused',null],[null,null],['postponed',null],['cancelled','Flooding reported by the landowner'],[null,'The water went down']]);
  expect(errors).toEqual([]);
 }finally{await other.close();await visitors.close();await gateway.close();}
});

test('a venue screen still fits every row and its controls beside a long note',async({page,emptyOrigin:origin},info)=>{
 test.skip(info.project.name!=='desktop-chromium','A venue screen is wide.');
 const {event:{id:eventId}}=await prepareFieldDay(origin,'practice');
 await withMobileOwner(origin,async client=>{
  const post=async(path:string,data:object)=>{const response=await client.post('/api/'+path,{headers:{Origin:origin},data});expect(response.status(),path).toBe(200);return response.json();};
  const data=await (await client.get('/api/bootstrap')).json() as Bootstrap,before=data.events[0] as Event&{_version:number};
  const {event}=await post(`events/${eventId}/audiences`,{commandId:crypto.randomUUID(),expectedVersion:before._version,reason:'Venue screen',participantLive:false,spectatorLive:false,venueLive:true,spectatorIdentity:'numbers',venueIdentity:'numbers',
   settings:{...audienceSettings(before),venueSharing:true,pageSize:10}}) as {event:Event&{_version:number}};
  const extra=()=>page.evaluate(()=>document.documentElement.scrollHeight-innerHeight),rows=page.getByRole('table',{name:'Audience standings'}).locator('tbody tr');
  await page.setViewportSize({width:1920,height:1080});await page.goto(audienceUrl(origin,event.venueToken!,'venue'));
  await expect(rows.first()).toBeVisible();expect(await extra()).toBeLessThanOrEqual(1);
  await post(`event-management/${eventId}/operations/hold`,{commandId:crypto.randomUUID(),eventId,expectedGeneration:data.generation,kind:'event-hold',input:{action:'pause',expectedVersion:event._version,note:'Please wait in the clubhouse. '.repeat(9).trim()}});
  await expect(page.locator('.event-hold')).toBeVisible({timeout:20_000});
  for(const [width,height] of [[1920,1080],[1280,720],[1050,591]]){
   await page.setViewportSize({width,height});await expect(rows.first()).toBeVisible();
   await expect.poll(extra,{message:`${width} × ${height}`}).toBeLessThanOrEqual(1);
   await page.screenshot({path:info.outputPath(`143-venue-note-${width}.png`),scale:'css',animations:'disabled'});
  }
 });
});
