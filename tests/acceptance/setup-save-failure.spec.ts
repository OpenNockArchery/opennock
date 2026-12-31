import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';

test.use({trace:'off',screenshot:'off',video:'off'});
test('a failed save leaves the distance field ready for the rest of the number',async({page,emptyOrigin:origin},info)=>{
 page.setDefaultTimeout(16000);
 const press=async(target:Locator)=>info.project.use.hasTouch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const failSaves=(on:boolean)=>page.evaluate(on=>{
  const w=window as any;
  w.__transaction??=IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction=on?function(this:IDBDatabase,...args:any[]){
   if(args[1]==='readwrite')throw new DOMException('Device storage is unavailable','UnknownError');
   return w.__transaction.apply(this,args);
  } as any:w.__transaction;
 },on);
 await withMobileOwner(origin,async client=>{
  const added=await client.post('/api/admin/people',{headers:{Origin:origin},data:{item:{
   id:crypto.randomUUID(),name:'Sam Rivers',bowTypes:['Compound'],fields:{},coachIds:[],guardianIds:[],
  }}});
  expect(added.status()).toBe(200);
 });
 await page.goto(origin);
 await page.getByLabel('Email',{exact:true}).fill(owner.email);
 await page.getByLabel('Password',{exact:true}).fill(owner.password);
 await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
 await expect(page.locator('.topbar')).toBeVisible();
 await press(button('Set up a practice'));
 await press(button('Continue without a club'));
 await press(page.getByRole('checkbox',{name:'Sam Rivers',exact:true}));
 await press(button('Continue with 1 archer'));

 const guide=page.getByRole('region',{name:'Club setup guide'}),distance=guide.getByLabel('Distance',{exact:true});
 const failure=guide.getByRole('alert').filter({hasText:'Device storage is unavailable'});
 await expect(button('Start scoring')).toBeEnabled();
 await failSaves(true);
 await distance.focus();
 await page.keyboard.type('1');
 await expect(failure).toBeVisible();
 await expect(distance).toBeFocused();
 await failSaves(false);
 await page.keyboard.type('8');
 await expect(distance).toHaveValue('18');
 await expect(failure).toHaveCount(0);

 // A save that fails after a newer edit is out of date, so it says nothing.
 await distance.fill('');
 await page.evaluate(()=>{const w=window as any,encrypt=SubtleCrypto.prototype.encrypt;let first=true;
  SubtleCrypto.prototype.encrypt=async function(this:SubtleCrypto,...args:any[]){
   if(first){first=false;await new Promise<void>(resolve=>{w.__failSave=resolve;});throw new DOMException('Device storage is unavailable','UnknownError');}
   return encrypt.apply(this,args as any);
  } as any;});
 await page.keyboard.type('1');await page.waitForFunction(()=>!!(window as any).__failSave);
 await page.keyboard.type('8');await page.evaluate(()=>(window as any).__failSave());
 // The newer edit is stored after the failed one, so wait for it before looking.
 await page.waitForTimeout(300);
 await expect(distance).toBeFocused();await expect(distance).toHaveValue('18');await expect(failure).toHaveCount(0);

 // Nobody is typing after a button press, so the reason still takes focus.
 await failSaves(true);
 await press(button('Edit archers'));
 await expect(failure).toBeFocused();
 await failSaves(false);
 await press(button('Continue with 1 archer'));
 await expect(distance).toHaveValue('18');
 await expect(button('Start scoring')).toBeEnabled();
});
