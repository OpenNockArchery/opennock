import {expect,test,type Locator} from '@playwright/test';
import {paperCheckCurrent,type PaperCheck} from '../../src/domain/paper-check';
import {entryResult} from '../../src/domain/scoring';
import type {ScoreEnd} from '../../src/domain/types';
import type {ScoreHistoryPage} from '../../src/domain/score-history';
import {digitalMarks,originalMarks,paperCardFixture,transcribed,writtenTotals} from './paper-card-fixture';

test.use({trace:'off',screenshot:'off',video:'off'});
type Check={id:string;paperId:string;paperRevision:number;otherId:string;otherRevision:number;evidenceVersion:number};
type Command={checks:Check[]};
const at=(scores:ScoreEnd[],end:number,slot:'A'|'B')=>{
 const selected=scores.filter(row=>row.end===end&&row.slot===slot);
 expect(selected).toHaveLength(1);
 return selected[0];
};

test('review three ends from one original and confirm the card in one action',async({page,baseURL},info)=>{
 page.setDefaultTimeout(18000);
 const {event,entry,preset,first,scores,keeper,scorer,scribe,boot,bytes,evidenceId,evidenceVersion,
  press,button,box,nav,enter,capture,send,snapshot}=await paperCardFixture(page,baseURL,info);
 const received=await scores();
 expect(received).toHaveLength(6);
 const endNumbers=[1,2,3];
 const history=(id:string)=>send<ScoreHistoryPage&{revision:number}>('/paper-review?scoreId='+encodeURIComponent(id));
 const result=(rows:ScoreEnd[])=>entryResult(entry,rows,preset,'double');
 for(const end of endNumbers){
  const digital=at(received,end,'A'),paper=at(received,end,'B');
  expect(digital.id).toBe(at(first,end,'A').id);
  expect(digital.marks.map(m=>m.symbol)).toEqual(digitalMarks[end-1]);
  expect(paper.marks.map(m=>m.symbol)).toEqual(transcribed[end-1]);
  expect(paper).toMatchObject({source:'paper',keeperId:keeper.id,actorId:scribe.id,evidenceId,evidencePage:1,writtenTotal:writtenTotals[end-1]});
  expect(paper.paperCheck).toBeUndefined();
 }
 const original=await page.request.get('/api/evidence/'+evidenceId+'/file');
 expect(original.status()).toBe(200);
 expect(original.headers()['content-type']).toContain('application/pdf');
 expect((await original.body()).equals(bytes)).toBe(true);

 await page.goto('/');await enter(!!info.project.use.hasTouch);await nav('Paper & photos');
 await box('Event').selectOption(event.id);
 const section=page.getByRole('region',{name:'Review scores',exact:true});
 const card=section.getByRole('region',{name:'Whole scorecard',exact:true});
 const row=(end:number)=>card.getByRole('region',{name:'End '+end,exact:true});
 const review=(end:number)=>row(end).getByRole('button',{name:'Review end '+end,exact:true});
 const include=(end:number)=>row(end).getByRole('checkbox',{name:'Include end '+end,exact:true});
 const confirm=(n:number)=>card.getByRole('button',{name:'Confirm '+n+' matching ends',exact:true});
 const selector=box('Received record to correct'),reason=section.getByRole('textbox',{name:'Correction reason',exact:true}),apply=button('Apply correction');
 const preview=card.getByRole('img',{name:'Original scorecard, page 1'});
 const verifyGroup=async(group:Locator,marks:string[],total:number,difference=false)=>{
  const shown=[...marks].sort((a,b)=>Number(a)-Number(b));
  const arrows=group.getByRole('list',{name:'Arrows'}).getByRole('listitem');
  await expect(arrows).toHaveText(shown.map(mark=>new RegExp('^'+mark+'(?: *differs)?$')));
  await expect(arrows.filter({hasText:'differs'})).toHaveCount(difference?1:0);
  await expect(group.getByText('3/3',{exact:true})).toBeVisible();
  await expect(group.getByText(String(total),{exact:true})).toBeVisible();
 };
 await press(button('Review differences (1)'));
 await expect(selector).toHaveValue(at(received,2,'B').id);
 await expect(preview).toBeVisible();
 await expect(card).toContainText('0 of 3 checked');
 for(const end of endNumbers){
  await expect(row(end)).toContainText(end===2?'1 difference':'Match');
  await verifyGroup(row(end).getByRole('group',{name:'Digital'}),digitalMarks[end-1],writtenTotals[end-1],end===2);
  await verifyGroup(row(end).getByRole('group',{name:'Paper'}),transcribed[end-1],end===2?24:writtenTotals[end-1],end===2);
 }
 await expect(confirm(2)).toBeEnabled();
 await expect(confirm(3)).toHaveCount(0);
 await capture('40-card-review',card);

 const explanation='End 2 shows a 9 for the third arrow.';
 await box('Arrow 3').selectOption('9');
 await reason.fill(explanation);
 await expect(section.locator('form .paper-total')).toContainText('24 → 25');
 await press(apply);
 await expect(confirm(3)).toBeEnabled();
 await expect(row(2)).toContainText('Match');
 await verifyGroup(row(2).getByRole('group',{name:'Paper'}),originalMarks[1],25);
 const corrected=await scores();
 expect(result(corrected)).toMatchObject({total:81,completeEnds:3,status:'awaiting'});
 expect(at(corrected,2,'B').revision).toBe(at(received,2,'B').revision+1);

 // A draft on a matching row must survive navigation and stay out of any
 // group confirmation until the reviewer returns and resolves it.
 const retained=await preview.elementHandle();
 if(!retained)throw Error('Original page was removed during review.');
 await press(review(1));
 await expect(selector).toHaveValue(at(received,1,'B').id);
 const note='Check the first arrow again.';
 await reason.fill(note);
 await expect(row(1)).toContainText('Draft');
 await press(review(3));
 await expect(selector).toHaveValue(at(received,3,'B').id);
 await expect(row(1)).toContainText('Draft');
 await expect(include(1)).toHaveCount(0);
 await expect(confirm(2)).toBeEnabled();
 await expect(confirm(3)).toHaveCount(0);
 await press(review(1));
 await expect(reason).toHaveValue(note);
 expect(await retained.evaluate(element=>element.isConnected)).toBe(true);
 await retained.dispose();
 await press(button('Discard draft'));
 await expect(confirm(3)).toBeEnabled();
 await expect(include(2)).toBeChecked();
 await press(include(2));
 await expect(confirm(2)).toBeEnabled();
 const selectAll=card.getByRole('checkbox',{name:'Select all',exact:true});
 expect(await selectAll.evaluate((input:HTMLInputElement)=>input.indeterminate)).toBe(true);
 await press(selectAll);
 await expect(selectAll).toBeChecked();
 await expect(confirm(3)).toBeEnabled();

 const commands:Command[]=[];
 page.on('request',req=>{
  if(req.method()==='POST'&&new URL(req.url()).pathname==='/api/paper-card-checks')commands.push(req.postDataJSON());
 });
 const retry=card.getByRole('button',{name:'Retry paper check',exact:true});
 await page.context().setOffline(true);
 try{
  await press(confirm(3));
  await expect(retry).toBeEnabled({timeout:24000});
  await expect(card).toContainText('0 of 3 checked');
  await expect(selector).toBeDisabled();
  await expect(review(3)).toBeDisabled();
  await expect(selectAll).toBeDisabled();
  await expect(include(2)).toBeDisabled();
 }finally{await page.context().setOffline(false);}
 expect((await scores()).filter(r=>r.paperCheck)).toHaveLength(0);
 expect(commands).toHaveLength(1);
 expect(commands[0].checks).toHaveLength(3);
 expect(new Set(commands[0].checks.map(c=>c.id)).size).toBe(3);
 for(const end of endNumbers){
  const paper=at(corrected,end,'B'),digital=at(corrected,end,'A');
  expect(commands[0].checks.find(c=>c.paperId===paper.id)).toMatchObject({
   paperRevision:paper.revision,otherId:digital.id,otherRevision:digital.revision,evidenceVersion
  });
 }
 await press(retry);
 await expect(card).toContainText('3 of 3 checked');
 for(const end of endNumbers)await expect(row(end)).toContainText('Checked by '+boot.user.name);
 await expect(preview).toBeVisible();
 expect(commands).toHaveLength(2);
 expect(commands[1]).toEqual(commands[0]);
 await capture('41-card-checked',card);

 // Repeat the exact request after success, as if its receipt had been lost.
 // It must return the same three checks without another history revision.
 const duplicate=await send<{checks:PaperCheck[]}>('/paper-card-checks',commands[0]);
 expect(duplicate.checks).toHaveLength(3);
 const checked=await scores(),after=await snapshot();
 expect(checked).toHaveLength(6);
 expect(after.entries.filter(e=>e.eventId===event.id).map(e=>e.id)).toEqual([entry.id]);
 expect(after.evidence.filter(e=>e.eventId===event.id).map(e=>e.id)).toEqual([evidenceId]);
 expect(result(checked)).toMatchObject({total:81,completeEnds:3,receivedEnds:3,status:'valid'});
 for(const end of endNumbers){
  const paper=at(checked,end,'B'),digital=at(checked,end,'A'),prior=at(corrected,end,'B');
  const command=commands[0].checks.find(c=>c.paperId===paper.id)!;
  expect(paperCheckCurrent(paper,digital)).toBe(true);
  expect(paper.paperCheck).toMatchObject({id:command.id,actorId:boot.user.id,checkerName:boot.user.name,paperRevision:prior.revision+1,
   otherId:digital.id,otherRevision:digital.revision,evidenceVersion});
  expect(duplicate.checks.find(check=>check.id===command.id)).toEqual(paper.paperCheck);
  await expect(row(end).locator('time')).toHaveAttribute('datetime',paper.paperCheck!.at);
  expect(paper).toMatchObject({id:prior.id,keeperId:keeper.id,actorId:prior.actorId,marks:prior.marks,evidenceId,evidencePage:1,
   receivedAt:prior.receivedAt,revision:prior.revision+1,writtenTotal:writtenTotals[end-1]});
  expect(paper.marks.map(m=>m.symbol)).toEqual(originalMarks[end-1]);
  expect(digital).toMatchObject({id:at(first,end,'A').id,revision:at(first,end,'A').revision,keeperId:scorer.id,marks:at(first,end,'A').marks});
  const ledger=await history(paper.id);
  expect(ledger.revision).toBe(paper.revision);
  expect(ledger.rows.filter(r=>r.kind==='paper-check')).toHaveLength(1);
  expect(ledger.rows[0]).toMatchObject({kind:'paper-check',checkedAt:paper.paperCheck!.at,checker:boot.user.name,keeper:keeper.name,
   source:'paper',evidencePage:1,symbols:originalMarks[end-1],writtenTotal:writtenTotals[end-1]});
  expect(ledger.rows.at(-1)).toMatchObject({actor:scribe.name,symbols:transcribed[end-1]});
  if(end===2)expect(ledger.rows[1]).toMatchObject({kind:'score-correction',reason:explanation});
 }

 // Correct only one digital score. The other two checks stay current, and
 // the reviewer can still consult the old check on the changed end.
 await press(review(2));
 await expect(selector).toHaveValue(at(checked,2,'B').id);
 await press(button('Review A'));
 await expect(selector).toHaveValue(at(checked,2,'A').id);
 await box('Arrow 1').selectOption('7');
 await reason.fill('The digital keeper confirmed a 7 on the first arrow.');
 await press(apply);
 await expect(card).toContainText('2 of 3 checked');
 await expect(row(2)).toContainText('1 difference');
 await expect(row(2)).not.toContainText('Checked by');
 for(const end of [1,3])await expect(row(end)).toContainText('Checked by '+boot.user.name);
 const changed=await scores();
 expect(at(changed,2,'A').revision).toBe(at(checked,2,'A').revision+1);
 for(const end of endNumbers)expect(paperCheckCurrent(at(changed,end,'B'),at(changed,end,'A'))).toBe(end!==2);
 expect(result(changed).status).toBe('disputed');
 expect((await history(at(checked,2,'B').id)).rows.filter(r=>r.kind==='paper-check')).toHaveLength(1);
 const stale=await page.request.post('/api/paper-card-checks',{headers:{Origin:baseURL!},data:commands[0]});
 expect(stale.status()).toBe(409);
 expect((await scores()).map(s=>[s.id,s.revision])).toEqual(changed.map(s=>[s.id,s.revision]));
});

