import {expect,request,test,type APIRequestContext,type Locator} from '@playwright/test';
import {PDFDocument,StandardFonts,rgb} from 'pdf-lib';
import type {PaperCard,PaperCardCommand,PaperCardReceipt} from '../../src/domain/paper-card';
import {paperCheckCurrent} from '../../src/domain/paper-check';
import {entryResult} from '../../src/domain/scoring';
import type {Evidence,ScoreEnd} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';
import {withMobileOwner} from '../mobile/owner-fixture';
import {snapshot,withRestoreSite} from './group-restore-fixture';
import {paperCardFixture} from './paper-card-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});
type Fixture=Awaited<ReturnType<typeof paperCardFixture>>;
type FileRecord=Evidence&{_version:number};
const names={original:'winter-indoor.pdf',copy:'Range copy.pdf',bad:'Bad scan.pdf'};

// Same archer, keeper, arrows, page and dimensions. Only the second print
// bears the teal stamp. The third scan lost the bottom half of the grid.
async function copyPdf(bytes:Buffer,damaged:boolean){
 const book=await PDFDocument.load(bytes),sheet=book.getPage(0);
 if(damaged){
  sheet.drawRectangle({x:0,y:0,width:456,height:141,color:rgb(.88,.89,.9)});
  sheet.drawRectangle({x:0,y:137,width:456,height:4,color:rgb(.72,.74,.76)});
 }else{
  const font=await book.embedFont(StandardFonts.HelveticaBold);
  sheet.drawRectangle({x:330,y:252,width:110,height:36,color:rgb(.04,.36,.34)});
  sheet.drawText('Range copy',{font,x:342,y:264,size:15,color:rgb(1,1,1)});
 }
 return Buffer.from(await book.save());
}

async function prepareCards(f:Fixture,client:APIRequestContext,origin:string){
 const {uuid,boot,event,entry,keeper,send}=f;
 const scope={siteId:boot.siteId,generation:boot.generation};
 const binding={eventId:event.id,roundId:event.id,entryId:entry.id,slot:'B' as const};
 const buffers=new Map([[f.evidenceId,f.bytes]]);
 async function upload(name:string,damaged=false){
  const buffer=await copyPdf(f.bytes,damaged);
  const upload=await client.post('/api/evidence',{headers:{Origin:origin},multipart:{
   ...binding,kind:'scorecard',file:{name,mimeType:'application/pdf',buffer}
  }});
  expect(upload.status()).toBe(200);
  const {evidence}=await upload.json() as {evidence:FileRecord};
  buffers.set(evidence.id,buffer);
  const {evidence:bound}=await send<{evidence:FileRecord}>('/evidence/'+evidence.id,{
   _version:evidence._version,entryId:entry.id,slot:'B',pages:[{page:1,status:'bound',entryId:entry.id}],hold:false,keep:true
  });
  return bound;
 }
 async function create(file:FileRecord,status:'readable'|'pending'){
  const {card}=await send<PaperCardReceipt>('/paper-cards',{
   ...scope,...binding,cardId:uuid(),commandId:uuid(),kind:'create',expectedRevision:0,
   keeperId:keeper.id,captureId:uuid(),status,parts:[{originalId:file.id,originalHash:file.hash,
    originalVersion:file._version,page:1,rotation:0,sourceWidth:912,sourceHeight:600,x:0,y:0,width:912,height:600}]
  } satisfies PaperCardCommand);
  expect(card).toMatchObject({...binding,keeperId:keeper.id,status,revision:1});
  return card;
 }
 const source=(await f.snapshot()).evidence.find(file=>file.id===f.evidenceId) as FileRecord;
 const second=await upload(names.copy),third=await upload(names.bad,true);
 expect(new Set([source.hash,second.hash,third.hash]).size).toBe(3);
 const original=await create(source,'readable'),copy=await create(second,'readable'),bad=await create(third,'pending');
 // Reversing the decision would retire the only original with received scores.
 const base={...scope,cardId:original.id,expectedRevision:original.revision};
 const forbidden:PaperCardCommand[]=[
  {...base,commandId:uuid(),kind:'duplicate',targetCardId:copy.id,targetRevision:copy.revision},
  {...base,commandId:uuid(),kind:'review',status:'excluded'}
 ];
 for(const data of forbidden){
  const response=await client.post('/api/paper-cards',{headers:{Origin:origin},data});
  expect(response.status()).toBe(409);
 }
 return {original,copy,bad,buffers};
}

async function readCard(client:APIRequestContext,card:PaperCard){
 const response=await client.get('/api/paper-cards/'+card.id);
 expect(response.status()).toBe(200);
 return (await response.json() as {card:PaperCard}).card;
}

