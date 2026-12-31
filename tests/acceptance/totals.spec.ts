import {expect,test,type Locator} from '@playwright/test';
import {entryResult,writtenTotalRulingActive} from '../../src/domain/scoring';
import {doubleKeeperFixture} from './double-keeper-fixture';
import {workspace} from './progress-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {paperCardFixture} from './paper-card-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});
test('resolve both mistaken totals independently and keep the original 28 on each record',async({page,baseURL},info)=>{
 page.setDefaultTimeout(18000);
 const {event,entry,preset,scores,press,button,box,nav,enter,capture,boot,evidenceId}=await paperCardFixture(page,baseURL,info,'arithmetic');
 const initial=await scores();
 const pair=initial.filter(row=>row.end===1);
 expect(pair).toHaveLength(2);
 expect(pair.every(row=>row.writtenTotal===28)).toBe(true);
 const result=async()=>entryResult(entry,await scores(),preset,'double');
 expect(await result()).toMatchObject({total:81,status:'invalid'});
 await page.goto('/');await enter();await nav('Paper & photos');
 await box('Event').selectOption(event.id);
 await press(button('Review differences (1)'));
 const card=page.getByRole('region',{name:'Whole scorecard',exact:true});
 const row=card.getByRole('region',{name:'End 1',exact:true});
 const summary=page.locator('.paper-score');
 await expect(row).toContainText('2 total mismatches');
 await expect(summary).toContainText('2 total mismatches');
 await expect(row.getByRole('checkbox')).toHaveCount(0);
 await expect(card.getByRole('img',{name:'Original scorecard, page 1'})).toBeVisible();
 const inspect=async(el:Locator,source:'Written'|'Entered')=>{
  await expect(el).toContainText(source+' total 28');
  await expect(el).toContainText('Calculated total 27');
  await expect(el).toContainText('Total mismatch');
 };
 for(const [label,slot,source] of [['Digital','A','Entered'],['Paper','B','Written']] as const){
  await inspect(row.getByRole('group',{name:label,exact:true}),source);
  await inspect(summary.getByRole('region',{name:'Record '+slot,exact:true}),source);
 }
 await expect(button('Confirm 2 matching ends')).toBeEnabled();
 await capture('45-both-totals',card);
 const accept=async(label:string,reason:string)=>{
  const decision=box(label+' total decision');
  await decision.selectOption('accept-calculated');
  const apply=button('Apply correction');
  await expect(apply).toBeDisabled();
  await summary.getByRole('textbox',{name:'Correction reason',exact:true}).fill(reason);
  await press(apply);
 };
 await accept('Written','The original shows 9, 8 and 10. The archer added one point too many.');
 await expect(row).toContainText('1 total mismatch');
 await expect(summary).toContainText('1 total mismatch');
 await expect(row.getByRole('group',{name:'Paper'})).toContainText('Using calculated total');
 await expect(row.getByRole('checkbox')).toHaveCount(0);
 expect((await result()).status).toBe('invalid');
 const partial=await scores();
 expect(partial.find(s=>s.end===1&&s.slot==='A')).toEqual(pair.find(s=>s.slot==='A'));
 await capture('46-one-total-left',card);
 await press(button('Review A'));
 await accept('Entered','The scorer confirmed 10, 9 and 8. These add up to 27.');
 await expect(row.getByRole('group',{name:'Digital'})).toContainText('Using calculated total');
 await expect(row.getByRole('checkbox')).toBeChecked();
 await expect(row).not.toContainText('total mismatch');
 expect(await result()).toMatchObject({status:'awaiting',total:81,completeEnds:3});
 await press(button('Confirm 3 matching ends'));
 await expect(card).toContainText('3 of 3 checked');
 expect(await result()).toMatchObject({status:'valid',total:81,completeEnds:3});
 const final=await scores();
 for(const original of pair){
  const record=final.find(s=>s.id===original.id)!;
  expect(record).toMatchObject({keeperId:original.keeperId,marks:original.marks,writtenTotal:28,
   writtenTotalRuling:{actorId:boot.user.id,scoreId:record.id,calculatedTotal:27,writtenTotal:28}});
  expect(writtenTotalRulingActive(record,preset)).toBe(true);
  if(original.source==='paper')expect(record.writtenTotalRuling).toMatchObject({evidenceId,evidencePage:1});
  else{
   expect(record.writtenTotalRuling?.source).toBe('digital');
   expect(record.writtenTotalRuling).not.toHaveProperty('evidenceId');
  }
 }
});

