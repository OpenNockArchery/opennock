import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';

test.use({trace:'off',screenshot:'off',video:'off'});

test('find a guest, edit a membership and review system health from Clubs',async({page,emptyOrigin:origin},info)=>{
 const press=(target:Locator)=>info.project.use.hasTouch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const capture=async(file:string)=>{
  if(info.project.use.hasTouch)await page.waitForTimeout(320);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath(file+'.png'),fullPage:true,scale:'css',animations:'disabled'});
 };
 await withMobileOwner(origin,async admin=>{
  const {generation}=await (await admin.get(origin+'/api/bootstrap')).json();
  const club=await admin.post(origin+'/api/clubs',{headers:{Origin:origin},data:{
   id:crypto.randomUUID(),commandId:crypto.randomUUID(),expectedVersion:0,expectedGeneration:generation,
   definition:{name:'Sage Archery',active:true},reason:'Roster test'}});
  expect(club.ok()).toBe(true);
 });
 await page.goto(origin);
 await expect(button('Create an archer account')).toBeVisible();
 await capture('29-login');
 await page.getByLabel('Email',{exact:true}).fill(owner.email);
 await page.getByLabel('Password',{exact:true}).fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
 await press(button('Start quick practice'));
 await press(button('Add archer'));
 await page.getByRole('searchbox',{name:'Find an archer'}).fill('Alex');
 await expect(button('Add guest')).toBeEnabled();
 await capture('30-guest');
 await press(button('Add guest'));
 await expect(page.getByRole('group',{name:'Selected archers'}).getByRole('textbox')).toHaveValue('Alex');
 if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
 await press(button('Clubs'));
 await press(button('Sage Archery'));
 await press(button('Add archer'));
 const add=page.getByRole('form',{name:'Add archer',exact:true});
 await add.getByLabel('Archer name',{exact:true}).fill('Riley');
 await add.getByRole('combobox',{name:'Bow type',exact:true}).selectOption('Recurve');
 await capture('31-new-archer');
 await press(add.getByRole('button',{name:'Add archer',exact:true}));
 await expect(button('Edit membership for Riley')).toBeVisible();
 await expect(add).toHaveCount(0);
 await expect(page.getByRole('form',{name:'Membership dates'})).toHaveCount(0);
 await capture('32-roster');
 await press(button('Edit membership for Riley'));
 await expect(page.getByRole('form',{name:'Membership dates'})).toBeVisible();
 await capture('33-membership');
 await press(button('Advanced settings'));
 await press(button('System health'));
 await expect(page.getByRole('heading',{name:/^Status /})).toBeVisible();
 await capture('34-health');
});