async function checkImage(panel:Locator,expected:keyof typeof names){
 const preview=panel.getByRole('img',{name:'Page 1',exact:true});
 await expect(preview).toBeVisible();
 const overflow=await preview.evaluate(element=>{
  const viewport=element.closest('[data-zoom]')!;
  return Math.max(viewport.scrollWidth-viewport.clientWidth,viewport.scrollHeight-viewport.clientHeight);
 });
 expect(overflow).toBeLessThanOrEqual(1);
 await expect.poll(()=>preview.evaluate(element=>{
  const canvas=document.createElement('canvas');
  canvas.width=456;canvas.height=300;
  const ctx=canvas.getContext('2d')!;
  ctx.drawImage(element as HTMLCanvasElement|HTMLImageElement,0,0,456,300);
  const [r,g,b,alpha]=ctx.getImageData(334,20,1,1).data;
  const [bottom]=ctx.getImageData(150,220,1,1).data;
  if(alpha!==255)return null;
  if(bottom<245)return 'bad';
  return g>r+40&&b>r+40?'copy':'original';
 })).toBe(expected);
}

function verifyScores(f:Fixture,rows:ScoreEnd[]){
 expect(rows).toHaveLength(6);
 expect(entryResult(f.entry,rows,f.preset,'double')).toMatchObject({status:'valid',total:81,completeEnds:3});
 for(const end of [1,2,3]){
  const paper=rows.find(row=>row.end===end&&row.slot==='B')!;
  const digital=rows.find(row=>row.end===end&&row.slot==='A')!;
  expect(paper).toMatchObject({evidenceId:f.evidenceId,evidencePage:1,keeperId:f.keeper.id,
   actorId:end===2?f.boot.user.id:f.scribe.id});
  expect(paperCheckCurrent(paper,digital)).toBe(true);
 }
}

