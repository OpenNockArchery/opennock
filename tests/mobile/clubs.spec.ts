import {test as base,expect,request as requests,type APIRequestContext,type Locator,type Page} from '@playwright/test';
import {createFaultGateway} from './fault-gateway';
import {withMobileOwner} from './owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import type {Bootstrap} from '../../src/domain/types';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`,password='Synthetic-mobile-test-password-83917';
type Gateway=Awaited<ReturnType<typeof createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({gateway:async({},use)=>{const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},baseURL:async({gateway},use)=>use(gateway.origin)});
async function json<T=any>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});expect(response.status(),path+' '+await response.text()).toBe(200);return response.json();}
async function unlock(page:Page,email:string){await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);await submitOnlineAuthentication(page,'Sign in',false,true);await expect(page.locator('.topbar')).toBeVisible();if(!await page.getByRole('button',{name:'Clubs',exact:true}).isVisible())await page.getByRole('button',{name:'Toggle navigation',exact:true}).tap();await page.getByRole('button',{name:'Clubs',exact:true}).tap();}
async function touchCheck(input:Locator){if(!await input.isChecked())await input.locator('..').tap();await expect(input).toBeChecked();}
async function noOverflow(page:Page){expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);}
async function draftBytes(page:Page){return page.evaluate(()=>new Promise<string>((resolve,reject)=>{const opening=indexedDB.open('opennock-private-v1');opening.onerror=()=>reject(opening.error);opening.onsuccess=()=>{const db=opening.result,tx=db.transaction('drafts','readonly'),rows=tx.objectStore('drafts').getAll();tx.oncomplete=()=>{db.close();resolve(JSON.stringify(rows.result,(_key,value)=>value instanceof ArrayBuffer?[...new Uint8Array(value)]:value));};tx.onabort=()=>{db.close();reject(tx.error);};};}));}

