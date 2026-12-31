import {expect,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import {submitOnlineAuthentication} from '../auth-browser';
import {owner} from '../mobile/owner-fixture';
import type {Bundle} from '../../src/server/portability';
import {roundOpening} from './password-reset-fixture';

test.use({trace:'off',screenshot:'off',video:'off',actionTimeout:15_000});

test('an administrator changes a member’s access, removes them without losing a waiting score, and restores them',
async({page,context,browser,emptyOrigin:origin,viewport,hasTouch,isMobile,userAgent,deviceScaleFactor},info)=>{
 const {member,entry}=await roundOpening(origin);
 const press=(view:Page,name:string)=>{const button=view.getByRole('button',{name,exact:true});return hasTouch?button.tap():button.click();};
 const nav=async(view:Page,name:string)=>{if(await view.getByRole('button',{name:'Toggle navigation'}).isVisible())await press(view,'Toggle navigation');await press(view,name);};
 const signIn=async(view:Page,who:{email:string;password:string})=>{
  await view.getByLabel('Email',{exact:true}).fill(who.email);await view.getByLabel('Password',{exact:true}).fill(who.password);
  await submitOnlineAuthentication(view,'Sign in',false,!!hasTouch);
 };
 const errors:string[]=[],shot=async(view:Page,name:string)=>{
  expect(await view.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth),name).toBeLessThanOrEqual(1);
  await view.screenshot({path:info.outputPath(name+'.png'),fullPage:true,animations:'disabled',scale:'css'});
 };
 const clubContext=await browser.newContext({viewport,hasTouch,isMobile,userAgent,deviceScaleFactor});
 try{
  // The member scores one end without a connection.
  await page.goto(origin);await signIn(page,member);await expect(page.locator('.topbar')).toBeVisible();
  const start=page.getByRole('button',{name:/^(Open|Resume) scoring$/}),keypad=page.getByRole('group',{name:'Arrow value keypad'});
  await expect(start.or(keypad)).toBeVisible();if(await start.isVisible())await (hasTouch?start.tap():start.click());
  await expect(keypad).toBeVisible();await context.setOffline(true);
  for(const symbol of ['10','9','8']){const key=keypad.getByRole('button',{name:symbol,exact:true});await (hasTouch?key.tap():key.click());}
  const saved=page.getByRole('status',{name:'Current end save status'});await expect(saved).toContainText('Saved on this device');

  const club=await clubContext.newPage();club.on('pageerror',error=>errors.push(error.message));
  await club.goto(origin);await signIn(club,owner);await expect(club.locator('.topbar')).toBeVisible();
  await nav(club,'Clubs');await press(club,'Invitations');
  const members=club.getByRole('region',{name:'Members',exact:true}),current=members.getByRole('list',{name:'Current members'});
  const row=current.getByRole('listitem').filter({hasText:member.email}),mine=current.getByRole('listitem').filter({hasText:owner.email});
  await expect(row).toContainText('Scorer');await expect(mine).toContainText('Club owner · You');await expect(mine.getByRole('button')).toHaveCount(0);
  await members.scrollIntoViewIfNeeded();await shot(club,'01-members');

  // By keyboard: open, see what a choice does, back out, then save another.
  const open=row.getByRole('button',{name:'Change access for '+member.name,exact:true});
  await open.focus();await club.keyboard.press('Enter');
  await expect(row.getByRole('heading',{name:'Change access for '+member.name})).toBeFocused();
  await expect(row.getByRole('button',{name:'Save access'})).toBeDisabled();
  await row.getByRole('checkbox',{name:'Coach',exact:true}).press('Space');
  await row.getByRole('checkbox',{name:'Scorer',exact:true}).press('Space');
  await expect(row.getByRole('status')).toContainText('Their scoring assignments will end.');await shot(club,'02-change-access');
  await row.getByRole('button',{name:'Cancel'}).press('Enter');await expect(open).toBeFocused();
  await expect(row).toContainText('Scorer');
  await open.press('Enter');await row.getByRole('checkbox',{name:'Coach',exact:true}).press('Space');await row.getByRole('button',{name:'Save access'}).press('Enter');
  const outcome=members.locator('.member-result');
  await expect(outcome).toHaveText(`Access saved for ${member.name}.`);await expect(outcome).toBeFocused();await expect(row).toContainText('Scorer, Coach');

  await press(club,'Remove '+member.name);
  await expect(row.getByRole('group',{name:`Remove ${member.name}?`})).toContainText('Their scores stay in the club’s records.');await shot(club,'03-remove');
  await press(club,'Remove member');await expect(outcome).toHaveText(member.name+' was removed.');
  await expect(row).toHaveCount(0);
  const removed=members.getByRole('list',{name:'Removed members'}).getByRole('listitem').filter({hasText:member.email});
  await expect(removed).toBeVisible();await shot(club,'04-removed');

  // Back online, the member can't get in and the score stays on the device.
  await context.setOffline(false);
  await expect(page.getByLabel('Password',{exact:true})).toBeVisible({timeout:40_000});
  await signIn(page,member);await expect(page.getByRole('alert')).toBeVisible();await expect(page.locator('.topbar')).toHaveCount(0);
  const operations=async()=>(await (await clubContext.request.get(origin+'/api/export')).json() as Bundle).operations;
  expect(await operations()).toHaveLength(0);

  await press(club,'Restore access for '+member.name);await expect(outcome).toHaveText(member.name+' can sign in again.');
  await expect(row).toContainText('Scorer, Coach');
  await signIn(page,member);await expect(page.locator('.topbar')).toBeVisible();
  await expect.poll(async()=>(await operations()).length,{timeout:30_000}).toBe(3);
  const {scores}=(await (await clubContext.request.get(origin+'/api/export')).json() as Bundle).collections as {scores:{entryId:string;actorId:string;marks:{symbol:string}[]}[]};
  expect(scores.map(s=>[s.entryId,s.actorId,s.marks.map(m=>m.symbol).join()])).toEqual([[entry.id,member.id,'10,9,8']]);
  expect(errors).toEqual([]);
 }finally{await clubContext.close();}
});
