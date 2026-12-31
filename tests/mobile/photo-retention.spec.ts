import {test as base,expect,type APIRequestContext,type Page} from '@playwright/test';
import {createSampleData} from '../../src/domain/seed';
import type {Bootstrap,Round} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {createFaultGateway} from './fault-gateway';
import {withMobileOwner} from './owner-fixture';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`,password='Synthetic-mobile-test-password-83917';
type Gateway=Awaited<ReturnType<typeof createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({gateway:async({},use)=>{const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},baseURL:async({gateway},use)=>use(gateway.origin)});
async function json<T=any>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});expect(response.status(),path+' '+await response.text()).toBe(200);return response.json();}
async function open(page:Page,label:string){if(!await page.getByRole('button',{name:label,exact:true}).isVisible())await page.getByRole('button',{name:'Toggle navigation',exact:true}).tap();await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:label,exact:true}).tap();}
async function signIn(page:Page,email:string){await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);await submitOnlineAuthentication(page,'Sign in',false,true);await expect(page.locator('.topbar')).toBeVisible();}
async function noOverflow(page:Page){expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);}

test('phone photo context stays compact and retention follows a real round close',async({page},info)=>{
 test.setTimeout(180000);page.setDefaultTimeout(20000);
 const uid=crypto.randomUUID(),email=`photo-${uid}@mobile.test`,name='Photo keeper',eventId=`photo-event-${uid}`,eventName=`Photo round ${uid.slice(0,8)}`,photoName=`Target photo ${uid.slice(0,8)}.png`;
 let closedAt='';
 await withMobileOwner(origin,async owner=>{
  const sample=createSampleData(uid),preset={...sample.presets[0],id:`photo-preset-${uid}`,name:'Photo test format',ends:3,arrowsPerEnd:3,openingEnds:1,closingEnds:1};
  const event={...sample.events[0],id:eventId,name:eventName,presetId:preset.id,presetVersion:1,status:'active' as const};
  const person=sample.people[0],group={...sample.groups[0],eventId,entryIds:[]},entry={...sample.entries[0],eventId,name:person.name,groupId:group.id};
  const invite=await json<{token:string}>(owner,'/admin/invites',{email,name,roles:['admin']});
  await json(page.request,'/invites/accept',{token:invite.token,email,name,password});
  await json(owner,'/admin/presets',{item:preset});await json(owner,'/admin/events',{item:event});
  await json(owner,'/admin/lanes',{item:sample.lanes[0]});await json(owner,'/admin/people',{item:person});await json(owner,'/admin/groups',{item:group});await json(owner,'/admin/entries',{item:entry});
  const afterSetup=await json<Bootstrap>(owner,'/bootstrap'),storedRound=afterSetup.rounds?.find(value=>value.eventId===eventId) as (Round&{_version:number})|undefined;expect(storedRound).toBeTruthy();
  const opened=storedRound!.status==='open'?{round:storedRound!}:await json<{round:Round&{_version:number}}>(owner,`/rounds/${eventId}/open`,{expectedVersion:storedRound!._version});

  await page.goto('/');await signIn(page,email);await open(page,'Paper & photos');
  const form=page.getByRole('form',{name:'Upload original',exact:true});
  await form.getByRole('combobox',{name:'Event',exact:true}).selectOption(eventId);
  await form.getByRole('combobox',{name:'Round',exact:true}).selectOption(eventId);
  await form.getByRole('combobox',{name:'File type',exact:true}).selectOption('photo');
  await form.getByRole('combobox',{name:'Photo is of',exact:true}).selectOption('end');
  await form.getByRole('combobox',{name:'Archer',exact:true}).selectOption(entry.id);
  await form.getByLabel('End',{exact:true}).fill('2');
  expect(await form.getByLabel('Record copy').count()).toBe(0);
  expect(await form.getByRole('checkbox').count()).toBe(0);
  await page.setViewportSize({width:390,height:844});await noOverflow(page);
  await page.screenshot({path:info.outputPath('photo-context-390.png'),fullPage:true});
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=','base64');
  await form.getByLabel('Original file',{exact:true}).setInputFiles({name:photoName,mimeType:'image/png',buffer:png});
  await form.getByRole('button',{name:'Upload photo',exact:true}).tap();
  const card=page.locator('.photo-card').filter({has:page.getByRole('heading',{name:photoName,exact:true})});
  await expect(card).toBeVisible({timeout:45000});await expect(card).toContainText(person.name);await expect(card).toContainText('End 2');
  await noOverflow(page);await page.screenshot({path:info.outputPath('photo-card-390.png'),fullPage:true});

  const closeReply=await json<{round:Round&{_version:number}}>(owner,`/rounds/${eventId}/close`,{expectedVersion:opened.round._version}),closedState=await json<Bootstrap>(owner,'/bootstrap'),closedRound=closedState.rounds?.find(value=>value.eventId===eventId);expect(closeReply.round.closedAt).toBe(closedRound?.closedAt);closedAt=closedRound?.closedAt??'';expect(closedAt).toBeTruthy();
  await page.reload();await expect(page.locator('.topbar')).toBeVisible();await open(page,'Paper & photos');
  const refreshedForm=page.getByRole('form',{name:'Upload original',exact:true});await refreshedForm.getByRole('combobox',{name:'Event',exact:true}).selectOption(eventId);await refreshedForm.getByRole('combobox',{name:'Round',exact:true}).selectOption(eventId);
  const closedCard=page.locator('.photo-card').filter({has:page.getByRole('heading',{name:photoName,exact:true})});
  const expiry=new Date(Date.parse(closedAt)+30*24*60*60*1000).toISOString(),localizedExpiry=await page.evaluate(value=>new Date(value).toLocaleString(),expiry);
  await expect(closedCard).toContainText(localizedExpiry);
  await closedCard.getByRole('button',{name:'Keep photo',exact:true}).tap();
  await expect(closedCard.getByRole('button',{name:'Use 30-day limit',exact:true})).toBeVisible();
  const kept=(await json<Bootstrap>(page.request,'/bootstrap')).evidence.find(value=>value.name===photoName&&value.eventId===eventId);expect(kept?.keep).toBe(true);
  await closedCard.getByRole('button',{name:'Use 30-day limit',exact:true}).tap();
  // The tap starts a request. Wait for the confirmed state before the independent read.
  await expect(closedCard.getByRole('button',{name:'Keep photo',exact:true})).toBeVisible();
  const released=(await json<Bootstrap>(page.request,'/bootstrap')).evidence.find(value=>value.name===photoName&&value.eventId===eventId);expect(released?.keep).toBe(false);
  await page.setViewportSize({width:320,height:640});await refreshedForm.getByText('Upload a score sheet or photo',{exact:true}).tap();await refreshedForm.getByRole('combobox',{name:'File type',exact:true}).selectOption('photo');await refreshedForm.getByRole('combobox',{name:'Photo is of',exact:true}).selectOption('end');await refreshedForm.getByRole('combobox',{name:'Archer',exact:true}).selectOption(entry.id);await refreshedForm.getByLabel('End',{exact:true}).fill('2');await noOverflow(page);
  await expect(closedCard.getByRole('button',{name:'Keep photo',exact:true})).toBeVisible();
  expect(await refreshedForm.getByLabel('Record copy').count()).toBe(0);expect(await closedCard.getByRole('checkbox').count()).toBe(0);
  await page.screenshot({path:info.outputPath('photo-retention-320.png'),fullPage:true});
 });
});
