import {expect,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';

test.use({trace:'off',screenshot:'off',video:'off'});
test('workspace Back, Forward, logo, reload and a fresh sign-in keep their own place',async({page,emptyOrigin:origin},info)=>{
 await withMobileOwner(origin,async admin=>{
  const {generation}=await (await admin.get(origin+'/api/bootstrap')).json();
  const created=await admin.post(origin+'/api/clubs',{headers:{Origin:origin},data:{
   id:crypto.randomUUID(),commandId:crypto.randomUUID(),expectedVersion:0,expectedGeneration:generation,
   definition:{name:'Sage Archery',active:true},reason:'Club navigation test'}});
  expect(created.ok()).toBe(true);
 });
 const press=(target:Locator)=>info.project.use.hasTouch?target.tap():target.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const shell=page.locator('.topbar');
 const here=async(name:string)=>{
  await expect(page.getByRole('main').getByRole('heading',{name,exact:true,level:1})).toBeVisible();
  await expect(page).toHaveURL(origin+'/');
 };
 const section=async(name:string)=>{
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name,exact:true}));
  await here(name);
 };
 const login=async()=>{
  await page.getByLabel('Email',{exact:true}).fill(owner.email);
  await page.getByLabel('Password',{exact:true}).fill(owner.password);
  await submitOnlineAuthentication(page,'Sign in',false,!!info.project.use.hasTouch);
  await here('Home');
 };
 await page.goto(origin);
 await login();
 const nav=page.getByRole('navigation',{name:'Main navigation'});
 const menu=button('Toggle navigation');
 const destinations=['Home','Score','Quick practice','My shooting','Events','Check-in','Results','Coaching','Paper & photos','Clubs'];
 const checkMenu=async()=>{
  const mobile=await menu.isVisible();
  if(mobile)await press(menu);
  const visible=nav.getByRole('button');
  await expect(visible).toHaveText(mobile?[...destinations,'Account security']:destinations);
  const items=await visible.evaluateAll(buttons=>buttons.map(b=>{
   const glyph=b.querySelector('svg')!,label=b.querySelector('span')??b;
   const box=b.getBoundingClientRect(),bounds=label.getBoundingClientRect();
   return {name:b.textContent,icon:glyph.innerHTML,font:parseFloat(getComputedStyle(label).fontSize),
    width:box.width,height:box.height,fits:b.scrollWidth<=b.clientWidth+1&&bounds.right<=box.right+1&&bounds.left>=box.left-1&&box.right<=innerWidth+1};
  }));
  expect(new Set(items.map(item=>item.icon)).size).toBe(items.length);
  for(const item of items){
   expect(item.font,item.name!).toBeGreaterThanOrEqual(12);
   expect(Math.min(item.width,item.height),item.name!).toBeGreaterThanOrEqual(44);
   expect(item.fits,item.name!).toBe(true);
  }
  const links=await page.locator('.home-top button svg:first-child, .home-actions button svg:first-child, .home-actions h2 svg').evaluateAll(
   list=>list.map(icon=>({name:icon.parentElement?.textContent,icon:icon.innerHTML})));
  expect(links).toHaveLength(15);
  expect(new Set(links.map(item=>item.icon)).size).toBe(links.length);
  for(const [shortcut,destination] of [['Start quick practice','Quick practice'],['View my shooting','My shooting'],
   ['Open events','Events'],['View results','Results'],['Open coaching','Coaching']])
   expect(links.find(item=>item.name===shortcut)?.icon).toBe(items.find(item=>item.name===destination)?.icon);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  if(mobile)await press(menu);
 };
 await checkMenu();
 await page.screenshot({path:info.outputPath('104-home.png'),fullPage:true,scale:'css',animations:'disabled'});
 if(await menu.isVisible())await press(menu);
 await nav.screenshot({path:info.outputPath('105-menu.png'),scale:'css',animations:'disabled'});
 if(await menu.isVisible())await press(menu);
 if(info.project.name==='desktop-chromium'){
  const old=page.viewportSize()!;
  for(const width of [640,641,768,900,901]){
   await page.setViewportSize({width,height:740});
   await checkMenu();
  }
  await page.setViewportSize({width:905,height:740});
  const top=await page.locator('.home-actions > section').evaluateAll(cards=>cards.map(card=>card.getBoundingClientRect().top));
  expect(top).toHaveLength(3);
  expect(Math.max(...top)-Math.min(...top)).toBeLessThan(1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('home-905.png'),fullPage:true,scale:'css',animations:'disabled'});
  await page.setViewportSize(old);
 }
 await section('Clubs');
 await expect(page.getByText('Sage Archery',{exact:true})).toBeVisible();
 await page.screenshot({path:info.outputPath('28-clubs.png'),fullPage:true,scale:'css',animations:'disabled'});
 await section('My shooting');
 await page.goBack();await here('Clubs');
 await page.goForward();await here('My shooting');
 await press(shell.getByRole('link',{name:'Open Nock'}));await here('Home');
 await page.goBack();await here('My shooting');
 await page.reload();await here('My shooting');
 await page.goBack();await here('Clubs');
 await section('Quick practice');
 await page.goBack();await here('Clubs');
 await page.goForward();await here('Quick practice');
 await press(button('Lock and sign out'));
 await expect(page.getByLabel('Password',{exact:true})).toBeVisible();
 await login();
 await page.goBack();
 await here('Home');
});