test('compare similar paper cards, retry a bad scan decision and restore the checked original',async({
 browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 await withRestoreSite(0,async origin=>{
  const context=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
  try{
   const page=await context.newPage();
   page.setDefaultTimeout(18000);
   const f=await paperCardFixture(page,origin,info);
   const {press,button,box}=f;
   const open=async()=>{await f.nav('Paper & photos');await box('Event').selectOption(f.event.id);};
   await page.goto('/');await f.enter(true);await open();
   await press(button('Review differences (1)'));
   await box('Arrow 3').selectOption('9');
   await page.getByLabel('Correction reason',{exact:true}).fill('The last arrow in end 2 is a 9.');
   await press(button('Apply correction'));
   await press(button('Confirm 3 matching ends'));
   await expect(page.getByRole('region',{name:'Whole scorecard'})).toContainText('3 of 3 checked');
   const checked=await f.scores();
   verifyScores(f,checked);
   const {original,copy,bad,buffers}=await prepareCards(f,page.request,origin);
   expect(await f.scores()).toEqual(checked);
   await page.reload();await expect(page.locator('.topbar')).toBeVisible();await open();

   const cards=page.getByRole('region',{name:'Paper cards',exact:true});
   const pending=page.getByRole('region',{name:'Pending paper cards',exact:true});
   const review=cards.getByRole('region',{name:'Review card',exact:true});
   const current=review.getByRole('region',{name:'Current card',exact:true});
   const kept=review.getByRole('region',{name:'Card to keep',exact:true});
   const article=(name:string)=>cards.getByRole('article').filter({hasText:name});
   const edit=(name:string)=>article(name).getByRole('button',{name:'Review card',exact:true});
   const action=(name:string)=>review.getByRole('button',{name,exact:true});
   const status=review.getByRole('combobox',{name:'Card status',exact:true});
   const capture=async(name:string,section:Locator)=>{
    await expect(section).not.toContainText(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{64}|@season\.test/i);
    await f.capture(name,section);
   };
   await expect(cards.getByRole('article')).toHaveCount(3);
   await press(edit(names.original));
   await checkImage(current,'original');
   await expect(status.getByRole('option',{name:'Excluded',exact:true})).toBeDisabled();
   await expect(action('Mark as duplicate')).toHaveCount(0);
   await press(action('Cancel'));
   await expect(review).toBeHidden();
   await press(edit(names.bad));
   await checkImage(current,'bad');
   await status.selectOption({label:'Needs a clearer scan'});
   await expect(action('Save status')).toBeEnabled();
   const observer=await request.newContext({baseURL:origin,storageState:await context.storageState()});
   try{
    await context.setOffline(true);
    await press(action('Save status'));
    await expect(pending).toBeVisible();
    await expect(edit(names.bad)).toBeDisabled();
    await expect(article(names.bad)).toContainText('Needs review');
    expect(await readCard(observer,bad)).toEqual(bad);
   }finally{await context.setOffline(false);await observer.dispose();}
   await expect(pending).toBeHidden();
   await expect(article(names.bad)).toContainText('Needs a clearer scan');
   expect(await readCard(page.request,bad)).toMatchObject({revision:2,status:'unreadable'});
   await press(edit(names.bad));
   await status.selectOption({label:'Excluded'});
   await press(action('Save status'));
   await expect(article(names.bad)).toContainText('Excluded');
   await expect(review).toBeHidden();

   // The buttons stay where they are while a scan loads.
   let show=()=>{};const held=new Promise<void>(resolve=>{show=resolve;}),files=/\/api\/evidence\/[^/]+\/file/;
   await page.route(files,async route=>{await held;await route.continue();});
   await press(edit(names.copy));
   await expect(current.getByRole('status')).toHaveText('Opening scan…');
   const place=()=>action('Mark as duplicate').evaluate(element=>element.getBoundingClientRect().top-element.closest('section')!.getBoundingClientRect().top);
   const loading=await place();
   show();await checkImage(current,'copy');
   expect(Math.abs(await place()-loading)).toBeLessThanOrEqual(1);
   await page.unroute(files);await press(action('Cancel'));await expect(review).toBeHidden();

   async function compare(){
    await press(edit(names.copy));
    await press(action('Mark as duplicate'));
    const target=review.getByRole('combobox',{name:'Card to keep',exact:true});
    await expect(action('Confirm duplicate')).toBeDisabled();
    const option=target.getByRole('option',{name:/winter-indoor\.pdf/i});
    await expect(option).toHaveCount(1);
    await expect(target.getByRole('option',{name:/Bad scan|Range copy/i})).toHaveCount(0);
    await target.selectOption({label:(await option.innerText()).trim()});
    await checkImage(current,'copy');await checkImage(kept,'original');
    await expect(review).toContainText('This can’t be undone.');
    await expect(action('Confirm duplicate')).toBeEnabled();
   }
   await compare();
   await press(current.getByRole('button',{name:'Zoom in',exact:true}));
   await expect(current).toContainText('200%');
   await expect(kept).toContainText('100%');
   await press(action('Cancel'));
   await expect(review).toBeHidden();
   expect(await readCard(page.request,copy)).toEqual(copy);
   await compare();
   await capture('73-compare-cards',review);
   await press(action('Confirm duplicate'));
   await expect(review).toBeHidden();
   await expect(article(names.copy)).toContainText('Duplicate of '+names.original+' · Page 1');
   await expect(edit(names.copy)).toHaveCount(0);
   await expect(article(names.bad)).toContainText('Excluded');
   await expect(article(names.original).filter({hasText:'Readable'})).toHaveCount(1);
   await expect(cards.getByRole('article')).toHaveCount(3);
   await expect(pending).toBeHidden();
   await capture('74-duplicate-card',cards);

   async function decisions(client:APIRequestContext){
    expect(await readCard(client,original)).toEqual(original);
    expect(await readCard(client,copy)).toMatchObject({id:copy.id,captureId:copy.captureId,status:'duplicate',
     revision:2,duplicateOf:{cardId:original.id,revision:1}});
    expect(await readCard(client,bad)).toMatchObject({id:bad.id,captureId:bad.captureId,revision:3,status:'excluded'});
   }
   await decisions(page.request);
   expect(await f.scores()).toEqual(checked);
   const bundle=await f.send<Bundle>('/export');
   expect(bundle.collections.paperCards).toHaveLength(3);
   expect(bundle.collections.paperCaptures).toHaveLength(3);
   expect(bundle.collections.paperCardChanges).toHaveLength(6);
   expect(bundle.evidenceFiles).toHaveLength(3);
   await withRestoreSite(1,target=>withMobileOwner(target,async owner=>{
    const before=await snapshot(owner);
    expect(before.scores).toHaveLength(0);
    const response=await owner.post('/api/restore',{headers:{Origin:target},data:{bundle}});
    expect(response.status()).toBe(200);
    const restored=await snapshot(owner);
    expect(restored.generation).toBe(before.generation+1);
    expect(restored.siteId).not.toBe(bundle.siteId);
    verifyScores(f,restored.scores);
    for(const row of checked){
     expect(restored.scores.find(score=>score.id===row.id)).toMatchObject({revision:row.revision,marks:row.marks,
      actorId:row.actorId,keeperId:row.keeperId,receivedAt:row.receivedAt,...(row.slot==='B'?{paperCheck:row.paperCheck}:{})});
    }
    await decisions(owner);
    for(const [id,bytes] of buffers){
     const file=await owner.get('/api/evidence/'+id+'/file');
     expect(file.status()).toBe(200);
     expect((await file.body()).equals(bytes)).toBe(true);
    }
    const exported=await owner.get('/api/export');
    expect(exported.status()).toBe(200);
    const again=await exported.json() as Bundle;
    for(const key of ['paperCards','paperCaptures','paperCardChanges'] as const)expect(again.collections[key]).toEqual(bundle.collections[key]);
   }));
  }finally{await context.close();}
 });
});
