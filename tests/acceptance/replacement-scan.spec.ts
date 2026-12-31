import {expect,test,type APIRequestContext,type Locator} from '@playwright/test';
import {PDFDocument,StandardFonts,rgb} from 'pdf-lib';
import type {PaperCardCommand,PaperCardReceipt} from '../../src/domain/paper-card';
import {paperCheckCurrent} from '../../src/domain/paper-check';
import type {PaperSourceChange} from '../../src/domain/paper-source-change';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import {entryResult} from '../../src/domain/scoring';
import type {Evidence,ScoreEnd} from '../../src/domain/types';
import type {Bundle} from '../../src/server/portability';
import {withMobileOwner} from '../mobile/owner-fixture';
import {snapshot,withRestoreSite} from './group-restore-fixture';
import {originalMarks,paperCardFixture,transcribed} from './paper-card-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});
type Fixture=Awaited<ReturnType<typeof paperCardFixture>>;
type FileRecord=Evidence&{_version:number};
const ends=[1,2,3],selected=[2,3];
const explanation='Use the clearer scan for the last two ends.';
const privateNote='Synthetic filing note';
const at=(rows:ScoreEnd[],end:number,slot:'A'|'B')=>{
 const match=rows.filter(row=>row.end===end&&row.slot===slot);
 expect(match).toHaveLength(1);
 return match[0];
};

// Put the new scan after an excluded cover so that a page-1 shortcut would
// show a different image. The teal strip distinguishes the second scan.
async function replacementPdf(original:Buffer){
 const book=await PDFDocument.create(),font=await book.embedFont(StandardFonts.HelveticaBold);
 const cover=book.addPage([456,300]);
 cover.drawText('Indoor practice',{font,x:22,y:210,size:26});
 cover.drawText('Scorecards start on the next page.',{font,x:22,y:155,size:17});
 const [card]=await book.copyPages(await PDFDocument.load(original),[0]);
 card.setSize(456,336);
 card.drawRectangle({x:0,y:300,width:456,height:36,color:rgb(.04,.36,.34)});
 card.drawText('Range copy',{font,x:18,y:311,size:17,color:rgb(1,1,1)});
 book.addPage(card);
 return Buffer.from(await book.save());
}

async function replaceCapture(f:Fixture,client:APIRequestContext,origin:string){
 const {uuid,entry,keeper,event,boot,send}=f;
 const cardId=uuid(),binding={eventId:event.id,roundId:event.id,entryId:entry.id,slot:'B' as const};
 const command={siteId:boot.siteId,generation:boot.generation,cardId,status:'readable' as const};
 const part=(file:FileRecord,page:number,height:number)=>({
  originalId:file.id,originalHash:file.hash,originalVersion:file._version,page,rotation:0 as const,
  sourceWidth:912,sourceHeight:height,x:0,y:0,width:912,height,
 });
 const save=(body:PaperCardCommand)=>send<PaperCardReceipt>('/paper-cards',body);
 const original=(await f.snapshot()).evidence.find(file=>file.id===f.evidenceId) as FileRecord;
 const initial=await save({...command,...binding,commandId:uuid(),kind:'create',expectedRevision:0,keeperId:keeper.id,
  captureId:uuid(),parts:[part(original,1,600)]});
 expect(initial.card).toMatchObject({...binding,keeperId:keeper.id,status:'readable',revision:1});
 const buffer=await replacementPdf(f.bytes);
 const upload=await client.post('/api/evidence',{headers:{Origin:origin},multipart:{
  ...binding,kind:'scorecard',file:{name:'Range copy.pdf',mimeType:'application/pdf',buffer}
 }});
 expect(upload.status()).toBe(200);
 const {evidence}=await upload.json() as {evidence:FileRecord};
 expect(evidence.pageCount).toBe(2);
 const {evidence:replacement}=await send<{evidence:FileRecord}>('/evidence/'+evidence.id,{
  _version:evidence._version,entryId:entry.id,slot:'B',hold:false,keep:true,
  pages:[{page:1,status:'excluded',note:privateNote},{page:2,status:'bound',entryId:entry.id}]
 });
 const latest=await save({...command,commandId:uuid(),kind:'replace',expectedRevision:1,
  captureId:uuid(),parts:[part(replacement,2,672)]});
 expect(latest.card).toMatchObject({...binding,keeperId:keeper.id,status:'readable',revision:2});
 expect(latest.capture).toMatchObject({replacesCaptureId:initial.card.captureId,parts:[part(replacement,2,672)]});
 return {replacement,buffer,latest};
}

