import {test,expect,type Locator} from '@playwright/test';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import type {Bootstrap} from '../../src/domain/types';

test('a new organizer can enter the first arrow without visiting administration, then reuse the roster',async({page,baseURL,browser},info)=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use the isolated local Worker.');
 const press=async(target:Locator)=>{if(info.project.use.hasTouch)await target.tap();else await target.click();};
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const boot=async()=>{
  const response=await page.request.get('/api/bootstrap');
  expect(response.status()).toBe(200);return await response.json() as Bootstrap;
 };
 const uid=crypto.randomUUID();
 const initial=(await (await page.request.get('/api/session')).json()).initialized;
 // The first run starts from an empty installation. Further projects each
 // accept a separate local admin invitation via the real enrollment screen.
 let person=owner,url='/';
 if(initial){
  person={name:'Practice Leader',email:uid+'@practice.test',password:crypto.randomUUID()+'9a!'};
  const invitation=await withMobileOwner(baseURL,async client=>{
   const result=await client.post('/api/admin/invites',{headers:{Origin:baseURL},data:{name:person.name,email:person.email,roles:['admin']}});
   expect(result.status()).toBe(200);
   return result.json() as Promise<{token:string}>;
  });
  url+='#invite='+encodeURIComponent(invitation.token);
 }
 await page.goto(url);
 await page.getByLabel('Your name',{exact:true}).fill(person.name);
 await page.getByLabel('Email',{exact:true}).fill(person.email);
 await page.getByLabel('Password',{exact:true}).fill(person.password);
 await press(button('Create account'));
 const guide=page.getByRole('region',{name:'Club setup guide'});
 const capture=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await expect(button('Set up a practice')).toBeVisible();
 await capture('welcome');
 await press(button('Set up a practice'));
 await expect(guide.getByRole('button',{name:/Create club|Continue to archers/})).toBeEnabled();
 await expect(page.getByRole('navigation',{name:'Administration sections'}).getByRole('button',{name:'Set up a practice'})).toHaveAttribute('aria-pressed','true');
 const clubs=async()=>((await (await page.request.get('/api/clubs')).json()).clubs as Array<{club:{id:string}}>).map(row=>row.club.id);
 const before=await clubs();
 const independent=!initial||['iphone-webkit','small-phone-chromium','desktop-chromium'].includes(info.project.name);
 if(independent)await press(button('Continue without a club'));
 else{
 if(await guide.getByRole('combobox',{name:'Club',exact:true}).isVisible())await guide.getByRole('combobox',{name:'Club',exact:true}).selectOption('');
 await guide.getByLabel('Club name',{exact:true}).fill('Riverside Archers');
 await press(button('Create club'));
 }
 await expect(guide.getByRole('heading',{name:'Who’s shooting?'})).toBeVisible();
 if(await button('Add names').isVisible())await press(button('Add names'));
 const archer='Taylor '+String.fromCharCode(65+info.config.projects.findIndex(p=>p.name===info.project.name))+'.';
 await guide.getByLabel('Archer 1',{exact:true}).fill(archer);
 await guide.getByRole('combobox',{name:'Bow for '+archer,exact:true}).selectOption('Barebow');
 await press(button('Review names'));
 await press(button('Add 1 archer and continue'));
 await expect(guide.getByText(archer,{exact:true})).toBeVisible();
 await expect(guide.getByRole('combobox')).toHaveCount(1);
 await expect(guide.getByRole('spinbutton')).toHaveCount(1);
 await expect(guide.getByRole('checkbox')).toHaveCount(0);
 await expect(guide.getByText('You’re scoring')).toBeVisible();
 await guide.getByLabel('Distance',{exact:true}).fill('18');
 await expect(button('Start scoring')).toBeEnabled();
 await expect(button('Start scoring')).toBeInViewport();
 await press(button('Start scoring'));
 const keypad=page.getByRole('group',{name:'Arrow value keypad'});
 await expect(keypad).toBeVisible({timeout:30000});
 await press(keypad.getByRole('button',{name:'M',exact:true}));
 const received=page.getByRole('status',{name:'Current end save status'});
 await expect(received).toContainText('1 of 3 arrows');
 await expect(received).toContainText('Received by server');
 await expect(button('Go to end 2')).toBeVisible();
 await expect(button('Next Archer')).toHaveCount(0);
 await capture('first-arrow');
 const data=await boot(),me=data.user.id;
 const archers=data.people.filter(p=>p.name===archer);
 expect(archers).toHaveLength(1);
 const entries=data.entries.filter(e=>e.archerId===archers[0].id);
 expect(entries).toHaveLength(1);
 const [entry]=entries;
 const detail=await page.request.get('/api/event-management/'+entry.eventId);
 expect(detail.status()).toBe(200);
 const host=(await detail.json()).host.host;
 if(independent){
  expect(host).toMatchObject({kind:'independent',name:person.name});
  expect(await clubs()).toEqual(before);
 }else expect(host.kind).toBe('club');
 expect(entry).toMatchObject({distance:18,unit:'m',bow:'Barebow',division:'',face:'Not specified'});
 expect(data.events.find(e=>e.id===entry.eventId)).toMatchObject({recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false});
 const scores=data.scores.filter(s=>s.entryId===entry.id);
 expect(scores).toHaveLength(1);
 expect(scores[0]).toMatchObject({keeperId:me,actorId:me,end:1,marks:[{symbol:'M'}]});
 expect(data.grants.filter(g=>g.eventId===entry.eventId).map(g=>g.userId)).toEqual([me]);

 // Reuse the exact person on another day or at another distance. Two independent
 // scorecards require two different people before anything is created.
 const secondName='Second Scorer '+info.project.name;
 const second={email:'second-'+uid+'@practice.test',name:secondName};
 const invitation=await page.request.post('/api/admin/invites',{headers:{Origin:baseURL},data:{...second,roles:['scorer']}});
 expect(invitation.status()).toBe(200);
 const other=await browser.newContext({baseURL});
 try{
  const accepted=await other.request.post('/api/invites/accept',{headers:{Origin:baseURL},data:{...second,token:(await invitation.json()).token,password:crypto.randomUUID()+'99a!'}});
  expect(accepted.status()).toBe(200);
  const secondId=(await (await other.request.get('/api/bootstrap')).json() as Bootstrap).user.id;
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(button('Clubs'));await press(button('Set up a practice'));
  await expect(button('Open scoring')).toBeVisible();
  await press(button('Set up another practice'));
  const choose=guide.getByRole('checkbox',{name:archer,exact:true});
  await expect(choose).not.toBeChecked();
  await press(choose);
  await expect(guide.getByRole('combobox',{name:'Bow for '+archer,exact:true})).toHaveValue('Barebow');
  await press(button('Continue with 1 archer'));
  await guide.getByLabel('Distance',{exact:true}).fill('25');
  await press(guide.getByText('Edit scorers',{exact:true}));
  await guide.getByRole('combobox',{name:'Scoring records',exact:true}).selectOption('double');
  await press(button('Start scoring'));
  await expect(guide.getByRole('alert')).toContainText('two different scorers');
  expect((await boot()).events).toHaveLength(data.events.length);
  await guide.getByRole('checkbox',{name:secondName,exact:true}).check();
  await guide.getByRole('combobox',{name:'Second scorer for every archer'}).selectOption(secondId);
  await press(button('Start scoring'));
  await expect(keypad).toBeVisible({timeout:30000});
  const after=await boot();
  expect(after.people.filter(p=>p.name===archer)).toHaveLength(1);
  const next=after.entries.filter(e=>e.archerId===entry.archerId&&e.id!==entry.id);
  expect(next).toHaveLength(1);expect(next[0].distance).toBe(25);
  const grants=after.grants.filter(g=>g.eventId===next[0].eventId);
  expect(grants).toHaveLength(2);
  expect(grants).toEqual(expect.arrayContaining([
   expect.objectContaining({userId:me,keeperId:me,slot:'A',entryIds:[next[0].id]}),
   expect.objectContaining({userId:secondId,keeperId:secondId,slot:'B',entryIds:[next[0].id]})
  ]));
  expect(after.scores.filter(s=>s.entryId===entry.id)).toEqual(scores);
 }finally{await other.close();}
});