test('club mobile drafts survive a lost receipt and membership dates retain corrections',async({page,gateway},info)=>{
 const email=`club-admin-${crypto.randomUUID()}@mobile.test`,name='Synthetic Club Administrator';
 const invitation=await withMobileOwner(origin,owner=>json(owner,'/admin/invites',{email,name,roles:['admin']}));await json(page.request,'/invites/accept',{token:invitation.token,email,name,password});
 await page.goto('/');await unlock(page,email);await page.getByRole('button',{name:'New club',exact:true}).tap();
 const form=page.getByRole('form',{name:'Create club',exact:true}),clubName='Synthetic North '+crypto.randomUUID().slice(0,8);
 await form.getByLabel('Club name',{exact:true}).fill(clubName);await expect(form.getByRole('checkbox')).toHaveCount(0);
 await expect(form.getByRole('button',{name:'Create',exact:true})).toBeEnabled();await noOverflow(page);
 const encrypted=await draftBytes(page);expect(JSON.parse(encrypted).length).toBeGreaterThan(0);expect(encrypted).not.toContain(clubName);expect(encrypted).not.toContain('reviewed synthetic');
 gateway.setFault('/api/clubs','drop-after-commit-then-hold');await form.getByRole('button',{name:'Create',exact:true}).tap();
 await expect(form.getByRole('button',{name:'Retry change',exact:true})).toBeEnabled({timeout:25_000});
 const first=gateway.requests('/api/clubs').find(row=>row.method==='POST'&&row.dropped)!;expect(first.upstreamStatus).toBe(200);expect(first.dropped).toBe(true);const original=JSON.parse(first.body);expect(original.definition).toEqual({name:clubName,active:true});expect(original.reason).toBe('Created club.');
 const saved=await json(page.request,'/clubs/'+original.id);expect(saved.club.revision).toBe(1);
 gateway.setFault('/api/clubs',null);await page.reload();await expect(page.locator('.topbar')).toBeVisible();if(!await page.getByRole('button',{name:'Clubs',exact:true}).isVisible())await page.getByRole('button',{name:'Toggle navigation',exact:true}).tap();await page.getByRole('button',{name:'Clubs',exact:true}).tap();await page.getByRole('button',{name:'New club',exact:true}).tap();
 const recovered=page.getByRole('form',{name:'Create club',exact:true});await expect(recovered.getByLabel('Club name',{exact:true})).toHaveValue(clubName);await expect(recovered.getByLabel('Club name',{exact:true})).toBeDisabled();
 await recovered.getByRole('button',{name:'Retry change',exact:true}).tap();await expect(page.getByRole('region',{name:'Selected club'}).getByRole('heading',{name:clubName,exact:true})).toBeVisible();await expect(page.getByRole('region',{name:'Selected club'}).getByRole('heading',{name:'Club roster',exact:true})).toBeVisible();
 const writes=gateway.requests('/api/clubs').filter(row=>row.method==='POST');expect(writes.filter(row=>row.upstreamStatus===200)).toHaveLength(2);expect(writes.every(row=>row.bodyBytes.equals(first.bodyBytes))).toBe(true);expect((await json(page.request,'/clubs/'+original.id)).club.revision).toBe(1);
 // Freeze background refresh to exercise the explicit stale-review path.
 gateway.setFault('/api/changes','hold');const metadata=page.getByRole('form',{name:'Club details editor',exact:true});
 await metadata.getByLabel('Club name',{exact:true}).fill(clubName+' reviewed');await expect(metadata.getByRole('checkbox')).toHaveCount(0);
 await json(page.request,'/clubs',{...original,commandId:crypto.randomUUID(),expectedVersion:1,definition:{name:clubName+' concurrent',active:true},reason:'Synthetic concurrent metadata review.'});
 await metadata.getByRole('button',{name:'Save club name',exact:true}).tap();await expect(metadata.getByRole('button',{name:'Check latest details',exact:true})).toBeVisible();await metadata.getByRole('button',{name:'Check latest details',exact:true}).tap();
 await expect(metadata.getByLabel('Club name',{exact:true})).toHaveValue(clubName+' reviewed');await expect(metadata.getByRole('button',{name:'Save club name',exact:true})).toBeEnabled();await metadata.getByRole('button',{name:'Save club name',exact:true}).tap();
 await expect(page.getByRole('region',{name:'Selected club'}).getByRole('heading',{name:clubName+' reviewed',exact:true})).toBeVisible();expect((await json(page.request,'/clubs/'+original.id)).club.revision).toBe(3);gateway.setFault('/api/changes',null);
 await page.getByRole('button',{name:'Add archer',exact:true}).tap();const member=page.getByRole('form',{name:'Add archer',exact:true});
 await member.getByLabel('Archer name',{exact:true}).fill('Synthetic New Archer');await member.getByRole('combobox',{name:'Bow type',exact:true}).selectOption('Recurve');await expect(member.locator('input[type=date]')).toHaveCount(1);await expect(member.getByLabel('Note (optional)',{exact:true})).toBeVisible();await member.getByLabel('Joining date',{exact:true}).fill('2026-01-01');await expect(member.getByRole('checkbox')).toHaveCount(0);
 await noOverflow(page);await member.getByRole('button',{name:'Add archer',exact:true}).tap();await expect(page.getByRole('button',{name:'Edit membership for Synthetic New Archer',exact:true})).toBeVisible();
 await expect(page.getByLabel('New archer',{exact:true})).toHaveCount(0);
 await expect(page.getByRole('form',{name:'Membership dates'})).toHaveCount(0);
 await page.getByRole('button',{name:'Add archer',exact:true}).tap();
 await page.getByRole('checkbox',{name:'New archer'}).uncheck();
 const existing=page.getByRole('combobox',{name:'Existing archer'});await expect(existing).toHaveValue('');
 const added=(await json(page.request,'/clubs/'+original.id)).memberships[0].personId;
 await expect(existing.locator('option[value="'+added+'"]')).toHaveCount(0);
 await page.getByRole('button',{name:'Cancel',exact:true}).tap();
 await page.getByRole('button',{name:'Edit membership for Synthetic New Archer',exact:true}).tap();const amendment=page.getByRole('form',{name:'Membership dates',exact:true});
 await expect(amendment.getByLabel('Note (optional)',{exact:true})).toBeVisible();await expect(amendment.getByText('Membership dates and history')).toHaveCount(0);await amendment.getByLabel('Leaving date (optional)',{exact:true}).fill('2026-06-01');await amendment.getByRole('button',{name:'Add rejoining date',exact:true}).tap();await amendment.getByLabel('Joined on',{exact:true}).nth(1).fill('2026-09-01');await expect(amendment.getByRole('checkbox')).toHaveCount(0);await amendment.getByRole('button',{name:'Save dates',exact:true}).tap();
 await expect(page.getByRole('region',{name:'Club roster'}).getByText('Membership history',{exact:true})).toBeVisible();await expect(page.getByLabel('Roster date',{exact:true})).toBeVisible();await page.getByLabel('Roster date',{exact:true}).fill('2026-07-01');await expect(page.getByRole('region',{name:'Club roster'})).toContainText('Not a member on 2026-07-01');
 const detail=await json(page.request,'/clubs/'+original.id),membership=detail.memberships.find((row:any)=>detail.people.some((person:any)=>person.id===row.personId&&person.name==='Synthetic New Archer'));
 const history=await json(page.request,`/clubs/${original.id}/history?kind=membership&id=${encodeURIComponent(membership.id)}`);expect(history.history.map((row:any)=>row.version)).toEqual([2,1]);expect(history.history[1].definition.periods).toEqual([{id:membership.periods[0].id,joinedOn:'2026-01-01',leftOn:null}]);
 const bootstrap=await json<Bootstrap>(page.request,'/bootstrap'),person=bootstrap.people.find(row=>row.id===membership.personId)!;expect(person.coachIds).toEqual([]);expect(person.guardianIds).toEqual([]);expect(bootstrap.clubs).toBeUndefined();expect(bootstrap.clubMemberships).toBeUndefined();expect(bootstrap.clubAuthorities).toBeUndefined();
 const scopedEmail=`club-roster-${crypto.randomUUID()}@mobile.test`,scopedName='Synthetic North Roster Manager',scopedInvite=await json(page.request,'/admin/invites',{email:scopedEmail,name:scopedName,roles:['participant']}),scoped=await requests.newContext();
 try{
  await json(scoped,'/invites/accept',{token:scopedInvite.token,email:scopedEmail,name:scopedName,password});const scopedData=await json<Bootstrap>(scoped,'/bootstrap');
  const south=await json(page.request,'/clubs',{commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedGeneration:bootstrap.generation,expectedVersion:0,definition:{name:'Synthetic South '+crypto.randomUUID().slice(0,8),active:true},reason:'Create a separate club for the isolation check.'});
  await Promise.all([page.waitForResponse(response=>response.request().method()==='GET'&&new URL(response.url()).pathname==='/api/clubs/'+original.id),page.getByRole('button',{name:'Refresh clubs',exact:true}).tap()]);await expect(page.getByRole('button',{name:'Refresh clubs',exact:true})).toBeEnabled();
  const accountPicker=page.getByRole('combobox',{name:'Account',exact:true}),hasAccount=()=>accountPicker.locator('option').evaluateAll((options,id)=>options.some(option=>(option as HTMLOptionElement).value===id),scopedData.user.id);
  for(let pageIndex=0;pageIndex<10&&!await hasAccount();pageIndex++){const before=await accountPicker.locator('option').count(),more=page.getByRole('button',{name:'Load more accounts',exact:true});await expect(more).toBeVisible();await more.tap();await expect.poll(()=>accountPicker.locator('option').count()).toBeGreaterThan(before);}
  await expect.poll(hasAccount).toBe(true);await accountPicker.selectOption(scopedData.user.id);
  const access=page.getByRole('form',{name:'Club access',exact:true});await touchCheck(access.getByLabel('Manage members',{exact:true}));await access.getByRole('button',{name:'Grant access',exact:true}).tap();
  await expect(page.getByRole('button',{name:'Review club access for '+scopedName,exact:true})).toBeVisible();
  expect((await json(scoped,'/clubs')).clubs.map((row:any)=>row.club.id)).toEqual([original.id]);expect((await json(scoped,'/clubs/'+original.id)).actions).toEqual(['roster']);expect((await scoped.get(origin+'/api/clubs/'+south.record.id)).status()).toBe(403);
  const privateData=await json<Bootstrap>(scoped,'/bootstrap');expect(privateData.hasClubAccess).toBe(true);expect(privateData.people).toEqual([]);expect(privateData.scores).toEqual([]);expect(privateData.clubAuthorities).toBeUndefined();
  await page.getByRole('button',{name:'Review club access for '+scopedName}).tap();
 await expect(access.getByLabel('Manage members',{exact:true})).toBeChecked();
 const remove=access.getByRole('button',{name:'Remove access',exact:true});
 const prompts:string[]=[];
 page.once('dialog',async dialog=>{prompts.push(dialog.message());await dialog.dismiss();});
 await remove.tap();expect(prompts[0]).toContain(scopedName);expect(prompts[0]).toContain(clubName);
 expect((await scoped.get(origin+'/api/clubs/'+original.id)).status()).toBe(200);
 page.once('dialog',async dialog=>{await dialog.accept();});await remove.tap();
  await expect(page.getByRole('region',{name:'Club account administration'})).toContainText('Access removed');expect((await scoped.get(origin+'/api/clubs/'+original.id)).status()).toBe(403);expect((await json<Bootstrap>(scoped,'/bootstrap')).hasClubAccess).toBe(false);
 }finally{await scoped.dispose();}
 await noOverflow(page);await page.screenshot({path:info.outputPath('clubs-mobile.png'),fullPage:true});
});