async function readHistory(client:APIRequestContext,id:string){
 const response=await client.get('/api/paper-review?scoreId='+encodeURIComponent(id));
 expect(response.status()).toBe(200);
 return response.json() as Promise<ScoreHistoryPage>;
}

async function fullPreview(panel:Locator){
 const viewport=panel.getByRole('region',{name:'Scorecard preview',exact:true});
 await expect(viewport).toBeVisible();
 const bounds=await viewport.evaluate(el=>({
  width:el.scrollWidth-el.clientWidth,height:el.scrollHeight-el.clientHeight
 }));
 expect(bounds.width).toBeLessThanOrEqual(1);
 expect(bounds.height).toBeLessThanOrEqual(1);
}

async function capture(f:Fixture,name:string,section:Locator){
 await expect(section).not.toContainText(privateNote);
 await expect(section).not.toContainText(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{64}|@season\.test/i);
 for(const textarea of await section.getByRole('textbox').all()){
  const bounds=await textarea.boundingBox();
  expect(bounds?.width).toBeGreaterThanOrEqual(44);
  expect(bounds?.height).toBeGreaterThanOrEqual(44);
 }
 // The common guide capture also checks every button, select and checkbox
 // label for a 44 px target, and both section and document overflow.
 await f.capture(name,section);
}

