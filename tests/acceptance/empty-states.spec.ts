import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';

test.use({trace:'off',screenshot:'off',video:'off'});
test('empty results and check-in lead to personal history, setup and events',async({page,emptyOrigin:origin},info)=>{
 const press=async(target:Locator)=>info.project.use.hasTouch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const main=page.getByRole('main');
 const navigate=async(name:string)=>{
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name,exact:true}));
 };
 const capture=async(file:string)=>{
  await expect(main.getByRole('combobox')).toHaveCount(0);
  await expect(main.getByRole('searchbox')).toHaveCount(0);
  await expect(main.getByRole('textbox')).toHaveCount(0);
  await expect(button('Refresh')).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  if(info.project.use.hasTouch)await page.waitForTimeout(350);
  await page.screenshot({path:info.outputPath(file+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await withMobileOwner(origin,async()=>{});
 await page.goto(origin);
 await page.getByLabel('Email',{exact:true}).fill(owner.email);
 await page.getByLabel('Password',{exact:true}).fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
 await expect(page.locator('.topbar')).toBeVisible();
 await navigate('Results');
 await expect(main.getByRole('heading',{name:'No event results yet'})).toBeVisible();
 await capture('24-results');
 await press(button('View my shooting'));
 await expect(main.getByRole('heading',{name:'My shooting',exact:true})).toBeVisible();
 await navigate('Results');await press(button('Set up a practice'));
 await expect(main.getByRole('region',{name:'Club setup guide'})).toBeVisible();
 await navigate('Check-in');
 await expect(main.getByRole('heading',{name:'No events to check in'})).toBeVisible();
 await capture('25-check-in');
 await press(button('Open events'));
 await expect(main.getByRole('heading',{name:'Events',exact:true})).toBeVisible();
});
