import {test,expect,type Locator,type Page} from '@playwright/test';
import {withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import type {Bootstrap} from '../../src/domain/types';
import type {PracticeLibrary,SavedPractice} from '../../src/domain/quick-practice';
import {reloadOffline} from '../offline-reload';

// This journey handles transient, private codes. Only capture specific safe views.
test.use({trace:'off',screenshot:'off',video:'off'});
test('private practice survives offline restart and links one card to a later account',async({page,context,baseURL},info)=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use the isolated local Worker.');
 const press=async(l:Locator)=>{if(info.project.use.hasTouch)await l.tap();else await l.click();};
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const errors:string[]=[];
 page.on('pageerror',err=>errors.push(err.name));
 page.setDefaultTimeout(16000);
 const capture=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await expect(page.locator('.quick-secret')).toHaveCount(0);
  await page.screenshot({path:info.outputPath(name+'.png'),animations:'disabled',scale:'css',fullPage:!await page.getByRole('dialog').isVisible()});
 };
 async function join(role:'admin'|'participant'){
  const user={email:crypto.randomUUID()+'@guest.test',name:role==='admin'?'Practice Scorer':'New Archer',password:crypto.randomUUID()+'79s!'};
  const invitation=await withMobileOwner(baseURL!,async client=>{
   const result=await client.post('/api/admin/invites',{headers:{Origin:baseURL!},data:{name:user.name,email:user.email,roles:[role]}});
   expect(result.status()).toBe(200);
   return result.json() as Promise<{token:string}>;
  });
  const response=await page.request.post('/api/invites/accept',{headers:{Origin:baseURL!},data:{...user,token:invitation.token}});
  expect(response.status()).toBe(200);
  return user;
 }
 async function login(u:{email:string;password:string},offline=false){
  await page.getByLabel('Email',{exact:true}).fill(u.email);
  await page.getByLabel('Password',{exact:true}).fill(u.password);
  if(offline)await press(button('Sign in'));else await submitOnlineAuthentication(page);
  await expect(page.locator('.topbar')).toBeVisible();
 }
 async function nav(name:string){
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(button(name));
 }
 async function boot(p:Page){return await (await p.request.get('/api/bootstrap')).json() as Bootstrap;}
 const owner=await join('admin');await page.goto('/');await login(owner);
 const before=await boot(page);
 async function command<T>(data:object){
  const result=await page.request.post('/api/quick-practice',{headers:{Origin:baseURL!},data:{actor:before.user.id,siteId:before.siteId,generation:before.generation,...data}});
  expect(result.status()).toBe(200);return await result.json() as T;
 }
 await press(page.locator('.connection'));
 await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Ready to work offline');
 await press(button('Close device status'));
 await press(button('Start quick practice'));
 await expect(page.getByRole('textbox',{name:'Guest names'})).toHaveCount(0);
 for(let i=0;i<2;i++){
  await press(button('Add archer'));await page.getByRole('searchbox',{name:'Find an archer'}).fill('Alex');await press(button('Add guest'));
 }
 await expect(page.getByRole('group',{name:'Selected archers'}).getByRole('textbox')).toHaveCount(2);
 await page.getByLabel('Distance (optional)',{exact:true}).fill('18');
 await press(page.locator('.quick summary').filter({hasText:'Round'}));
 await page.getByLabel('Ends',{exact:true}).fill('2');
 await press(page.locator('.quick summary').filter({hasText:'Round'}));
 await capture('01-names');await press(button('Start scoring'));
 const group=page.getByRole('group',{name:'Choose an archer'});
 const labels=group.locator('.guest-label');
 await expect(labels).toHaveCount(2);
 const codes=await labels.allTextContents();expect(new Set(codes).size).toBe(2);
 for(const c of codes)expect(c).toMatch(/^(?=.*[3479])(?=.*[ACDEFHJKMNPRTWXY])[ACDEFHJKMNPRTWXY3479]{4}$/);
 const status=page.getByRole('status',{name:'Current end save status'});
 const keypad=page.getByRole('group',{name:'Arrow value keypad'});
 const score=async(...values:string[])=>{for(const value of values)await press(keypad.getByRole('button',{name:value,exact:true}));};
 await score('8','M','X');await expect(status).toContainText('Received by server');
 await press(button('Arrow 1, 8'));await score('9');await expect(button('Arrow 1, 9')).toBeVisible();
 await press(button('Undo'));await expect(button('Arrow 1, 8')).toBeVisible();
 await expect(status).toContainText('Received by server');
 const library=await command<PracticeLibrary>({action:'library',offset:0});
 expect(library.practices).toHaveLength(1);const id=library.practices[0].id;
 await expect(button('Next Archer')).toBeInViewport();
 await capture('02-scoring');
 await press(button('Next Archer'));await expect(group.getByRole('button').nth(1)).toHaveAttribute('aria-pressed','true');
 await expect(status).toContainText('0 of 3 arrows');
 await context.setOffline(true);await score('7','7','7');await expect(status).toContainText('Saved on this device');
 await reloadOffline(page);await login(owner,true);await nav('Quick practice');
 await press(page.getByRole('button',{name:/Alex.*Resume/}));
 await expect(group.getByRole('button').nth(1)).toHaveAttribute('aria-pressed','true');
 await expect(status).toContainText('3 of 3 arrows · Saved on this device');
 await expect(button('Arrow 3, 7')).toBeVisible();
 await press(button('Next end'));await score('X','5','9');
 await press(button('Next Archer'));await score('9','9','M');
 await press(button('Finish practice'));await capture('03-finish');
 await press(button('Finish and lock scores'));
 await expect(page.getByText('You can share once this practice is sent.')).toBeVisible();
 await expect(button('Share scorecard')).toHaveCount(0);
 await context.setOffline(false);
 await expect(button('Share scorecard')).toBeVisible({timeout:30000});
 const received=await command<SavedPractice>({action:'read',id});
 expect(received.practice.finished).toBe(true);expect(received.practice.changes).toHaveLength(14);
 expect(received.practice.guests.map(g=>g.code)).toEqual(codes);
 const after=await boot(page);
 for(const field of ['people','clubs','scores','entries','events','goals','grants'] as const)expect(after[field]).toEqual(before[field]);
 await expect(page.getByRole('heading',{name:'Final scores'})).toBeVisible();
 const totals=page.getByRole('group',{name:'Choose a scorecard'});
 await expect(totals).toContainText('36 pts');await expect(totals).toContainText('45 pts');
 await capture('04-cards');
 await press(button('Share scorecard'));
 const output=page.getByLabel('Single-use link code',{exact:true});
 await expect(output).toBeVisible();
 const token=await output.innerText();
 const codeImage=page.getByAltText('Single-use QR code');
 await expect(codeImage).toBeVisible();
 const pixels=await codeImage.evaluate((img:HTMLImageElement)=>{
  const canvas=document.createElement('canvas');canvas.height=canvas.width=320;const ctx=canvas.getContext('2d')!;
  ctx.drawImage(img,0,0);return Array.from(ctx.getImageData(0,0,320,320).data);
 });
 const reader=await import('jsqr');
 const {readTicket}=await import('../../src/domain/archer-codes');
 const text=reader.default(Uint8ClampedArray.from(pixels),320,320)?.data??'';
 expect(readTicket('CARD',text)===token).toBe(true);expect(readTicket('CLUB',text)).toBeNull();expect(text.includes('Alex')).toBe(false);
 const image=await codeImage.getAttribute('src');
 expect(token.length).toBe(39);
 await press(button('Hide code'));
 await press(page.getByRole('group',{name:'Choose a scorecard'}).getByRole('button').nth(1));
 await expect(button('Keep my scorecard')).toHaveCount(0);
 await press(button('Share scorecard'));const secondToken=await output.innerText();await press(button('Hide code'));
 await press(button('My practices'));await press(button('Scan or enter code'));
 await page.getByLabel('Link code',{exact:true}).fill(secondToken);await press(button('Save scorecard'));
 await expect(page.locator('.quick-card')).toContainText('45 pts');await press(button('My practices'));
 await expect(page.getByRole('button',{name:/My scorecard.*45 pts/})).toBeVisible();
 await press(button('Lock and sign out'));
 await expect(page.getByLabel('Email',{exact:true})).toBeVisible();
 const later=await join('participant');await page.goto('/');await login(later);await nav('Quick practice');
 await expect(page.getByText(/Alex/)).toHaveCount(0);
 const claim=async(code:string)=>{
  if(!await page.getByLabel('Link code').isVisible())await press(button('Scan or enter code'));
  await page.getByLabel('Link code').fill(code);await press(button('Save scorecard'));
 };
 await claim(codes[0]);await expect(page.getByRole('alert')).toContainText('doesn’t work here');
 if(info.project.name==='desktop-chromium'){
  // Feed the actual generated image through video frames into the production decoder.
  await page.evaluate(async src=>{
   const img=new Image();img.src=src!;await img.decode();
   const canvas=document.createElement('canvas');canvas.height=canvas.width=320;
   const stream=canvas.captureStream(10),track=stream.getVideoTracks()[0];
   const timer=setInterval(()=>{if(track.readyState==='ended'){clearInterval(timer);return;}canvas.getContext('2d')!.drawImage(img,0,0);},50);
   Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:async()=>stream});
   Object.defineProperty(window,'cameraStopped',{get:()=>track.readyState==='ended'});
  },image);
  await press(button('Scan QR code'));await expect(page.getByText(/Code scanned/)).toBeVisible();
  expect(await page.evaluate(()=>Reflect.get(window,'cameraStopped'))).toBe(true);
  await expect(page.getByRole('heading',{name:'My scorecard'})).toHaveCount(0);
  await press(button('Save scorecard'));
 }else await claim(token);
 await expect(page.getByRole('heading',{name:'My scorecard'})).toBeVisible();
 await expect(page.locator('.quick-card')).toContainText(codes[0]);
 await expect(page.locator('.quick-card')).toContainText('36 pts');
 await expect(page.locator('.quick-card')).toContainText('8 · M · X');
 await expect(page.locator('.quick-card')).not.toContainText(codes[1]);
 await capture('05-linked');
 await press(button('My practices'));await expect(page.getByRole('button',{name:/My scorecard.*36 pts/})).toBeVisible();
 await claim(token);await expect(page.getByRole('alert')).toContainText('doesn’t work here');
 await expect(page.locator('.quick-row')).toHaveCount(1);
 expect((await boot(page)).scores).toEqual([]);
 expect(errors).toEqual([]);
});

