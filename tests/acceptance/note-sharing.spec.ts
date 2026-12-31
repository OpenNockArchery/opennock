import {expect,request,test,type Page} from '@playwright/test';
import type {Bootstrap,Person,User} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {coachingFixture} from './coaching-fixture';
import {openSection,workspace} from './progress-fixture';

test.use({trace:'off',video:'off',screenshot:'off'});
test('an archer sees a coach’s note only while it’s shared',async({page,browser,baseURL},info)=>{
 page.setDefaultTimeout(16_000);
 const tools=await workspace(page,baseURL,info),{enter,press,send,create,snapshot,uuid}=tools,f=await coachingFixture(tools);
 const {viewport,isMobile,hasTouch,userAgent,deviceScaleFactor}=info.project.use,origin=baseURL!;
 const account={name:'Annabelle Featherstone',email:uuid()+'@season.test',password:uuid()+'84Af!'};
 const {token}=await send<{token:string}>('/admin/invites',{name:account.name,email:account.email,roles:['participant']});
 const client=await request.newContext({baseURL:origin}),other=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
 try{
  const accepted=await client.post('/api/invites/accept',{headers:{Origin:origin},data:{token,...account}});
  expect(accepted.status()).toBe(200);
  const {user}=await accepted.json() as {user:User};
  await create<Person>('people',{...(await snapshot()).people.find(row=>row.id===f.first.id)!,guardianIds:[user.id]});

  const archer=await other.newPage();archer.setDefaultTimeout(16_000);
  const text='Elbow drops on the last arrow.',choice='Share with archer';
  const notesOn=(view:Page)=>view.getByRole('region',{name:'End notes',exact:true});
  async function open(view:Page,name:string){
   await expect(view.locator('.topbar')).toBeVisible();
   const menu=view.getByRole('button',{name:'Toggle navigation',exact:true});if(await menu.isVisible())await press(menu);
   await press(view.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name,exact:true}));
   if(name==='Coaching')await view.getByRole('combobox',{name:'Archer',exact:true}).selectOption(f.first.id);
   await openSection(view,'Notes');await expect(notesOn(view)).toBeVisible();
  }
  const reopen=async(view:Page,name:string)=>{await view.reload();await open(view,name);};
  /** What the server sends this person, not just what the page shows. */
  const received=async()=>{const response=await archer.request.get('/api/bootstrap');expect(response.status()).toBe(200);return (await response.json() as Bootstrap).notes.filter(note=>note.text===text);};

  await page.goto('/');await enter();await open(page,'Coaching');
  const mine=notesOn(page),share=mine.getByRole('checkbox',{name:choice,exact:true}),saved=mine.locator('article').filter({hasText:text}).first();
  await expect(share).not.toBeChecked();
  await expect(mine.getByText('Only you, this archer’s coaches and administrators can read it.',{exact:true})).toBeVisible();
  await mine.getByRole('textbox',{name:'Note',exact:true}).fill(text);
  await press(mine.getByRole('button',{name:'Add private note',exact:true}));
  await expect(page.getByText('Private note saved.',{exact:true})).toBeVisible();
  await expect(saved.getByText('Private',{exact:true})).toBeVisible();

  await archer.goto('/');
  await archer.getByLabel('Email',{exact:true}).fill(account.email);await archer.getByLabel('Password',{exact:true}).fill(account.password);
  await submitOnlineAuthentication(archer,'Sign in',false,!!hasTouch);
  await open(archer,'Progress');
  await expect(archer.locator('main')).not.toContainText(text);expect(await received()).toEqual([]);
  // The archer has nothing to choose: coaches can always read what they write.
  await expect(notesOn(archer).getByRole('checkbox',{name:choice,exact:true})).toHaveCount(0);
  await expect(notesOn(archer).getByText('The archer, their guardians, their coaches and administrators can read it.',{exact:true})).toBeVisible();

  const id=(await snapshot()).notes.find(note=>note.text===text)!.id,pick=mine.getByRole('combobox',{name:'Note to write or revise',exact:true});
  await pick.selectOption(id);await press(share);
  await expect(mine.getByText('The archer and their guardians can read it.',{exact:true})).toBeVisible();
  await expect(mine.getByRole('status',{name:'Note draft status'})).toHaveText('Note draft saved on this device.');
  // The choice is part of the draft kept on this device.
  await reopen(page,'Coaching');await pick.selectOption(id);await expect(share).toBeChecked();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await mine.screenshot({path:info.outputPath('share-note.png'),animations:'disabled',scale:'css'});
  await press(mine.getByRole('button',{name:'Save note',exact:true}));
  await expect(page.getByText('Note saved.',{exact:true})).toBeVisible();
  await expect(saved.getByText('Shared with archer',{exact:true})).toBeVisible();

  await reopen(archer,'Progress');
  const theirs=notesOn(archer).locator('article').filter({hasText:text}).first();
  await expect(theirs.getByText('Shared with archer',{exact:true})).toBeVisible();
  await press(theirs.getByText('Note revision history',{exact:true}));
  await expect(theirs.getByText(/^Revision /)).toHaveText(['Revision 2 · observation']);
  await notesOn(archer).screenshot({path:info.outputPath('shared-note.png'),animations:'disabled',scale:'css'});

  // This device has the shared note open with an edit when another device unshares it.
  await pick.selectOption(id);await expect(share).toBeChecked();
  await mine.getByRole('textbox',{name:'Note',exact:true}).fill(text+' Still.');
  await expect(mine.getByRole('status',{name:'Note draft status'})).toHaveText('Note draft saved on this device.');
  const shared=(await snapshot()).notes.find(note=>note.id===id)!;
  await send('/notes',{id,commandId:uuid(),expectedVersion:shared.revision,entryId:shared.entryId,eventId:shared.eventId,roundId:shared.roundId,end:shared.end,kind:shared.kind,text,reason:'Unshared elsewhere',side:'coach',shared:false});
  await reopen(page,'Coaching');await pick.selectOption(id);
  await press(mine.getByRole('button',{name:'Use latest note',exact:true}));
  await expect(share).not.toBeChecked();
  await expect(mine.getByRole('textbox',{name:'Note',exact:true})).toHaveValue(text+' Still.');
  await press(mine.getByRole('button',{name:'Save note',exact:true}));
  await expect(saved.getByText('Private',{exact:true})).toBeVisible();
  await reopen(archer,'Progress');
  await expect(archer.locator('main')).not.toContainText(text);expect(await received()).toEqual([]);
 }finally{await other.close();await client.dispose();}
});

