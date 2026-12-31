import {expect,test} from '@playwright/test';
import {entryResult} from '../../src/domain/scoring';
import {paperCheckCurrent} from '../../src/domain/paper-check';
import {targetVisitId,type PaperReassignment} from '../../src/domain/paper-reassignment';
import type {Bootstrap,Entry} from '../../src/domain/types';
import {snapshot} from './group-restore-fixture';
import {paperCardFixture} from './paper-card-fixture';
import {assignTranscriber,paperGuideCapture} from './paper-transcriber-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});

const records=(state:Bootstrap,entry:Entry,slot:'A'|'B')=>state.scores
 .filter(s=>s.entryId===entry.id&&s.slot===slot).sort((a,b)=>a.end-b.end);
const digital=(state:Bootstrap,entry:Entry)=>records(state,entry,'A')
 .map(({visibleCheck,canCheckPaper,...score})=>score);
const requestPath='/api/paper-reassignments';

test('move a misfiled original and recheck its three ends with the right archer',async({
 browser,page,baseURL,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor
},info)=>{
 const f=await paperCardFixture(page,baseURL,info,'wrong-archer');
 const {press,box,correct,entry,event,evidenceId}=f;
 if(!correct||!baseURL)throw Error('Missing archer or local server.');
 const device=await browser.newContext({baseURL,viewport,isMobile,hasTouch,userAgent,deviceScaleFactor});
 try{
  const other=await device.newPage();
  page.setDefaultTimeout(18000);other.setDefaultTimeout(18000);
  const account=await assignTranscriber(f,baseURL,other,!!hasTouch);
  await account.signIn();
  const file='/api/evidence/'+evidenceId+'/file';
  expect((await other.request.get(file)).status()).toBe(200);
  await expect(other.getByRole('button',{name:'Change archer'})).toHaveCount(0);
  const initial=await f.snapshot();
  const source=records(initial,entry,'B');
  expect(source).toHaveLength(3);
  expect(records(initial,correct,'B')).toHaveLength(0);
  expect(digital(initial,correct).map(s=>s.keeperName)).toEqual(['Robin Hill','Robin Hill','Robin Hill']);
  expect(digital(initial,entry).map(s=>s.keeperId)).toEqual(Array(3).fill(f.scorer.id));
  const card=page.getByRole('region',{name:'Whole scorecard',exact:true});
  const picker=box('Received record to correct');
  async function confirm(){
   await expect(card).toContainText('0 of 3 checked');
   await press(card.getByRole('button',{name:'Confirm 3 matching ends',exact:true}));
   await expect(card).toContainText('3 of 3 checked');
  }
  await page.bringToFront();
  await page.goto('/');await f.enter(!!hasTouch);await f.nav('Paper & photos');
  await box('Event').selectOption(event.id);
  await picker.selectOption(source[0].id);
  await confirm();
  const before=await f.snapshot();
  const checked=records(before,entry,'B');
  expect(checked.every((s,i)=>paperCheckCurrent(s,records(before,entry,'A')[i]))).toBe(true);
  const original=before.evidence.find(s=>s.id===evidenceId)!;
  const sheet=page.locator('.original-sheet').filter({has:page.getByRole('heading',{name:original.name,exact:true})});
  const action=(name:string)=>sheet.getByRole('button',{name,exact:true});
  const panel=sheet.getByRole('region',{name:'Change archer',exact:true});
  const archer=panel.getByRole('combobox',{name:'Correct archer',exact:true});
  const reason=panel.getByRole('textbox',{name:'Reason for change',exact:true});
  const explanation='The card shows Maya Reed, number 85.';
  const review=action('Review change'),move=action('Move 3 ends');
  const setup=panel.getByRole('checkbox',{name:'I checked the change in shooting setup.'});
  const sent:PaperReassignment[]=[];
  page.on('request',request=>{
   if(request.method()==='POST'&&request.url()===baseURL+requestPath)sent.push(request.postDataJSON());
  });
  await press(action('Change archer'));
  await expect(panel.getByRole('img',{name:'Original scorecard, page 1'})).toBeVisible();
  await expect(archer).toHaveValue('');
  await expect(archer.locator('option')).toHaveCount(2);
  await archer.selectOption(correct.id);
  await reason.fill('   ');await expect(review).toBeDisabled();
  await reason.fill(explanation);await expect(review).toBeEnabled();
  await paperGuideCapture(f,'93-choose-archer',panel);
  await press(review);
  await expect(panel).toContainText('Record A stays with Avery Cole.');
  await expect(panel).toContainText('Compound');
  await expect(panel).toContainText('Recurve');
  await expect(panel.getByRole('listitem')).toHaveCount(3);
  await expect(move).toBeDisabled();
  await press(setup);await expect(move).toBeEnabled();
  // A reload preserves the encrypted draft and the explicit setup decision.
  // Opening the scan again confirms that the current user still has access.
  await page.reload();await expect(page.locator('.topbar')).toBeVisible();
  await f.nav('Paper & photos');
  await press(action('Resume archer change'));
  await expect(archer).toHaveValue(correct.id);
  await expect(reason).toHaveValue(explanation);
  await press(review);
  await expect(setup).toBeChecked();
  await expect(move).toBeEnabled();
  expect(sent).toHaveLength(0);
  await paperGuideCapture(f,'94-review-archer',panel);

  // Drop the response after a real commit. Retries must use the same request,
  // even though the current card has already changed on the server.
  const lost=info.project.name==='desktop-chromium';
  let receipt:unknown;
  if(lost)await page.route(baseURL+requestPath,async route=>{
   const response=await route.fetch();
   if(!response.ok()){await route.fulfill({response});return;}
   receipt=await response.json();await route.abort('failed');
  },{times:1});
  await press(move);
  if(lost){
   await press(action('Retry change'));
   await expect.poll(()=>sent.length).toBe(2);
   expect(sent[1]).toEqual(sent[0]);
   expect(receipt).toEqual({id:sent[0].id,evidenceId,fromEntryId:entry.id,toEntryId:correct.id,ends:[1,2,3]});
  }
  const done=sheet.getByRole('region',{name:'Corrected archer',exact:true});
  const reviewAgain=done.getByRole('button',{name:'Review corrected scores'});
  await expect(reviewAgain).toBeEnabled();
  await expect(done).toContainText('Maya Reed · Record B · 3 ends');
  await paperGuideCapture(f,'95-corrected-archer',done);
  expect(sent).toHaveLength(lost?2:1);
  const visits=checked.map(s=>targetVisitId(before.laneVisits,s,correct.id));
  expect(visits.every(Boolean)).toBe(true);
  expect(sent[0]).toMatchObject({evidenceId,evidenceVersion:f.evidenceVersion,fromEntryId:entry.id,toEntryId:correct.id,
   reason:explanation,actorId:f.boot.user.id,scores:checked.map((s,i)=>({id:s.id,revision:s.revision,laneVisitId:visits[i]}))});
  const after=await f.snapshot();
  expect(digital(after,entry)).toEqual(digital(before,entry));
  expect(digital(after,correct)).toEqual(digital(before,correct));
  expect(records(after,entry,'B')).toHaveLength(0);
  expect(after.grants.filter(g=>g.eventId===event.id&&g.slot==='B'&&g.entryIds.includes(correct.id))).toHaveLength(0);
  const moved=records(after,correct,'B');
  expect(moved).toHaveLength(3);
  for(const [i,s] of moved.entries()){
   const old=checked[i];
   expect(s.id).not.toBe(old.id);
   expect(s.laneVisitId).not.toBe(old.laneVisitId);
   expect(s).toMatchObject({evidenceId,evidencePage:1,source:'paper',end:i+1,keeperId:f.keeper.id,keeperName:f.keeper.name,
    actorId:f.scribe.id,receivedAt:old.receivedAt,marks:old.marks,orderKnown:old.orderKnown,outOfOrder:old.outOfOrder,
    writtenTotal:old.writtenTotal,revision:1,laneVisitId:visits[i],lastOperationId:sent[0].id});
   expect(s.paperCheck).toBeUndefined();
  }
  const result=(state:Bootstrap,athlete:Entry)=>entryResult(athlete,state.scores.filter(s=>s.entryId===athlete.id),f.preset,'double');
  expect(result(after,entry).status).toBe('awaiting');
  expect(result(after,correct)).toMatchObject({status:'awaiting',total:81});
  expect(after.evidence.find(s=>s.id===evidenceId)).toMatchObject({hash:original.hash,entryId:correct.id,slot:'B',
   reassigned:true,pages:[{page:1,status:'bound',entryId:correct.id}]});
  expect((await (await page.request.get(file)).body()).equals(f.bytes)).toBe(true);
  expect((await other.request.get(file)).status()).toBe(404);
  expect((await snapshot(other.request)).evidence.some(s=>s.id===evidenceId)).toBe(false);
  await press(reviewAgain);
  await expect(picker).toHaveValue(moved[0].id);
  await confirm();
  const history=page.getByRole('region',{name:'Score history',exact:true});
  await expect(history).toContainText('Transcribed by '+f.scribe.name);
  await expect(history).toContainText('Archer changed by '+f.boot.user.name);
  await expect(history).toContainText(explanation);
  await paperGuideCapture(f,'96-archer-history',history);
  const final=await f.snapshot();
  expect(result(final,correct)).toMatchObject({status:'valid',total:81,receivedEnds:3});
  expect(records(final,correct,'B').every((s,i)=>paperCheckCurrent(s,records(final,correct,'A')[i]))).toBe(true);
  expect(result(final,entry).status).toBe('awaiting');
  await press(action('Done'));
  await expect(action('Change archer')).toHaveCount(0);
 }finally{await device.close();}
});
