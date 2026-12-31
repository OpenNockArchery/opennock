import {expect,type APIRequestContext,type Locator} from '@playwright/test';
import {PDFDocument,rgb} from 'pdf-lib';
import {test} from '../empty-workspace';
import {assignTranscriber,paperGuideCapture} from './paper-transcriber-fixture';
import type {Evidence,ScoreEnd,ScoreOperation} from '../../src/domain/types';
import {paperCardFixture,transcribed} from './paper-card-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});
type Fixture=Awaited<ReturnType<typeof paperCardFixture>>;
type FileRecord=Evidence&{_version:number};
const replacementName='Range copy.pdf';
const sourceName='winter-indoor.pdf';
const paper=(scores:ScoreEnd[],end:number)=>scores.find(s=>s.end===end&&s.slot==='B')!;

// Both pages belong to this archer. The second page contains the actual
// card, so opening the right file at its first page would still be wrong.
async function uploadReplacement(f:Fixture,client:APIRequestContext,origin:string){
 const book=await PDFDocument.load(f.bytes);
 const cover=book.insertPage(0,[456,200]);
 cover.drawText('Maya Reed    /    Winter indoor practice',{x:20,y:145,size:19});
 cover.drawText('Scorecard on page 2',{x:20,y:85,size:17});
 const card=book.getPage(1);
 card.setSize(456,336);
 card.drawRectangle({x:0,y:300,width:456,height:36,color:rgb(.04,.36,.34)});
 card.drawText('Range copy',{x:18,y:311,size:17,color:rgb(1,1,1)});
 const upload=await client.post('/api/evidence',{headers:{Origin:origin},multipart:{
  eventId:f.event.id,roundId:f.event.id,entryId:f.entry.id,slot:'B',kind:'scorecard',
  file:{name:replacementName,mimeType:'application/pdf',buffer:Buffer.from(await book.save())}
 }});
 expect(upload.status()).toBe(200);
 const {evidence}=await upload.json() as {evidence:FileRecord};
 expect(evidence.pageCount).toBe(2);
 const {evidence:replacement}=await f.send<{evidence:FileRecord}>('/evidence/'+evidence.id,{
  _version:evidence._version,entryId:f.entry.id,slot:'B',hold:false,keep:true,
  pages:[1,2].map(page=>({page,status:'bound',entryId:f.entry.id}))
 });
 return replacement;
}

