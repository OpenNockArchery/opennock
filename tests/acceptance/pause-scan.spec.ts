import {expect,type Page} from '@playwright/test';
import {test} from '../empty-workspace';
import type {OperationReceipt,ScoreEnd,ScoreOperation} from '../../src/domain/types';
import type {VersionedFile} from '../../src/domain/evidence-pages';
import {snapshot} from './group-restore-fixture';
import {paperCardFixture} from './paper-card-fixture';
import {assignTranscriber,paperGuideCapture} from './paper-transcriber-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

// Review permissions may change when the scan is hidden. Compare all
// stored fields of both records, including receipt, mark and keeper IDs.
const stored=(scores:ScoreEnd[])=>scores.map(({canCheckPaper,visibleCheck,...score})=>score)
 .sort((a,b)=>a.id.localeCompare(b.id));

test('pause a scored scan and refuse a paper edit from an offline transcriber',async({
 browser,emptyOrigin:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 const options={baseURL:origin,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor};
 const organizer=await browser.newContext(options),device=await browser.newContext(options);
 try{
  const judge=await organizer.newPage(),page=await device.newPage();
  judge.setDefaultTimeout(18000);page.setDefaultTimeout(18000);
  const f=await paperCardFixture(judge,origin,info);
  const account=await assignTranscriber(f,origin,page,!!hasTouch);
  const {press,evidenceId}=f;
  const readOriginal=async()=>(await f.snapshot()).evidence.find(file=>file.id===evidenceId)!;
  const original:VersionedFile=await readOriginal(),before=stored(await f.scores());
  const paper=before.find(s=>s.slot==='B'&&s.end===1)!;
  expect(paper).toMatchObject({source:'paper',evidenceId,evidencePage:1,keeperId:f.keeper.id});
  expect(original.sharingPaused).toBeUndefined();
  const url='/api/evidence/'+evidenceId+'/file';
  const sheet=(view:Page)=>view.locator('.original-sheet').filter({has:view.getByRole('heading',{name:original.name,exact:true})});
  const access=sheet(judge).getByRole('region',{name:'Scan access',exact:true});
  const action=(name:string)=>access.getByRole('button',{name,exact:true});
  const pause=action('Pause sharing'),hide=action('Hide scan and copies');
  const source=page.getByRole('combobox',{name:'Original paper evidence',exact:true});
  const editor=page.locator('.paper-transcribe');
  const preview=editor.getByRole('img',{name:'Original scorecard, page 1',exact:true});
  const arrow=page.getByRole('combobox',{name:'Value for paper arrow entered position 3',exact:true});

  async function readable(view:Page){
   const file=await view.request.get(url);
   expect(file.status()).toBe(200);
   expect(file.headers()['cache-control']).toContain('no-store');
   expect((await file.body()).equals(f.bytes)).toBe(true);
  }

  await account.signIn();
  expect(account.user.roles).not.toContain('admin');
  const initial=await snapshot(page.request);
  expect(initial.evidence.find(file=>file.id===evidenceId)).toMatchObject({name:original.name,hash:original.hash});
  await expect(sheet(page)).toBeVisible();
  await expect(page.getByRole('button',{name:'Pause sharing'})).toHaveCount(0);
  await expect(source).toHaveValue(evidenceId);
  await expect(preview).toBeVisible();
  await readable(page);

  await judge.bringToFront();
  await judge.goto('/');await f.enter(!!hasTouch);await f.nav('Paper & photos');
  await f.box('Event').selectOption(f.event.id);
  await press(pause);
  await expect(hide).toBeEnabled();
  await paperGuideCapture(f,'91-pause-scan',access);
  await press(action('Cancel'));
  await expect(hide).toHaveCount(0);
  await expect(pause).toBeEnabled();
  expect(await readOriginal()).toEqual(original);
  await readable(page);

  // This edit is valid when entered. The server must check access again
  // on receipt even though the keeper, entry, revision and grant still match.
  await page.bringToFront();
  await device.setOffline(true);
  await expect(arrow).toHaveValue('10');
  await arrow.selectOption('7');
  await expect(arrow).toHaveValue('7');
  await expect(editor.getByText('Saved on device',{exact:true})).toBeVisible();
  expect(stored(await f.scores())).toEqual(before);

  await judge.bringToFront();
  await press(pause);
  const pausedResponse=judge.waitForResponse(r=>new URL(r.url()).pathname==='/api/evidence/'+evidenceId+'/pause-sharing'&&r.request().method()==='POST');
  await press(hide);
  const result=await pausedResponse;
  expect(result.status()).toBe(200);
  expect((await result.json()).evidence).toMatchObject({id:evidenceId,sharingPaused:true,
   pauseSharing:{reason:'wrong-archer',originalVersion:original._version}});
  await expect(access).toContainText('Sharing paused');
  await expect(hide).toHaveCount(0);
  await paperGuideCapture(f,'92-scan-paused',access);
  expect(await readOriginal()).toMatchObject({id:evidenceId,name:original.name,hash:original.hash,
   entryId:f.entry.id,slot:'B',pages:original.pages,sharingPaused:true});
  await expect(sheet(judge).getByRole('link',{name:'Open original',exact:true})).toHaveAttribute('href',url);
  await readable(judge);
  expect(stored(await f.scores())).toEqual(before);

  await page.bringToFront();
  const sent=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/operations'&&r.request().method()==='POST',{timeout:25000});
  await device.setOffline(false);
  const response=await sent;
  expect(response.status()).toBe(200);
  const {operations}=response.request().postDataJSON() as {operations:ScoreOperation[]};
  expect(operations).toHaveLength(1);
  expect(operations[0]).toMatchObject({grantId:account.grant.id,source:'paper',slot:'B',keeperId:f.keeper.id,
   entryId:f.entry.id,evidenceId,evidencePage:1,end:1,baseRevision:paper.revision,predecessorId:paper.lastOperationId,
   marks:paper.marks.map((mark,i)=>i===2?{...mark,symbol:'7'}:mark)});
  const {receipts}=await response.json() as {receipts:OperationReceipt[]};
  expect(receipts).toMatchObject([{operationId:operations[0].id,status:'rejected',reason:expect.stringContaining('This scan is unavailable.')}]);

  // The stale canvas and the filename must leave the already open page.
  await expect(sheet(page)).toHaveCount(0,{timeout:25000});
  await expect(preview).toHaveCount(0);
  await expect(source.locator('option').filter({hasText:original.name})).toHaveCount(0);
  await expect(arrow).toBeDisabled();
  const limited=await snapshot(page.request);
  expect(limited.grants.some(grant=>grant.id===account.grant.id&&!grant.revoked)).toBe(true);
  expect(limited.evidence.some(file=>file.id===evidenceId||file.hash===original.hash)).toBe(false);
  expect(JSON.stringify(limited.evidence)).not.toContain(original.name);
  const denied=await page.request.get(url);
  expect(denied.status()).toBe(404);
  expect(denied.headers()['content-disposition']).toBeUndefined();
  expect(stored(await f.scores())).toEqual(before);
  await readable(judge);
 }finally{await device.close();await organizer.close();}
});
