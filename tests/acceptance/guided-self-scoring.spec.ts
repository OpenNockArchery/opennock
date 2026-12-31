import {expect,type Locator,type Page} from '@playwright/test';
import type {Bootstrap,Person} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';

test.use({trace:'off',screenshot:'off',video:'off',timezoneId:'America/Los_Angeles'});

test('an organizer scores their own card and a teammate’s in one guided practice',async({page,hasTouch,emptyOrigin:origin},info)=>{
 page.setDefaultTimeout(16000);
 const id=()=>crypto.randomUUID();
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 const button=(name:string,view:Page|Locator=page)=>view.getByRole('button',{name,exact:true});
 async function capture(panel:Locator,name:string){
  await expect(panel).toBeVisible();
  expect(await panel.innerText()).not.toMatch(/@|[a-f0-9]{8}-[a-f0-9]{4}-|time slot|grant id|keeper id/i);
  expect(await panel.evaluate(el=>Math.max(el.scrollWidth-el.clientWidth,document.documentElement.scrollWidth-innerWidth,
   -el.getBoundingClientRect().left,el.getBoundingClientRect().right-innerWidth))).toBeLessThanOrEqual(1);
  await panel.screenshot({path:info.outputPath(name+'.png'),scale:'css',animations:'disabled'});
 }
 async function touchTarget(control:Locator){
  await expect(control).toBeVisible();
  expect(await control.evaluate(el=>{
   const box=el.getBoundingClientRect();
   return Math.min(box.width,box.height);
  })).toBeGreaterThanOrEqual(43.99);
 }
 await withMobileOwner(origin,async initial=>{
  const admin=page.request;
  const owner={email:id()+'@example.test',name:'Alex Park',password:id()+'6nA!'};
  const invitation=await initial.post(origin+'/api/admin/invites',{headers:{Origin:origin},data:{name:owner.name,email:owner.email,roles:['admin']}});
  expect(invitation.status()).toBe(200);
  const accepted=await admin.post(origin+'/api/invites/accept',{headers:{Origin:origin},data:{...owner,token:(await invitation.json()).token}});
  expect(accepted.status()).toBe(200);
  async function post<T>(path:string,data:object):Promise<T>{
   const response=await admin.post(origin+'/api/'+path,{headers:{Origin:origin},data});
   expect(response.status(),path).toBe(200);
   return response.json();
  }
  async function boot(){
   const response=await admin.get(origin+'/api/bootstrap');
   expect(response.status()).toBe(200);
   return await response.json() as Bootstrap;
  }

  // Use the same single-use club ticket and confirmation as a QR scan. A shared
  // name or a manually added guardian would not establish account ownership.
  const {siteId,generation,user}=await boot(),clubId=id();
  await post('clubs',{id:clubId,commandId:id(),expectedVersion:0,expectedGeneration:generation,
   definition:{name:'Sage Archery',active:true},reason:'Club practice'});
  const scope={siteId,generation,actor:user.id},join='clubs/'+clubId+'/archer';
  const {token}=await post<{token:string}>('archer-profile',{...scope,action:'issue',kind:'CLUB',bow:'Recurve'});
  const preview=await post<{name:string;code:string}>(join,{...scope,token,confirm:false});
  expect(preview.name).toBe(user.name);
  await post(join,{...scope,token,confirm:true,code:preview.code});
  const {item:peer}=await post<{item:Person}>('admin/people',{item:{
   id:id(),name:'Sam Rivers',bowTypes:['Compound'],fields:{},coachIds:[],guardianIds:[],
  }});
  const before=await boot(),linked=before.people.find(person=>person.name===user.name)!;
  expect(linked.guardianIds).toContain(user.id);

  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
  await expect(page.locator('.topbar')).toBeVisible();
  const writes:string[]=[];
  page.on('request',request=>{
   const path=new URL(request.url()).pathname;
   if(request.method()==='POST'&&/^\/api\/(admin\/presets|event-management\/|coaching\/activity)/.test(path))writes.push(path);
  });
  await press(button('Set up a practice'));
  const guide=page.getByRole('region',{name:'Club setup guide'});
  await guide.getByRole('combobox',{name:'Club',exact:true}).selectOption(clubId);
  await press(button('Continue to archers',guide));
  for(const archer of [linked,peer]){
   const choice=guide.getByRole('checkbox',{name:archer.name,exact:true});
   await press(choice);
   await expect(guide.getByRole('combobox',{name:'Bow for '+archer.name,exact:true})).toHaveValue(archer.bowTypes[0]);
  }
  await press(button('Continue with 2 archers',guide));
  await expect(guide.getByText('1 scoring group',{exact:true})).toBeVisible();
  await expect(guide.getByText('You’re scoring')).toBeVisible();
  await guide.getByLabel('Distance',{exact:true}).fill('18');
  await expect(guide.getByLabel('Distance',{exact:true})).toHaveValue('18');
  const allow=page.getByRole('checkbox',{name:'Allow self-scoring',exact:true});
  const label=guide.locator('label').filter({has:allow}),start=button('Start scoring');
  await expect(allow).toBeEnabled();
  await expect(allow).not.toBeChecked();
  await expect(allow).toHaveAccessibleDescription(linked.name+' · '+linked.bowTypes[0]);
  await touchTarget(label);
  await touchTarget(start);
  await expect(start).toBeDisabled();
  const setupIds=(data:Bootstrap)=>[data.presets,data.events,data.entries,data.groups,data.grants].map(rows=>rows.map(row=>row.id).sort());
  expect(setupIds(await boot())).toEqual(setupIds(before));
  expect(writes).toEqual([]);
  await press(label);
  await expect(allow).toBeChecked();
  await expect(start).toBeEnabled();
  await capture(guide.locator('section.panel').filter({has:start}),'65-guided-self');
  expect(writes).toEqual([]);
  await press(start);

  const scoring=page.locator('.scoring'),heading=scoring.locator('.score-card h2');
  const keypad=scoring.getByRole('group',{name:'Arrow value keypad'});
  await expect(keypad).toBeVisible({timeout:30000});
  const data=await boot();
  expect(writes).toContain('/api/admin/presets');
  expect(writes).toContain('/api/event-management/configuration');
  expect(data.events).toHaveLength(1);
  const [event]=data.events;
  expect(event).toMatchObject({allowSelfScoring:true,recordPolicy:'single'});
  expect(data.entries).toHaveLength(2);
  expect(data.groups).toHaveLength(1);
  expect(data.groups[0]).toMatchObject({eventId:event.id,name:'Group 1',laneId:null});
  expect([...data.groups[0].entryIds].sort()).toEqual(data.entries.map(e=>e.id).sort());
  expect(data.grants).toHaveLength(2);
  expect(new Set(data.grants.map(grant=>grant.id)).size).toBe(2);
  for(const person of [linked,peer]){
   const entry=data.entries.find(row=>row.archerId===person.id)!;
   expect(entry).toMatchObject({eventId:event.id,name:person.name,bow:person.bowTypes[0],distance:18,
    groupId:data.groups[0].id,laneId:null});
   const grant=data.grants.find(row=>row.entryIds.includes(entry.id))!;
   expect(grant).toMatchObject({eventId:event.id,roundId:event.id,entryIds:[entry.id],userId:user.id,keeperId:user.id,
    slot:'A',mode:'digital',actions:['score'],revoked:false});
   expect(grant.selfScoring).toBe(person.id===linked.id?true:undefined);
  }

  const next=button('Next Archer',scoring),current=scoring.getByLabel('Current end',{exact:true});
  const marks=scoring.getByLabel('Current end marks').getByRole('button');
  const status=scoring.getByRole('status',{name:'Current end save status'});
  const cards=new Map([[linked.name,['8','9','10']],[peer.name,['6','7','X']]]);
  await touchTarget(next);
  await touchTarget(button('9',keypad));
  const first=(await heading.innerText()).trim();
  expect(cards.has(first)).toBe(true);
  const other=first===linked.name?peer.name:linked.name;
  const orderedEntry=data.entries.find(entry=>entry.name===other)!;
  await press(button('Group options',scoring));
  const options=scoring.getByRole('region',{name:'Group options'});
  await expect(options.getByRole('checkbox')).toHaveCount(2);
  const order=(name:string)=>options.getByRole('checkbox',{name:'Scores entered in shooting order for '+name+' #'});
  await expect(order(first)).not.toBeChecked();
  await expect(order(other)).not.toBeChecked();
  await press(order(other));
  await expect(order(other)).toBeChecked();
  await expect(order(first)).not.toBeChecked();
  await press(button('Done',options));
  await expect(heading).toHaveText(first);
  await expect.poll(async()=>(await boot()).orderPreferences?.filter(p=>p.keeperId===user.id&&p.enabled).map(p=>p.archerId))
   .toEqual([orderedEntry.archerId]);

  for(const name of [first,other]){
   await expect(heading).toHaveText(name);
   await expect(current).toHaveValue('1');
   await expect(marks).toHaveCount(0);
   const arrows=cards.get(name)!;
   for(const arrow of arrows)await press(button(arrow,keypad));
   await expect(marks).toHaveText(arrows);
   await expect(status).toContainText('Complete · Received by server',{timeout:20000});
   if(name!==first)await capture(scoring,'66-guided-group');
   if(name===first)await press(next);
  }
  // Scoring can open on either archer. From the last one, a finished group moves on to end 2.
  const picker=scoring.getByRole('button',{name:/^Find an archer,/});
  if(await picker.getAttribute('aria-label')==='Find an archer, 2 of 2'){
   await expect(next).toHaveCount(0);
   await expect(button('Go to end 2',scoring)).toBeVisible();
   await press(picker);
   await press(page.getByRole('dialog').getByRole('button').filter({hasText:first}));
  }else await press(next);
  await expect(heading).toHaveText(first);
  await expect(current).toHaveValue('1');
  await expect(marks).toHaveText(cards.get(first)!);
  await press(button('Next end',scoring));
  await expect(current).toHaveValue('2');
  await expect(marks).toHaveCount(0);
  await press(button('Previous end',scoring));
  await expect(current).toHaveValue('1');
  const restored=(await heading.innerText()).trim();
  expect(cards.has(restored)).toBe(true);
  await expect(marks).toHaveText(cards.get(restored)!);
  const remaining=restored===first?other:first;
  if(await next.count())await press(next);
  else{
   await press(picker);
   await press(page.getByRole('dialog').getByRole('button').filter({hasText:remaining}));
  }
  await expect(heading).toHaveText(remaining);
  await expect(current).toHaveValue('1');
  await expect(marks).toHaveText(cards.get(remaining)!);

  const {scores}=await boot();
  expect(scores).toHaveLength(2);
  for(const entry of data.entries){
   const score=scores.find(row=>row.entryId===entry.id)!;
   expect(score).toMatchObject({eventId:event.id,actorId:user.id,keeperId:user.id,slot:'A',source:'digital',end:1,revision:3});
   expect(score.orderKnown).toBe(entry.id===orderedEntry.id);
   expect(score.receivedAt).toBeTruthy();
   expect(score.marks.map(mark=>mark.symbol)).toEqual(cards.get(entry.name));
  }
 });
});
