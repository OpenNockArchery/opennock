import {PDFDocument} from 'pdf-lib';
import {test as base,expect,type APIRequestContext,type Page} from '@playwright/test';
import {createSampleData} from '../../src/domain/seed';
import type {Bootstrap} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {createFaultGateway,type GatewayRequest} from './fault-gateway';
import {withMobileOwner} from './owner-fixture';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`,password='Synthetic-mobile-test-password-83917';
type Gateway=Awaited<ReturnType<typeof createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({gateway:async({},use)=>{const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},baseURL:async({gateway},use)=>use(gateway.origin)});
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{
 const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});expect(response.status(),path).toBe(200);return response.json();
}
async function open(page:Page,label:string){const menu=page.getByRole('button',{name:'Toggle navigation'});if(await menu.isVisible())await menu.tap();await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:label,exact:true}).tap();}
async function unlock(page:Page,email:string,offline=false){await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);if(offline)await page.getByRole('button',{name:'Sign in',exact:true}).tap();else await submitOnlineAuthentication(page,'Sign in',false,true);await expect(page.locator('.topbar')).toBeVisible();if(!offline){await page.getByRole('button',{name:'Open scoring',exact:true}).tap();await expect(page.locator('.score-card h2')).toBeVisible();}}
async function encryptedAttachments(page:Page){return page.evaluate(()=>new Promise<string>((resolve,reject)=>{const request=indexedDB.open('opennock-private-v1');request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result,tx=db.transaction('attachments','readonly'),read=tx.objectStore('attachments').getAll();tx.oncomplete=()=>{db.close();resolve(JSON.stringify(read.result,(_key,value)=>value instanceof ArrayBuffer?[...new Uint8Array(value)]:value));};tx.onabort=()=>{db.close();reject(tx.error);};};}));}
async function uploadParts(record:GatewayRequest){const boundary=record.bodyBytes.subarray(2,record.bodyBytes.indexOf('\r\n')).toString();const form=await new Response(new Uint8Array(record.bodyBytes),{headers:{'Content-Type':'multipart/form-data; boundary='+boundary}}).formData();return {command:JSON.parse(String(form.get('command'))),file:Buffer.from(await(form.get('file') as File).arrayBuffer())};}

test('an offline original survives reload and a lost upload reply while scoring continues',async({page,context,gateway},info)=>{
 test.setTimeout(180000);page.setDefaultTimeout(15000);
 const email=`paper-${crypto.randomUUID()}@mobile.test`,name='Paper keeper';
 const invite=await withMobileOwner(origin,owner=>json<{token:string}>(owner,'/admin/invites',{email,name,roles:['admin']}));
 await json(page.request,'/invites/accept',{token:invite.token,email,name,password});
 const data=await json<Bootstrap>(page.request,'/bootstrap'),sample=createSampleData(crypto.randomUUID());
 for(const collection of ['presets','events','lanes','groups','people','entries'] as const)for(const item of sample[collection])await json(page.request,'/admin/'+collection,{item:collection==='groups'?{...item,entryIds:[]}:item});
 const event=sample.events[0],entry=sample.entries[0];
 await json(page.request,'/admin/grants',{item:{id:crypto.randomUUID(),userId:data.user.id,keeperId:data.user.id,keeperName:name,eventId:event.id,entryIds:sample.entries.map(value=>value.id),slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false}});
 await page.goto('/');await unlock(page,email);
 await page.locator('.connection').tap();await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Ready to work offline');await page.getByRole('button',{name:'Close device status'}).tap();
 await open(page,'Paper & photos');const form=page.getByRole('form',{name:'Upload original',exact:true});
 await form.getByRole('combobox',{name:'Event',exact:true}).selectOption(event.id);await form.getByRole('combobox',{name:'Round',exact:true}).selectOption(event.id);await form.getByRole('combobox',{name:'Archer (optional for shared pages)',exact:true}).selectOption(entry.id);await form.getByRole('combobox',{name:'Record copy',exact:true}).selectOption('A');
 const pdf=await PDFDocument.create();pdf.addPage([300,400]).drawText('Synthetic original for interrupted upload');const original=Buffer.from(await pdf.save());
 await form.getByLabel('Original file',{exact:true}).setInputFiles({name:'Saved scorecard.pdf',mimeType:'application/pdf',buffer:original});
 gateway.setFault('*','offline');await context.setOffline(true);await form.getByRole('button',{name:'Upload original',exact:true}).tap();
 const pending=page.getByRole('region',{name:'Pending uploads'});await expect(pending).toContainText('Waiting for connection.');
 const encrypted=await encryptedAttachments(page);expect(JSON.parse(encrypted)).toHaveLength(1);expect(encrypted).not.toContain('Saved scorecard');expect(encrypted).not.toContain('Synthetic original');expect(gateway.requests('/api/evidence')).toHaveLength(0);
 await page.reload();await unlock(page,email,true);await open(page,'Paper & photos');await expect(pending).toContainText('Saved scorecard.pdf');expect(await encryptedAttachments(page)).toBe(encrypted);
 await open(page,'Score');await page.getByRole('button',{name:'8',exact:true}).tap();await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Saved on this device');
 gateway.setFault('*',null);gateway.setFault('/api/evidence','drop-after-commit-then-hold','POST');await context.setOffline(false);
 await expect.poll(()=>gateway.requests('/api/evidence').filter(value=>value.upstreamStatus===200&&value.dropped).length,{timeout:45000}).toBe(1);
 await expect(page.getByRole('status',{name:'Current end save status'})).toContainText('Received by server');
 const first=gateway.requests('/api/evidence').find(value=>value.upstreamStatus===200&&value.dropped)!,firstParts=await uploadParts(first);expect(firstParts.file).toEqual(original);
 const committed=await json<Bootstrap>(page.request,'/bootstrap'),saved=committed.evidence.filter(value=>value.hash===firstParts.command.hash);expect(saved).toHaveLength(1);expect(committed.scores.some(value=>value.eventId===event.id&&value.marks[0]?.symbol==='8')).toBe(true);
 expect(await encryptedAttachments(page)).toBe(encrypted);
 await page.reload();await expect(page.locator('.topbar')).toBeVisible();await open(page,'Paper & photos');await expect(pending).toContainText('Saved scorecard.pdf');
 await expect.poll(()=>gateway.requests('/api/evidence').filter(value=>value.completion==='held').length).toBe(1);
 const held=gateway.requests('/api/evidence').find(value=>value.completion==='held')!,secondParts=await uploadParts(held);expect(secondParts.command).toEqual(firstParts.command);expect(secondParts.file).toEqual(original);expect(await encryptedAttachments(page)).toBe(encrypted);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1)).toBe(true);await page.screenshot({path:info.outputPath('pending-original.png'),fullPage:true});
 gateway.setFault('/api/evidence',null,'POST');await expect(pending).toHaveCount(0,{timeout:45000});expect(JSON.parse(await encryptedAttachments(page))).toHaveLength(0);
 const replay=gateway.requests('/api/evidence').filter(value=>value.upstreamStatus===200&&!value.dropped).at(-1)!;expect((await uploadParts(replay)).command).toEqual(firstParts.command);
 const complete=await json<Bootstrap>(page.request,'/bootstrap');expect(complete.evidence.filter(value=>value.hash===firstParts.command.hash).map(value=>value.id)).toEqual([saved[0].id]);
 const bytes=await withMobileOwner(origin,async owner=>{const response=await owner.get('/api/evidence/'+saved[0].id+'/file');expect(response.status()).toBe(200);return response.body();});expect(bytes).toEqual(original);
});