test('recover one offline paper edit after the organizer replaces its scan',async({
 browser,emptyOrigin:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 const options={baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor};
 const organizer=await browser.newContext(options),device=await browser.newContext(options);
 try{
  const judge=await organizer.newPage(),page=await device.newPage();
  judge.setDefaultTimeout(18000);page.setDefaultTimeout(18000);
  const f=await paperCardFixture(judge,origin,info);
  const {press,entry,keeper}=f,account=await assignTranscriber(f,origin,page,!!hasTouch);
  const before=await f.scores();
  const old=paper(before,1);
  expect(old).toMatchObject({actorId:f.scribe.id,keeperId:keeper.id,evidenceId:f.evidenceId,evidencePage:1,source:'paper',revision:1});
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const box=(name:string)=>page.getByRole('combobox',{name,exact:true});
  const arrow=(n:number)=>box('Value for paper arrow entered position '+n);
  const scan=box('Original paper evidence');
  const preview=page.locator('.paper-transcribe').getByRole('region',{name:'Original scorecard',exact:true});
  const image=(n:number)=>preview.getByRole('img',{name:'Original scorecard, page '+n,exact:true});
  const saved=page.getByRole('region',{name:'Saved work review'});
  const article=(end:number)=>saved.getByRole('article').filter({has:page.getByRole('heading',{name:new RegExp('End '+end+'$')})});
  const first=article(1),other=article(3);
  const updated=first.getByRole('region',{name:'Updated score',exact:true});
  const action=(name:string)=>updated.getByRole('button',{name,exact:true});
  async function openSaved(){
   if(!await button('Review saved work').isVisible())await press(page.locator('.connection'));
   await press(button('Review saved work'));await expect(saved).toBeVisible();
  }
  async function closeSaved(){
   await press(button('Close saved work review'));
   if(await button('Close device status').isVisible())await press(button('Close device status'));
  }
  async function details(row:Locator){
   const trigger=row.getByText('Saved details',{exact:true});
   await press(trigger);
   const result=JSON.parse(await row.locator('pre').innerText()) as {actorId:string;status:string;operation:ScoreOperation};
   await press(trigger);
   return result;
  }
  async function readCurrent(file:FileRecord){
   await expect(box('Paper end')).toHaveValue('1');
   await expect(scan).toHaveValue(file.id);
   await expect(scan.locator('option:checked')).toHaveText(replacementName);
   await expect(box('Source page')).toHaveValue('2');
   for(const [i,symbol] of transcribed[0].entries())await expect(arrow(i+1)).toHaveValue(symbol);
   await expect(arrow(3)).toBeEnabled();
   await expect(button('Undo mark edit')).toBeDisabled();
  }

  await account.signIn();
  await expect(button('Change scan')).toHaveCount(0);
  expect((await page.request.get('/api/paper-review?scoreId='+encodeURIComponent(old.id))).status()).toBe(404);
  await expect(scan).toHaveValue(f.evidenceId);
  await expect(image(1)).toBeVisible();
  // The keypad stays where it is while a scan opens, fails and opens again.
  const place=()=>page.locator('[aria-label="Paper scoring keypad"]').evaluate(element=>element.getBoundingClientRect().top-element.closest('section')!.getBoundingClientRect().top);
  const open=await place();
  // Held inside the page, because the service worker's requests skip page.route in WebKit.
  await page.evaluate(()=>{
   const send=window.fetch;
   window.fetch=(input,init)=>/\/api\/evidence\/[^/]+\/file/.test(String(input))?
    new Promise((_,reject)=>window.addEventListener('drop-scan',()=>{window.fetch=send;reject(new TypeError('Dropped'));},{once:true})):send(input,init);
  });
  await press(preview.getByRole('button',{name:'Rotate',exact:true}));
  await expect(preview.getByRole('status')).toHaveText('Opening page 1…');
  expect(Math.abs(await place()-open)).toBeLessThanOrEqual(1);
  await page.evaluate(()=>window.dispatchEvent(new Event('drop-scan')));await expect(preview.getByRole('alert')).toBeVisible();
  expect(Math.abs(await place()-open)).toBeLessThanOrEqual(1);
  await press(preview.getByRole('button',{name:'Try again',exact:true}));
  await expect(image(1)).toBeVisible();
  expect(Math.abs(await place()-open)).toBeLessThanOrEqual(1);
  await page.evaluate(()=>navigator.serviceWorker.ready.then(()=>true));
  await device.setOffline(true);
  // While the choice of end is being saved, the old end is still shown and must not take an edit.
  const during=await box('Paper end').evaluate(async element=>{
   const end=element as unknown as HTMLSelectElement;
   const arrow=[...document.querySelectorAll('label')].find(label=>label.textContent?.startsWith('Value for paper arrow entered position 3'))!.querySelector('select')!;
   const before=arrow.disabled;end.value='2';end.dispatchEvent(new Event('change',{bubbles:true}));await Promise.resolve();
   return {before,shown:end.value,disabled:arrow.disabled};
  });
  expect(during).toEqual({before:false,shown:'1',disabled:true});
  await expect(box('Paper end')).toHaveValue('2');await expect(arrow(3)).toBeEnabled();
  for(const [end,value] of [[3,'6'],[1,'7']] as const){
   await box('Paper end').selectOption(String(end));
   await expect(arrow(3)).toHaveValue('10');
   await arrow(3).selectOption(value);
   await expect(arrow(3)).toHaveValue(value);
   await expect(page.locator('.paper-transcribe').getByText('Saved on device',{exact:true})).toBeVisible();
  }
  await openSaved();
  await expect(saved.getByRole('article')).toHaveCount(2);
  const local=await details(first),spare=await details(other);
  for(const [item,end,symbol] of [[local,1,'7'],[spare,3,'6']] as const){
   const original=paper(before,end);
   expect(item).toMatchObject({status:'pending',actorId:account.user.id,operation:{
    grantId:account.grant.id,end,entryId:entry.id,keeperId:keeper.id,slot:'B',source:'paper',
    evidenceId:f.evidenceId,evidencePage:1,baseRevision:original.revision,predecessorId:original.lastOperationId,
    marks:original.marks.map((mark,i)=>i===2?{...mark,symbol}:mark)
   }});
  }
  await expect(updated).toHaveCount(0);
  await closeSaved();

  // A different browser and account replace two ends on the same scan.
  // No confirmation on the first end should clear the other pending edit.
  await judge.bringToFront();
  const replacement=await uploadReplacement(f,judge.request,origin);
  expect(await f.scores()).toEqual(before);
  await judge.goto('/');await f.enter(!!hasTouch);await f.nav('Paper & photos');
  await f.box('Event').selectOption(f.event.id);
  await f.box('Received record to correct').selectOption(old.id);
  await press(f.button('Change scan'));
  const change=judge.getByRole('region',{name:'Change scan',exact:true});
  await change.getByRole('combobox',{name:'Replacement scan'}).selectOption({label:replacementName+' · Page 2'});
  await expect(change.getByRole('checkbox',{name:'End 1',exact:true})).toBeChecked();
  await press(change.getByRole('checkbox',{name:'End 3',exact:true}));
  await change.getByRole('textbox',{name:'Reason for change'}).fill('The range copy shows the first and last ends clearly.');
  const posted=judge.waitForResponse(r=>new URL(r.url()).pathname==='/api/paper-source-changes'&&r.request().method()==='POST');
  await press(change.getByRole('button',{name:'Replace scan',exact:true}));
  expect((await posted).status()).toBe(200);
  await expect(change).toHaveCount(0);
  const after=await f.scores();
  for(const score of before){
   const current=after.find(s=>s.id===score.id);
   if(score.slot==='A'||score.end===2)expect(current).toEqual(score);
   else expect(current).toMatchObject({revision:score.revision+1,lastOperationId:score.lastOperationId,marks:score.marks,
    evidenceId:replacement.id,evidencePage:2,keeperId:keeper.id,actorId:score.actorId});
  }

  await page.bringToFront();
  await expect(scan).toHaveValue(f.evidenceId);
  await expect(arrow(3)).toHaveValue('7');
  await device.setOffline(false);
  await openSaved();
  await expect(updated).toBeVisible({timeout:25000});
  await expect(updated).toContainText('The original scan changed.');
  for(const text of ['On this device','Current score','9 · 8 · 7','9 · 8 · 10','Total 24','Total 27','Written total 27',sourceName,replacementName])await expect(updated).toContainText(text);
  await expect(updated).not.toContainText(f.scorer.name);
  await expect(action('Use current score')).toBeEnabled();
  const rejection=await details(first),unrelated=await details(other);
  expect(rejection).toMatchObject({status:'rejected',operation:local.operation});
  expect(unrelated).toMatchObject({status:'rejected',operation:spare.operation});
  await paperGuideCapture(f,'89-updated-paper',updated);
  await device.setOffline(true);
  await press(action('Use current score'));
  await press(action('Confirm current score'));
  await expect(first.getByRole('status')).toContainText('Reconnect and try again.');
  expect(await details(first)).toEqual(rejection);
  expect(await details(other)).toEqual(unrelated);
  await device.setOffline(false);
  await press(action('Use current score'));
  await press(action('Cancel'));
  await expect(action('Confirm current score')).toHaveCount(0);
  expect(await details(first)).toEqual(rejection);
  expect(await details(other)).toEqual(unrelated);
  await press(action('Use current score'));
  await press(action('Confirm current score'));
  await expect(first).toHaveCount(0);
  expect(await details(other)).toEqual(unrelated);
  await closeSaved();
  await readCurrent(replacement);
  await expect(image(2)).toBeVisible();
  await paperGuideCapture(f,'90-current-paper',preview);

  // The account retains the authorized reference and the received score
  // offline. The private PDF must never be cached by the service worker.
  await device.setOffline(true);
  await account.signIn(true);
  await readCurrent(replacement);
  await expect(preview.getByRole('alert')).toBeVisible();
  await expect(image(2)).toHaveCount(0);
  await openSaved();
  await expect(first).toHaveCount(0);
  expect(await details(other)).toEqual(unrelated);
  const archive=saved.locator('details').filter({has:page.getByText('Saved copies (1)',{exact:true})});
  await press(archive.getByText('Saved copies (1)',{exact:true}));
  await expect(archive).toContainText('9 · 8 · 7');
  await press(archive.getByText('Saved details',{exact:true}));
  expect(JSON.parse(await archive.locator('pre').innerText())).toMatchObject([{status:'rejected',operation:local.operation}]);
  expect(await f.scores()).toEqual(after);
 }finally{await device.close();await organizer.close();}
});