test('a private draft isn’t shown to the archer when its author stops coaching',async({page,browser,baseURL},info)=>{
 page.setDefaultTimeout(16_000);
 const tools=await workspace(page,baseURL,info),{press,send,create,snapshot,uuid}=tools,f=await coachingFixture(tools);
 const {viewport,isMobile,hasTouch,userAgent,deviceScaleFactor}=info.project.use,origin=baseURL!;
 const account={name:'Pat Featherstone',email:uuid()+'@season.test',password:uuid()+'84Af!'};
 const {token}=await send<{token:string}>('/admin/invites',{name:account.name,email:account.email,roles:['participant','coach']});
 const client=await request.newContext({baseURL:origin}),device=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
 try{
  const accepted=await client.post('/api/invites/accept',{headers:{Origin:origin},data:{token,...account}});
  expect(accepted.status()).toBe(200);
  const {user}=await accepted.json() as {user:User};
  const link=async(coach:boolean)=>create<Person>('people',{...(await snapshot()).people.find(row=>row.id===f.first.id)!,guardianIds:[user.id],coachIds:coach?[user.id]:[]});
  await link(true);
  const view=await device.newPage(),text='Private worry about an injury.';view.setDefaultTimeout(16_000);
  const notes=view.getByRole('region',{name:'End notes',exact:true}),field=notes.getByRole('textbox',{name:'Note',exact:true});
  async function open(){
   await expect(view.locator('.topbar')).toBeVisible();
   const menu=view.getByRole('button',{name:'Toggle navigation',exact:true});if(await menu.isVisible())await press(menu);
   await press(view.getByRole('navigation',{name:'Main navigation',exact:true}).getByRole('button',{name:/^(Coaching|Progress)$/}));
   await openSection(view,'Notes');await expect(notes).toBeVisible();
  }
  await view.goto('/');
  await view.getByLabel('Email',{exact:true}).fill(account.email);await view.getByLabel('Password',{exact:true}).fill(account.password);
  await submitOnlineAuthentication(view,'Sign in',false,!!hasTouch);
  await open();await field.fill(text);
  await expect(notes.getByRole('button',{name:'Add private note',exact:true})).toBeEnabled();
  await expect(notes.getByRole('status',{name:'Note draft status'})).toHaveText('Note draft saved on this device.');

  await link(false);await view.reload();await open();
  await expect(field).toHaveValue(text);
  await expect(notes.getByText('You wrote this as a coach, but you can’t coach this archer now. If you save it, the archer and their guardians can read it.',{exact:true})).toBeVisible();
  const add=notes.getByRole('button',{name:'Add note',exact:true});await expect(add).toBeDisabled();
  expect(await view.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await notes.screenshot({path:info.outputPath('readers-changed.png'),animations:'disabled',scale:'css'});
  // An older version of the app sends no side at all.
  const {entryId,eventId,roundId,end}={entryId:f.recurve.id,eventId:f.event.id,roundId:f.rounds[0],end:1};
  const old=await client.post('/api/notes',{headers:{Origin:origin},data:{commandId:uuid(),expectedVersion:0,entryId,eventId,roundId,end,kind:'observation',text}});
  expect(old.status()).toBe(409);expect((await snapshot()).notes.filter(note=>note.text===text)).toEqual([]);

  await press(notes.getByRole('button',{name:'Let the archer read it',exact:true}));
  await expect(add).toBeEnabled();await press(add);
  await expect(view.getByText('Note saved.',{exact:true})).toBeVisible();
  expect((await snapshot()).notes.filter(note=>note.text===text)).toMatchObject([{side:'archer',authorId:user.id}]);
 }finally{await device.close();await client.dispose();}
});
