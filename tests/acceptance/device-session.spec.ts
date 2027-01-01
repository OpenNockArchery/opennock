import {expect,request,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication,totp} from '../auth-browser';
import {reloadOffline} from '../offline-reload';

test.use({trace:'off',screenshot:'off',video:'off',actionTimeout:15_000});

function activate(control:Locator,touch=false){
 return touch?control.tap():control.click();
}
async function select(control:Locator,touch=false){
 if(touch)await control.tap();else await control.check();
 await expect(control).toBeChecked();
}

for(const remember of [false,true])test('online reload, real activity and sign-out with '+(remember?'14-day':'30-minute')+' sessions',async({emptyOrigin:origin,page,context},info)=>{
 await withMobileOwner(origin,async()=>{});
 await page.goto(origin);
 const shell=page.locator('.topbar'),password=page.getByLabel('Password',{exact:true});
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const login=async()=>{
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await password.fill(owner.password);
  const keep=page.getByRole('checkbox',{name:/Keep me signed in/});
  await expect(keep).not.toBeChecked();
  if(remember)await select(keep,info.project.use.hasTouch);
  await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
  await expect(shell).toBeVisible();
 };
 const expiry=async()=>{
  const cookie=(await context.cookies(origin)).find(c=>c.name.endsWith('session_token'));
  expect(cookie?.httpOnly).toBe(true);
  return cookie!.expires;
 };
 const ttl=remember?14*86400:1800;
 await login();
 const initial=await expiry();
 expect(Math.abs(initial-Date.now()/1000-ttl)).toBeLessThan(15);
 const stored=()=>page.evaluate(()=>!!localStorage.getItem('opennock.device.v1'));
 expect(await stored()).toBe(true);
 expect(await page.evaluate(value=>!JSON.stringify(localStorage).includes(value)&&!JSON.stringify(sessionStorage).includes(value),owner.password)).toBe(true);
 await page.reload();await expect(shell).toBeVisible();await expect(password).toHaveCount(0);
 const before=await expiry();
 await page.waitForTimeout(1200);
 for(const path of ['session','bootstrap','changes?after=0']){
  const res=await page.request.get(origin+'/api/'+path);
  expect(res.status()).toBe(200);
  expect('set-cookie' in res.headers()).toBe(false);
 }
 expect(await expiry()).toBe(before);
 const activity=page.waitForResponse(r=>r.url()===origin+'/api/device-session'&&r.request().postDataJSON()?.action==='activity',{timeout:12_000});
 // A mobile browser may not deliver Tab as a trusted input. Use the actual
 // device status control to exercise the touch path on those profiles.
 if(info.project.use.hasTouch)await page.locator('.connection').tap();
 else await page.keyboard.press('Tab');
 const renewed=await activity;
 if(info.project.use.hasTouch)await button('Close device status').tap();
 expect(renewed.status()).toBe(200);
 expect(renewed.headers()['cache-control']).toContain('no-store');
 expect(Object.keys(await renewed.json())).toEqual(['expiresAt']);
 expect(await expiry()).toBeGreaterThan(before);
 const other=await context.newPage();
 await other.goto(origin);await expect(other.locator('.topbar')).toBeVisible();
 await activate(button('Lock and sign out'),info.project.use.hasTouch);
 await expect(password).toBeVisible();
 await expect(other.getByLabel('Password',{exact:true})).toBeVisible();await other.close();
 expect(await stored()).toBe(false);
 await page.reload();await expect(password).toBeVisible();await expect(shell).toHaveCount(0);
 await login();
 // Losing a session cannot be bypassed with the ciphertext left on the browser.
 await context.clearCookies();await page.reload();
 await expect(password).toBeVisible();await expect(shell).toHaveCount(0);
 expect(await stored()).toBe(false);
});

