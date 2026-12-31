import {test,expect} from '@playwright/test';
import {openSection,workspace} from './progress-fixture';
import {defaultPreset} from '../../src/domain/seed';
import {assignmentAt} from '../../src/domain/assignments';
import type {Entry,Event,Grant,Group,Person,Preset,Round,ScoreOperation} from '../../src/domain/types';
import {reloadOffline} from '../offline-reload';

// Six independent input totals from the season design. Make actual received
// records in the local Worker. Every navigation and filter is exercised by UI.
const history=[['10-20',122],['10-27',139],['11-03',145],['11-07',149],['11-10',161],['11-17',166]] as const;
test('season trend, evidence, drill-down, dates, correction and protected device selection',async({page,baseURL,context},info)=>{
 const {boot,uuid,send,create,snapshot,press,button,box,nav,enter,overview,chart,review,capture}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor practice',ends:10,arrowsPerEnd:3});
 const event=await create<Event>('events',{id:uuid(),name:'Autumn training',date:'2026-10-20',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const person=await create<Person>('people',{id:uuid(),name:'Maya R.',bowTypes:['Recurve'],fields:{},coachIds:[boot.user.id],guardianIds:[]});
 const group=await create<Group>('groups',{id:uuid(),eventId:event.id,name:'Group 6',laneId:null,entryIds:[]});
 const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:'85',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:group.id,laneId:null,status:'accepted',shootingOrder:false});
 const rounds:string[]=[];
 for(const [i,[date,total]] of history.entries()){
  const roundId=i===0?event.id:(await send<{round:Round}>('/rounds',{id:uuid(),eventId:event.id,name:'Practice '+(i+1),presetId:preset.id,presetVersion:preset.version,recordPolicy:'single',expectedVersion:0})).round.id;
  rounds.push(roundId);
  const who=boot.user;
  await send('/coaching/activity',{id:uuid(),eventId:event.id,roundId,environment:'practice',occurredOn:'2026-'+date,expectedPreviousId:null,reason:'Scheduled training session confirmed.',expectedRevision:(await snapshot()).revision});
  const grant=await create<Grant>('grants',{id:uuid(),userId:who.id,keeperId:who.id,keeperName:who.name,eventId:event.id,roundId,entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
  const data=await snapshot();
  const base=Math.floor(total/30),points=Array.from({length:30},(_,k)=>base+(k<total%30?1:0));
  // Make the entered order visibly different from low to high.
  points[0]++;points[1]--;
  expect(points.reduce((a,b)=>a+b,0)).toBe(total);
  const operations:ScoreOperation[]=Array.from({length:10},(_,n)=>{
   const end=n+1,visit=assignmentAt(data,{eventId:event.id,roundId,entryId:entry.id,end});
   if(visit.status!=='resolved')throw Error('Expected prepared visit.');
   return {id:uuid(),siteId:data.siteId,generation:data.generation,deviceId:'season',grantId:grant.id,eventId:event.id,roundId,entryId:entry.id,keeperId:who.id,slot:'A',end,baseRevision:0,predecessorId:null,laneVisitId:visit.visit.id,policyDeclarationId:grant.policyDeclarationId,
    marks:points.slice(n*3,n*3+3).map(p=>({id:uuid(),symbol:String(p)})),orderKnown:false,outOfOrder:false,kind:'marks',source:'digital',clientAt:new Date().toISOString()};
  });
  const receipts=await send<{receipts:{status:string}[]}>('/operations',{operations});
  expect(receipts.receipts.map(r=>r.status)).toEqual(Array(10).fill('received'));
 }
 const goal={archerId:person.id,expectedVersion:0,startsOn:'2026-09-01',due:'2027-06-30'},scoreId=uuid(),sessions=uuid();
 await send('/goals',{...goal,id:scoreId,commandId:uuid(),type:'score',target:200,text:'Indoor score',unit:'points',criteria:{presetId:preset.id,presetVersion:preset.version,bow:'Recurve',distance:18,unit:'m',face:'40 cm',environments:['practice','competition'],doubleOnly:false}});
 await send('/goals',{...goal,id:sessions,commandId:uuid(),type:'activity',target:8,text:'Practice sessions',unit:'sessions',activitySource:'declared'});
 await send('/coaching/evidence',{id:uuid(),goalId:sessions,goalVersion:1,quantity:6,unit:'sessions',occurredOn:'2026-11-17',status:'confirmed',text:'Six attended sessions',reason:'Checked practice log.',expectedRevision:(await snapshot()).revision});
 await send('/notes',{id:uuid(),commandId:uuid(),expectedVersion:0,eventId:event.id,entryId:entry.id,roundId:rounds[5],end:null,kind:'observation',text:'Keep the same anchor through the last end.'});
 await page.goto('/');await enter();await nav('Coaching');await box('Archer').selectOption(person.id);
 await expect(overview).toContainText('34 points below goal');await expect(overview).toContainText('6 of 8 complete');
 await expect(overview).toContainText('Keep the same anchor');await expect(chart).toContainText('166');
 await expect(overview.locator('.season-best')).toContainText('166 / 300');
 await expect(overview.locator('.season-latest')).toContainText('Practice · Single record');
 const checkScale=async()=>{
  const ticks=chart.locator('.season-tick span');
  await expect(ticks).toHaveText(['200','150','100']);
  expect(await ticks.evaluateAll(els=>els.every(e=>e.getBoundingClientRect().height<25&&e.getBoundingClientRect().left>=0))).toBe(true);
 };
 await checkScale();
 await page.evaluate(()=>window.scrollTo(0,0));
 await page.screenshot({path:info.outputPath('00-progress.png'),scale:'css',animations:'disabled'});
 await capture('01-season',overview);
 const plotValues=()=>chart.locator('.season-point strong').allTextContents();
 const points=new Set(await plotValues());
 if(await button('Earlier scores').isVisible()){
  while(await button('Earlier scores').isEnabled()){await press(button('Earlier scores'));await checkScale();for(const value of await plotValues())points.add(value);}
  while(await button('Later scores').isEnabled())await press(button('Later scores'));
 }
 expect([...points].map(Number).sort((a,b)=>a-b)).toEqual(history.map(r=>r[1]));
 await press(overview.getByRole('button',{name:'View scorecard'}));
 const card=page.getByRole('dialog',{name:'Maya R. · Scorecard'});
 await expect(card.locator('article')).toHaveCount(10);
 await expect(card.locator('article').filter({hasText:'Group 6 · 18 m · 40 cm'})).toHaveCount(10);
 await expect(card).not.toContainText(/unassigned|no lane|lane unknown|unknown lane/i);
 const first=card.getByRole('button',{name:'Review end 1',exact:true});
 await expect(first).toContainText('5 · 6 · 7');await press(card.getByRole('button',{name:'Entered order'}));await expect(first).toContainText('7 · 5 · 6');
 await expect(card).toContainText('166 / 300');await capture('02-scorecard',card);
 await press(card.getByRole('button',{name:'Review end 4',exact:true}));
 await expect(review.getByRole('region',{name:'Average by shot'})).toContainText('Waiting for arrows with recorded shooting order');
 await expect(review.getByRole('region',{name:'Round overview'})).toContainText('166 / 300');
 await expect(box('Individual round')).toHaveValue(rounds[5]);await expect(review).toContainText('Selected end 4');
 await openSection(page,'Round setup');
 const assignments=page.getByRole('table',{name:'Recorded shooting history'});
 await expect(assignments.getByRole('cell',{name:'Group 6',exact:true})).toHaveCount(10);
 await expect(assignments).not.toContainText(/unassigned|no lane|lane unknown|unknown lane/i);
 await press(button('Back to progress'));
 await box('Scoring mode').selectOption('double');
 await expect(overview).toContainText('No qualifying scores');await expect(overview).toContainText('No qualifying evidence');
 await expect(overview).toContainText('6 of 8 complete');await expect(chart).toHaveCount(0);
 await box('Scoring mode').selectOption('all');
 await box('Season').selectOption('custom');
 await page.getByLabel('Season starts',{exact:true}).fill('2026-11-07');
 await page.getByLabel('Season ends',{exact:true}).fill('2027-02-28');
 await expect(chart).toContainText('of 3');await capture('03-custom-season',overview);
 await press(chart.getByRole('button',{name:/Review 2026-11-10/}));
 await expect(box('Individual round')).toHaveValue(rounds[4]);await expect(review).toContainText('Selected end 1');
 await press(button('Back to progress'));
 await press(overview.locator('.season-goal').filter({hasText:'Indoor score'}).getByRole('button',{name:'Review goal'}));
 await expect(box('Goal to create or revise')).toHaveValue(scoreId);await openSection(page,'Season');
 const current=(await snapshot()).scores.find(r=>r.entryId===entry.id&&r.roundId===rounds[5]&&r.end===1)!;
 await send('/corrections',{operationId:uuid(),scoreId:current.id,expectedRevision:current.revision,marks:current.marks.map(m=>({...m,symbol:'4'})),orderKnown:false,outOfOrder:false,reason:'Confirmed from the original end sheet.'});
 await expect(overview.locator('.season-best')).toContainText('161 / 300');
 await expect(overview.locator('.season-latest')).toContainText('160 / 300');
 await expect(overview).toContainText('39 points below goal');
 await capture('04-corrected',overview);
 await openSection(page,'Goals');await expect(page.getByRole('region',{name:'Goal progress'})).toContainText('161 / 200 points');
 await openSection(page,'Season');
 await expect(overview).toContainText('Keep the same anchor');
 await press(page.locator('.connection'));await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
 await press(button('Close device status'));
 await context.setOffline(true);await reloadOffline(page);await enter(true);await nav('Coaching');await box('Archer').selectOption(person.id);
 await expect(page.getByLabel('Season starts',{exact:true})).toHaveValue('2026-11-07');await expect(chart).toContainText('of 3');
 await expect(overview.locator('.season-best')).toContainText('161 / 300');
 await nav('Score');await press(button('View full scorecard'));
 await press(button('Open round review'));await expect(box('Archer')).toHaveValue(person.id);
 await expect(review).toBeVisible();
});

test('authorized round overview separates confirmed totals, partial ends and recorded shooting order',async({page,baseURL},info)=>{
 const {boot,uuid,create,send,snapshot,enter,nav,box,review,press,capture}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor 30',recoveryTarget:9});
 const event=await create<Event>('events',{id:uuid(),name:'Wednesday practice',date:'2026-11-18',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const person=await create<Person>('people',{id:uuid(),name:'Lee P.',bowTypes:['Recurve'],fields:{},coachIds:[boot.user.id],guardianIds:[]});
 const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:'97',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:true});
 await send('/coaching/activity',{id:uuid(),eventId:event.id,roundId:event.id,environment:'practice',occurredOn:event.date,expectedPreviousId:null,reason:'Wednesday practice',expectedRevision:(await snapshot()).revision});
 const grant=await create<Grant>('grants',{id:uuid(),userId:boot.user.id,keeperId:boot.user.id,keeperName:boot.user.name,eventId:event.id,roundId:event.id,entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
 // End totals 27,25,27,18,27,25,21,25,22,24. Position samples omit end 4.
 const series=[['X','9','8'],['9','8','8'],['10','8','9'],['9','M','9'],['10','8','9'],['9','8','8'],['8','7','6'],['9','8','8'],['8','8','6'],['9','9','6']];
 async function record(range:number[],partial=false){
  const state=await snapshot();
  const operations:ScoreOperation[]=range.map(end=>{
   const visit=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end});
   if(visit.status!=='resolved')throw Error('Expected prepared visit.');
   const previous=state.scores.find(s=>s.entryId===entry.id&&s.end===end);
   return {id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'overview',grantId:grant.id,eventId:event.id,roundId:event.id,entryId:entry.id,keeperId:boot.user.id,slot:'A',end,baseRevision:previous?.revision??0,predecessorId:previous?.lastOperationId??null,laneVisitId:visit.visit.id,policyDeclarationId:grant.policyDeclarationId,
    marks:series[end-1].slice(0,partial&&end===8?2:3).map((symbol,i)=>({id:previous?.marks[i]?.id??uuid(),symbol})),orderKnown:true,outOfOrder:end===4,kind:'marks',source:'digital',clientAt:new Date().toISOString()};
  });
  const receipts=await send<{receipts:{status:string}[]}>('/operations',{operations});
  expect(receipts.receipts.map(r=>r.status)).toEqual(range.map(()=>'received'));
 }
 await record([1,2,3,4,5,6,7,8],true);
 await send('/notes',{id:uuid(),commandId:uuid(),expectedVersion:0,eventId:event.id,entryId:entry.id,roundId:event.id,end:4,kind:'observation',text:'Paused to reset anchor.'});
 await page.goto('/');await enter();await nav('Coaching');await box('Archer').selectOption(person.id);await openSection(page,'Round');
 const overview=review.getByRole('region',{name:'Round overview'}),chart=overview.getByRole('group',{name:'End totals'});
 const positions=overview.getByRole('region',{name:'Average by shot'});
 await expect(overview).toContainText('187 / 300');await expect(overview).toContainText('7/10 confirmed ends');
 await expect(overview).toContainText('Partial total');await expect(overview).toContainText('23/30');
 await expect(positions.locator('dd')).toHaveText(['9.29','8.00','8.00']);
 const earlier=chart.getByRole('button',{name:'Earlier ends'}),later=chart.getByRole('button',{name:'Later ends'});
 if(await later.isVisible())while(await later.isEnabled())await press(later);
 await expect(chart.getByRole('button',{name:'Inspect end 8 · Incomplete'})).toBeVisible();
 await expect(chart.getByRole('button',{name:'Inspect end 9 · Pending'})).toBeVisible();
 await expect(chart.locator('svg[viewBox="0 0 100 100"] line')).toHaveCount(Math.max(0,await chart.locator('button[aria-pressed]').count()-4));
 await expect(review.getByRole('button',{name:'View round scorecard'})).toHaveCount(0);
 await capture('06-partial',review.locator('.review-header'));
 await record([8,9,10]);
 await expect(overview).toContainText('241 / 300');await expect(overview).toContainText('8.03');
 await expect(overview).toContainText('Shooting order · 9 of 10 ends');
 await expect(overview).toContainText('27 of 30 arrows');await expect(overview).toContainText('Out of order for this end');
 await expect(overview).toContainText('124 · 5/5 ends');await expect(overview).toContainText('117 · 5/5 ends');
 await expect(positions.locator('dd')).toHaveText(['9.11','8.11','7.56']);
 await expect(positions).toContainText('-1.56');await expect(positions).toContainText('9 paired ends');
 if(await earlier.isVisible())while(await earlier.isEnabled())await press(earlier);
 await capture('07-overview',review.locator('.review-header'));
 await press(review.getByRole('button',{name:'View round scorecard'}));
 const card=review.getByRole('dialog',{name:'Lee P. · Scorecard'});
 await expect(card).toContainText('241 / 300');await expect(card).toContainText('Wednesday practice');
 await press(card.getByRole('button',{name:'Close scorecard'}));
 const totals=new Map<number,number>();
 do{
  for(const label of await chart.locator('button[aria-pressed]').evaluateAll(els=>els.map(e=>e.getAttribute('aria-label')!))){
   const match=/Inspect end (\d+) · (\d+) points/.exec(label)!;
   totals.set(Number(match[1]),Number(match[2]));
  }
  if(!await later.isVisible()||!await later.isEnabled())break;
  await press(later);
 }while(true);
 expect([...totals.values()]).toEqual([27,25,27,18,27,25,21,25,22,24]);
 await press(chart.getByRole('button',{name:'Inspect end 10 · 24 points'}));
 await expect(page.locator('#end-detail select').first()).toHaveValue('10');
 const end=review.getByRole('button',{name:'End 10',exact:true});
 await expect(end).toBeFocused();await expect(end).toBeInViewport();
 await expect(review.getByRole('table',{name:'Received end worksheet'}).locator('tr[aria-current=true]')).toContainText('Shot 3');
 const worksheet=review.getByRole('table',{name:'Received end worksheet'});
 const fourth=worksheet.getByRole('row').filter({has:page.getByRole('button',{name:'End 4',exact:true})});
 await expect(fourth).toContainText('Out of order for this end');await expect(fourth).not.toContainText('Shot 1');
 await expect(fourth.locator('.review-marks .flagged-arrow')).toHaveText('M');
 await expect(fourth.locator('[data-label="Low flag"]')).toHaveText('Yes · 1');
 await expect(fourth.locator('[data-label="End total"]')).toHaveText('18');
 await expect(fourth.locator('[data-label="Running total"]')).toHaveText('97');
 await expect(fourth).toContainText('Paused to reset anchor.');await expect(fourth).toContainText('observation · Jordan C.');
 const heading=review.locator('#round-worksheet > header');
 await expect(heading).toContainText('Lee P. · Wednesday practice · Round 1');
 const receipt=await review.getByRole('status',{name:'Round review freshness'}).innerText();
 expect(receipt).toMatch(/^Last received /);await expect(heading).toContainText(receipt);
 const sections=review.getByRole('navigation',{name:'Round review sections'});
 await expect(sections.getByRole('link',{name:'All ends',exact:true})).toHaveAttribute('href','#round-worksheet');
 await expect(sections.getByRole('link',{name:'Selected end and notes',exact:true})).toHaveAttribute('href','#end-detail');
 await capture('08-worksheet',review.locator('#round-worksheet'));
 await expect(fourth.locator('.review-marks strong')).toHaveText(['M','9','9']);
 await box('When shooting order is unknown').selectOption('entered');
 await expect(fourth.locator('.review-marks strong')).toHaveText(['9','M','9']);
 await expect(overview).toContainText('241 / 300');await expect(positions).toContainText('9 paired ends');
 const sourceToggle=fourth.getByRole('button',{name:'Source and shooting context for end 4',exact:true});
 const sources=worksheet.getByRole('region',{name:'Sources for end 4',exact:true});
 await press(sourceToggle);
 await expect(sourceToggle).toHaveAttribute('aria-expanded','true');
 await expect(sources.locator('article')).toContainText('Recurve · 18 m · 40 cm');
 await expect(sources).toContainText('Entered order 9 · M · 9');
 await capture('09-source',fourth.locator('..'));
 await press(sourceToggle);
 await expect(sources).toHaveCount(0);
 await press(fourth.getByRole('button',{name:'Review end 4 notes'}));await expect(box('End')).toHaveValue('4');
 await expect(page.locator('#end-detail')).toBeInViewport();
 await openSection(page,'Round');await press(overview.getByRole('link',{name:'View analysis'}));
 const diagnostics=review.getByRole('region',{name:'Individual round diagnostics'});
 await expect(diagnostics).toBeInViewport();
 const pairs=diagnostics.getByRole('region',{name:'Recovery details'});
 await expect(pairs).toContainText('End 9 · shot 3 (6) → End 10 · shot 1 (9)');
 // Three corrected sequences preserve every end total and shot-position mean.
 // Only the genuine next shots determine recovery, even after a live change.
 const state=await snapshot();
 for(const [end,symbols] of [[3,['10','9','8']],[5,['10','9','8']],[9,['8','6','8']]] as const){
  const score=state.scores.find(s=>s.entryId===entry.id&&s.end===end)!;
  await send('/corrections',{operationId:uuid(),scoreId:score.id,expectedRevision:score.revision,marks:score.marks.map((m,i)=>({...m,symbol:symbols[i]})),orderKnown:true,outOfOrder:false,reason:'Checked shooting order and arrows against keeper notes.'});
 }
 await expect(diagnostics.getByRole('region',{name:'Recovery',exact:true})).toContainText('1 success / 2 eligible opportunities');
 await expect(diagnostics).toContainText('50.00%');
 await expect(positions.locator('dd')).toHaveText(['9.11','8.11','7.56']);
 await expect(diagnostics).toContainText('241 / 300');
 await expect(pairs.getByRole('button',{name:/Success|Below target/})).toHaveCount(2);
 await expect(pairs).toContainText('End 7 · shot 3 (6) → End 8 · shot 1 (9)');
 await expect(pairs).toContainText('End 9 · shot 2 (6) → End 9 · shot 3 (8)');
 await capture('10-diagnostics',diagnostics);
 await press(pairs.getByRole('button',{name:/Below target/}));await expect(page.locator('#end-detail select').first()).toHaveValue('9');
 await expect(worksheet.getByRole('button',{name:'End 9',exact:true})).toBeInViewport();
 await press(diagnostics.getByRole('button',{name:'Edit definitions'}));
 await expect(page.getByRole('form',{name:'Individual diagnostic definitions'})).toBeVisible();
});
