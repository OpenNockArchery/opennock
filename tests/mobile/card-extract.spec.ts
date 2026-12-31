import {PDFDocument,StandardFonts,rgb} from 'pdf-lib';
import {test as base,expect,request,type APIRequestContext,type Page} from '@playwright/test';
import {createSampleData} from '../../src/domain/seed';
import type {Bootstrap,Evidence} from '../../src/domain/types';
import {validateCardRaster} from '../../src/domain/card-raster';
import {submitOnlineAuthentication} from '../auth-browser';
import {createFaultGateway} from './fault-gateway';
import {withMobileOwner} from './owner-fixture';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`,password='Synthetic-mobile-test-password-83917';
type Gateway=Awaited<ReturnType<typeof createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({gateway:async({},use)=>{const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},baseURL:async({gateway},use)=>use(gateway.origin)});
async function json<T>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});expect(response.status(),path).toBe(200);return response.json();}
async function openPaper(page:Page){const menu=page.getByRole('button',{name:'Toggle navigation'});if(await menu.isVisible())await menu.tap();await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:'Paper & photos',exact:true}).tap();}
async function unlock(page:Page,email:string){await page.getByLabel('Email',{exact:true}).fill(email);await page.getByLabel('Password',{exact:true}).fill(password);await submitOnlineAuthentication(page,'Sign in',false,true);await expect(page.locator('.topbar')).toBeVisible();}

test('a phone makes a private card copy without releasing its shared original',async({page,gateway},info)=>{
 test.setTimeout(150000);page.setDefaultTimeout(15000);
 const email=`extract-owner-${crypto.randomUUID()}@mobile.test`,coachEmail=`extract-coach-${crypto.randomUUID()}@mobile.test`,coach=await request.newContext();
 try{
  const invitations=await withMobileOwner(origin,async owner=>({owner:await json<{token:string}>(owner,'/admin/invites',{email,name:'Card reviewer',roles:['admin']}),coach:await json<{token:string}>(owner,'/admin/invites',{email:coachEmail,name:'Card coach',roles:['coach']})}));
  await json(page.request,'/invites/accept',{token:invitations.owner.token,email,name:'Card reviewer',password});
  await json(coach,'/invites/accept',{token:invitations.coach.token,email:coachEmail,name:'Card coach',password});
  const coachData=await json<Bootstrap>(coach,'/bootstrap'),sample=createSampleData(crypto.randomUUID()),entry=sample.entries[0],event=sample.events[0];
  for(const collection of ['presets','events','lanes','groups','people','entries'] as const)for(const item of sample[collection])await json(page.request,'/admin/'+collection,{item:collection==='groups'?{...item,entryIds:[]}:collection==='people'&&item.id===entry.archerId?{...item,coachIds:[coachData.user.id]}:item});
  const pdf=await PDFDocument.create(),sheet=pdf.addPage([400,400]),font=await pdf.embedFont(StandardFonts.Helvetica);
  sheet.drawRectangle({x:0,y:0,width:200,height:400,color:rgb(1,0,0)});sheet.drawRectangle({x:200,y:0,width:200,height:400,color:rgb(0,0,1)});sheet.drawText('PERMITTED CARD',{x:20,y:350,size:14,font});sheet.drawText('OTHER PRIVATE CARD',{x:210,y:350,size:12,font});
  const original=Buffer.from(await pdf.save()),upload=await page.request.post(origin+'/api/evidence',{headers:{Origin:origin},multipart:{eventId:event.id,roundId:event.id,slot:'A',kind:'scorecard',file:{name:'Shared sheet.pdf',mimeType:'application/pdf',buffer:original}}});expect(upload.status()).toBe(200);
  const source=(await upload.json()).evidence as Evidence;
  const bypass=await page.request.post(origin+'/api/admin/evidence',{headers:{Origin:origin},data:{item:{...source,objectKey:'unrelated/private/object'}}});expect(bypass.status()).toBe(409);
  expect((await coach.get(origin+'/api/evidence/'+source.id+'/file')).status()).toBe(404);
  await page.goto('/');await unlock(page,email);await openPaper(page);
  await page.getByRole('combobox',{name:'Event',exact:true}).selectOption(event.id);
  const sourceCard=page.getByRole('article').filter({has:page.getByRole('heading',{name:'Shared sheet.pdf',exact:true})});
  await sourceCard.getByRole('button',{name:'Create card copy',exact:true}).tap();
  const canvas=sourceCard.getByLabel('Source page; drag to select one card');await expect(canvas).toBeVisible({timeout:30000});
  await sourceCard.getByRole('button',{name:'Close card copy',exact:true}).tap();await expect(canvas).toHaveCount(0);
  await sourceCard.getByRole('button',{name:'Create card copy',exact:true}).tap();await expect(canvas).toBeVisible();
  await sourceCard.getByRole('button',{name:'Rotate page right',exact:true}).tap();
  await expect.poll(()=>canvas.evaluate((element:HTMLCanvasElement)=>[...element.getContext('2d')!.getImageData(element.width*.75,element.height*.25,1,1).data]).catch(()=>[])).toEqual([255,0,0,255]);
  await canvas.scrollIntoViewIfNeeded();const bounds=(await canvas.boundingBox())!;if(info.project.name.includes('webkit')){await canvas.tap({position:{x:bounds.width*.04,y:bounds.height*.04}});await canvas.tap({position:{x:bounds.width*.96,y:bounds.height*.46}});}else{await page.mouse.move(bounds.x+bounds.width*.04,bounds.y+bounds.height*.04);await page.mouse.down();await page.mouse.move(bounds.x+bounds.width*.96,bounds.y+bounds.height*.46,{steps:8});await page.mouse.up();}
  const preview=sourceCard.getByLabel('Selected card preview');await expect(preview).toBeVisible();
  const pixel=await preview.evaluate((element:HTMLCanvasElement)=>[...element.getContext('2d')!.getImageData(element.width/2,element.height/2,1,1).data]);expect(pixel).toEqual([255,0,0,255]);
  await sourceCard.getByText('Adjust selection',{exact:true}).tap();
  const width=sourceCard.getByLabel('Width',{exact:true}),selectedWidth=await width.inputValue();await width.fill('280');await width.press('Tab');await expect(width).toHaveValue('280');await width.fill(selectedWidth);await width.press('Tab');
  await sourceCard.getByRole('combobox',{name:'Card archer',exact:true}).selectOption(entry.id);await expect(sourceCard.getByRole('button',{name:'Share with '+entry.name,exact:true})).toBeEnabled();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth+1)).toBe(true);
  await page.screenshot({path:info.outputPath('card-crop-phone.png'),fullPage:true});
  gateway.setFault('/api/evidence','drop-after-commit-then-hold','POST');
  await sourceCard.getByRole('button',{name:'Share with '+entry.name,exact:true}).tap();
  await expect.poll(()=>gateway.requests('/api/evidence').filter(value=>value.upstreamStatus===200&&value.dropped).length,{timeout:45000}).toBe(1);
  const first=gateway.requests('/api/evidence').find(value=>value.upstreamStatus===200&&value.dropped)!;
  await page.reload();await expect(page.locator('.topbar')).toBeVisible();await openPaper(page);
  await expect(page.getByRole('region',{name:'Pending uploads'})).toContainText('Card '+entry.archerNumber+'.png');
  gateway.setFault('/api/evidence',null,'POST');
  await expect(page.getByRole('region',{name:'Pending uploads'})).toHaveCount(0,{timeout:45000});
  const complete=await json<Bootstrap>(page.request,'/bootstrap'),copies=complete.evidence.filter(value=>value.extract?.originalId===source.id);expect(copies).toHaveLength(1);const copy=copies[0];expect(copy.extract).toMatchObject({originalHash:source.hash,page:1,rotation:90});expect(copy.slot).toBe('A');expect(copy.entryId).toBe(entry.id);
  const originalAgain=await page.request.get(origin+'/api/evidence/'+source.id+'/file');expect(await originalAgain.body()).toEqual(original);
  const visible=await json<Bootstrap>(coach,'/bootstrap');expect(visible.evidence.map(value=>value.id)).toContain(copy.id);expect(visible.evidence.map(value=>value.id)).not.toContain(source.id);
  expect((await coach.get(origin+'/api/evidence/'+source.id+'/file')).status()).toBe(404);
  const allowed=await coach.get(origin+'/api/evidence/'+copy.id+'/file');expect(allowed.status()).toBe(200);expect(allowed.headers()['cache-control']).toBe('private, no-store');
  const png=new Uint8Array(await allowed.body());await validateCardRaster(png,copy.extract!.width,copy.extract!.height);
  expect(Buffer.from(png).includes(Buffer.from('OTHER PRIVATE CARD'))).toBe(false);
  const decode=await page.evaluate(async bytes=>{const image=await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:'image/png'})),canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;const context=canvas.getContext('2d')!;context.drawImage(image,0,0);image.close();const values=context.getImageData(0,0,canvas.width,canvas.height).data;let blue=0,black=0;for(let i=0;i<values.length;i+=4){if(values[i+2]>200&&values[i]<30)blue++;if(values[i]<30&&values[i+1]<30&&values[i+2]<30)black++;}return {blue,black,width:canvas.width,height:canvas.height};},[...png]);expect(decode.blue).toBe(0);expect(decode.black).toBeGreaterThan(50);expect(decode.width).toBe(copy.extract!.width);
  const retried=gateway.requests('/api/evidence').find(value=>value.upstreamStatus===200&&!value.dropped)!;
  async function parts(bytes:Buffer){const boundary=bytes.subarray(2,bytes.indexOf('\r\n')).toString(),form=await new Response(new Uint8Array(bytes),{headers:{'Content-Type':'multipart/form-data; boundary='+boundary}}).formData();return {command:JSON.parse(String(form.get('command'))),bytes:Buffer.from(await(form.get('file') as File).arrayBuffer())};}
  expect(await parts(retried.bodyBytes)).toEqual(await parts(first.bodyBytes));
 }finally{await coach.dispose();}
});
