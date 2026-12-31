import {expect,type Locator,type Page} from '@playwright/test';
import type {Bootstrap} from '../../src/domain/types';
import type {MyProfile} from '../../src/domain/archer-codes';
import type {PracticeLibrary} from '../../src/domain/quick-practice';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';

// No screenshots, traces or recordings of the one-time codes or sign-in.
test.use({trace:'off',screenshot:'off',video:'off'});

// Send the actual rendered QR from the other browser through a video stream.
// Only the camera hardware is substituted. Scanner and jsQR run unchanged.
async function camera(source:Locator,reader:Page){
 const image=source.getByAltText('Single-use QR code');
 await expect(image).toBeVisible();
 const png=await image.getAttribute('src');
 await reader.evaluate(async src=>{
  const image=new Image();
  image.src=src!;await image.decode();
  const canvas=document.createElement('canvas');
  canvas.height=canvas.width=320;
  const stream=canvas.captureStream(10),track=stream.getVideoTracks()[0];
  const timer=setInterval(()=>{
   if(track.readyState==='ended'){clearInterval(timer);return;}
   canvas.getContext('2d')!.drawImage(image,0,0);
  },50);
  Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async()=>stream});
  Object.defineProperty(window,'cameraStopped',{get:()=>track.readyState==='ended'});
 },png);
}

test('a scorer adds an archer by QR and shares no scores or club membership',async({emptyOrigin:origin,browser,page:host},info)=>{
 const {hasTouch,isMobile,viewport,userAgent,deviceScaleFactor}=info.project.use;
 const second=await browser.newContext({hasTouch,isMobile,viewport,userAgent,deviceScaleFactor});
 const archer=await second.newPage();
 const press=async(target:Locator)=>hasTouch?target.tap():target.click();
 const button=(target:Page|Locator,name:string)=>target.getByRole('button',{name,exact:true});
 const home=(page:Page)=>page.getByRole('heading',{name:'Home',exact:true});
 const boot=async(page:Page)=>await (await page.request.get(origin+'/api/bootstrap')).json() as Bootstrap;
 const headers={Origin:origin};
 const name='Taylor Birch';
 const desktop=info.project.name==='desktop-chromium';
 try{
  await withMobileOwner(origin,async()=>{});
  await host.goto(origin);
  await host.getByLabel('Email',{exact:true}).fill(owner.email);
  await host.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(host,'Sign in',false,!!hasTouch);
  await expect(home(host)).toBeVisible();
  await archer.goto(origin);await press(button(archer,'Create an archer account'));
  await archer.getByLabel('Your name').fill(name);
  await archer.getByLabel('Email',{exact:true}).fill(crypto.randomUUID()+'@example.test');
  await archer.getByLabel('Password',{exact:true}).fill(crypto.randomUUID()+'5Z!');
  await archer.getByRole('checkbox',{name:/18 or older/}).check();
  await press(button(archer,'Create account'));await expect(home(archer)).toBeVisible();
  const before=await boot(archer);
  expect(before.user.roles).toEqual(['participant']);
  const scope={actor:before.user.id,siteId:before.siteId,generation:before.generation};
  const profile=await archer.request.post(origin+'/api/archer-profile',{headers,data:{...scope,action:'me'}});
  expect(profile.status()).toBe(200);
  const me=await profile.json() as MyProfile;
  expect(me.clubs).toEqual([]);expect(me.visibility).toBe('private');
  const selected=host.locator('.quick-chosen');
  if(desktop){
   await press(button(archer,'Show my QR'));
   const mine=archer.getByRole('dialog',{name:'My archer QR'});
   await camera(mine,host);await host.bringToFront();
   await press(button(host,'Start quick practice'));await press(button(host,'Add archer'));
   const picker=host.getByRole('region',{name:'Add archer'});
   await press(button(picker,'Scan QR code'));
   const result=button(picker,name+' · '+me.code);
   await expect(result).toBeVisible();
   expect(await host.evaluate(()=>Reflect.get(window,'cameraStopped'))).toBe(true);
   await press(result);
   await expect(selected).toContainText(name);await expect(selected).toContainText(me.code);
   await expect(selected.getByRole('textbox')).toHaveCount(0);
   await press(button(mine,'Close'));
   await press(host.locator('.topbar .brand'));await expect(home(host)).toBeVisible();
  }
  await press(button(host,'Show shoot QR'));
  const shoot=host.getByRole('dialog',{name:'Shoot QR'});
  const add=button(shoot,'Add to practice');
  await expect(add).toBeDisabled();
  await press(button(archer,'Join a shoot'));
  const join=archer.getByRole('dialog',{name:'Join a shoot'});
  if(desktop){
   await camera(shoot,archer);await archer.bringToFront();
   await press(button(join,'Scan QR code'));
  }else{
   await press(shoot.getByText('Show text code',{exact:true}));
   const text=await shoot.getByLabel('Shoot code',{exact:true}).innerText();
   await join.getByLabel('Shoot code',{exact:true}).fill(text);
   await press(button(join,'Check code'));
  }
  await expect(join).toContainText('Share your name and archer code with '+owner.name+' for this practice?');
  if(desktop)expect(await archer.evaluate(()=>Reflect.get(window,'cameraStopped'))).toBe(true);
  await expect(add).toBeDisabled();
  await archer.screenshot({path:info.outputPath('26-join.png'),fullPage:true,scale:'css',animations:'disabled'});
  await press(button(join,'Join shoot'));
  await expect(join).toContainText('You’ve joined '+owner.name);
  await press(button(join,'Done'));
  await host.bringToFront();
  await expect(shoot).toContainText('1 archer joined',{timeout:18000});
  await press(add);
  await expect(selected.locator('.quick-guest')).toHaveCount(1);
  await expect(selected).toContainText(name);await expect(selected).toContainText(me.code);
  await expect(selected.getByRole('textbox')).toHaveCount(0);
  await host.screenshot({path:info.outputPath('27-joined.png'),fullPage:true,scale:'css',animations:'disabled'});
  await press(button(host,'Start scoring'));
  const heading=host.getByRole('heading',{name:new RegExp(name)});
  await expect(heading).toContainText(me.code);
  await press(button(host.getByRole('group',{name:'Arrow value keypad'}),'9'));
  await expect(button(host,'Arrow 1, 9')).toBeVisible();
  await expect(host.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');
  const after=await boot(archer);
  expect(after.user.id).toBe(before.user.id);expect(after.user.roles).toEqual(before.user.roles);
  expect(after.people).toEqual([]);expect(after.scores).toEqual([]);expect((await boot(host)).people).toEqual([]);
  const library=await archer.request.post(origin+'/api/quick-practice',{headers,data:{...scope,action:'library',offset:0}});
  expect(library.status()).toBe(200);
  const personal=await library.json() as PracticeLibrary;
  expect(personal.practices).toEqual([]);expect(personal.cards).toEqual([]);
 }finally{await second.close();}
});
