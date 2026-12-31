import {test as base,expect,request as requests,type APIRequestContext,type Page} from '@playwright/test';
import {createFaultGateway} from './fault-gateway';
import {withMobileOwner} from './owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import type {Bootstrap,Round} from '../../src/domain/types';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`,password='Synthetic-mobile-test-password-83917';
type Gateway=Awaited<ReturnType<typeof createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({gateway:async({},use)=>{const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},baseURL:async({gateway},use)=>use(gateway.origin)});
async function json<T=any>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});expect(response.status(),path+' '+await response.text()).toBe(200);return response.json();}
async function navigate(page:Page,name:string){if(!await page.getByRole('button',{name,exact:true}).isVisible())await page.getByRole('button',{name:'Toggle navigation',exact:true}).tap();await page.getByRole('button',{name,exact:true}).tap();}
async function unlock(page:Page,email:string){await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);await submitOnlineAuthentication(page,'Sign in',false,true);await expect(page.locator('.topbar')).toBeVisible();await navigate(page,'Events');}
async function noOverflow(page:Page){expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);}
async function draftBytes(page:Page){return page.evaluate(()=>new Promise<string>((resolve,reject)=>{const opening=indexedDB.open('opennock-private-v1');opening.onerror=()=>reject(opening.error);opening.onsuccess=()=>{const db=opening.result,tx=db.transaction('drafts','readonly'),rows=tx.objectStore('drafts').getAll();tx.oncomplete=()=>{db.close();resolve(JSON.stringify(rows.result,(_key,value)=>value instanceof ArrayBuffer?[...new Uint8Array(value)]:value));};tx.onabort=()=>{db.close();reject(tx.error);};};}));}

