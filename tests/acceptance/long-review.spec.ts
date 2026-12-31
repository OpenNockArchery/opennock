import {expect,test} from '@playwright/test';
import {assignmentAt} from '../../src/domain/assignments';
import {defaultPreset} from '../../src/domain/seed';
import type {Entry,Event,Grant,Person,Preset,ScoreOperation} from '../../src/domain/types';
import {openSection,workspace} from './progress-fixture';

test('six arrows across a long round, from the chart to the final end',async({page,baseURL},info)=>{
 const {boot,uuid,create,send,snapshot,enter,nav,box,review,press,capture}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'150 arrows',ends:25,arrowsPerEnd:6});
 const event=await create<Event>('events',{id:uuid(),name:'Wednesday practice',date:'2026-11-18',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const person=await create<Person>('people',{id:uuid(),name:'Lee P.',bowTypes:['Recurve'],fields:{},coachIds:[boot.user.id],guardianIds:[]});
 const entry=await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name:person.name,archerNumber:'97',bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:true});
 await send('/coaching/activity',{id:uuid(),eventId:event.id,roundId:event.id,environment:'practice',occurredOn:event.date,expectedPreviousId:null,reason:'Wednesday practice',expectedRevision:(await snapshot()).revision});
 const grant=await create<Grant>('grants',{id:uuid(),userId:boot.user.id,keeperId:boot.user.id,keeperName:boot.user.name,eventId:event.id,roundId:event.id,entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
 const state=await snapshot(),ends=Array.from({length:25},(_,i)=>i+1);
 const typical=['X','10','8','7','6','M'],final=['10','9','8','7','6','5'];
 const scores:ScoreOperation[]=ends.map(end=>{
  const visit=assignmentAt(state,{eventId:event.id,roundId:event.id,entryId:entry.id,end});
  if(visit.status!=='resolved')throw Error('Expected prepared visit.');
  return {id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'long-round',grantId:grant.id,eventId:event.id,roundId:event.id,entryId:entry.id,keeperId:boot.user.id,slot:'A',end,baseRevision:0,predecessorId:null,laneVisitId:visit.visit.id,policyDeclarationId:grant.policyDeclarationId,
   marks:(end===25?final:typical).map(symbol=>({id:uuid(),symbol})),orderKnown:true,outOfOrder:end===4,kind:'marks',source:'digital',clientAt:new Date().toISOString()};
 });
 for(let i=0;i<scores.length;i+=5){
  const operations=scores.slice(i,i+5);
  const result=await send<{receipts:{status:string}[]}>('/operations',{operations});
  expect(result.receipts.map(r=>r.status)).toEqual(operations.map(()=>'received'));
 }
 await page.goto('/');await enter();await nav('Coaching');await box('Archer').selectOption(person.id);await openSection(page,'Round');
 const overview=review.getByRole('region',{name:'Round overview'}),chart=overview.getByRole('group',{name:'End totals'});
 await expect(overview).toContainText('25/25 confirmed ends');
 await expect(overview).toContainText('1029 / 1500');
 await expect(overview).toContainText('144 of 150 arrows');
 const means=['10.00','9.96','8.00','7.00','6.00','0.21'];
 await expect(overview.locator('.review-positions dd')).toHaveText(means);
 await capture('six-arrow-overview',overview);
 const earlier=chart.getByRole('button',{name:'Earlier ends'}),later=chart.getByRole('button',{name:'Later ends'});
 const visibleEnds=()=>chart.locator('button[aria-pressed] span').evaluateAll(nodes=>nodes.map(node=>Number(node.textContent)));
 const pages=[await visibleEnds()];
 while(await later.isEnabled()){
  await press(later);
  const next=await visibleEnds();
  expect(next[0]).toBe(pages.at(-1)!.at(-1)!+1);
  pages.push(next);
 }
 expect(pages.flat()).toEqual(ends);
 await press(chart.getByRole('button',{name:'Inspect end 25 · 45 points'}));
 await expect(page.locator('#end-detail select').first()).toHaveValue('25');
 const worksheet=review.getByRole('table',{name:'Received end worksheet'});
 const last=worksheet.locator('tr[aria-current=true]');
 await expect(review.getByRole('combobox',{name:'Worksheet record source'})).toHaveCount(0);
 await expect(last.locator('.review-source-toggle')).toHaveText(boot.user.name+' · Digital');
 await expect(last.locator('.review-shots strong')).toHaveText(final);
 const rowSizes=await last.locator('.review-shots > div').evaluateAll(shots=>{
  const rows=new Map<number,number>();
  for(const shot of shots){
   const top=Math.round(shot.getBoundingClientRect().top);
   rows.set(top,(rows.get(top)??0)+1);
  }
  return Array.from(rows.values());
 });
 expect([[3,3],[2,2,2]]).toContainEqual(rowSizes);
 await expect(last.locator('[data-label="Running total"]')).toHaveText('1029');
 await capture('six-arrow-final-end',last);
 const fourth=worksheet.locator('tbody').nth(3);
 await expect(fourth.locator('.review-shots')).toHaveCount(0);
 await expect(fourth.locator('.review-marks strong')).toHaveCount(6);
 await expect(fourth.locator('[data-label="Running total"]')).toHaveText('164');
 for(let i=pages.length-2;i>=0;i--){
  await press(earlier);
  expect(await visibleEnds()).toEqual(pages[i]);
 }
 await expect(earlier).toBeDisabled();
 await press(review.getByRole('button',{name:'View round scorecard'}));
 const card=review.getByRole('dialog',{name:'Lee P. · Scorecard'});
 await expect(card.locator('.history-end')).toHaveCount(25);
 await press(card.getByRole('button',{name:'Entered order'}));
 await expect(card.getByRole('button',{name:'Review end 4',exact:true})).toContainText(typical.join(' · '));
 await expect(card.getByRole('button',{name:'Review end 25'})).toContainText(final.join(' · '));
 await press(card.getByRole('button',{name:'Close scorecard'}));
 await press(review.locator('#review-definitions > summary'));
 await review.getByLabel('Diagnostic later position').fill('6');
 await press(review.getByRole('button',{name:'Apply diagnostic definitions'}));
 await expect(overview.locator('.review-delta')).toContainText('Shot 6 − shot 1');
 await expect(overview.locator('.review-delta')).toContainText('-9.79');
 await expect(overview.locator('.review-delta')).toContainText('24 paired ends');
 await expect(review.locator('.diagnostic-position dd:first-of-type')).toHaveText(means);
 await expect(review.locator('.diagnostic-position dd:last-of-type')).toHaveText(Array(6).fill('24 arrows'));
});
