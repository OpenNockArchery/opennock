import {expect,test,type APIRequestContext,type Page,type Route} from '@playwright/test';
import {withMobileOwner} from './owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap} from '../../src/domain/types';

// Routes hold single responses here, so the service worker must not own the fetches.
test.use({serviceWorkers:'block'});
const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`,password='Synthetic-mobile-test-password-83917';
const firstPage=Array.from({length:50},(_,index)=>({id:'!paging-'+String(index).padStart(4,'0'),name:'Synthetic paging helper '+index}));
const cursor=firstPage.at(-1)!.id,later={id:'~paging-later',name:'Synthetic later account'};
const middlePage=firstPage.map((_,index)=>({id:'~paging-'+String(index).padStart(4,'0'),name:'Synthetic middle helper '+index})),middle=middlePage.at(-1)!;
async function json<T=any>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});expect(response.status(),path+' '+await response.text()).toBe(200);return response.json();}

/** Opens Assignments with a second account page and lets each test hold either response. */
async function openAssignments(page:Page){
 const eventName=await withMobileOwner(origin,async owner=>{
  const boot=await json<Bootstrap>(owner,'/bootstrap'),uid=crypto.randomUUID(),email=`accounts-${uid}@mobile.test`,name='Synthetic Event Helper',eventId='accounts-event-'+uid,eventName='Accounts '+uid.slice(0,8);
  const invitation=await json(owner,'/admin/invites',{email,name,roles:['participant']}),helper=await json(page.request,'/invites/accept',{token:invitation.token,email,name,password});
  const preset={...defaultPreset,id:'accounts-format-'+uid,name:'One-arrow account round',ends:1,arrowsPerEnd:1,openingEnds:1,closingEnds:1,recordPolicy:'single'};await json(owner,'/admin/presets',{item:preset});
  await json(owner,'/event-management/configuration',{commandId:crypto.randomUUID(),id:eventId,expectedGeneration:boot.generation,expectedVersion:0,reason:'Create synthetic account paging event.',definition:{name:eventName,date:'2026-11-22',timezone:'UTC',presetId:preset.id,presetVersion:1,recordPolicy:'single'},host:{kind:'independent',name:'Synthetic Host'},registrationOpen:false});
  await json(owner,'/event-management/authority',{commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedGeneration:boot.generation,expectedVersion:0,reason:'Delegate only assignment preparation.',definition:{eventId,userId:helper.user.id,actions:['prepare','assign-tasks'],revoked:false,expiresAt:null}});
  await page.goto('/');await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);await submitOnlineAuthentication(page,'Sign in',false,true);await expect(page.locator('.topbar')).toBeVisible();
  return eventName;
 });
 const waiting={preparation:[] as (()=>void)[],accounts:[] as (()=>void)[]},hold={preparation:false,accounts:false},revision={added:0},list={long:false};
 const answer=async(route:Route,kind:'preparation'|'accounts',change:Record<string,unknown>)=>{
  const response=await route.fetch(),body=await response.json(),added=revision.added;
  if(hold[kind])await new Promise<void>(resolve=>waiting[kind].push(resolve));
  // A replaced request is already gone from the page.
  await route.fulfill({response,json:{...body,...change,revision:body.revision+added}}).catch(()=>{});
 };
 await page.route(/\/operations\/preparation$/,route=>route.request().method()==='GET'?answer(route,'preparation',{accounts:firstPage,accountsNext:cursor}):route.continue());
 await page.route(/\/operations\/preparation\/accounts\?/,route=>answer(route,'accounts',list.long&&new URL(route.request().url()).searchParams.get('after')===cursor?{accounts:middlePage,accountsNext:middle.id}:{accounts:[later],accountsNext:null}));
 const events=page.getByRole('button',{name:'Events',exact:true});if(!await events.isVisible())await page.getByRole('button',{name:'Toggle navigation',exact:true}).tap();await events.tap();
 await page.getByRole('button',{name:'Open event '+eventName,exact:true}).tap();await page.getByRole('button',{name:'Preparation',exact:true}).tap();await page.getByRole('button',{name:'Assignments',exact:true}).tap();
 const task=page.getByRole('form',{name:'Assign tasks',exact:true});
 const option=(id:string)=>task.getByRole('combobox',{name:'Assigned to',exact:true}).locator(`option[value="${id}"]`);
 return {waiting,hold,revision,list,more:task.getByRole('button',{name:'Show more accounts',exact:true}),option:option(later.id),middle:option(middle.id),
  refresh:page.getByRole('button',{name:'Refresh preparation',exact:true}),
  release(kind:'preparation'|'accounts'){hold[kind]=false;waiting[kind].splice(0).forEach(done=>done());}};
}

for(const changed of [false,true])test(`more accounts still load when ${changed?'a changed':'an unchanged'} preparation arrives first`,async({page})=>{
 const view=await openAssignments(page);await expect(view.option).toHaveCount(0);
 view.hold.preparation=true;view.hold.accounts=true;view.revision.added=changed?1:0;
 await view.refresh.tap();await expect.poll(()=>view.waiting.preparation.length).toBe(1);
 await view.more.tap();await expect.poll(()=>view.waiting.accounts.length).toBe(1);
 view.release('preparation');await expect(view.refresh).toBeEnabled();
 view.release('accounts');await expect(view.option).toHaveText(later.name);await expect(view.more).toHaveCount(0);
});

for(const changed of [false,true])test(`accounts added during ${changed?'a changed':'an unchanged'} refresh stay, and a later refresh starts the list again`,async({page})=>{
 const view=await openAssignments(page);view.revision.added=changed?1:0;
 view.hold.preparation=true;await view.refresh.tap();await expect.poll(()=>view.waiting.preparation.length).toBe(1);
 await view.more.tap();await expect(view.option).toHaveText(later.name);
 view.release('preparation');await expect(view.refresh).toBeEnabled();await expect(view.option).toHaveText(later.name);
 await view.refresh.tap();await expect(view.option).toHaveCount(0);await expect(view.more).toBeEnabled();
});

for(const arrives of [1,2,3])test(`accounts loaded over two changed pages stay when preparation change ${arrives} arrives`,async({page})=>{
 const view=await openAssignments(page);view.list.long=true;view.revision.added=arrives;
 view.hold.preparation=true;await view.refresh.tap();await expect.poll(()=>view.waiting.preparation.length).toBe(1);
 view.revision.added=1;await view.more.tap();await expect(view.middle).toHaveText(middle.name);
 view.revision.added=2;await view.more.tap();await expect(view.option).toHaveText(later.name);
 view.release('preparation');await expect(view.refresh).toBeEnabled();
 // Only a revision none of the pages came from starts the list again.
 for(const option of [view.middle,view.option])await expect(option).toHaveCount(arrives===3?0:1);
});