test('visiting archer registration survives a lost receipt and supports scoring without club membership',async({page,gateway},info)=>{
 const email=`event-admin-${crypto.randomUUID()}@mobile.test`,name='Synthetic Event Administrator';
 const invitation=await withMobileOwner(origin,owner=>json(owner,'/admin/invites',{email,name,roles:['admin']}));await json(page.request,'/invites/accept',{token:invitation.token,email,name,password});
 const initial=await json<Bootstrap>(page.request,'/bootstrap');
 const club=await json(page.request,'/clubs',{commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedGeneration:initial.generation,expectedVersion:0,definition:{name:'Synthetic Host '+crypto.randomUUID().slice(0,8),active:true},reason:'Record the reviewed event host.'});
 await page.goto('/');await unlock(page,email);await page.getByRole('button',{name:'Create event',exact:true}).tap();
 const eventName='Synthetic Visiting Archers '+crypto.randomUUID().slice(0,8),eventForm=page.getByRole('form',{name:'Create event',exact:true});
 await eventForm.getByLabel('Event name',{exact:true}).fill(eventName);await eventForm.getByLabel('Event date',{exact:true}).fill('2026-11-22');
 await eventForm.getByRole('combobox',{name:'Event host',exact:true}).selectOption('club:'+club.record.id);
 await eventForm.getByRole('combobox',{name:'Event format',exact:true}).selectOption('__practice__');
 await eventForm.getByLabel('Distance',{exact:true}).fill('18');await eventForm.getByRole('combobox',{name:'Target face (optional)',exact:true}).selectOption('40 cm');
 await eventForm.getByRole('button',{name:'Save format and use it',exact:true}).tap();
 await expect(eventForm.getByRole('combobox',{name:'Event format',exact:true})).not.toHaveValue('__practice__');
 const chosenFormat=JSON.parse(await eventForm.getByRole('combobox',{name:'Event format',exact:true}).inputValue()) as [string,number];
 expect((await json<Bootstrap>(page.request,'/bootstrap')).presets.find(row=>row.id===chosenFormat[0]&&row.version===chosenFormat[1])).toMatchObject({ends:10,arrowsPerEnd:3,distance:18,face:'40 cm'});
 await eventForm.getByText('Advanced event settings',{exact:true}).tap();await eventForm.getByLabel('Event time zone',{exact:true}).fill('UTC');await eventForm.getByRole('combobox',{name:'Score recording policy',exact:true}).selectOption('single');
 await noOverflow(page);await eventForm.getByRole('button',{name:'Create event',exact:true}).tap();
 await expect(page.getByRole('form',{name:'Event details',exact:true})).toBeVisible();
 const event=(await json(page.request,'/event-management')).events.find((row:any)=>row.event.name===eventName).event;
 await page.getByRole('button',{name:'Registrations',exact:true}).tap();await page.getByRole('button',{name:'Register new archer',exact:true}).tap();
 const visitorName='Synthetic Visitor '+crypto.randomUUID().slice(0,8),form=page.getByRole('form',{name:'Register new archer',exact:true});
 await form.getByLabel('New archer name',{exact:true}).fill(visitorName);const bow=form.getByRole('combobox',{name:'Bow type',exact:true});
 await expect(bow.locator('option')).toHaveText(['Choose a bow','Recurve','Compound','Barebow','Longbow']);
 await bow.selectOption('Recurve');await form.getByLabel('Archer number',{exact:true}).fill('Guest-1');await form.getByRole('combobox',{name:'Representing',exact:true}).selectOption('external-club');await form.getByLabel('Other club name',{exact:true}).fill('Synthetic Visiting Club');
 await expect(form.getByRole('combobox',{name:'Registration state',exact:true})).toHaveValue('accepted');await expect(form.getByRole('complementary',{name:'Registration audience identity'})).toBeVisible();
 await expect.poll(async()=>JSON.parse(await draftBytes(page)).length).toBeGreaterThan(0);await noOverflow(page);
 const encrypted=await draftBytes(page);expect(JSON.parse(encrypted).length).toBeGreaterThan(0);expect(encrypted).not.toContain(visitorName);expect(encrypted).not.toContain('Synthetic Visiting Club');
 gateway.setFault('/api/event-management/registration','drop-after-commit-then-hold');await form.getByRole('button',{name:'Create archer registration',exact:true}).tap();await expect(form.getByRole('button',{name:'Retry event change',exact:true})).toBeEnabled({timeout:25_000});
 const first=gateway.requests('/api/event-management/registration').find(row=>row.method==='POST'&&row.dropped)!;expect(first.upstreamStatus).toBe(200);const original=JSON.parse(first.body);
 const saved=await json(page.request,'/event-management/'+event.id);expect(saved.registrations).toHaveLength(1);expect(saved.registrations[0].revision).toBe(1);
 gateway.setFault('/api/event-management/registration',null);await page.reload();await expect(page.locator('.topbar')).toBeVisible();await navigate(page,'Events');await page.getByRole('button',{name:'Open event '+eventName,exact:true}).tap();await page.getByRole('button',{name:'Registrations',exact:true}).tap();await page.getByRole('button',{name:'Register new archer',exact:true}).tap();
 const recovered=page.getByRole('form',{name:'Register new archer',exact:true});await expect(recovered.getByLabel('New archer name',{exact:true})).toHaveValue(visitorName);await expect(recovered.getByRole('combobox',{name:'Bow type',exact:true})).toHaveValue('Recurve');await expect(recovered.getByLabel('New archer name',{exact:true})).toBeDisabled();await recovered.getByRole('button',{name:'Retry event change',exact:true}).tap();
 // A confirmed walk-in closes the entry form. Reopen the exact saved registration from the list.
 await expect(recovered).toHaveCount(0);
 await expect(page.getByRole('combobox',{name:'Existing archer',exact:true})).toHaveValue('');
 const card=page.getByRole('article').filter({hasText:visitorName});
 await expect(card.getByText('Accepted',{exact:true})).toBeVisible();
 await card.getByRole('button',{name:'Review registration '+visitorName+' · Recurve',exact:true}).tap();
 const savedForm=page.getByRole('form',{name:'Registration editor',exact:true});
 await expect(savedForm).toBeVisible();
 await expect(savedForm.getByLabel('Entry name',{exact:true})).toHaveValue(visitorName);
 await expect(savedForm.getByLabel('Archer number',{exact:true})).toHaveValue('Guest-1');
 const writes=gateway.requests('/api/event-management/registration').filter(row=>row.method==='POST');expect(writes.filter(row=>row.upstreamStatus===200)).toHaveLength(2);expect(writes.every(row=>row.bodyBytes.equals(first.bodyBytes))).toBe(true);
 const detail=await json(page.request,'/event-management/'+event.id);expect(detail.registrations).toHaveLength(1);expect(detail.registrations[0].revision).toBe(1);expect(detail.registrations[0].representation).toEqual({kind:'external-club',declaredName:'Synthetic Visiting Club'});
 const boot=await json<Bootstrap>(page.request,'/bootstrap'),person=boot.people.find(row=>row.id===original.definition.personId)!,entry=boot.entries.find(row=>row.id===original.definition.entryId)!;
 expect(person.name).toBe(visitorName);expect(person.coachIds).toEqual([]);expect(person.guardianIds).toEqual([]);expect(entry.status).toBe('accepted');expect((await json(page.request,'/clubs/'+club.record.id)).memberships).toEqual([]);expect(boot.eventRegistrations).toBeUndefined();expect(boot.eventAuthorities).toBeUndefined();
 // History left open follows the entry when its decision changes elsewhere.
 const revisions=card.getByRole('heading',{name:/^Revision /});
 await card.getByText('Registration history',{exact:true}).tap();await expect(revisions).toHaveText(['Revision 1']);
 for(const [index,state] of ['withdrawn','accepted'].entries())await json(page.request,'/event-management/registration',{commandId:crypto.randomUUID(),id:original.id,expectedGeneration:original.expectedGeneration,expectedVersion:index+1,reason:'Record the archer’s plans.',definition:{...original.definition,state}});
 await expect(revisions).toHaveText(['Revision 3','Revision 2','Revision 1']);
 // A successful new-person receipt clears the creation draft rather than reopening the old entry.
 await page.getByRole('button',{name:'Register new archer',exact:true}).tap();await expect(page.getByRole('form',{name:'Register new archer',exact:true}).getByLabel('New archer name',{exact:true})).toHaveValue('');
 // Register-only access is event scoped and never grants scoring or unrelated profiles.
 const scopedEmail=`event-register-${crypto.randomUUID()}@mobile.test`,scopedName='Synthetic Registration Organizer',invite=await json(page.request,'/admin/invites',{email:scopedEmail,name:scopedName,roles:['participant']}),scoped=await requests.newContext();
 try{
  await json(scoped,'/invites/accept',{token:invite.token,email:scopedEmail,name:scopedName,password});const account=await json<Bootstrap>(scoped,'/bootstrap');
  await json(page.request,'/event-management/authority',{commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedGeneration:boot.generation,expectedVersion:0,reason:'Allow registration management for this event only.',definition:{eventId:event.id,userId:account.user.id,actions:['register'],revoked:false,expiresAt:null}});
  expect((await json(scoped,'/event-management/'+event.id)).actions).toEqual(['register']);const privateData=await json<Bootstrap>(scoped,'/bootstrap');expect(privateData.hasEventAccess).toBe(true);expect(privateData.scores).toEqual([]);expect(privateData.grants).toEqual([]);expect(privateData.people).toEqual([]);expect(privateData.eventAuthorities).toBeUndefined();
  expect((await scoped.get(origin+'/api/event-management/'+crypto.randomUUID())).status()).toBe(403);
 }finally{await scoped.dispose();}
 // The accepted guest is a normal scoring entry once separately authorized.
 const round=boot.rounds!.find(row=>row.eventId===event.id)! as Round&{_version:number};
 await json(page.request,'/rounds/'+round.id+'/open',{expectedVersion:round._version});
 await json(page.request,'/admin/grants',{item:{id:crypto.randomUUID(),userId:boot.user.id,keeperId:boot.user.id,keeperName:name,eventId:event.id,roundId:round.id,entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false}});
 await page.reload();await expect(page.locator('.topbar')).toBeVisible();await navigate(page,'Events');await navigate(page,'Score');const contextToggle=page.getByRole('button',{name:'Change scoring context'});if(await contextToggle.isVisible())await contextToggle.tap();await page.getByRole('combobox',{name:'Scoring event',exact:true}).selectOption(event.id);if(await contextToggle.isVisible())await contextToggle.tap();
 await expect(page.locator('.score-card h2')).toHaveText(visitorName);await page.getByRole('button',{name:'9',exact:true}).tap();await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');expect((await json<Bootstrap>(page.request,'/bootstrap')).scores.find(row=>row.entryId===entry.id)?.marks.map(mark=>mark.symbol)).toEqual(['9']);
 await noOverflow(page);await page.screenshot({path:info.outputPath('visiting-archer-mobile.png'),fullPage:true});
});

