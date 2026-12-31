import {test as base,expect,type APIRequestContext,type Page} from '@playwright/test';
import {PDFDocument} from 'pdf-lib';
import {defaultPreset} from '../../src/domain/seed';
import type {Bootstrap,ScoreOperation} from '../../src/domain/types';
import {submitOnlineAuthentication} from '../auth-browser';
import {withMobileOwner} from './owner-fixture';

const origin=`http://localhost:${process.env.OPENNOCK_TEST_PORT??4179}`,password='Synthetic-mobile-test-password-83917';
type Gateway=Awaited<ReturnType<typeof import('./fault-gateway').createFaultGateway>>;
const test=base.extend<{gateway:Gateway}>({gateway:async({},use)=>{const {createFaultGateway}=await import('./fault-gateway');const gateway=await createFaultGateway(origin);try{await use(gateway);}finally{await gateway.close();}},baseURL:async({gateway},use)=>use(gateway.origin)});
async function json<T=any>(client:APIRequestContext,path:string,body?:unknown):Promise<T>{const response=body===undefined?await client.get(origin+'/api'+path):await client.post(origin+'/api'+path,{headers:{Origin:origin},data:body});expect(response.status(),path+' '+await response.text()).toBe(200);return response.json();}
async function open(page:Page,label:string){if(!await page.getByRole('button',{name:label,exact:true}).isVisible())await page.getByRole('button',{name:'Toggle navigation',exact:true}).tap();await page.getByRole('navigation',{name:'Main navigation'}).getByRole('button',{name:label,exact:true}).tap();}
async function signIn(page:Page){await page.getByLabel('Email',{exact:true}).fill('owner@mobile.test');await page.getByLabel('Password',{exact:true}).fill(password);await submitOnlineAuthentication(page,'Sign in',false,true);await expect(page.locator('.topbar')).toBeVisible();}

