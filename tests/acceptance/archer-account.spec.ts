import {expect,request,type APIRequestContext,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';
import type {Bootstrap} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
test('join a club after independent signup, limit discovery, keep membership and profile codes separate',async({page,emptyOrigin:origin},info)=>{
 const press=async(el:Locator)=>info.project.use.hasTouch?el.tap():el.click();
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 const headers={Origin:origin},uuid=()=>crypto.randomUUID();
 const call=(client:APIRequestContext,path:string,data:object)=>client.post(origin+'/api/'+path,{headers,data});
 async function post(client:APIRequestContext,path:string,data:object){
  const res=await call(client,path,data);
  expect(res.status(),path).toBe(200);
  return res.json();
 }
 async function profile(client:APIRequestContext){
  const {siteId,generation,user}=await (await client.get(origin+'/api/bootstrap')).json() as Bootstrap;
  const scope={siteId,generation,actor:user.id};
  return {scope,roles:user.roles,run:(data:object)=>post(client,'archer-profile',{...scope,...data}),
   search:async(query:string)=>(await post(client,'archer-profile',{...scope,action:'search',query})).matches};
 }
 await withMobileOwner(origin,async admin=>{
  const manager=await profile(admin),club=uuid(),path='clubs/'+club+'/archer';
  await post(admin,'clubs',{id:club,commandId:uuid(),expectedVersion:0,expectedGeneration:manager.scope.generation,definition:{name:'Sage Archery',active:true},reason:'Membership test'});
  await page.goto(origin);
  await press(button('Create an archer account'));
  const name='Mae Parker';
  await page.getByLabel('Your name').fill(name);
  await page.getByLabel('Email',{exact:true}).fill('mae@example.test');
  await page.getByLabel('Password',{exact:true}).fill(uuid()+'7xA!');
  await page.getByRole('checkbox',{name:/18 or older/}).check();
  await press(button('Create account'));await expect(page.locator('.topbar')).toBeVisible();
  const archer=await profile(page.request);
  expect(archer.roles).toEqual(['participant']);
  const me=await archer.run({action:'me'});
  expect(me).toMatchObject({visibility:'private',clubs:[]});expect(me.code).toMatch(/^[ACDEFHJKMNRT3479]{6}$/);
  for(const query of ['Mae',name,me.code,'Mae #'+me.code])expect(await manager.search(query)).toEqual([]);
  expect(await manager.search(name+' #'+me.code)).toEqual([{name,code:me.code,clubs:[]}]);
  const {token:profileCode}=await archer.run({action:'issue',kind:'ARCHER'});
  expect((await call(admin,path,{...manager.scope,confirm:false,token:profileCode})).status()).toBe(404);
  expect((await manager.run({action:'scan',token:profileCode})).matches).toEqual([{name,code:me.code,clubs:[]}]);
  expect((await call(admin,'archer-profile',{...manager.scope,action:'scan',token:profileCode})).status()).toBe(404);
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(button('My shooting'));
  await press(page.getByRole('button',{name:/My archer code/}));
  const visibility=page.getByRole('combobox',{name:'Who can find me?'});
  await expect(visibility).toHaveValue('private');
  await visibility.selectOption('public');await expect(visibility).toHaveValue('public');
  expect(await manager.search(me.code)).toEqual([{name:'Mae',code:me.code,clubs:[]}]);
  expect(await manager.search('Mae P')).toEqual([]);
  await visibility.selectOption('club');await expect(visibility).toHaveValue('club');
  expect(await manager.search(me.code)).toEqual([]);
  await press(button('Join a club'));
  await page.getByRole('combobox',{name:'Bow type'}).selectOption('Recurve');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath('21-profile.png'),fullPage:true,animations:'disabled',scale:'css'});
  await press(button('Create club code'));await expect(page.getByAltText('Single-use QR code')).toBeVisible();
  const token=await page.getByLabel('Club code',{exact:true}).innerText();
  expect((await call(admin,'archer-profile',{...manager.scope,action:'scan',token})).status()).toBe(404);
  const preview=await post(admin,path,{...manager.scope,token,confirm:false});
  expect(preview).toEqual({name,code:me.code});
  expect((await archer.run({action:'me'})).clubs).toEqual([]);
  expect((await post(admin,path,{...manager.scope,token,confirm:true,code:preview.code})).added).toBe(true);
  expect((await call(admin,path,{...manager.scope,token,confirm:false})).status()).toBe(404);
  expect((await archer.run({action:'me'})).clubs).toEqual(['Sage Archery']);
  expect(await manager.search('Mae')).toEqual([]);
  const second=await request.newContext({baseURL:origin});
  try{
   await post(second,'archers/register',{name:'Éva\u00a0Ellis',email:'rowan@example.test',password:uuid()+'B6!',adult:true});
   const peer=await profile(second);
   expect(await peer.search(me.code)).toEqual([]);
   const peerTicket=await peer.run({action:'issue',kind:'CLUB',bow:'Compound'});
   const {code}=await peer.run({action:'me'});
   expect(code).not.toBe(me.code);
   expect(await manager.search('e\u0301va ellis #'+code)).toEqual([{name:'Éva\u00a0Ellis',code,clubs:[]}]);
   expect(await manager.search('éva #'+code)).toEqual([]);
   await peer.run({action:'visibility',visibility:'public'});
   expect(await manager.search('éva')).toEqual([{name:'Éva',code,clubs:[]}]);
   expect(await manager.search('Éva\u00a0E')).toEqual([]);
   await peer.run({action:'visibility',visibility:'club'});
   await post(admin,path,{...manager.scope,token:peerTicket.token,confirm:true,code});
   expect(await peer.search('Mae')).toEqual([{name,code:me.code,clubs:['Sage Archery']}]);
   await archer.run({action:'visibility',visibility:'public'});
   expect(await manager.search('Sage')).toEqual([{name:'Mae',code:me.code,clubs:['Sage Archery']}]);
   await archer.run({action:'visibility',visibility:'private'});
   expect(await peer.search(me.code)).toEqual([]);
   expect(await archer.search('éva ell')).toEqual([{name:'Éva\u00a0Ellis',code,clubs:['Sage Archery']}]);
   const nextClub=uuid(),nextPath='clubs/'+nextClub+'/archer';
   await post(admin,'clubs',{id:nextClub,commandId:uuid(),expectedVersion:0,expectedGeneration:manager.scope.generation,definition:{name:'East Archery',active:true},reason:'Second club'});
   const ticket=await archer.run({action:'issue',kind:'CLUB',bow:'Compound'});
   const approve={...manager.scope,token:ticket.token,confirm:true,code:me.code};
   await post(admin,nextPath,approve);
   expect((await call(admin,nextPath,approve)).status()).toBe(404);
   const saved=await (await page.request.get(origin+'/api/bootstrap')).json() as Bootstrap;
   expect(saved.people.filter(p=>p.name===name)).toMatchObject([{bowTypes:['Recurve','Compound'],guardianIds:[archer.scope.actor]}]);
   expect((await archer.run({action:'me'})).clubs.sort()).toEqual(['East Archery','Sage Archery']);
  }finally{await second.dispose();}
 });
});