test('an independent organizer creates an event with no club or roster prerequisite',async({page})=>{
 const email='independent-'+crypto.randomUUID()+'@mobile.test',name='Range Host';
 const invitation=await withMobileOwner(origin,client=>json(client,'/admin/invites',{email,name,roles:['admin']}));
 await json(page.request,'/invites/accept',{token:invitation.token,email,name,password});
 const before=await json(page.request,'/clubs');
 await page.goto('/');await unlock(page,email);
 await page.getByRole('button',{name:'Create event',exact:true}).tap();
 const eventName='Open Practice '+crypto.randomUUID().slice(0,8),form=page.getByRole('form',{name:'Create event',exact:true});
 await form.getByLabel('Event name',{exact:true}).fill(eventName);
 await form.getByLabel('Event date',{exact:true}).fill(new Date().toISOString().slice(0,10));
 await form.getByRole('combobox',{name:'Event host',exact:true}).selectOption('independent');
 await form.getByLabel('Organizer name',{exact:true}).fill('Riverside Friends');
 await form.getByRole('combobox',{name:'Event format',exact:true}).selectOption('__practice__');
 await form.getByLabel('Distance',{exact:true}).fill('20');
 await form.getByRole('button',{name:'Save format and use it',exact:true}).tap();
 await expect(form.getByRole('combobox',{name:'Event format',exact:true})).not.toHaveValue('__practice__');
 await noOverflow(page);await form.getByRole('button',{name:'Create event',exact:true}).tap();
 await expect(page.getByRole('form',{name:'Event details',exact:true})).toBeVisible();
 const event=(await json(page.request,'/event-management')).events.find((row:any)=>row.event.name===eventName).event;
 const detail=await json(page.request,'/event-management/'+event.id);
 expect(detail.host.host).toEqual({kind:'independent',name:'Riverside Friends'});
 expect((await json(page.request,'/clubs')).clubs).toEqual(before.clubs);
});
