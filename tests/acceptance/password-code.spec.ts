import {expect,type Page} from '@playwright/test';
import {test as base} from '../empty-workspace';
import {submitOnlineAuthentication} from '../auth-browser';
import {roundOpening} from './password-reset-fixture';
import {startMailbox} from '../../scripts/local-mailbox.mjs';

type Mailbox=Awaited<ReturnType<typeof startMailbox>>;
const test=base.extend<{mailbox:Mailbox}>({
 mailbox:async({},use)=>{const mailbox=await startMailbox();await use(mailbox);await mailbox.close();},
 mailboxUrl:async({mailbox},use)=>use(mailbox.url),
});
// Codes and passwords are secrets, even synthetic ones.
test.use({trace:'off',screenshot:'off',video:'off',actionTimeout:15_000});

test('a member who forgot their password gets a code by email and keeps the scores on the device',async({page,context,emptyOrigin:origin,mailbox},info)=>{
 test.setTimeout(150_000);
 const touch=!!info.project.use.hasTouch,button=(name:string|RegExp)=>page.getByRole('button',{name,exact:true});
 const press=(name:string|RegExp)=>touch?button(name).tap():button(name).click(),field=(name:string)=>page.getByLabel(name,{exact:true});
 const heading=(name:string)=>page.getByRole('heading',{name,exact:true});
 const capture=async(name:string,view:Page=page)=>{
  expect(await view.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),name).toBeLessThanOrEqual(1);
  if(touch)expect(await view.locator('.login-form button').evaluateAll(all=>all.filter(el=>el.getBoundingClientRect().height<43.5).length),name).toBe(0);
  await view.screenshot({path:info.outputPath(name+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 const latest=()=>mailbox.messages()[0].text.match(/^\d{6}$/m)![0];
 const {member,entry}=await roundOpening(origin),next=crypto.randomUUID()+'-New7!';
 await page.goto(origin);
 // Leave one end on this device, scored offline before the password was forgotten.
 await field('Email').fill(member.email);await field('Password').fill(member.password);await submitOnlineAuthentication(page,'Sign in',false,touch);
 const keypad=page.getByRole('group',{name:'Arrow value keypad'}),open=button(/^(Open|Resume) scoring$/);
 await expect(open.or(keypad)).toBeVisible({timeout:18_000});if(await open.isVisible())await press(/^(Open|Resume) scoring$/);
 await expect(keypad).toBeVisible();await press('Entered order');
 const connection=page.locator('.connection');await (touch?connection.tap():connection.click());
 await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');await press('Close device status');
 await context.setOffline(true);
 for(const mark of ['9','8','7']){const key=keypad.getByRole('button',{name:mark,exact:true});await (touch?key.tap():key.click());}
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 await context.setOffline(false);await context.clearCookies();
 await page.reload();await expect(heading('Welcome back')).toBeVisible();

 await field('Email').fill(member.email);await press('Forgot your password?');
 await expect(heading('Forgot your password?')).toBeFocused();await expect(field('Email')).toHaveValue(member.email);
 await capture('email-step');
 await press('Email me a code');
 await expect(heading('Check your email')).toBeFocused();
 await expect.poll(()=>mailbox.messages().length).toBe(1);
 expect(mailbox.messages()[0]).toMatchObject({to:member.email,subject:'Your Open Nock password code'});
 await expect(button(/^Send a new code in \d+s$/)).toBeDisabled();
 await capture('code-step');
 const code=latest(),bad=code==='000000'?'111111':'000000';
 await field('Code from the email').fill(bad);await field('New password').fill(next);await field('New password again').fill(next+'x');
 await press('Save new password');await expect(page.getByRole('alert')).toHaveText('The two passwords don’t match.');
 await field('New password again').fill(next);await press('Save new password');
 await expect(page.getByRole('alert')).toContainText('That code didn’t work.');await expect(page.getByRole('alert')).toHaveCSS('color','rgb(156, 48, 42)');await capture('wrong-code');
 // Typed the way people read it out.
 await field('Code from the email').fill(code.slice(0,3)+' '+code.slice(3));await press('Save new password');
 await expect(heading('Password changed')).toBeFocused();await capture('changed');
 await press('Go to sign in');await expect(field('Email')).toHaveValue(member.email);await expect(field('Password')).toHaveValue('');

 await field('Password').fill(next);await submitOnlineAuthentication(page,'Sign in',false,touch);
 await expect(heading('Enter your old password')).toBeVisible();
 await field('Old password').fill(member.password);await press('Open saved work');
 await expect(page.locator('.topbar')).toBeVisible();
 await expect(page.getByRole('status',{name:'Password reset'})).toContainText('with a code sent to your email. If this wasn’t you, tell your club owner.');
 await expect.poll(async()=>((await (await page.request.get(origin+'/api/bootstrap')).json()) as {scores:{entryId:string;total:number}[]}).scores.filter(score=>score.entryId===entry.id).length,{timeout:30_000}).toBe(1);
});

test('the reply never says whether an address has an account, and the local mailbox shows the email',async({page,context,emptyOrigin:origin,mailbox},info)=>{
 const touch=!!info.project.use.hasTouch,press=async(name:string)=>{const b=page.getByRole('button',{name,exact:true});await (touch?b.tap():b.click());};
 const {member}=await roundOpening(origin);
 await page.goto(origin);const seen:string[]=[];
 for(const email of ['nobody@example.test',member.email]){
  await press('Forgot your password?');await page.getByLabel('Email',{exact:true}).fill(email);await press('Email me a code');
  await expect(page.getByRole('heading',{name:'Check your email'})).toBeVisible();
  seen.push((await page.locator('.login-form').innerText()).replace(email,'EMAIL').replace(/\d+s/,'Ns'));
  await press('Back to sign in');
 }
 expect(seen[0]).toBe(seen[1]);
 await expect.poll(()=>mailbox.messages().map(m=>m.to)).toEqual([member.email]);
 const inbox=await context.newPage();await inbox.goto(mailbox.url);
 const email=inbox.frameLocator('iframe');await expect(email.getByText('It works once and expires in 10 minutes.')).toBeVisible();
 expect(await email.locator('body').evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
 await inbox.screenshot({path:info.outputPath('email.png'),scale:'css'});
});
