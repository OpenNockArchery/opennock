import {expect} from '@playwright/test';
import {PDFDocument} from 'pdf-lib';
import {test} from '../empty-workspace';
import {targetVisitId,type PaperReassignment} from '../../src/domain/paper-reassignment';
import type {Evidence} from '../../src/domain/types';
import {paperCardFixture} from './paper-card-fixture';
import {assignTranscriber} from './paper-transcriber-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

test('an offline paper edit never follows a moved card or overwrites the next original',async({
 browser,emptyOrigin:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 const options={baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor};
 const organizer=await browser.newContext(options),device=await browser.newContext(options);
 try{
  const judge=await organizer.newPage(),page=await device.newPage();
  const f=await paperCardFixture(judge,origin,info,'wrong-archer');
  const {entry,evidenceId,evidenceVersion,press,correct}=f;
  if(!correct)throw Error('The second archer is missing.');
  const account=await assignTranscriber(f,origin,page,!!hasTouch);
  const box=(name:string)=>page.getByRole('combobox',{name,exact:true});
  const button=(name:string)=>page.getByRole('button',{name,exact:true});
  const scan=box('Original paper evidence');
  const arrow=(n:number)=>box('Value for paper arrow entered position '+n);
  const saved=page.getByRole('region',{name:'Saved work review'});
  const showSaved=async()=>{
   if(!await button('Review saved work').isVisible())await press(page.locator('.connection'));
   await press(button('Review saved work'));await expect(saved).toBeVisible();
  };
  const closeSaved=async()=>{
   await press(button('Close saved work review'));
   if(await button('Close device status').isVisible())await press(button('Close device status'));
  };
  await account.signIn();
  await expect(scan).toHaveValue(evidenceId);
  await expect(arrow(3)).toHaveValue('10');
  await page.evaluate(()=>navigator.serviceWorker.ready.then(()=>true));
  await device.setOffline(true);
  await arrow(3).selectOption('7');
  await expect(page.locator('.paper-transcribe').getByText('Saved on device',{exact:true})).toBeVisible();
  await showSaved();
  await expect(saved.getByRole('article')).toHaveCount(1);
  await closeSaved();

  const before=await f.snapshot();
  const heads=before.scores.filter(s=>s.evidenceId===evidenceId).sort((a,b)=>a.end-b.end);
  const request:PaperReassignment={siteId:before.siteId,generation:before.generation,id:f.uuid(),actorId:before.user.id,
   fromEntryId:entry.id,toEntryId:correct.id,evidenceId,evidenceVersion,reason:'The paper card is for archer 85.',
   scores:heads.map(s=>({id:s.id,revision:s.revision,laneVisitId:targetVisitId(before.laneVisits,s,correct.id)??null}))};
  expect(await f.send('/paper-reassignments',request)).toMatchObject({ends:[1,2,3]});
  const moved=async()=>(await f.snapshot()).scores.filter(s=>s.evidenceId===evidenceId).sort((a,b)=>a.end-b.end);
  const corrected=await moved();
  expect(corrected.map(s=>s.marks)).toEqual(heads.map(s=>s.marks));
  expect(corrected.every(s=>s.entryId===correct.id)).toBe(true);
  await expect(arrow(3)).toHaveValue('7');
  // Messages come and go while the edit is sent. The buttons must not move under someone's finger.
  await press(page.locator('.connection'));
  const review=button('Review saved work');
  await review.evaluate(node=>{
   const seen=new Set<number>();Object.assign(window,{buttonPlaces:seen});
   const look=()=>{if(!node.isConnected)return;seen.add(Math.round(node.getBoundingClientRect().top+scrollY));requestAnimationFrame(look);};look();
  });
  await device.setOffline(false);
  await expect(page.getByRole('status',{name:'Delivery status'})).toHaveText('All changes synced',{timeout:30000});
  expect(await page.evaluate(()=>[...(window as unknown as {buttonPlaces:Set<number>}).buttonPlaces])).toHaveLength(1);
  await showSaved();
  await expect(saved).toContainText('Your earlier edits stayed on this device.',{timeout:30000});
  await expect(saved.getByRole('article')).toHaveCount(0);
  await expect(saved).not.toContainText(correct.name);
  await closeSaved();
  await expect(scan).toHaveValue('');
  await expect(arrow(3)).toHaveCount(0);
  expect((await page.request.get('/api/evidence/'+evidenceId+'/file')).status()).toBe(404);
  expect((await f.scores()).filter(s=>s.slot==='B')).toHaveLength(0);

  const pdf=await PDFDocument.create();
  const sheet=pdf.addPage([300,160]);
  sheet.drawText(entry.name+'   #84',{x:16,y:112,size:20});
  sheet.drawText('End 1     8     8     7',{x:16,y:50,size:18});
  const upload=await judge.request.post('/api/evidence',{headers:{Origin:origin},multipart:{
   eventId:f.event.id,roundId:f.event.id,entryId:entry.id,slot:'B',kind:'scorecard',
   file:{name:'Avery.pdf',mimeType:'application/pdf',buffer:Buffer.from(await pdf.save())}
  }});
  expect(upload.status()).toBe(200);
  const {evidence}=await upload.json() as {evidence:Evidence&{_version:number}};
  await f.send('/evidence/'+evidence.id,{_version:evidence._version,entryId:entry.id,slot:'B',hold:false,keep:true,
   pages:[{page:1,status:'bound',entryId:entry.id}]});
  await press(page.locator('.connection'));
  await press(button('Retry sync'));
  await press(button('Close device status'));
  await expect(scan.locator('option',{hasText:'Avery.pdf'})).toHaveCount(1,{timeout:20000});
  await scan.selectOption(evidence.id);
  await expect(button('Undo mark edit')).toBeDisabled();
  const keypad=page.locator('[aria-label="Paper scoring keypad"]');
  for(const [index,symbol] of ['8','8','7'].entries()){
   await press(keypad.getByRole('button',{name:symbol,exact:true}));
   await expect(arrow(index+1)).toHaveValue(symbol);
  }
  await expect.poll(async()=>(await f.scores()).find(s=>s.slot==='B')?.marks.map(m=>m.symbol),
   {timeout:30000}).toEqual(['8','8','7']);
  const fresh=(await f.scores()).filter(s=>s.slot==='B');
  expect(fresh).toHaveLength(1);
  expect(fresh[0]).toMatchObject({actorId:account.user.id,evidenceId:evidence.id,end:1,entryId:entry.id,keeperId:f.keeper.id});
  expect(await moved()).toEqual(corrected);

  await device.setOffline(true);
  await account.signIn(true);
  await expect(scan).toHaveValue(evidence.id);
  await expect(arrow(1)).toHaveValue('8');
  await showSaved();
  await expect(saved).toContainText('Your earlier edits stayed on this device.');
  await expect(saved.getByRole('article')).toHaveCount(0);
 }finally{await device.close();await organizer.close();}
});