test('signing in to a different account locks the previous tab and keeps the new session',async({emptyOrigin:origin,page,context},info)=>{
 await withMobileOwner(origin,async()=>{});
 const fresh=await context.newPage();
 await fresh.goto(origin);
 await activate(fresh.getByRole('button',{name:'Create an archer account'}),info.project.use.hasTouch);
 await fresh.getByLabel('Your name').fill('Second Archer');
 await fresh.getByLabel('Email',{exact:true}).fill('second@example.test');
 await fresh.getByLabel('Password',{exact:true}).fill(crypto.randomUUID()+'9Ts!');
 await select(fresh.getByRole('checkbox',{name:/18 or older/}),info.project.use.hasTouch);
 await page.goto(origin);
 await page.getByLabel('Email',{exact:true}).fill(owner.email);
 const password=page.getByLabel('Password',{exact:true});
 await password.fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
 await expect(page.locator('.topbar')).toBeVisible();
 await context.clearCookies();
 await activate(fresh.getByRole('button',{name:'Create account',exact:true}),info.project.use.hasTouch);
 await expect(fresh.locator('.topbar')).toBeVisible();
 await expect(password).toBeVisible();
 expect(await page.evaluate(()=>!!localStorage.getItem('opennock.device.v1'))).toBe(true);
 await fresh.reload();await expect(fresh.locator('.topbar')).toBeVisible();
 const data=await (await fresh.request.get(origin+'/api/bootstrap')).json();
 expect(data.user.name).toBe('Second Archer');
 await fresh.close();
});

test('an offline restart needs the password and a revoked session locks on reconnection',async({emptyOrigin:origin,page,context},info)=>{
 await withMobileOwner(origin,async()=>{});
 await page.goto(origin);
 const email=page.getByLabel('Email',{exact:true}),password=page.getByLabel('Password',{exact:true});
 const shell=page.locator('.topbar');
 await email.fill(owner.email);await password.fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
 await activate(page.locator('.connection'),info.project.use.hasTouch);
 await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Ready to work offline');
 await activate(page.getByRole('button',{name:'Close device status'}),info.project.use.hasTouch);
 await context.setOffline(true);
 await reloadOffline(page);
 await expect(password).toBeVisible();await expect(shell).toHaveCount(0);
 await email.fill(owner.email);await password.fill(owner.password);
 await activate(page.getByRole('button',{name:'Sign in',exact:true}),info.project.use.hasTouch);
 await expect(shell).toBeVisible();
 await context.clearCookies();await context.setOffline(false);
 await expect(password).toBeVisible({timeout:10000});await expect(shell).toHaveCount(0);
 expect(await page.evaluate(()=>localStorage.getItem('opennock.device.v1')===null)).toBe(true);
});

test('a second online sign-in to the same account replaces the previous browser session',async({emptyOrigin:origin,page,context},info)=>{
 await withMobileOwner(origin,async()=>{});
 const fresh=await context.newPage();
 await Promise.all([page.goto(origin),fresh.goto(origin)]);
 for(const tab of [page,fresh]){
  await tab.getByLabel('Email',{exact:true}).fill(owner.email);
  await tab.getByLabel('Password',{exact:true}).fill(owner.password);
  const started=tab.waitForResponse(response=>response.url()===origin+'/api/device-session'&&response.request().postDataJSON()?.action==='start',{timeout:15_000});
  await submitOnlineAuthentication(tab,'Sign in',false,!!info.project.use.hasTouch);
  expect((await started).status()).toBe(200);
  await expect(tab.locator('.topbar')).toBeVisible();
 }
 await expect(page.getByLabel('Password',{exact:true})).toBeVisible();
 await fresh.reload();
 await expect(fresh.locator('.topbar')).toBeVisible();
 await fresh.close();
});

