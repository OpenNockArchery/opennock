import {createHmac} from 'node:crypto';
import {expect,type APIRequestContext,type Page} from '@playwright/test';

/** Fixture owners are reused across independent journeys. Only retry an
 * explicitly rejected login, and honor the same short server deadline. */
export async function postFixtureLogin(client:APIRequestContext,options:Parameters<APIRequestContext['post']>[1]){
  for(let attempt=0;attempt<2;attempt++){
    const response=await client.post('/api/login',options);
    if(response.status()!==429)return response;
    const seconds=Number(response.headers()['retry-after']);
    expect(seconds,'Fixture login cooldown must be bounded and explicit').toBeGreaterThan(0);
    expect(seconds,'A long account lockout is not a fixture retry').toBeLessThanOrEqual(10);
    if(attempt===1)return response;
    await new Promise(resolve=>setTimeout(resolve,seconds*1000+100));
  }
  throw Error('Authentication fixture did not produce a response.');
}

/** Repeated same-account security journeys intentionally encounter the short
 * account limit. Perform the next explicit submission only after its displayed
 * deadline. Never disable admission or retry a login with an uncertain result. */
export async function submitOnlineAuthentication(page:Page,buttonName='Sign in',factor=false,touch=false,online=false){
  const button=page.getByRole('button',{name:buttonName,exact:true});
  const click=()=>touch?button.tap():button.click();
  // `online` is for a page whose browser wrongly reports that it is offline.
  if(!online&&!await page.evaluate(()=>navigator.onLine)){await click();return;}
  for(let attempt=0;attempt<2;attempt++){
    const pending=page.waitForResponse(response=>response.request().method()==='POST'&&(factor?new URL(response.url()).pathname.startsWith('/api/auth/two-factor/verify-'):new URL(response.url()).pathname==='/api/login'));
    await click();const response=await pending;
    if(response.status()!==429)return;
    const seconds=Number(response.headers()['retry-after']);
    expect(seconds,'Short account cooldown must remain explicit').toBeGreaterThan(0);
    expect(seconds,'A long account lockout is not a fixture retry').toBeLessThanOrEqual(10);
    // The unified sign-in action remains available for a prepared device's
    // local unlock. Only MFA must disable the action during online cooldown.
    if(factor)await expect(button).toBeDisabled();
    await page.waitForTimeout(seconds*1000+100);
    if(await page.locator('.topbar').isVisible())return;
    // The application adds bounded jitter to the server deadline. A normal
    // Sign in button remains enabled for offline unlock during that interval,
    // so button enabled alone does not mean another online attempt is due.
    await expect(page.getByText(/^Online sign-in can be retried in \d+ seconds\.$/)).toHaveCount(0,{timeout:15_000});
    await expect(button).toBeEnabled({timeout:15_000});
  }
  throw Error('Authentication remained throttled after the confirmed server cooldown.');
}

/** The current code for a synthetic authenticator. */
export function totp(uri:string){
  const params=new URL(uri).searchParams,alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits='';
  for(const char of params.get('secret')!.toUpperCase().replace(/=+$/,'')){
    const value=alphabet.indexOf(char);if(value<0)throw Error('Invalid synthetic TOTP secret');
    bits+=value.toString(2).padStart(5,'0');
  }
  const secret=Buffer.from(Array.from({length:Math.floor(bits.length/8)},(_,i)=>parseInt(bits.slice(i*8,i*8+8),2)));
  const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/1000/Number(params.get('period')??30))));
  const digest=createHmac((params.get('algorithm')??'SHA1').toLowerCase(),secret).update(counter).digest();
  const offset=digest[digest.length-1]&15,digits=Number(params.get('digits')??6);
  return ((digest.readUInt32BE(offset)&0x7fffffff)%10**digits).toString().padStart(digits,'0');
}