test('confirm selected matches while leaving a difference for later',async({page,baseURL},info)=>{
 page.setDefaultTimeout(18000);
 const {event,entry,preset,scores,press,button,box,nav,enter}=await paperCardFixture(page,baseURL,info);
 await page.goto('/');await enter();await nav('Paper & photos');
 await box('Event').selectOption(event.id);
 await press(button('Review differences (1)'));
 const card=page.getByRole('region',{name:'Whole scorecard',exact:true});
 const middle=card.getByRole('region',{name:'End 2',exact:true});
 await expect(card).toContainText('1 end will stay open');
 await expect(middle).toContainText('1 difference');
 await expect(middle.getByRole('checkbox')).toHaveCount(0);
 const routes:string[]=[];
 page.on('request',request=>{
  const path=new URL(request.url()).pathname;
  if(request.method()==='POST'&&['/api/paper-card-checks','/api/paper-checks'].includes(path))routes.push(path);
 });
 await press(button('Confirm 2 matching ends'));
 await expect(card).toContainText('2 of 3 checked');
 const partial=await scores();
 for(const end of [1,3])expect(paperCheckCurrent(at(partial,end,'B'),at(partial,end,'A'))).toBe(true);
 expect(at(partial,2,'B').paperCheck).toBeUndefined();
 const pending=entryResult(entry,partial,preset,'double');
 // The paper side adds up to 24 against a written 25. That makes the
 // record itself invalid even before the two independent totals are compared.
 expect(pending.status).toBe('invalid');
 expect(pending.ends.map(end=>end.comparison.status)).toEqual(['agreed','invalid','agreed']);
 expect(pending.ends[1].comparison.reasons.join(' ')).toContain('Written total');
 await expect(middle).toContainText('1 difference');
 // Enter the editor before the next paint, as can happen when navigating
 // quickly on a phone. A deferred scroll must not move focus back out.
 const reviewEnd=button('Review end 2');
 const reason=page.getByRole('textbox',{name:'Correction reason',exact:true});
 await reason.evaluate(field=>window.addEventListener('click',()=>field.focus(),{once:true}));
 await press(reviewEnd);
 await page.evaluate(()=>new Promise<void>(done=>requestAnimationFrame(()=>done())));
 await expect(reason).toBeFocused();
 await box('Arrow 3').selectOption('9');
 const explanation='The last arrow on the card is a 9.';
 await reason.fill(explanation);
 await expect(reason).toHaveValue(explanation);
 await press(button('Apply correction'));
 const last=button('Confirm 1 matching end');
 await expect(last).toBeEnabled();
 expect(entryResult(entry,await scores(),preset,'double').status).toBe('awaiting');
 await press(last);
 await expect(card).toContainText('3 of 3 checked');
 await expect(last).toHaveCount(0);
 const complete=await scores();
 for(const end of [1,3])expect(at(complete,end,'B')).toEqual(at(partial,end,'B'));
 expect(paperCheckCurrent(at(complete,2,'B'),at(complete,2,'A'))).toBe(true);
 expect(entryResult(entry,complete,preset,'double')).toMatchObject({status:'valid',total:81,completeEnds:3});
 expect(routes).toEqual(['/api/paper-card-checks','/api/paper-checks']);
});