// Confirming an authenticator replaces the server session. The app signs out
// cleanly and says why, even if the device has locked or the answer is lost.
for(const answer of ['arrives','arrives after the device locks','is lost'])test('turning on an authenticator asks for a new sign-in when the answer '+answer,async({emptyOrigin:origin,page,context},info)=>{
 await withMobileOwner(origin,async()=>{});
 const touch=!!info.project.use.hasTouch,button=(name:string)=>page.getByRole('button',{name,exact:true}),password=page.getByLabel('Password',{exact:true});
 const press=(control:Locator)=>activate(control,touch),shell=page.locator('.topbar');
 await page.goto(origin);await page.getByLabel('Email',{exact:true}).fill(owner.email);await password.fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,touch);await expect(shell).toBeVisible();
 if(!await button('Account security').isVisible())await press(button('Toggle navigation'));
 await press(button('Account security'));
 await page.getByLabel('Current password',{exact:true}).fill(owner.password);
 const enabling=page.waitForResponse(r=>r.url().endsWith('/api/auth/two-factor/enable'));
 await press(button('Set up authenticator'));
 const {totpURI}=await (await enabling).json() as {totpURI:string};
 await select(page.getByLabel('I saved my recovery codes privately.'),touch);

 // Hold requests inside the page. WebKit does not route them behind a service worker.
 await page.evaluate(()=>{
  const w=window as any,send=window.fetch;w.syncs=0;
  window.fetch=async(...args)=>{
   const url=String(args[0]);
   // A sync on its way would be refused once the session is replaced, so it is stopped first.
   if(url.startsWith('/api/changes')&&++w.syncs===1)return new Promise<Response>((_,reject)=>{
    args[1]?.signal?.addEventListener('abort',()=>{w.stopped=true;reject(new DOMException('Stopped','AbortError'));});
   });
   const response=await send(...args);
   if(url.endsWith('/two-factor/verify-totp')&&response.ok){w.confirmed=true;await new Promise<void>((resolve,reject)=>{w.deliver=resolve;w.lose=()=>reject(new TypeError('Lost'));});}
   return response;
  };
 });
 await expect.poll(()=>page.evaluate(()=>(window as any).syncs as number)).toBe(1);
 await page.getByLabel('Authenticator code',{exact:true}).fill(totp(totpURI));await press(button('Confirm authenticator'));
 await expect.poll(()=>page.evaluate(()=>!!(window as any).confirmed)).toBe(true);
 expect(await page.evaluate(()=>(window as any).stopped)).toBe(true);
 // Use the new session on its own. This browser's sign-out marker would hide that it is still live.
 const Cookie=(await context.cookies(origin)).map(c=>c.name+'='+c.value).join('; '),api=await request.newContext({extraHTTPHeaders:{Cookie}});
 const signedIn=async()=>!!(await (await api.get(origin+'/api/auth/get-session')).json())?.user;
 expect(await signedIn()).toBe(true);
 if(answer==='arrives after the device locks'){
  // The old session has ended, so the next session check locks the device.
  const refused=page.waitForResponse(r=>r.url()===origin+'/api/device-session'&&r.status()===401);
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));await refused;await expect(password).toBeVisible();
 }
 await page.evaluate(lost=>{const w=window as any;if(lost)w.lose();else w.deliver();},answer==='is lost');
 await expect(password).toBeVisible();await expect(shell).toHaveCount(0);
 if(answer==='arrives')await expect(page.getByText('Your authenticator is on. Sign in with your password and a new code.',{exact:true})).toBeVisible();
 if(answer==='is lost')await expect(page.getByText('The connection dropped while your code was checked.',{exact:false})).toBeVisible();
 await expect.poll(signedIn).toBe(false);await api.dispose();
 await page.reload();await expect(password).toBeVisible();await expect(shell).toHaveCount(0);

 await page.getByLabel('Email',{exact:true}).fill(owner.email);await password.fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,touch);
 await expect(page.getByRole('heading',{name:'Verify your sign-in',exact:true})).toBeVisible();
 await page.getByLabel('Authenticator code',{exact:true}).fill(totp(totpURI));
 await submitOnlineAuthentication(page,'Verify',true,touch);await expect(shell).toBeVisible();
 await page.reload();await expect(shell).toBeVisible();await expect(password).toHaveCount(0);
});