test('two digital keepers can retain the same wrong total without changing any arrows',async({browser,page,baseURL,isMobile,hasTouch,deviceScaleFactor,userAgent},info)=>{
 const {snapshot,press,nav,button,box,enter,capture}=await workspace(page,baseURL,info);
 const {event,preset,entry,a,b}=await doubleKeeperFixture(page.request,baseURL!);
 const scores=async()=>(await snapshot()).scores.filter(row=>row.entryId===entry.id);
 for(const account of [a,b]){
  const context=await browser.newContext({baseURL,viewport:page.viewportSize(),isMobile,hasTouch,deviceScaleFactor,userAgent});
  try{
   const device=await context.newPage();
   await device.bringToFront();
   await device.goto('/');
   await device.getByLabel('Email',{exact:true}).fill(account.email);
   await device.getByLabel('Password',{exact:true}).fill(account.password);
   await submitOnlineAuthentication(device,'Sign in',false,hasTouch);
   const open=device.getByRole('button',{name:/^(Open|Resume) scoring$/});
   const card=device.locator('.score-card');
   const name=card.getByRole('heading',{name:entry.name});
   await expect(open.or(name)).toBeVisible();
   if(await open.isVisible())await press(open);
   await expect(name).toBeVisible();
   await expect(card).toContainText(account.user.name+' · Record '+account.slot);
   const keypad=card.getByRole('group',{name:'Arrow value keypad'});
   const arrows=account===a?['10','9','8']:['8','9','10'];
   for(const symbol of arrows)await press(keypad.getByRole('button',{name:symbol,exact:true}));
   const receipt=card.getByRole('status',{name:'Current end save status'});
   await expect(receipt).toContainText('Received by server');
   const field=device.getByRole('spinbutton',{name:'Separate total for end 1 (optional)'});
   await expect(field).toBeHidden();
   await press(device.getByText('Entry and shooting details',{exact:true}));
   await field.fill('28');
   if(account===a)await context.setOffline(true);
   await press(device.getByRole('button',{name:'Record total',exact:true}));
   await expect(card).toContainText('Entered total 28');
   await expect(card).toContainText('Arrows add up to 27');
   if(account===a){
    await expect(receipt).toContainText('Saved on this device');
    expect((await scores()).every(row=>row.writtenTotal===undefined)).toBe(true);
    await context.setOffline(false);
   }
   await expect(receipt).toContainText('Received by server',{timeout:16000});
   await expect.poll(async()=>(await scores()).find(row=>row.slot===account.slot)?.writtenTotal).toBe(28);
   const saved=(await scores()).find(row=>row.slot===account.slot)!;
   expect(saved.marks.map(m=>m.symbol)).toEqual(arrows);
   expect(saved.keeperId).toBe(account.user.id);
   expect(saved.actorId).toBe(account.user.id);
  }finally{await context.close();}
 }
 await page.bringToFront();
 await page.goto('/');await enter();await nav('Paper & photos');
 await box('Event').selectOption(event.id);
 await press(button('Review differences (1)'));
 const section=page.locator('.paper-score');
 await expect(section).toContainText('2 total mismatches');
 const original=await scores();
 expect(original).toHaveLength(2);
 expect(entryResult(entry,original,preset,'double').status).toBe('invalid');
 for(const slot of ['A','B']){
  const record=section.getByRole('region',{name:'Record '+slot,exact:true});
  await expect(record).toContainText('Entered total 28');
  await expect(record).toContainText('Calculated total 27');
 }
 await capture('47-two-entered-totals',section.locator('.paper-comparison'));
 for(const slot of ['A','B']){
  const select=box('Received record to correct');
  const id=original.find(s=>s.slot===slot)!.id;
  if(await select.inputValue()!==id)await press(button('Review '+slot));
  await expect(select).toHaveValue(id);
  await box('Entered total decision').selectOption('accept-calculated');
  await section.getByRole('textbox',{name:'Correction reason'}).fill('Recounted record '+slot+' with the scorer.');
  await press(button('Apply correction'));
  const record=section.getByRole('region',{name:'Record '+slot,exact:true});
  await expect(record).toContainText('Using calculated total');
  expect(entryResult(entry,await scores(),preset,'double').ends[0].comparison.status).toBe(slot==='A'?'invalid':'agreed');
 }
 const history=page.getByRole('region',{name:'Score history'});
 for(const slot of ['A','B']){
  const decision=history.getByRole('article').filter({hasText:'Recounted record '+slot+' with the scorer.'});
  await expect(decision).toContainText('Entered total 28 · Accepted total 27');
 }
 const after=await scores();
 for(const row of after){
  expect(row.writtenTotal).toBe(28);
  expect(writtenTotalRulingActive(row,preset)).toBe(true);
  expect(row.marks).toEqual(original.find(s=>s.slot===row.slot)!.marks);
  expect(row.paperCheck).toBeUndefined();
 }
});