test('paper arrow identity, sequence, Undo, and local transaction recovery on a phone',async({page,context,gateway},info)=>{
 test.setTimeout(180000);page.setDefaultTimeout(20000);
 await withMobileOwner(origin,async owner=>{
  const boot=await json<Bootstrap>(owner,'/bootstrap'),uid=crypto.randomUUID(),eventId=`paper-seq-${uid}`,entryId=`paper-entry-${uid}`,eventName=`Paper sequence ${uid.slice(0,8)}`,ownerId=boot.user.id;
  const preset={...defaultPreset,id:`paper-preset-${uid}`,name:'Paper sequence format',version:1,ends:2,arrowsPerEnd:3,openingEnds:1,closingEnds:1};await json(owner,'/admin/presets',{item:preset});
  const event=await json<any>(owner,'/event-management/configuration',{commandId:crypto.randomUUID(),id:eventId,expectedGeneration:boot.generation,expectedVersion:0,reason:'Create the paper sequence mobile fixture.',definition:{name:eventName,date:'2026-11-22',timezone:'UTC',presetId:preset.id,presetVersion:1,recordPolicy:'single'},host:{kind:'independent',name:'Synthetic club'},registrationOpen:false});
  const personId='paper-person-'+uid,keeperId='paper-keeper-'+uid;
  // A different archer at this event kept the paper card. The signed-in
  // organizer enters the arrows later on the keeper's behalf.
  for(const [id,entry,name,archerNumber] of [
   [personId,entryId,'Paper Archer','711'],
   [keeperId,'keeper-entry-'+uid,'Alex Park','712'],
  ]){
   await json(owner,'/event-management/registration',{
    commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedGeneration:boot.generation,expectedVersion:0,
    reason:'Register the archers for this round.',newPerson:{id,name,bowTypes:['Recurve']},
    definition:{eventId,entryId:entry,personId:id,bow:'Recurve',state:'accepted',hostRef:{id:eventId,version:event.record.host.revision},
     representation:{kind:'independent'},representationSource:{kind:'declared'},
     setup:{name,archerNumber,division:'Open',distance:18,unit:'m',face:'40cm',shootingOrder:false},decisionReason:null}
   });
  }
  const path=`/event-management/${eventId}/operations/preparation`,prep=await json<any>(owner,path),round=prep.rounds.find((item:any)=>item.id===eventId);await json(owner,path,{commandId:crypto.randomUUID(),eventId,expectedGeneration:boot.generation,kind:'round-open',input:{roundId:eventId,expectedVersion:round.version,reason:'Open for paper capture.'}});
  const grantId=crypto.randomUUID();
  await json(owner,path,{commandId:crypto.randomUUID(),eventId,expectedGeneration:boot.generation,kind:'task-save',input:{id:grantId,expectedVersion:0,roundId:eventId,userId:ownerId,keeperId,entryIds:[entryId],slot:'A',mode:'paper',actions:['score','correct'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false,reason:'Assign the paper keeper.'}});
  const pdf=await PDFDocument.create();pdf.addPage([300,400]).drawText('Original paper scorecard');const bytes=Buffer.from(await pdf.save());
  const upload=await owner.post('/api/evidence',{headers:{Origin:origin},multipart:{file:{name:'paper.pdf',mimeType:'application/pdf',buffer:bytes},eventId,roundId:eventId,entryId,slot:'A',kind:'scorecard'}});expect(upload.status(),await upload.text()).toBe(200);const {evidence}=await upload.json() as {evidence:{id:string;_version:number}};await json(owner,'/evidence/'+evidence.id,{_version:evidence._version,entryId,slot:'A',pages:[{page:1,status:'bound',entryId}],hold:false,keep:true});
  await page.goto('/');await signIn(page);await open(page,'Paper & photos');const view=page.getByRole('heading',{name:'Transcribe a paper record'});await expect(view).toBeVisible();
  await page.getByRole('combobox',{name:'Paper event'}).selectOption(eventId);await page.getByRole('combobox',{name:'Paper round'}).selectOption(eventId);await page.getByRole('combobox',{name:'Paper keeper assignment'}).selectOption(grantId);await page.getByRole('combobox',{name:'Paper entry'}).selectOption(entryId);await page.getByRole('combobox',{name:'Original paper evidence'}).selectOption(evidence.id);
  const panel=page.locator('section').filter({has:page.getByRole('heading',{name:'Transcribe a paper record',exact:true})}).first();
  const keypad=page.getByLabel('Paper scoring keypad');
  await page.locator('.connection').tap();
  await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
  await page.getByRole('button',{name:'Close device status'}).tap();
  for(let n=1;n<=2;n++){
   await keypad.getByRole('button',{name:'9',exact:true}).tap();
   await expect(view).toBeVisible();
   await expect(page.getByRole('button',{name:`Select paper arrow entered position ${n}: 9`,exact:true})).toBeVisible();
  }
  const written=page.getByRole('spinbutton',{name:'Written end total (optional)',exact:true});
  await written.pressSequentially('18');
  await expect(written).toHaveValue('18');
  const received=async()=>{const b=await json<Bootstrap>(page.request,'/bootstrap');return b.scores.find(item=>item.eventId===eventId&&item.entryId===entryId);};
  await expect.poll(async()=> (await received())?.writtenTotal).toBe(18);
  const initial=(await received())!;expect(initial.marks.map(mark=>mark.symbol)).toEqual(['9','9']);const originalIds=initial.marks.map(mark=>mark.id);
  expect(initial.keeperId).toBe(keeperId);expect(initial.keeperName).toBe('Alex Park');expect(initial.actorId).toBe(ownerId);
  expect(new Set([personId,initial.keeperId,initial.actorId]).size).toBe(3);
  await page.getByRole('button',{name:'Select paper arrow entered position 1: 9',exact:true}).tap();
  await page.getByRole('button',{name:'Move paper arrow later',exact:true}).tap();
  await expect.poll(async()=> (await received())?.marks.map(mark=>mark.id)).toEqual([...originalIds].reverse());
  await page.getByRole('button',{name:'Undo mark edit',exact:true}).tap();
  await expect.poll(async()=> (await received())?.marks.map(mark=>mark.id)).toEqual(originalIds);
  await expect(panel.getByRole('status').filter({hasText:/Received|received/})).toBeVisible();

  gateway.setFault('*','offline');await context.setOffline(true);
  await page.evaluate(()=>{
   const proto=IDBObjectStore.prototype,original=proto.put;let armed=false;
   Object.defineProperty(window,'armPaperWriteFailure',{value:()=>{armed=true;}});
   proto.put=function(...args:Parameters<IDBObjectStore['put']>){if(armed&&this.name==='operations'){armed=false;throw new DOMException('Synthetic device write failure','QuotaExceededError');}return original.apply(this,args);};
  });
  const firstArrow=page.getByRole('button',{name:'Select paper arrow entered position 1: 9',exact:true});if(await firstArrow.getAttribute('aria-pressed')!=='true')await firstArrow.tap();
  await page.evaluate(()=>{(window as unknown as {armPaperWriteFailure:()=>void}).armPaperWriteFailure();});
  await page.getByRole('button',{name:'Remove arrow',exact:true}).tap();
  const recovery=page.getByRole('region',{name:'Unsaved paper changes'});
  await expect(recovery).toBeVisible();await expect(recovery).toContainText('Remove paper arrow 1');
  await expect(page.getByRole('button',{name:'Next end',exact:true})).toBeDisabled();
  await page.getByRole('link',{name:/Open Nock/}).tap();
  await expect(view).toBeVisible();await expect(recovery).toBeVisible();
  await open(page,'Score');await expect(view).toBeVisible();await expect(recovery).toBeVisible();
  await page.getByRole('button',{name:'Retry paper changes',exact:true}).tap();
  await expect(recovery).toHaveCount(0);await expect(view).toBeVisible();
  await expect(page.getByRole('button',{name:/Select paper arrow entered position/})).toHaveCount(1);
  await expect(written).toHaveValue('18');
  await keypad.getByRole('button',{name:'7',exact:true}).tap();
  await expect(page.getByRole('button',{name:'Select paper arrow entered position 2: 7',exact:true})).toBeVisible();
  await expect(panel.getByRole('status').filter({hasText:'Saved on device'})).toBeVisible();
  await expect(written).toHaveValue('18');
  await page.getByRole('button',{name:'Select paper arrow entered position 2: 7',exact:true}).tap();
  const actions=page.getByRole('group',{name:'Selected paper arrow actions',exact:true});
  for(const button of await actions.getByRole('button').all()){
   const box=await button.boundingBox();expect(box!.height).toBeGreaterThanOrEqual(44);expect(box!.width).toBeGreaterThanOrEqual(44);
  }
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  await actions.scrollIntoViewIfNeeded();await page.screenshot({path:info.outputPath('paper-arrow-actions.png'),fullPage:true});
  await page.reload();await signIn(page);await open(page,'Paper & photos');
  await expect(view).toBeVisible();
  await expect(page.getByRole('button',{name:'Select paper arrow entered position 1: 9',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Select paper arrow entered position 2: 7',exact:true})).toBeVisible();
  await expect(written).toHaveValue('18');
  gateway.setFault('/api/operations','drop-after-commit-then-hold');gateway.setFault('*',null);await context.setOffline(false);
  await expect.poll(()=>gateway.requests('/api/operations').filter(row=>row.dropped&&row.upstreamStatus===200).length).toBe(1);
  const dropped=gateway.requests('/api/operations').find(row=>row.dropped&&row.upstreamStatus===200)!;
  const sent=JSON.parse(dropped.body).operations as ScoreOperation[];
  expect(sent.map(operation=>operation.kind)).toEqual(['delete','marks']);
  expect(sent[0].marks).toEqual([initial.marks[1]]);
  expect(sent[1].marks[0]).toEqual(initial.marks[1]);expect(sent[1].marks.map(mark=>mark.symbol)).toEqual(['9','7']);
  for(const operation of sent)expect(operation).toMatchObject({source:'paper',keeperId,evidenceId:evidence.id,evidencePage:1,writtenTotal:18,orderKnown:false,outOfOrder:false});
  gateway.setFault('/api/operations',null);
  await page.locator('.connection').tap();await page.getByRole('button',{name:'Retry sync',exact:true}).tap();
  await expect(panel.getByRole('status').filter({hasText:/Received|received/})).toBeVisible();
  const after=(await received())!;
  expect(after.marks).toEqual(sent[1].marks);expect(after.revision).toBe(initial.revision+4);
  expect(after).toMatchObject({keeperId,actorId:ownerId,source:'paper',evidenceId:evidence.id,evidencePage:1,writtenTotal:18,orderKnown:false,outOfOrder:false});
  const attempts=gateway.requests('/api/operations').filter(row=>row.body===dropped.body&&row.upstreamStatus===200);
  expect(attempts.length).toBeGreaterThanOrEqual(2);
 });
});