test('a first sign-in works when the browser wrongly reports that it is offline',async({emptyOrigin:origin,browser},info)=>{
 await withMobileOwner(origin,async()=>{});
 const {hasTouch,isMobile,viewport,userAgent,deviceScaleFactor}=info.project.use;
 const context=await browser.newContext({hasTouch,isMobile,viewport,userAgent,deviceScaleFactor});
 try{
  const page=await context.newPage(),shell=page.locator('.topbar'),signIn=page.getByRole('button',{name:'Sign in',exact:true});
  await page.goto(origin);
  await page.getByLabel('Email',{exact:true}).fill(owner.email);await page.getByLabel('Password',{exact:true}).fill(owner.password);
  // Really offline, a new device has nothing to open and says what to do.
  await context.setOffline(true);await activate(signIn,!!hasTouch);
  await expect(page.getByRole('alert')).toHaveText('Connect to the internet to sign in on this device for the first time.');
  await context.setOffline(false);
  await page.evaluate(()=>Object.defineProperty(navigator,'onLine',{configurable:true,get:()=>false}));
  await activate(signIn,!!hasTouch);await expect(shell).toBeVisible();
 }finally{await context.close();}
});

test('a device left alone offline locks and gives back its unsent work',async({emptyOrigin:origin,page,context},info)=>{
 const touch=!!info.project.use.hasTouch,shell=page.locator('.topbar'),password=page.getByLabel('Password',{exact:true});
 await withMobileOwner(origin,async()=>{});
 await page.goto(origin);await page.getByLabel('Email',{exact:true}).fill(owner.email);await password.fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,touch);await expect(shell).toBeVisible();
 await expect.poll(()=>page.evaluate(()=>!!navigator.serviceWorker.controller)).toBe(true);
 // Offline with no session record, as after a sign-in that lost its connection.
 await context.setOffline(true);await page.evaluate(()=>localStorage.removeItem('opennock.device.v1'));
 await reloadOffline(page);await page.clock.install();
 const unlock=async()=>{
  await page.getByLabel('Email',{exact:true}).fill(owner.email);await password.fill(owner.password);
  await activate(page.getByRole('button',{name:'Sign in',exact:true}),touch);await expect(shell).toBeVisible();
 };
 const work=()=>page.evaluate(()=>new Promise<number[]>((resolve,reject)=>{
  const open=indexedDB.open('opennock-private-v1');open.onerror=()=>reject(open.error);
  open.onsuccess=()=>{const names=['records','operations','drafts'],tx=open.result.transaction(names),counts=names.map(name=>tx.objectStore(name).count());tx.oncomplete=()=>{open.result.close();resolve(counts.map(item=>item.result));};};
 }));
 await unlock();
 // One arrow is saved here, and the device then refuses to save the next one.
 const press=(name:string)=>activate(page.getByRole('button',{name,exact:true}),touch),arrow=(value:string)=>activate(page.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:value,exact:true}),touch);
 const status=page.getByRole('status',{name:'Current end save status'});
 await press('Start quick practice');await press('Me');await press('Start scoring');
 await arrow('9');await expect(status).toContainText('Saved on this device');
 const before=await work();expect(before[2]).toBeGreaterThan(0);
 await page.evaluate(()=>{const put=IDBObjectStore.prototype.put;IDBObjectStore.prototype.put=function(){throw new DOMException('Full','QuotaExceededError');};Object.assign(window,{allowSaves:()=>{IDBObjectStore.prototype.put=put;}});});
 await arrow('7');await expect(status).toContainText('Save failed');
 await page.clock.fastForward('11:59:00');await expect(shell).toBeVisible();
 await activate(page.locator('.connection'),touch);await activate(page.getByRole('button',{name:'Close device status',exact:true}),touch);
 await page.clock.fastForward('11:59:00');await expect(shell).toBeVisible();
 await page.clock.fastForward('02:00');await expect(password).toBeVisible();await expect(shell).toHaveCount(0);
 expect(await work()).toEqual(before);await page.evaluate(()=>(window as unknown as {allowSaves():void}).allowSaves());
 await unlock();await press('Start quick practice');await activate(page.locator('.quick-row').first(),touch);
 await expect(page.getByRole('button',{name:'Arrow 1, 9',exact:true})).toBeVisible();await expect(status).toContainText('Save failed');
 await press('Retry save');await expect(page.getByRole('button',{name:'Arrow 2, 7',exact:true})).toBeVisible();await expect(status).toContainText('Saved on this device');
});
