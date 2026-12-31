import {expect,type APIRequestContext,type Browser,type BrowserContextOptions,type Page,type TestInfo} from '@playwright/test';
import {roundOpening} from './password-reset-fixture';
import {test} from '../empty-workspace';
import {submitOnlineAuthentication} from '../auth-browser';
import {owner} from '../mobile/owner-fixture';
import type {Bootstrap} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';
import {reloadOffline} from '../offline-reload';

// Links and passwords are secrets. Only capture views that show neither.
test.use({trace:'off',screenshot:'off',video:'off',actionTimeout:15_000});

function device(page:Page,origin:string,info:TestInfo){
 const touch=!!info.project.use.hasTouch,errors:string[]=[];
 // Safari reports a request to the app's own address as an error when the page reloads before it finishes.
 const reloaded=`Fetch API cannot load ${origin.replace('//','/')}/`.replace('http:','http: ');
 page.on('pageerror',error=>{const text=error.name+': '+error.message;if(!(text.startsWith(reloaded)&&text.endsWith(' due to access control checks.')))errors.push(text);});
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const press=(name:string)=>touch?button(name).tap():button(name).click();
 const shell=page.locator('.topbar'),keypad=page.getByRole('group',{name:'Arrow value keypad'});
 return {page,button,press,shell,errors,
  status:page.getByRole('status',{name:'Current end save status'}),
  marks:page.getByLabel('Current end marks').getByRole('button'),
  fill:async(email:string,password:string)=>{
   await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);
  },
  signIn:()=>submitOnlineAuthentication(page,'Sign in',false,touch),
  nav:async(name:string)=>{if(await button('Toggle navigation').isVisible())await press('Toggle navigation');await press(name);},
  score:async(...symbols:string[])=>{for(const symbol of symbols){const key=keypad.getByRole('button',{name:symbol,exact:true});await (touch?key.tap():key.click());}},
  openScoring:async()=>{
   const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/});
   await expect(open.or(keypad)).toBeVisible({timeout:18_000});
   if(await open.isVisible())await (touch?open.tap():open.click());
   await expect(keypad).toBeVisible();
   // The display order is a per-visit choice. It starts as Low to high.
   await press('Entered order');
  },
  prepared:async()=>{
   const connection=page.locator('.connection');await (touch?connection.tap():connection.click());
   await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
   await press('Close device status');
  },
  capture:async(name:string)=>{
   expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),name).toBeLessThanOrEqual(1);
   await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,animations:'disabled',scale:'css',style:'input[readonly]{background:#c9d5ea!important}input[readonly],input[readonly]::selection{color:transparent!important;background-color:#c9d5ea!important;-webkit-text-fill-color:transparent!important}'});
  },
 };
}
type Device=ReturnType<typeof device>;
async function signedInOwner(page:Page,origin:string,info:TestInfo){
 const club=device(page,origin,info);
 await page.goto(origin);await club.fill(owner.email,owner.password);await club.signIn();await expect(club.shell).toBeVisible();
 await club.nav('Clubs');await club.press('Invitations');
 await expect(page.getByRole('heading',{name:'Members',exact:true})).toBeVisible();
 return club;
}
async function newLink(club:Device,name:string,again=false){
 await club.press((again?'Make a new link for ':'Make reset link for ')+name);
 const field=club.page.getByLabel('Reset link',{exact:true});
 await expect(field).toBeVisible();return field.inputValue();
}
async function chooseNewPassword(browser:Browser,options:BrowserContextOptions,origin:string,link:string,password:string,info:TestInfo,shot=false){
 const context=await browser.newContext(options),phone=device(await context.newPage(),origin,info),{page}=phone;
 await page.goto(link);
 await expect(page.getByRole('heading',{name:'Choose a new password'})).toBeVisible();
 expect(page.url()).toBe(origin+'/');
 if(shot)await phone.capture('03-new-password');
 await page.getByLabel('New password',{exact:true}).fill(password);await page.getByLabel('New password again',{exact:true}).fill(password);
 await phone.press('Save new password');
 return {...phone,context};
}
async function serverScores(client:APIRequestContext,origin:string){
 const response=await client.get(origin+'/api/export');expect(response.status()).toBe(200);
 return await response.json() as Bundle;
}

