import {expect,request,test,type APIRequestContext} from '@playwright/test';
import {PDFDocument,rgb} from 'pdf-lib';
import {openSection,workspace} from './progress-fixture';
import {submitOnlineAuthentication} from '../auth-browser';
import {defaultPreset} from '../../src/domain/seed';
import {paperCheckCurrent} from '../../src/domain/paper-check';
import {assignmentAt} from '../../src/domain/assignments';
import {validatePaperTotalHistory} from '../../src/server/paper-total-portability';
import type {Bundle} from '../../src/server/portability';
import type {Bootstrap,Entry,Event,Grant,Person,Preset,Round,ScoreOperation,User} from '../../src/domain/types';

test.use({trace:'off',screenshot:'off',video:'off'});
test('review a private scan alongside two records, correct an arrow and retain independent card order',async({page,baseURL,browser},info)=>{
 page.setDefaultTimeout(16000);
 const {boot,uuid,send,create,snapshot,press,button,box,nav,enter,capture}=await workspace(page,baseURL,info);
 const headers={Origin:baseURL!};
 const digital=await request.newContext({baseURL,extraHTTPHeaders:headers});
 const paper=await request.newContext({baseURL,extraHTTPHeaders:headers});
 try{
  const readerPassword=uuid()+'65G!';
  async function scorer(client:APIRequestContext,name:string,coach=false){
   const email=uuid()+'@scoring.test';
   const invitation=await send<{token:string}>('/admin/invites',{name,email,roles:coach?['scorer','coach']:['scorer']});
   const res=await client.post('/api/invites/accept',{data:{email,name,password:readerPassword,token:invitation.token}});
   expect(res.status()).toBe(200);return (await res.json() as {user:User}).user;
  }
  const a=await scorer(digital,'Jamie K.',true),b=await scorer(paper,'Taylor W.');
  const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor practice',recordPolicy:'double'});
  const event=await create<Event>('events',{id:uuid(),name:'Winter practice',date:'2026-10-20',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'double',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
  const archer=await create<Person>('people',{id:uuid(),name:'Maya R.',bowTypes:['Recurve'],fields:{},coachIds:[a.id],guardianIds:[]});
  const keeper=await create<Person>('people',{id:uuid(),name:'Alex P.',bowTypes:[],fields:{},coachIds:[],guardianIds:[]});
  const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:archer.id,name:archer.name,archerNumber:'85',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:false});
  const context={eventId:event.id,roundId:event.id},scope={...context,entryId:entry.id,end:8};
  const assignment={...context,entryIds:[entry.id],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false};
  const grantA=await create<Grant>('grants',{...assignment,id:uuid(),userId:a.id,keeperId:a.id,keeperName:a.name,slot:'A',mode:'digital',actions:['score','correct']});
  const grantB=await create<Grant>('grants',{...assignment,id:uuid(),userId:b.id,keeperId:keeper.id,keeperName:keeper.name,slot:'B',mode:'paper',actions:['score','correct']});
  const pdf=await PDFDocument.create(),sheet=pdf.addPage([260,148]);
  sheet.drawText('Maya R.     18 m     Recurve',{x:14,y:124,size:14});
  sheet.drawText('End           Arrows                Total',{x:14,y:94,size:12});
  sheet.drawRectangle({x:12,y:39,width:236,height:42,borderWidth:1,borderColor:rgb(.2,.24,.35),color:rgb(.98,.98,1)});
  sheet.drawText(' 8        8   10   9        27',{x:15,y:54,size:19});
  sheet.drawText('Alex P.',{x:16,y:16,size:12});
  const upload=await page.request.post('/api/evidence',{headers,multipart:{file:{name:'indoor.pdf',mimeType:'application/pdf',buffer:Buffer.from(await pdf.save())},...context,entryId:entry.id,slot:'B',kind:'scorecard'}});
  expect(upload.status()).toBe(200);
  const {evidence}=await upload.json() as {evidence:{id:string;_version:number}};
  const binding={entryId:entry.id,slot:'B',pages:[{page:1,status:'bound',entryId:entry.id}],hold:false,keep:true};
  const {evidence:source}=await send<{evidence:{_version:number}}>('/evidence/'+evidence.id,{...binding,_version:evidence._version});
  const visit=assignmentAt(await snapshot(),scope);
  if(visit.status!=='resolved')throw Error('Missing visit.');
  const laneVisitId=visit.visit.id;
  async function score(client:APIRequestContext,grant:Grant,symbols:string[]){
   const op:ScoreOperation={...scope,id:uuid(),siteId:boot.siteId,generation:boot.generation,deviceId:uuid(),grantId:grant.id,
    policyDeclarationId:grant.policyDeclarationId,keeperId:grant.keeperId,slot:grant.slot,baseRevision:0,predecessorId:null,
    laneVisitId,marks:symbols.map(symbol=>({id:uuid(),symbol})),orderKnown:false,outOfOrder:false,
    kind:'marks',source:grant.mode!,clientAt:new Date().toISOString(),
    ...(grant.mode==='paper'?{writtenTotal:27,evidenceId:evidence.id,evidencePage:1}:{})};
   const response=await client.post('/api/operations',{data:{operations:[op]}});
   expect(response.status()).toBe(200);
   expect((await response.json()).receipts[0].status).toBe('received');
  }
  await score(digital,grantA,['10','9','8']);await score(paper,grantB,['9','8','9']);
  const records=async()=>(await snapshot()).scores.filter(s=>s.entryId===entry.id);
  const current=await records(),recordA=current.find(s=>s.slot==='A')!,recordB=current.find(s=>s.slot==='B')!;
  const history=(id:string)=>'/api/paper-review?scoreId='+encodeURIComponent(id);
  expect((await digital.get(history(recordB.id))).status()).toBe(404);
  expect((await paper.get(history(recordA.id))).status()).toBe(404);
  expect((await digital.get('/api/evidence/'+evidence.id+'/file')).status()).toBe(404);
  // Use touch taps even for sign-in on mobile WebKit. The Worker stays online.
  await page.goto('/');await enter(!!info.project.use.hasTouch);await nav('Paper & photos');
  await box('Event').selectOption(event.id);
  const section=page.getByRole('region',{name:'Review scores',exact:true});
  await press(button('Review differences (1)'));
  await expect(box('Received record to correct')).toHaveValue(recordB.id);
  const original=section.getByRole('img',{name:'Original scorecard, page 1'});
  await expect(original).toBeVisible();
  await expect(section.getByText('1 difference',{exact:true})).toBeVisible();
  const checkPanel=section.getByRole('region',{name:'Paper check',exact:true}),confirm=button('Confirm paper check');
  await expect(confirm).toHaveCount(0);
  const first=section.getByRole('region',{name:'Record A'}),second=section.getByRole('region',{name:'Record B'});
  await expect(first.locator('.paper-difference')).toHaveText('10 differs');
  await expect(second.locator('.paper-difference')).toHaveText('9 differs');
  await expect(first.locator('.paper-total')).toContainText('27');await expect(second.locator('.paper-total')).toContainText('26');
  await expect(section).toContainText('Transcribed by Taylor W.');
  await expect(section).toContainText('Record B · Alex P.');
  await expect(box('Arrow display').getByText('Card order')).toHaveCount(0);
  await capture('35-paper-review',section);
  await press(button('Zoom in'));await expect(section.getByText('200%')).toBeVisible();await press(button('Zoom out'));
  await box('Arrow display').selectOption('entered');
  await expect(second.locator('.paper-arrows > span')).toHaveText(['9','8','9 differs']);
  const correction=section.locator('.paper-correction');
  await expect(correction).toHaveCount(0);
  await box('Arrow 3').selectOption('?');await expect(section.locator('form .paper-total')).toContainText('Incomplete');
  await box('Arrow 3').selectOption('10');
  const apply=button('Apply correction');
  await expect(apply).toBeDisabled();
  const reason='The last arrow was entered as 9. The card shows a 10.';
  await section.getByLabel('Correction reason',{exact:true}).fill(reason);
  const recordOrder=section.getByLabel('Record card order');
  await press(recordOrder);await expect(recordOrder).toBeChecked();
  await box('Card position 1').selectOption('8');await box('Card position 2').selectOption('10');await box('Card position 3').selectOption('M');
  await expect(apply).toBeDisabled();
  await box('Card position 3').selectOption('9');await expect(apply).toBeEnabled();
  await expect(section.locator('form .paper-total')).toContainText('26 → 27');
  const change='Record B · arrow 3: 9 → 10 · total 26 → 27';
  await expect(correction.locator('strong')).toHaveText(change);
  await expect(correction).toContainText('Correcting as '+boot.user.name);
  await box('Arrow display').selectOption('low');
  await expect(correction.locator('strong')).toHaveText(change);
  await box('Arrow display').selectOption('entered');
  expect(await correction.evaluate(el=>el.nextElementSibling?.contains(el.closest('form')!.querySelector('.btn.primary')))).toBe(true);
  expect(await correction.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await capture('35b-paper-correction',section);
  const sent=page.waitForRequest(req=>req.url().endsWith('/api/corrections')&&req.method()==='POST');
  await press(apply);const command=(await sent).postDataJSON();
  await expect(section.getByText('Scores match',{exact:true})).toBeVisible();
  const log=section.getByRole('region',{name:'Score history'});
  await expect(log).toContainText(reason);await expect(log).toContainText('Transcribed by Taylor W.');
  await box('Arrow display').selectOption('card');
  await expect(second.locator('.paper-arrows > span')).toHaveText(['8','10','9']);
  await expect(checkPanel).toContainText('Paper check pending');
  await expect(confirm).toBeEnabled();
  await capture('36-paper-reviewed',section);
  const corrected=(await records()).find(row=>row.id===recordB.id)!;
  expect(corrected.marks.map(m=>m.symbol)).toEqual(['9','8','10']);expect(corrected.orderKnown).toBe(false);
  expect(corrected.keeperId).toBe(keeper.id);expect(corrected.actorId).toBe(boot.user.id);
  expect(corrected.paperCardOrder?.marks.map(m=>m.symbol)).toEqual(['8','10','9']);
  expect(corrected.paperCardOrder?.evidenceVersion).toBe(source._version);
  expect((await digital.get(history(recordB.id))).status()).toBe(404);
  const own=await paper.get(history(recordB.id));expect(own.status()).toBe(200);
  expect(own.headers()['cache-control']).toContain('no-store');
  expect((await own.json()).rows.map((r:{slot:string})=>r.slot)).toEqual(['B','B']);
  const archive=await send<Bundle>('/export');
  const rounds=new Map<string,Round>(archive.collections.rounds.map(r=>[r.id,r]));
  const verify=(body:Bundle)=>validatePaperTotalHistory(body.journal,body.audit,body.operations,body.collections.presets,rounds);
  verify(archive);
  expect(()=>verify({...archive,operations:archive.operations.filter(row=>row.id!==command.operationId)})).toThrow();
  const retry=await send<{score:typeof corrected}>('/corrections',command);
  expect(retry.score.revision).toBe(corrected.revision);
  // A failed request must never look like a completed check. The same
  // command is retried against the real local Worker after the failure.
  const attempts:Record<string,unknown>[]=[];
  page.on('request',request=>{
   if(new URL(request.url()).pathname==='/api/paper-checks'&&request.method()==='POST')attempts.push(request.postDataJSON());
  });
  await page.context().setOffline(true);
  try{
   await press(confirm);
   await expect(checkPanel.getByRole('alert')).toContainText('Couldn’t confirm',{timeout:24000});
   await expect(checkPanel).toContainText('Paper check pending');
  }finally{await page.context().setOffline(false);}
  expect((await records()).find(row=>row.id===recordB.id)?.paperCheck).toBeUndefined();
  await press(button('Retry paper check'));
  await expect(checkPanel).toContainText('Paper checked by '+boot.user.name);
  await expect(log).toContainText('Paper checked by '+boot.user.name);
  await expect(confirm).toHaveCount(0);await expect(section).not.toContainText('Discard draft and load current score');
  expect(attempts).toHaveLength(2);expect(attempts[0]).toEqual(attempts[1]);
  expect((await digital.post('/api/paper-checks',{data:{...attempts[0],id:uuid()}})).status()).toBe(403);
  const checked=(await records()).find(row=>row.id===recordB.id)!;
  expect(checked.revision).toBe(corrected.revision+1);expect(paperCheckCurrent(checked,recordA)).toBe(true);
  expect(checked.paperCheck).toMatchObject({id:attempts[0].id,checkerName:boot.user.name,paperRevision:checked.revision,otherRevision:recordA.revision});
  expect(checked.paperCardOrder).toEqual(corrected.paperCardOrder);expect(checked.marks).toEqual(corrected.marks);
  expect(checked.actorId).toBe(corrected.actorId);expect(checked.keeperId).toBe(keeper.id);
  await expect(checkPanel.locator('time')).toHaveAttribute('datetime',checked.paperCheck!.at);
  await expect(second.locator('.paper-arrows > span')).toHaveText(['8','10','9']);
  await capture('36b-paper-checked',section);
  // An edit to the digital partner reopens review, even when the next
  // correction brings the same arrow values back.
  await press(button('Review A'));
  await expect(checkPanel).toContainText('Paper checked by '+boot.user.name);
  await box('Arrow 1').selectOption('9');await box('Arrow 2').selectOption('10');
  await expect(correction.locator('strong')).toHaveText('Record A · arrow 1: 10 → 9 · arrow 2: 9 → 10 · total stays 27');
  await box('Arrow 2').selectOption('9');
  await section.getByLabel('Correction reason',{exact:true}).fill('Digital keeper requested another reading.');
  await press(apply);
  await expect(section.getByText('1 difference',{exact:true})).toBeVisible();
  await expect(confirm).toHaveCount(0);
  const revisedA=(await records()).find(row=>row.id===recordA.id)!;
  expect(paperCheckCurrent(checked,revisedA)).toBe(false);
  await box('Arrow 1').selectOption('10');
  await section.getByLabel('Correction reason',{exact:true}).fill('The original shows a 10.');
  await press(apply);
  await expect(section.getByText('Scores match',{exact:true})).toBeVisible();
  await expect(checkPanel).toContainText('Paper check pending');
  await expect(checkPanel).toContainText('records changed');
  await expect(confirm).toBeEnabled();
  await expect(log).toContainText('Paper checked by '+boot.user.name);
  const staleCheck=await page.request.post('/api/paper-checks',{headers,data:attempts[0]});
  expect(staleCheck.status()).toBe(409);
  await capture('36c-paper-reopened',section);
  await box('Received record to correct').selectOption('');
  await press(button('Paper checks (1)'));
  await expect(box('Received record to correct')).toHaveValue(recordB.id);
  await expect(confirm).toBeEnabled();
  if(info.project.name==='desktop-chromium'){
   // A paper reviewer can compare the visible digital record without
   // gaining access to its revisions, correction controls or drafts.
   const reader=await browser.newPage({baseURL});
   try{
    const requested:string[]=[];
    reader.on('request',request=>{
     const url=new URL(request.url());
     if(url.pathname==='/api/paper-review')requested.push(url.searchParams.get('scoreId')??'');
    });
    await reader.goto('/');
    await reader.getByLabel('Email',{exact:true}).fill(b.email);await reader.getByLabel('Password',{exact:true}).fill(readerPassword);
    await submitOnlineAuthentication(reader);await expect(reader.locator('.topbar')).toBeVisible();
    await reader.getByRole('button',{name:'Paper & photos',exact:true}).click();
    await reader.getByRole('combobox',{name:'Event',exact:true}).selectOption(event.id);
    const review=reader.getByRole('region',{name:'Review scores',exact:true});
    await review.getByRole('button',{name:'Paper checks (1)',exact:true}).click();
    await expect(review.getByRole('region',{name:'Record A'})).toContainText('Jamie K.');
    await expect(review.getByRole('button',{name:'Review A',exact:true})).toHaveCount(0);
    await expect(review.getByRole('region',{name:'Score history'})).not.toContainText('Jamie K.');
    await review.getByRole('button',{name:'Confirm paper check',exact:true}).click();
    await expect(review.getByRole('region',{name:'Paper check',exact:true})).toContainText('Paper checked by '+b.name);
    expect(requested).toContain(recordB.id);expect(requested).not.toContain(recordA.id);
    expect((await records()).find(row=>row.id===recordB.id)?.paperCheck?.actorId).toBe(b.id);
   }finally{await reader.close();}
  }
  // The marks, original page and input sequence have three separate views.
  // Viewing either copy changes neither score nor recorded shooting order.
  await nav('Coaching');
  await box('Archer').selectOption(archer.id);
  await openSection(page,'Notes');await box('End').selectOption('8');await openSection(page,'Round');
  const worksheet=page.getByRole('table',{name:'Received end worksheet'});
  const row=worksheet.getByRole('row').filter({has:button('End 8')});
  const arrows=row.locator('.review-marks strong'),worksheetOrder=box('When shooting order is unknown');
  await box('Worksheet record source').selectOption('B');
  await expect(row).toContainText('Alex P.');
  await expect(arrows).toHaveText(['8','9','10']);
  await worksheetOrder.selectOption('entered');
  await expect(arrows).toHaveText(['9','8','10']);
  await worksheetOrder.selectOption('card');
  await expect(arrows).toHaveText(['8','10','9']);
  await expect(row).toContainText('Shooting order not recorded');
  await expect(row.locator('.review-shots')).toHaveCount(0);
  await expect(row.locator('[data-label="End total"]')).toContainText('27');
  const sourceToggle=row.getByRole('button',{name:'Source and shooting context for end 8',exact:true});
  const sources=worksheet.getByRole('region',{name:'Sources for end 8',exact:true});
  await press(sourceToggle);
  await expect(sourceToggle).toHaveAttribute('aria-expanded','true');
  await expect(sources.getByRole('article')).toHaveCount(2);
  await expect(sources.getByRole('article').filter({hasText:'Jamie K.'})).toContainText('Entered order 10 · 9 · 8');
  await expect(sources.getByRole('article').filter({hasText:'Alex P.'})).toContainText('Entered order 9 · 8 · 10');
  await expect(sources).toContainText('Card order 8 · 10 · 9');
  await expect(sources.getByRole('link',{name:'Open source card · page 1'})).toHaveAttribute('href','/api/evidence/'+encodeURIComponent(evidence.id)+'/file');
  await capture('36d-coaching-source',row.locator('..'));
  await press(sourceToggle);
  await expect(sources).toHaveCount(0);
  await openSection(page,'Notes');
  const detail=page.locator('#end-detail'),order=detail.getByRole('group',{name:'End detail order'});
  const digitalRecord=detail.getByRole('article',{name:'Record A · Jamie K.'});
  const paperRecord=detail.getByRole('article',{name:'Record B · Alex P.'});
  const cardOrder=order.getByRole('button',{name:'Card order'});
  await press(order.getByRole('button',{name:'Entered order'}));
  await expect(digitalRecord).toContainText('10 · 9 · 8');
  await expect(paperRecord).toContainText('9 · 8 · 10');
  await press(cardOrder);
  await expect(cardOrder).toHaveAttribute('aria-pressed','true');
  await expect(paperRecord).toContainText('8 · 10 · 9');
  await expect(paperRecord).toContainText('Card order recorded');
  await expect(digitalRecord).toContainText('Card order unavailable');
  await expect(digitalRecord).toContainText('8 · 9 · 10');
  await expect(detail).toContainText(info.project.name==='desktop-chromium'?'27 points · Scores match':'Paper check pending');
  await capture('36e-coaching-orders',detail);
  // A coach scoring the digital copy may compare the two received scores.
  // Neither the verified page sequence nor the original file is theirs.
  const limited=(await (await digital.get('/api/bootstrap')).json()) as Bootstrap;
  expect(limited.scores.find(s=>s.id===recordB.id)?.marks).toEqual(checked.marks);
  expect(limited.scores.find(s=>s.id===recordB.id)?.paperCardOrder).toBeUndefined();
  expect(limited.evidence.some(item=>item.id===evidence.id)).toBe(false);
  expect((await digital.get('/api/evidence/'+evidence.id+'/file')).status()).toBe(404);
  if(info.project.name==='desktop-chromium'){
   const coach=await browser.newPage({baseURL});
   try{
    await coach.goto('/');
    await coach.getByLabel('Email',{exact:true}).fill(a.email);
    await coach.getByLabel('Password',{exact:true}).fill(readerPassword);
    await submitOnlineAuthentication(coach);
    await coach.getByRole('button',{name:'Coaching',exact:true}).click();
    await coach.getByRole('combobox',{name:'Archer',exact:true}).selectOption(archer.id);
    await coach.getByRole('combobox',{name:'End',exact:true}).selectOption('8');
    const ownDetail=coach.locator('#end-detail');
    await expect(ownDetail).toContainText('Alex P.');
    await expect(ownDetail.getByRole('button',{name:'Entered order'})).toBeEnabled();
    await expect(ownDetail.getByRole('button',{name:'Card order'})).toHaveCount(0);
    await expect(ownDetail.locator('a[href*="/api/evidence/"]')).toHaveCount(0);
    await coach.getByRole('combobox',{name:'Worksheet record source'}).selectOption('B');
    const ownSheet=coach.locator('#round-worksheet');
    await expect(ownSheet).toContainText('Alex P.');
    await ownSheet.getByRole('button',{name:'Source and shooting context for end 8',exact:true}).click();
    const visibleSources=ownSheet.getByRole('region',{name:'Sources for end 8',exact:true});
    await expect(visibleSources.getByRole('article')).toHaveCount(2);
    await expect(visibleSources).toContainText('Entered order 9 · 8 · 10');
    await expect(visibleSources).not.toContainText('8 · 10 · 9');
    await expect(ownSheet).not.toContainText('Card order');
    await expect(ownSheet.locator('a[href*="/api/evidence/"]')).toHaveCount(0);
   }finally{await coach.close();}
  }
  await send('/evidence/'+evidence.id,{...binding,keep:false,_version:source._version});
  const newest=(await records()).find(row=>row.id===recordB.id)!;
  expect(newest.paperCardOrder).toBeUndefined();
  await expect(cardOrder).toHaveCount(0,{timeout:22000});
  await expect(order.getByRole('button',{name:'Low to high'})).toHaveAttribute('aria-pressed','true');
  await openSection(page,'Round');await expect(worksheetOrder).toHaveValue('low');
  await expect(arrows).toHaveText(['8','9','10']);
  await openSection(page,'Notes');await expect(box('End')).toHaveValue('8');
  const stale=await page.request.post('/api/corrections',{headers,data:{...command,operationId:uuid(),expectedRevision:newest.revision}});
  expect(stale.status()).toBe(409);
  const rechecked=await send<{score:typeof corrected}>('/corrections',{...command,operationId:uuid(),expectedRevision:newest.revision,
   cardOrder:{...command.cardOrder,evidenceVersion:source._version+1},reason:'Rechecked the updated page.'});
  expect(rechecked.score.paperCardOrder).toBeDefined();
  const changed=await send<{score:typeof corrected}>('/corrections',{...command,operationId:uuid(),cardOrder:undefined,expectedRevision:rechecked.score.revision,
   marks:corrected.marks.map((mark,i)=>i?mark:{...mark,symbol:'?'}),reason:'One value needs a second reader.'});
  expect(changed.score.paperCardOrder).toBeUndefined();
  const confirmed=await send<{score:typeof corrected}>('/corrections',{...command,operationId:uuid(),cardOrder:undefined,expectedRevision:changed.score.revision,
   reason:'The second reader confirmed the value.'});
  expect(confirmed.score.paperCardOrder).toBeUndefined();
 }finally{await digital.dispose();await paper.dispose();}
});
