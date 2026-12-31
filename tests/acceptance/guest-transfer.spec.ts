import {expect,type APIRequestContext,type Locator} from '@playwright/test';
import {test} from '../empty-workspace';
import {withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {changeEnd,createPractice,practiceLifetime,type PracticeLibrary,type SavedPractice} from '../../src/domain/quick-practice';
import type {Bootstrap} from '../../src/domain/types';

// One fresh, local installation with two unrelated clubs. Credentials and link
// codes are transient. Only capture a settled card after the form disappears.
test.use({trace:'off',video:'off',screenshot:'off'});
test('a later account in another club claims just its guest card without sharing roster or scores',async({emptyOrigin,page},info)=>{
 const origin=emptyOrigin,uuid=()=>crypto.randomUUID();
 const press=async(locator:Locator)=>{if(info.project.use.hasTouch)await locator.tap();else await locator.click();};
 const button=(name:string)=>page.getByRole('button',{name,exact:true});
 async function post<T>(client:APIRequestContext,path:string,data:object){
  const response=await client.post(origin+'/api'+path,{headers:{Origin:origin},data});
  expect(response.status(),path).toBe(200);
  return await response.json() as T;
 }
 async function snapshot(client:APIRequestContext){
  const response=await client.get(origin+'/api/bootstrap');
  expect(response.status()).toBe(200);
  return await response.json() as Bootstrap;
 }
 await withMobileOwner(origin,async scorer=>{
  const admin=await snapshot(scorer);
  const privateCommand=<T,>(data:object)=>post<T>(scorer,'/quick-practice',{actor:admin.user.id,siteId:admin.siteId,generation:admin.generation,...data});
  async function register(accountId:string,name:string,clubName:string){
   const clubId=uuid(),personId=uuid();
   const command=()=>({commandId:uuid(),expectedGeneration:admin.generation,expectedVersion:0,reason:'New winter membership'});
   await post(scorer,'/clubs',{...command(),id:clubId,definition:{name:clubName,active:true}});
   await post(scorer,'/admin/people',{item:{id:personId,name,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[accountId]}});
   await post(scorer,'/clubs/'+clubId+'/membership',{...command(),id:uuid(),definition:{clubId,personId,periods:[{id:uuid(),joinedOn:'2026-01-01',leftOn:null}]}});
   return personId;
  }
  const localProfile=await register(admin.user.id,'Jordan West','West Archers');
  const practice=createPractice(['Sam','Another guest'],{ends:1,perEnd:3,unit:'m',distance:18});
  const [sam,other]=practice.guests;
  for(const value of ['X','8','9'] as const)practice.changes.push(changeEnd(practice,sam.code,1,{value}));
  for(const value of ['7','M','5'] as const)practice.changes.push(changeEnd(practice,other.code,1,{value}));
  practice.finished=true;
  const receipt=await privateCommand<{expires:number}>({action:'save',practice});
  expect(receipt.expires).toBe(practice.created+practiceLifetime);
  const share=()=>privateCommand<{token:string}>({action:'share',id:practice.id,guest:sam.code});
  const {token}=await share();
  // Enrollment happens only after the private practice and its code already exist.
  const user={email:uuid()+'@example.test',password:uuid()+'7aB!',name:'Sam North'};
  const invite=await post<{token:string}>(scorer,'/admin/invites',{email:user.email,name:user.name,roles:['participant']});
  const joined=await post<{user:{id:string}}>(page.request,'/invites/accept',{...user,token:invite.token});
  const linkedProfile=await register(joined.user.id,user.name,'North Archery');
  const before=await snapshot(scorer);
  expect(before.people).toHaveLength(2);
  await page.goto(origin+'/');
  await page.getByLabel('Email',{exact:true}).fill(user.email);
  await page.getByLabel('Password',{exact:true}).fill(user.password);
  await submitOnlineAuthentication(page);
  await expect(page.locator('.topbar')).toBeVisible();
  if(await button('Toggle navigation').isVisible())await press(button('Toggle navigation'));
  await press(button('Quick practice'));await press(button('Scan or enter code'));
  const target=page.getByRole('combobox',{name:'Save to',exact:true});
  await expect(target.locator('option')).toHaveText(['My account',user.name]);
  const mine=(action:string,body:object)=>page.request.post(origin+'/api/quick-practice',{headers:{Origin:origin},
   data:{actor:joined.user.id,siteId:admin.siteId,generation:admin.generation,action,...body}});
  // A valid code does not grant a relationship to an arbitrary profile.
  expect((await mine('redeem',{token,person:localProfile})).status()).toBe(404);
  await target.selectOption(linkedProfile);
  await page.getByLabel('Link code').fill(token);
  await press(button('Save scorecard'));
  await expect(page.locator('.quick-private')).toHaveText('Sam North');
  await expect(page.locator('.quick-card')).toContainText(sam.code);
  await expect(page.locator('.quick-card')).toContainText('27 pts');
  await expect(page.locator('.quick-card')).toContainText('X · 8 · 9');
  await expect(page.getByText('Another guest')).toHaveCount(0);
  await expect(page.getByLabel('Link code')).toHaveCount(0);
  await expect(page.locator('.quick-secret')).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath('06-managed-card.png'),scale:'css',fullPage:true,animations:'disabled'});
  const library=await mine('library',{offset:0});
  expect(library.status()).toBe(200);
  const received=await library.json() as PracticeLibrary;
  expect(received.practices).toEqual([]);expect(received.cards).toHaveLength(1);
  expect(received.cards[0]).toMatchObject({person:linkedProfile,card:{guest:sam,round:[['X','8','9']]}});
  expect(JSON.stringify(received)).not.toContain(other.name);
  expect((await mine('redeem',{token,person:linkedProfile})).status()).toBe(404);
  const source=await privateCommand<SavedPractice>({action:'read',id:practice.id});
  expect(source.links[sam.code]).toBe('linked');expect(source.links[other.code]).toBeUndefined();
  const after=await snapshot(scorer);
  for(const field of ['people','events','entries','scores','goals','grants'] as const)expect(after[field]).toEqual(before[field]);
  // A second redemption must never inherit the last selected child/profile.
  await press(button('My practices'));
  await press(button('Scan or enter code'));
  await expect(target).toHaveValue('');
  await target.selectOption(linkedProfile);
  await press(button('Scan or enter code'));await press(button('Scan or enter code'));
  await expect(target).toHaveValue('');
  await press(page.locator('.quick-row').filter({hasText:'My scorecard'}));
  await expect(page.locator('.quick-card')).toContainText('27 pts');
  // Current access changes while this previously authorized card is open.
  const person=after.people.find(p=>p.id===linkedProfile)!;
  await post(scorer,'/admin/people',{item:{...person,guardianIds:[]}});
  const scoped=await mine('library',{offset:0});
  expect(scoped.status()).toBe(200);expect((await scoped.json() as PracticeLibrary).cards).toEqual([]);
  await expect(page.locator('.quick-card')).toHaveCount(0);
  await expect(page.getByText('This scorecard is no longer available to this account.')).toBeVisible();
  await expect(page.locator('.quick')).not.toContainText(sam.code);
  await press(button('My practices'));
  await expect(page.locator('.quick-row')).toHaveCount(0);
  await expect(page.locator('.quick')).not.toContainText(sam.code);
  await expect(page.getByLabel('Link code')).toHaveCount(0);
 });
});