for(const known of [true,false])test(known?'a reset on another device keeps the offline score, which the old password sends once':'without the old password the locked score stays on the device until it is remembered',
async({page,context,browser,emptyOrigin:origin,viewport,hasTouch,isMobile,userAgent,deviceScaleFactor},info)=>{
 const options={viewport,hasTouch,isMobile,userAgent,deviceScaleFactor};
 const {member,entry}=await roundOpening(origin),next=crypto.randomUUID()+'-New7!';
 const ownerContext=await browser.newContext(options);
 try{
  // Device B has a kept sign-in and the only copy of one offline end.
  const field=device(page,origin,info);
  await page.goto(origin);
  if(known){
   await field.press('Forgot your password?');
   await expect(page.getByText('Ask your club owner for a reset link.')).toBeVisible();
   await field.capture('01-sign-in');
  }
  await field.fill(member.email,member.password);
  await page.getByRole('checkbox',{name:/Keep me signed in/}).check();
  await field.signIn();await expect(field.shell).toBeVisible();await field.prepared();
  await field.openScoring();
  await context.setOffline(true);
  await field.score('10','9','8');
  await expect(field.status).toContainText('Complete');await expect(field.status).toContainText('Saved on this device');

  // The owner makes a link, turns it off, then makes another.
  const club=await signedInOwner(await ownerContext.newPage(),origin,info);
  let link=await newLink(club,member.name);
  expect(link).toMatch(/^http:\/\/localhost:\d+\/#reset=[a-f0-9]{64}$/);
  if(known){
   await club.capture('02-owner-link');
   await club.press('Copy');await expect(club.page.getByRole('status').filter({hasText:/Link copied|Copy the selected link/})).toBeVisible();
   await club.press('Turn off link for '+member.name);
   await expect(club.page.getByText('Link turned off.')).toBeVisible();await expect(club.page.getByLabel('Reset link',{exact:true})).toHaveCount(0);
   const refused=await chooseNewPassword(browser,options,origin,link,next,info);
   await expect(refused.page.getByRole('alert')).toContainText('This link can’t be used.');await refused.context.close();
   const revoked=link;link=await newLink(club,member.name);expect(link).not.toBe(revoked);
  }

  // Device A uses it. The secret leaves the address bar and history.
  const phone=await chooseNewPassword(browser,options,origin,link,next,info,known);
  await expect(phone.page.getByRole('heading',{name:'Password changed'})).toBeVisible();
  expect(await phone.page.evaluate(()=>JSON.stringify([location.href,history.state,{...localStorage},{...sessionStorage}]).includes('reset='))).toBe(false);
  expect((await phone.context.cookies(origin)).filter(c=>c.name.includes('session'))).toEqual([]);
  await phone.page.goto('about:blank');await phone.page.goBack();
  await expect(phone.page.getByLabel('Password',{exact:true})).toBeVisible();expect(phone.page.url()).toBe(origin+'/');
  await phone.context.close();
  const replay=await chooseNewPassword(browser,options,origin,link,'Another-password-1!',info);
  await expect(replay.page.getByRole('alert')).toContainText('This link can’t be used.');await replay.context.close();

  // Still offline, device B only knows the old password.
  await reloadOffline(page);await field.fill(member.email,member.password);await field.press('Sign in');
  await expect(field.shell).toBeVisible();await field.openScoring();
  await expect(field.marks).toHaveText(['10','9','8']);
  expect((await serverScores(ownerContext.request,origin)).operations).toHaveLength(0);

  // Reconnecting finds the old session refused and the old password useless.
  const session=await page.request.get(origin+'/api/bootstrap');expect(session.status()).toBe(401);
  await context.setOffline(false);
  await expect(page.getByLabel('Password',{exact:true})).toBeVisible({timeout:20_000});
  await field.fill(member.email,member.password);await field.signIn();
  await expect(page.getByRole('alert')).toBeVisible();await expect(field.shell).toHaveCount(0);
  await field.fill(member.email,next);await page.getByRole('checkbox',{name:/Keep me signed in/}).check();await field.signIn();
  await expect(page.getByRole('heading',{name:'Enter your old password'})).toBeVisible({timeout:20_000});
  await field.capture('04-old-password');
  await page.getByLabel('Old password',{exact:true}).fill('not my old password');await field.press('Open saved work');
  await expect(page.getByRole('alert')).toContainText('Nothing was changed');

  if(!known){
   await field.press('I don’t know my old password');
   await expect(page.getByRole('heading',{name:'Continue without the saved work?'})).toBeVisible();
   await field.capture('05-continue-without');
   await field.press('Continue without it');await expect(field.shell).toBeVisible();
   const notice=page.getByRole('region',{name:'Earlier saved work'});
   await field.nav('Home');await expect(notice).toContainText('still locked on this device');await field.capture('06-home');
   // Later work is separate, survives a reload and reaches the server.
   await field.openScoring();await expect(field.marks).toHaveCount(0);
   await field.press('Next end');await field.press('Continue to end 2');await field.score('7','7','7');await expect(field.status).toContainText('Received by server');
   await page.reload();await expect(field.shell).toBeVisible();
   const before=await serverScores(ownerContext.request,origin);
   expect(before.operations).toHaveLength(3);expect(before.collections.scores).toMatchObject([{end:2}]);
   // They remember it another day.
   await field.nav('Account security');
   await expect(notice).toBeVisible();await field.capture('07-account');
   await notice.getByLabel('Old password').fill('still not it');
   // The rest of the page loads while they type. It must not clear what they typed.
   await expect(page.getByText('Not enabled',{exact:true})).toBeVisible();await expect(notice.getByLabel('Old password')).toHaveValue('still not it');
   await field.press('Open saved work');
   await expect(notice.getByRole('alert')).toContainText('Nothing was changed');
   await notice.getByLabel('Old password').fill(member.password);await field.press('Open saved work');
   await expect(notice.getByRole('status')).toContainText('Your earlier work is open again.');
  }else{
   await page.getByLabel('Old password',{exact:true}).fill(member.password);await field.press('Open saved work');
   await expect(field.shell).toBeVisible();
   const notice=page.getByRole('status',{name:'Password reset'});
   await expect(notice).toContainText('with a link made by '+owner.name);
   await field.capture('08-reset-notice');
   await field.press('OK');await expect(notice).toHaveCount(0);
  }

  // The offline end arrives once, with its author and arrow history.
  await expect.poll(async()=>(await serverScores(ownerContext.request,origin)).operations.length,{timeout:30_000}).toBe(known?3:6);
  await page.reload();await expect(field.shell).toBeVisible();
  const saved=await serverScores(ownerContext.request,origin),scores=saved.collections.scores as Bootstrap['scores'];
  expect(saved.operations).toHaveLength(known?3:6);
  expect(scores.map(s=>[s.end,s.marks.map(m=>m.symbol).join(),s.revision,s.actorId,s.keeperId,s.entryId]).sort()).toEqual([
   [1,'10,9,8',3,member.id,member.id,entry.id],...(known?[]:[[2,'7,7,7',3,member.id,member.id,entry.id]])]);
  if(known)await expect(page.getByRole('status',{name:'Password reset'})).toHaveCount(0);
  await field.nav('Home');await field.openScoring();await field.press('View full scorecard');
  await expect(page.getByRole('dialog')).toContainText(known?'27 checked · 1 of 5 ends':'48 checked · 2 of 5 ends');
  await expect(field.button('Open end 1, Received, 10 · 9 · 8, 27')).toBeVisible();

  // One vault remains, under the new password only.
  await field.press('Back to scoring');await field.press('Lock and sign out');
  await expect(page.getByLabel('Password',{exact:true})).toBeVisible();
  await field.fill(member.email,next);await field.signIn();await expect(field.shell).toBeVisible();
  await expect(page.getByRole('region',{name:'Earlier saved work'})).toHaveCount(0);
  await club.page.reload();await expect(club.shell).toBeVisible();await club.nav('Clubs');await club.press('Invitations');
  await expect(club.page.getByText(/^Password reset /)).toBeVisible();
  if(known)await club.capture('09-owner-after');
  expect([...field.errors,...club.errors]).toEqual([]);
 }finally{await ownerContext.close();}
});
