import {expect,test} from '@playwright/test';

// The hosted account page. Its service runs only on the identity origin, so these
// replies stand in for it; tests/hosted-password-codes-*.test.ts cover the service.
const email='mia@example.test',query='client_id=synthetic-club&state=synthetic&sig=synthetic';

test('someone signing in to a club can reset their account password and carry on',async({page},info)=>{
 const touch=!!info.project.use.hasTouch,posts:{path:string;body:Record<string,unknown>}[]=[];let refuse=true;
 await page.route('**/api/hosted/session',route=>route.fulfill({json:{user:null,signupEnabled:true,canCreateWorkspace:false,passwordEmail:true}}));
 await page.route('**/api/hosted/password-code**',route=>{
  const path=new URL(route.request().url()).pathname;posts.push({path,body:route.request().postDataJSON()});
  if(path.endsWith('/redeem')&&refuse){refuse=false;return route.fulfill({status:400,json:{error:'That code didn’t work. Use the one in the newest email, or ask for a new code.'}});}
  return route.fulfill({json:path.endsWith('/redeem')?{ok:true,signedOut:false}:{ok:true}});
 });
 await page.route('**/api/auth/sign-in/email',route=>{posts.push({path:'/api/auth/sign-in/email',body:route.request().postDataJSON()});return route.fulfill({json:{}});});
 await page.route('**/api/auth/oauth2/authorize**',route=>route.fulfill({contentType:'text/html',body:'<h1>Back to the club</h1>'}));
 const press=(name:string)=>{const button=page.getByRole('button',{name,exact:true});return touch?button.tap():button.click();},field=(name:string)=>page.getByLabel(name,{exact:true});
 const capture=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),name).toBeLessThanOrEqual(1);
  if(touch)expect(await page.locator('.login-form button').evaluateAll(all=>all.filter(el=>el.getBoundingClientRect().height<43.5).length),name).toBe(0);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await page.goto('/account/sign-in?'+query);
 await field('Email').fill(email);await capture('account-sign-in');await press('Forgot your password?');
 await expect(page.getByRole('heading',{name:'Forgot your password?',exact:true})).toBeFocused();await expect(field('Email')).toHaveValue(email);
 await press('Email me a code');await expect(page.getByRole('heading',{name:'Check your email',exact:true})).toBeFocused();
 await field('Code from the email').fill('123 456');await field('New password').fill('synthetic-New7!');await field('New password again').fill('synthetic-New7!');
 await press('Save new password');await expect(page.getByRole('alert')).toContainText('That code didn’t work.');await capture('account-wrong-code');
 await press('Save new password');await expect(page.getByRole('heading',{name:'Password changed',exact:true})).toBeFocused();
 await expect(page.getByText('Other devices may stay signed in for up to 15 minutes.')).toBeVisible();await expect(page.getByText('Your password for this device hasn’t changed.')).toBeVisible();
 await capture('account-changed');await press('Go to sign in');
 await expect(field('Email')).toHaveValue(email);await field('Account password').fill('synthetic-New7!');await press('Sign in');
 await expect(page.getByRole('heading',{name:'Back to the club',exact:true})).toBeVisible();expect(new URL(page.url()).search).toBe('?'+query);
 expect(posts.map(post=>post.path)).toEqual(['/api/hosted/password-code','/api/hosted/password-code/redeem','/api/hosted/password-code/redeem','/api/auth/sign-in/email']);
 expect(posts[2].body).toEqual({email,code:'123456',password:'synthetic-New7!'});
 // The signed query is old by now, so sign-in must not send it.
 expect(posts[3].body.oauth_query||'').toBe('');
});

test('someone who hasn’t confirmed their email can ask for the link again',async({page},info)=>{
 const touch=!!info.project.use.hasTouch,asked:unknown[]=[];
 await page.route('**/api/hosted/session',route=>route.fulfill({json:{user:null,signupEnabled:true,canCreateWorkspace:false,passwordEmail:true}}));
 await page.route('**/api/hosted/confirmation',route=>{asked.push(route.request().postDataJSON());return route.fulfill({json:{ok:true}});});
 await page.route('**/api/auth/sign-in/email',route=>route.fulfill({status:403,json:{message:'Email not verified',code:'EMAIL_NOT_VERIFIED'}}));
 await page.route('**/api/auth/sign-up/email',route=>route.fulfill({json:{user:{id:'synthetic'}}}));
 const press=(name:string)=>{const button=page.getByRole('button',{name,exact:true});return touch?button.tap():button.click();},field=(name:string)=>page.getByLabel(name,{exact:true});
 const capture=async(name:string)=>{
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),name).toBeLessThanOrEqual(1);
  if(touch)expect(await page.locator('.login-form button').evaluateAll(all=>all.filter(el=>el.getBoundingClientRect().height<43.5).length),name).toBe(0);
  await page.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await page.goto('/account/sign-in');await field('Email').fill(email);await field('Account password').fill('synthetic-New7!');await press('Sign in');
 await expect(page.getByRole('alert')).toContainText('Confirm your email before you sign in.');await press('Send the email again');
 await expect(page.getByRole('status')).toContainText('look for a new email');await expect(page.getByRole('button',{name:/^Send it again in \d+s$/})).toBeDisabled();await capture('account-unconfirmed');
 await press('Create an adult account');await field('Your name').fill('Mia Member');await field('Email').fill(email);await field('Account password').fill('synthetic-New7!');await press('Create account');
 await expect(page.getByText('Open the link in your email to confirm your account')).toBeVisible();await press('Send the email again');await expect(page.getByText('look for a new email')).toBeVisible();await capture('account-confirm-sent');
 expect(asked).toEqual([{email},{email}]);
});

test('the shared account page opens the club’s own sign-in where shared sign-in is off',async({page})=>{
 for(const path of ['/account','/account/sign-in','/account/security']){
  await page.goto(path);await expect(page).toHaveURL(/^https?:\/\/[^/]+\/$/);
  await expect(page.locator('.login-form h2')).toHaveText(/^(Sign in|Create your account)$/);
 }
});
