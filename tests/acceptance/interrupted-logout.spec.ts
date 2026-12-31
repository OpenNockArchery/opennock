import {expect} from '@playwright/test';
import {test} from '../empty-workspace';
import {submitOnlineAuthentication} from '../auth-browser';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {signOutCookie,signOutHeader} from '../../src/domain/logout';

test.use({trace:'off',screenshot:'off',video:'off'});

test('a lost sign-out response survives a closed page, without signing out a later session',async({page,context,emptyOrigin:origin,hasTouch})=>{
 await withMobileOwner(origin,async()=>{});
 const login=async(tab:typeof page)=>{
  await tab.getByLabel('Email',{exact:true}).fill(owner.email);
  await tab.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(tab,'Sign in',false,hasTouch);
  await expect(tab.locator('.topbar')).toBeVisible();
 };
 await page.goto(origin);
 await login(page);
 const path=origin+'/api/logout';
 // The service worker can take control before this request in WebKit.
 // Drop the completed response at the app boundary on every engine.
 const first=page.waitForResponse(path,{timeout:15_000});
 await page.evaluate(target=>{
  const send=window.fetch.bind(window);
  window.fetch=async(input,init)=>{
   const response=await send(input,init);
   if(response.url===target)throw new TypeError('Connection lost after sign-out.');
   return response;
  };
 },path);
 const exit=page.getByRole('button',{name:'Lock and sign out'});
 if(hasTouch)await exit.tap();else await exit.click();
 await expect(page.getByLabel('Password',{exact:true})).toBeVisible();
 const response=await first;
 expect(response.status()).toBe(200);
 const lost=await response.request().headerValue(signOutHeader);
 expect(!!lost&&await response.headerValue(signOutHeader)===lost).toBe(true);
 const hasMarker=async()=>(await context.cookies(origin)).some(c=>c.name===signOutCookie('http:')&&c.value===lost);
 expect(await hasMarker()).toBe(true);
 await page.close();

 // Make a new tab in the same browser, with neither a page nor a retry timer left.
 const reopened=await context.newPage();
 const retry=reopened.waitForResponse(path);
 await reopened.goto(origin);
 const ack=await retry;
 expect(ack.ok()&&await ack.headerValue(signOutHeader)===lost).toBe(true);
 await expect(reopened.getByLabel('Password',{exact:true})).toBeVisible();
 expect(await reopened.getByLabel('Email',{exact:true}).inputValue()==='').toBe(true);
 expect(await hasMarker()).toBe(false);
 expect(await reopened.evaluate(()=>!localStorage.getItem('opennock.lock.v1')&&!localStorage.getItem('opennock.device.v1'))).toBe(true);
 expect((await reopened.request.get(origin+'/api/bootstrap')).status()).toBe(401);
 await login(reopened);
 const stale=await reopened.request.post(path,{headers:{Origin:origin,[signOutHeader]:lost!},data:{}});
 expect(stale.status()).toBe(409);
 await reopened.reload();
 await expect(reopened.locator('.topbar')).toBeVisible();
 expect((await reopened.request.get(origin+'/api/bootstrap')).status()).toBe(200);
});
