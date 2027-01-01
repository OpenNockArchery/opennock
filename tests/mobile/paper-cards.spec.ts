import {PDFDocument,StandardFonts,rgb} from 'pdf-lib';
import {test as base,expect,type APIRequestContext,type Page} from '@playwright/test';
import {createSampleData} from '../../src/domain/seed';
import type {Bootstrap,Evidence} from '../../src/domain/types';
import type {PaperCard,PaperCapture} from '../../src/domain/paper-card';
import {submitOnlineAuthentication} from '../auth-browser';
import {createFaultGateway} from './fault-gateway';
import {withMobileOwner} from './owner-fixture';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`,password='Synthetic-mobile-test-password-83917';
type Saved={card:PaperCard;capture:PaperCapture};
type Gateway=Awaited<ReturnType<typeof createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({gateway:async({},use)=>{const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},baseURL:async({gateway},use)=>use(gateway.origin)});
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});expect(response.status(),path).toBe(200);return response.json();}
async function unlock(page:Page,email:string,offline=false){await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);if(offline)await page.getByRole('button',{name:'Sign in',exact:true}).tap();else await submitOnlineAuthentication(page,'Sign in',false,true);await expect(page.locator('.topbar')).toBeVisible();}
async function openPaper(page:Page,eventId:string){const menu=page.getByRole('button',{name:'Toggle navigation'});if(await menu.isVisible())await menu.tap();await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Paper & photos',exact:true}).tap();const event=page.getByRole('combobox',{name:'Event',exact:true,includeHidden:true});if(await event.inputValue()!==eventId)await event.selectOption(eventId);}
async function selectArea(page:Page,pageNumber:number,pageCount:number){
 const editor=page.getByRole('region',{name:'Card editor'});
 const select=editor.getByRole('button',{name:'Select card area',exact:true});if(await select.isVisible())await select.tap();
 const canvas=editor.getByLabel('Source page; drag to select one card');await expect(canvas).toBeVisible({timeout:30000});
 const pages=editor.getByRole('combobox',{name:'Page',exact:true});
 if(pageCount===1){
  expect(pageNumber).toBe(1);
  await expect(pages).toHaveCount(0);
 }else{
  await expect(pages.getByRole('option')).toHaveCount(pageCount);
  await pages.selectOption(String(pageNumber));await expect(pages).toHaveValue(String(pageNumber));
 }
 await expect(canvas).toBeVisible();
 await canvas.scrollIntoViewIfNeeded();const box=(await canvas.boundingBox())!;
 await canvas.tap({position:{x:box.width*.05,y:box.height*.05}});
 await expect(editor.getByText('Tap the opposite corner.',{exact:true})).toBeVisible();
 await canvas.tap({position:{x:box.width*.47,y:box.height*.95}});
 await expect(editor.getByLabel('Selected card preview')).toBeVisible();
 await editor.getByRole('button',{name:'Add selected area',exact:true}).tap();
}

test('multi-page cards survive offline reload and exact retry, and replacement is discoverable on another device',async({page,context,browser,gateway},info)=>{
 test.setTimeout(180000);page.setDefaultTimeout(15000);
 const email=`cards-${crypto.randomUUID()}@mobile.test`,name='Paper reviewer';
 const invite=await withMobileOwner(origin,owner=>json<{token:string}>(owner,'/admin/invites',{email,name,roles:['admin']}));
 await json(page.request,'/invites/accept',{token:invite.token,email,name,password});
 const data=await json<Bootstrap>(page.request,'/bootstrap'),sample=createSampleData(crypto.randomUUID()),event=sample.events[0],entry=sample.entries[0];
 for(const collection of ['presets','events','lanes','groups','people','entries'] as const)for(const item of sample[collection])await json(page.request,'/admin/'+collection,{item:collection==='groups'?{...item,entryIds:[]}:item});
 async function upload(filename:string,pages:number){
  const pdf=await PDFDocument.create(),font=await pdf.embedFont(StandardFonts.Helvetica);
  for(let i=0;i<pages;i++){const sheet=pdf.addPage([400,400]);sheet.drawRectangle({x:0,y:0,width:200,height:400,color:rgb(1,.9,.8)});sheet.drawRectangle({x:200,y:0,width:200,height:400,color:rgb(.6,.8,1)});sheet.drawText(`CARD PAGE ${i+1}`,{x:20,y:350,size:14,font});sheet.drawText('OTHER ARCHER',{x:220,y:350,size:14,font});}
  const bytes=Buffer.from(await pdf.save()),response=await page.request.post(origin+'/api/evidence',{headers:{Origin:origin},multipart:{eventId:event.id,roundId:event.id,slot:'A',kind:'scorecard',file:{name:filename,mimeType:'application/pdf',buffer:bytes}}});expect(response.status()).toBe(200);return {evidence:(await response.json()).evidence as Evidence,bytes};
 }
 const original=await upload('Two-page score sheet.pdf',2),replacement=await upload('Clearer scan.pdf',1);
 await page.goto('/');await unlock(page,email);
 await page.locator('.connection').tap();await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Ready to work offline');await page.getByRole('button',{name:'Close device status'}).tap();
 await openPaper(page,event.id);
 const cards=page.getByRole('region',{name:'Paper cards',exact:true}),editor=page.getByRole('region',{name:'Card editor'}),areas=page.getByRole('list',{name:'Card areas'});
 await cards.getByRole('button',{name:'Add card',exact:true}).tap();
 await editor.getByRole('combobox',{name:'Archer',exact:true}).selectOption(entry.id);
 await editor.getByRole('combobox',{name:'Scored by',exact:true}).selectOption(data.user.id);
 await editor.getByRole('combobox',{name:'Source file',exact:true}).selectOption(original.evidence.id);
 await selectArea(page,1,original.evidence.pageCount);await selectArea(page,2,original.evidence.pageCount);await expect(areas.getByRole('listitem')).toHaveCount(2);
 expect(await editor.getByRole('checkbox').count()).toBe(0);await expect(editor.getByText(/rule version|display order|reviewed/i)).toHaveCount(0);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1)).toBe(true);
 await page.screenshot({path:info.outputPath('multi-page-card-editor.png'),fullPage:true});
 gateway.setFault('*','offline');await context.setOffline(true);
 await page.reload();await unlock(page,email,true);await openPaper(page,event.id);await expect(areas.getByRole('listitem')).toHaveCount(2);
 await editor.getByRole('button',{name:'Save card',exact:true}).tap();const pending=page.getByRole('region',{name:'Pending paper cards'});await expect(pending).toContainText('Waiting for connection.');
 await page.reload();await unlock(page,email,true);await openPaper(page,event.id);await expect(pending).toContainText('Waiting for connection.');
 gateway.setFault('*',null);gateway.setFault('/api/paper-cards','drop-after-commit-then-hold','POST');await context.setOffline(false);
 await expect.poll(()=>gateway.requests('/api/paper-cards').filter(value=>value.method==='POST'&&value.upstreamStatus===200&&value.dropped).length,{timeout:45000}).toBe(1);
 const first=gateway.requests('/api/paper-cards').find(value=>value.method==='POST'&&value.dropped)!;
 await page.reload();await expect(page.locator('.topbar')).toBeVisible();await openPaper(page,event.id);await expect(pending).toBeVisible();
 gateway.setFault('/api/paper-cards',null,'POST');await expect(pending).toHaveCount(0,{timeout:45000});
 const replay=gateway.requests('/api/paper-cards').find(value=>value.method==='POST'&&value.upstreamStatus===200&&!value.dropped)!;expect(replay.body).toBe(first.body);
 const listPath='/paper-cards?'+new URLSearchParams({eventId:event.id,roundId:event.id});
 const created=await json<{cards:Saved[]}>(page.request,listPath);expect(created.cards).toHaveLength(1);const saved=created.cards[0];expect(saved.capture.parts.map(value=>value.page)).toEqual([1,2]);expect(saved.card.keeperId).toBe(data.user.id);
 await expect(cards.getByRole('heading',{name:entry.name,exact:true})).toBeVisible();
 await cards.getByRole('button',{name:'Replace scan',exact:true}).tap();await editor.getByRole('combobox',{name:'Source file',exact:true}).selectOption(replacement.evidence.id);await selectArea(page,1,replacement.evidence.pageCount);
 await editor.getByRole('button',{name:'Save card',exact:true}).tap();await expect.poll(async()=>((await json<{cards:Saved[]}>(page.request,listPath)).cards[0]?.card.revision)).toBe(2);
 const updated=(await json<{cards:Saved[]}>(page.request,listPath)).cards[0];expect(updated.card.id).toBe(saved.card.id);expect(updated.capture.replacesCaptureId).toBe(saved.capture.id);expect(updated.capture.parts).toHaveLength(1);expect(updated.capture.parts[0].originalId).toBe(replacement.evidence.id);
 const originalAgain=await page.request.get(origin+'/api/evidence/'+original.evidence.id+'/file');expect(await originalAgain.body()).toEqual(original.bytes);
 const other=await browser.newContext({viewport:page.viewportSize()!,hasTouch:true,isMobile:true});
 try{const second=await other.newPage();await second.goto(gateway.origin);await unlock(second,email);await openPaper(second,event.id);const remote=second.getByRole('region',{name:'Paper cards',exact:true});await expect(remote.getByRole('heading',{name:entry.name,exact:true})).toBeVisible();await expect(remote).toContainText('1 area · Readable');expect(await second.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1)).toBe(true);await second.screenshot({path:info.outputPath('paper-card-on-second-device.png'),fullPage:true});}
 finally{await other.close();}
 // A receipt cached by this phone cannot resurrect a card once a replacement
 // uses a mixed original that its now-scoped keeper cannot view.
 const mixed=await upload('Mixed private original.pdf',1);
 await json(page.request,'/evidence/'+replacement.evidence.id,{_version:1,entryId:entry.id,slot:'A',pages:[{page:1,status:'bound',entryId:entry.id}]});
 await json(page.request,'/admin/grants',{item:{id:crypto.randomUUID(),userId:data.user.id,keeperId:data.user.id,keeperName:name,eventId:event.id,roundId:event.id,entryIds:[entry.id],slot:'A',mode:'paper',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false}});
 await cards.getByRole('button',{name:'Refresh cards',exact:true}).tap();await expect(cards.getByRole('heading',{name:entry.name,exact:true})).toBeVisible();
 await withMobileOwner(origin,owner=>json(owner,'/paper-cards',{commandId:crypto.randomUUID(),siteId:data.siteId,generation:data.generation,kind:'replace',cardId:updated.card.id,expectedRevision:updated.card.revision,captureId:crypto.randomUUID(),parts:[{...updated.capture.parts[0],originalId:mixed.evidence.id,originalHash:mixed.evidence.hash,originalVersion:1}],status:'readable'}));
 await cards.getByRole('button',{name:'Refresh cards',exact:true}).tap();await expect(cards.getByRole('heading',{name:entry.name,exact:true})).toHaveCount(0);
 expect((await page.request.get(origin+'/api/paper-cards/'+updated.card.id)).status()).toBe(403);
});