test('replace a scan for selected ends, recheck it and restore both originals',async({
 browser,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 await withRestoreSite(0,async origin=>{
  const context=await browser.newContext({baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
  try{
   const page=await context.newPage();
   page.setDefaultTimeout(18000);
   const f=await paperCardFixture(page,origin,info);
   const {boot,entry,preset,press,button,box,send,scores}=f;
   const result=(rows:ScoreEnd[])=>entryResult(entry,rows,preset,'double');
   const review=page.getByRole('region',{name:'Review scores',exact:true});
   const card=review.getByRole('region',{name:'Whole scorecard',exact:true});
   const chooser=box('Received record to correct');
   const image=(scope:Locator,n:number)=>scope.getByRole('img',{name:'Original scorecard, page '+n,exact:true});
   const open=async()=>{await f.nav('Paper & photos');await box('Event').selectOption(f.event.id);};
   await page.goto('/');await f.enter(!!hasTouch);await open();
   await press(button('Review differences (1)'));
   await expect(image(card,1)).toBeVisible();
   await box('Arrow 3').selectOption('9');
   await review.getByLabel('Correction reason',{exact:true}).fill('The last arrow in end 2 is a 9.');
   await press(review.getByLabel('Record card order'));
   for(let i=0;i<3;i++)await box('Card position '+(i+1)).selectOption(originalMarks[1][i]);
   await press(button('Apply correction'));
   await press(button('Confirm 3 matching ends'));
   await expect(card).toContainText('3 of 3 checked');
   const checked=await scores();
   expect(result(checked)).toMatchObject({status:'valid',total:81,completeEnds:3});
   expect(at(checked,2,'B').paperCardOrder?.marks.map(m=>m.symbol)).toEqual(originalMarks[1]);
   for(const end of ends)expect(paperCheckCurrent(at(checked,end,'B'),at(checked,end,'A'))).toBe(true);

   // A new logical capture alone must never move a score or a check.
   const {replacement,buffer,latest}=await replaceCapture(f,page.request,origin);
   expect(await scores()).toEqual(checked);
   await page.reload();await expect(page.locator('.topbar')).toBeVisible();await open();
   const paper=at(checked,2,'B');
   const linked=page.getByRole('region',{name:'Paper cards',exact:true})
    .getByRole('button',{name:'Review linked scores',exact:true});
   await expect(linked).toBeEnabled();
   const target=await linked.boundingBox();
   expect(target?.width).toBeGreaterThanOrEqual(44);
   expect(target?.height).toBeGreaterThanOrEqual(44);
   await press(linked);
   await expect(chooser).toHaveValue(at(checked,1,'B').id);
   await expect(chooser).toBeFocused();
   await chooser.selectOption(paper.id);
   await expect(chooser).toHaveValue(paper.id);
   await expect(card).toContainText('3 of 3 checked');
   const change=review.getByRole('region',{name:'Change scan',exact:true});
   const from=change.getByRole('region',{name:'Current scan',exact:true});
   const to=change.getByRole('region',{name:'Replacement preview',exact:true});
   const select=change.getByRole('combobox',{name:'Replacement scan',exact:true});
   const include=(end:number)=>change.getByRole('checkbox',{name:'End '+end,exact:true});
   const reason=change.getByRole('textbox',{name:'Reason for change',exact:true});
   const replace=change.getByRole('button',{name:'Replace scan',exact:true});
   const path='/api/paper-source-changes';
   const sent:PaperSourceChange[]=[];
   page.on('request',req=>{if(req.method()==='POST'&&new URL(req.url()).pathname===path)sent.push(req.postDataJSON());});
   await press(button('Change scan'));
   await expect(change).toBeVisible();
   await expect(replace).toBeDisabled();
   await press(change.getByRole('button',{name:'Cancel',exact:true}));
   await expect(change).toHaveCount(0);
   expect(sent).toHaveLength(0);
   await press(button('Change scan'));
   await expect(include(2)).toBeChecked();
   for(const end of [1,3])await expect(include(end)).not.toBeChecked();
   await expect(select.getByRole('option',{name:/Range copy\.pdf.*Page 1/i})).toHaveCount(0);
   const option=select.getByRole('option',{name:/Range copy\.pdf.*Page 2/i});
   await expect(option).toHaveCount(1);
   await select.selectOption({label:(await option.innerText()).trim()});
   await expect(image(from,1)).toBeVisible();await expect(image(to,2)).toBeVisible();
   await fullPreview(from);await fullPreview(to);
   await press(to.getByRole('button',{name:'Zoom in',exact:true}));
   await expect(to.getByText('200%',{exact:true})).toBeVisible();
   await fullPreview(from);
   await press(to.getByRole('button',{name:'Zoom out',exact:true}));
   await expect(to.getByText('100%',{exact:true})).toBeVisible();
   await fullPreview(to);
   await press(change.getByRole('checkbox',{name:'Select all ends',exact:true}));
   for(const end of ends)await expect(include(end)).toBeChecked();
   await press(include(1));await expect(include(1)).not.toBeChecked();
   await reason.fill('   ');await expect(replace).toBeDisabled();
   await reason.fill(explanation);await expect(replace).toBeEnabled();
   await capture(f,'70-compare-scans',change);
   // Lose one real committed reply. The reviewer must be able to retry the
   // exact choice without producing a second history entry or score edit.
   const loseReply=info.project.name==='desktop-chromium';
   let firstReceipt:unknown;
   if(loseReply){
    await page.route(origin+path,async route=>{
     const response=await route.fetch();
     if(!response.ok()){await route.fulfill({response});return;}
     firstReceipt=await response.json();
     await route.abort('failed');
    },{times:1});
    await press(replace);
    await expect(button('Retry scan change')).toBeEnabled();
    expect(firstReceipt).toBeDefined();
    // The next sync brings back the change itself. It can still be confirmed.
    await expect(select).toHaveCount(0);await expect(change).toContainText('Couldn’t confirm the change. Retry to check it.');
    await expect(button('Retry scan change')).toBeEnabled();
   }
   const posted=page.waitForResponse(res=>new URL(res.url()).pathname===path&&res.request().method()==='POST');
   await press(loseReply?button('Retry scan change'):replace);
   const response=await posted;
   expect(response.status()).toBe(200);
   expect(sent).toHaveLength(loseReply?2:1);
   if(loseReply)expect(sent[1]).toEqual(sent[0]);
   const command=sent[0],refs=selected.map(end=>at(checked,end,'B'));
   expect(command).toEqual({id:expect.any(String),siteId:boot.siteId,generation:boot.generation,actorId:boot.user.id,
    from:{evidenceId:f.evidenceId,page:1,version:f.evidenceVersion},to:{evidenceId:replacement.id,page:2,version:replacement._version},
    scores:refs.map(({id,revision})=>({id,revision})),reason:explanation});
   const receipt=await response.json();
   if(loseReply)expect(receipt).toEqual(firstReceipt);
   expect(receipt).toEqual({id:command.id,changed:refs.map(({id,revision})=>({id,revision:revision+1}))});
   await expect(change).toHaveCount(0);
   await expect(chooser).toHaveValue(paper.id);
   await expect(card).toContainText('0 of 2 checked');
   await expect(image(card,2)).toBeVisible();
   await expect(card.getByRole('region',{name:'End 1',exact:true})).toHaveCount(0);
   await capture(f,'71-changed-scan',card);
   const changed=await scores();
   expect(result(changed)).toMatchObject({status:'awaiting',total:81,completeEnds:3});
   expect(at(changed,1,'B')).toEqual(at(checked,1,'B'));
   for(const end of ends)expect(at(changed,end,'A')).toEqual(at(checked,end,'A'));
   for(const end of selected){
    const before=at(checked,end,'B'),current=at(changed,end,'B');
    expect(current).toMatchObject({id:before.id,keeperId:f.keeper.id,keeperName:f.keeper.name,actorId:before.actorId,
     slot:'B',source:'paper',revision:before.revision+1,marks:before.marks,writtenTotal:before.writtenTotal,
     lastOperationId:before.lastOperationId,receivedAt:before.receivedAt,laneVisitId:before.laneVisitId,
     orderKnown:before.orderKnown,outOfOrder:before.outOfOrder,evidenceId:replacement.id,evidencePage:2});
    expect(current.paperCheck).toBeUndefined();
    expect(current.paperCardOrder).toBeUndefined();
    expect(current.writtenTotalRuling).toBeUndefined();
   }
   if(!loseReply)expect(await send('/paper-source-changes',command)).toEqual(receipt);
   const stale=await page.request.post(path,{headers:{Origin:origin},data:{...command,id:f.uuid()}});
   expect(stale.status()).toBe(409);
   expect(await scores()).toEqual(changed);

   await press(button('Confirm 2 matching ends'));
   await expect(card).toContainText('2 of 2 checked');
   const final=await scores();
   expect(result(final)).toMatchObject({status:'valid',total:81,completeEnds:3});
   expect(at(final,1,'B')).toEqual(at(checked,1,'B'));
   for(const end of ends){
    const mapped=at(final,end,'B');
    expect(at(final,end,'A')).toEqual(at(checked,end,'A'));
    expect(paperCheckCurrent(mapped,at(final,end,'A'))).toBe(true);
    if(end===1)continue;
    expect(mapped.revision).toBe(at(changed,end,'B').revision+1);
    expect(mapped.paperCheck).toMatchObject({actorId:boot.user.id,evidenceVersion:replacement._version});
    expect(mapped.paperCheck!.id).not.toBe(at(checked,end,'B').paperCheck!.id);
   }
   const history=review.getByRole('region',{name:'Score history',exact:true});
   await expect(history).toContainText('Scan changed');
   await expect(history).toContainText('Previous scan · Page 1 → New scan · Page 2');
   await expect(history).toContainText(explanation);
   await expect(history).toContainText(f.scribe.name);
   await expect(history).toContainText(f.keeper.name);
   await expect(history).toContainText(boot.user.name);
   await capture(f,'72-scan-history',history);
   await press(history.getByRole('button',{name:'View previous scan',exact:true}));
   await expect(image(history,1)).toBeVisible();
   await expect(image(card,2)).toBeVisible();
   await press(history.getByRole('button',{name:'Close previous scan',exact:true}));
   await expect(image(history,1)).toHaveCount(0);
   await chooser.selectOption(at(checked,1,'B').id);
   await expect(image(review,1)).toBeVisible();
   await expect(history).toContainText('Paper checked by '+boot.user.name);
   await expect(history).not.toContainText('Scan changed');

   async function verifyHistory(client:APIRequestContext){
    for(const end of ends){
     const {rows}=await readHistory(client,at(final,end,'B').id);
     const transitions=rows.filter(change=>change.kind==='paper-source-change');
     expect(transitions).toHaveLength(end===1?0:1);
     if(end!==1)expect(transitions[0]).toMatchObject({actor:boot.user.name,reason:explanation,
      keeper:f.keeper.name,previousPage:1,evidencePage:2,symbols:originalMarks[end-1]});
     if(end!==1){
      const query=new URLSearchParams({scoreId:at(final,end,'B').id,revision:String(transitions[0].revision)});
      const previous=await client.get('/api/paper-review/previous?'+query);
      expect(previous.status()).toBe(200);
      expect(previous.headers()['cache-control']).toContain('no-store');
      expect(await previous.json()).toEqual({id:f.evidenceId,page:1});
     }
     expect(rows.filter(r=>r.kind==='paper-check').map(r=>r.evidencePage)).toEqual(end===1?[1]:[2,1]);
     expect(rows.at(-1)).toMatchObject({actor:f.scribe.name,keeper:f.keeper.name,symbols:transcribed[end-1],evidencePage:1});
     for(const hidden of [f.evidenceId,replacement.id,latest.card.id,privateNote])expect(JSON.stringify(rows)).not.toContain(hidden);
    }
   }
   await verifyHistory(page.request);
   const bundle=await send<Bundle>('/export');
   expect(bundle.evidenceFiles.map(file=>file.id).sort()).toEqual([f.evidenceId,replacement.id].sort());
   expect(bundle.collections.paperCaptures).toHaveLength(2);
   expect(bundle.audit.filter(row=>row.kind==='paper-source-change')).toHaveLength(1);
   await withRestoreSite(1,target=>withMobileOwner(target,async owner=>{
    const before=await snapshot(owner);
    expect(before.scores).toHaveLength(0);
    const restore=await owner.post('/api/restore',{headers:{Origin:target},data:{bundle}});
    expect(restore.status()).toBe(200);
    const restored=await snapshot(owner);
    expect(restored.generation).toBe(before.generation+1);
    expect(restored.siteId).not.toBe(bundle.siteId);
    expect(result(restored.scores)).toMatchObject({status:'valid',total:81,completeEnds:3});
    for(const end of ends){
     for(const slot of ['A','B'] as const){
      const row=at(final,end,slot);
      expect(at(restored.scores,end,slot)).toMatchObject({id:row.id,actorId:row.actorId,keeperId:row.keeperId,
       marks:row.marks,receivedAt:row.receivedAt,revision:row.revision,...(slot==='B'?{
        evidenceId:row.evidenceId,evidencePage:row.evidencePage,paperCheck:row.paperCheck}: {})});
     }
     expect(paperCheckCurrent(at(restored.scores,end,'B'),at(restored.scores,end,'A'))).toBe(true);
    }
    for(const [id,bytes] of [[f.evidenceId,f.bytes],[replacement.id,buffer]] as const){
     const file=await owner.get('/api/evidence/'+id+'/file');
     expect(file.status()).toBe(200);
     expect((await file.body()).equals(bytes)).toBe(true);
    }
    await verifyHistory(owner);
    const again=await owner.get('/api/export');
    expect(again.status()).toBe(200);
    const archive=await again.json() as Bundle;
    expect(archive.collections.paperCaptures).toEqual(bundle.collections.paperCaptures);
    expect(archive.audit.filter(row=>row.kind==='paper-source-change')).toHaveLength(1);
   }));
  }finally{await context.close();}
 });
});