test('another signed-in device can resume, diverge offline, then preserve both versions',async({page,context,browser,baseURL})=>{
 if(!baseURL||!/^http:\/\/localhost:\d+$/.test(baseURL))throw Error('Use the isolated local Worker.');
 const user={name:'Independent Scorer',email:crypto.randomUUID()+'@practice.test',password:crypto.randomUUID()+'E7s!'};
 const invite=await withMobileOwner(baseURL,async owner=>{
  const result=await owner.post('/api/admin/invites',{headers:{Origin:baseURL},data:{email:user.email,name:user.name,roles:['admin']}});
  expect(result.status()).toBe(200);return result.json() as Promise<{token:string}>;
 });
 const response=await page.request.post('/api/invites/accept',{headers:{Origin:baseURL},data:{...user,token:invite.token}});
 expect(response.status()).toBe(200);
 const newDevice=await browser.newContext({baseURL}),second=await newDevice.newPage();
 const button=(p:Page,name:string)=>p.getByRole('button',{name,exact:true});
 const status=(p:Page)=>p.getByRole('status',{name:'Current end save status'});
 const login=async(p:Page)=>{
  await p.goto('/');await p.getByLabel('Email',{exact:true}).fill(user.email);
  await p.getByLabel('Password',{exact:true}).fill(user.password);await submitOnlineAuthentication(p);
  await button(p,'Start quick practice').click();
 };
 try{
  await login(page);
  await button(page,'Add archer').click();await button(page,'Bulk entry').click();
  await page.getByLabel('One guest per line').fill('Archer A');await button(page,'Add guests').click();
  await button(page,'Start scoring').click();
  await button(page,'4').click();await expect(status(page)).toContainText('Received by server');
  await login(second);
  await second.getByRole('button',{name:/Archer A.*Resume/}).click();
  await expect(button(second,'Arrow 1, 4')).toBeVisible();
  await context.setOffline(true);await button(page,'7').click();
  await expect(status(page)).toContainText('Saved on this device');
  await button(second,'9').click();await expect(status(second)).toContainText('Received by server');
  await context.setOffline(false);
  await expect(button(page,'Keep both practices')).toBeVisible({timeout:30000});
  await expect(button(page,'Arrow 2, 7')).toBeVisible();await button(page,'Keep both practices').click();
  await expect(status(page)).toContainText('Received by server');
  await button(page,'My practices').click();
  await expect(page.getByRole('button',{name:/Archer A.*Resume/})).toHaveCount(2);
  await page.getByRole('button',{name:/^Archer A.*Resume/}).click();
  await expect(button(page,'Arrow 2, 9')).toBeVisible();
  await button(page,'My practices').click();
  await page.getByRole('button',{name:/Copy.*Archer A.*Resume/}).click();
  await expect(button(page,'Arrow 2, 7')).toBeVisible();
  await expect(button(page,'Arrow 2, 9')).toHaveCount(0);
 }finally{await newDevice.close();}
});
