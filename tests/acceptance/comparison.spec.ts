import {test,expect} from '@playwright/test';
import {openSection,workspace} from './progress-fixture';
import type {ComparisonViewResult} from '../../src/domain/cohorts';
import {defaultPreset} from '../../src/domain/seed';
import {assignmentAt} from '../../src/domain/assignments';
import type {Entry,Event,Grant,Person,Preset,Round,ScoreOperation} from '../../src/domain/types';
import {reloadOffline} from '../offline-reload';

test('private comparisons from actual rounds, team trends, incomplete records, drill-down and offline restart',async({page,baseURL,context},info)=>{
 const {boot,uuid,create,send,snapshot,enter,nav,box,review,press,button,capture}=await workspace(page,baseURL,info);
 const preset=await create<Preset>('presets',{...defaultPreset,id:uuid(),name:'Indoor 30'});
 const event=await create<Event>('events',{id:uuid(),name:'November indoor',date:'2026-11-07',timezone:'America/Los_Angeles',status:'active',presetId:preset.id,presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 const people:Person[]=[],entries:Entry[]=[];
 for(const name of ['Lee P.','Alex F.','Priya S.','Fran T.']){
  const person=await create<Person>('people',{id:uuid(),name,bowTypes:['Recurve'],fields:{},coachIds:[boot.user.id],guardianIds:[]});
  people.push(person);
  if(people.length<4)entries.push(await create<Entry>('entries',{id:uuid(),eventId:event.id,archerId:person.id,name,archerNumber:String(90+people.length),bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',groupId:null,laneId:null,status:'accepted',shootingOrder:true}));
 }
 const cohortId=uuid();
 await send('/coaching/cohorts',{id:cohortId,commandId:uuid(),name:'Indoor squad',archerIds:people.map(p=>p.id),coachIds:[],expectedVersion:0});
 for(const person of people)await send('/coaching/membership',{id:uuid(),cohortId,archerId:person.id,effectiveOn:'2026-10-01',member:true,expectedPreviousId:null,reason:'Squad joined for winter',expectedRevision:(await snapshot()).revision});
 // Practice totals 251 and 241, competitions 238 and 242. All Lee arrows >= 7.
 // Alex has a real zero. Priya has only two arrows. Fran has no entry at all.
 // Deliberately use the same identifier in two different collections.
 const clubId=cohortId;
 const command=(id:string,definition:object,expectedVersion=0)=>({id,definition,expectedGeneration:boot.generation,expectedVersion,commandId:uuid(),reason:'Indoor roster review'});
 await send('/clubs',command(clubId,{name:'North Archers',active:true}));
 const membershipPath='/clubs/'+clubId+'/membership';
 const lee=uuid(),firstPeriod=uuid(),secondPeriod=uuid();
 const timeline=(leftOn:string)=>({clubId,personId:people[0].id,periods:[
  {id:firstPeriod,joinedOn:'2026-11-07',leftOn},{id:secondPeriod,joinedOn:'2026-11-18',leftOn:null}
 ]});
 await send(membershipPath,command(lee,timeline('2026-11-11')));
 for(const person of people.slice(2))await send(membershipPath,command(uuid(),{clubId,personId:person.id,periods:[{id:uuid(),joinedOn:'2026-11-18',leftOn:null}]}));
 const rounds:string[]=[];
 for(const [i,[date,name,environment,total]] of ([
  ['07','Round 1','practice',251],['11','Autumn cup','competition',238],
  ['14','Saturday practice','practice',241],['18','League night','competition',242],
 ] as const).entries()){
  const roundId=!i?event.id:(await send<{round:Round}>('/rounds',{id:uuid(),eventId:event.id,name,presetId:preset.id,presetVersion:1,recordPolicy:'single',expectedVersion:0})).round.id;
  rounds.push(roundId);
  await send('/coaching/activity',{id:uuid(),eventId:event.id,roundId,environment,occurredOn:'2026-11-'+date,expectedPreviousId:null,reason:'Squad calendar',expectedRevision:(await snapshot()).revision});
  const targets=[entries[0],...(i===0?[entries[1]]:i===3?[entries[2]]:[])];
  const grant=await create<Grant>('grants',{id:uuid(),userId:boot.user.id,keeperId:boot.user.id,keeperName:boot.user.name,eventId:event.id,roundId,entryIds:targets.map(t=>t.id),slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false});
  const state=await snapshot(),operations:ScoreOperation[]=[];
  for(const entry of targets){
   const points=entry===entries[2]?['8','9']:Array.from({length:30},(_,k)=>entry===entries[1]?'M':String(Math.floor(total/30)+Number(k<total%30)));
   for(let n=0;n<points.length;n+=3){
    const end=n/3+1,visit=assignmentAt(state,{eventId:event.id,roundId,entryId:entry.id,end});
    if(visit.status!=='resolved')throw Error('Expected prepared visit.');
    operations.push({id:uuid(),siteId:state.siteId,generation:state.generation,deviceId:'comparison',grantId:grant.id,eventId:event.id,roundId,entryId:entry.id,keeperId:boot.user.id,slot:'A',end,baseRevision:0,predecessorId:null,laneVisitId:visit.visit.id,policyDeclarationId:grant.policyDeclarationId,
     marks:points.slice(n,n+3).map(symbol=>({id:uuid(),symbol})),orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:new Date().toISOString()});
   }
  }
  const response=await send<{receipts:{status:string}[]}>('/operations',{operations});
  expect(response.receipts.map(r=>r.status)).toEqual(operations.map(()=>'received'));
 }
 await send('/notes',{commandId:uuid(),id:uuid(),expectedVersion:0,eventId:event.id,entryId:entries[0].id,roundId:rounds[1],end:3,kind:'observation',text:'Check bow hand at full draw.'});
 await page.goto('/');await enter();await nav('Coaching');await box('Archer').selectOption(people[0].id);
 await openSection(page,'Compare');
 const one=page.getByRole('region',{name:'Individual practice comparison'});
 const picker=one.getByRole('region',{name:'Choose individual rounds'});
 await expect(picker.locator('.comparison-choices button')).toHaveCount(4);
 for(const date of ['07','11','14','18'])await press(picker.getByRole('button',{name:new RegExp('Nov '+Number(date)+', 2026')}));
 await capture('09-round-selection',picker);
 await press(picker.getByRole('button',{name:'Compare selected rounds'}));
 const row=(label:string)=>one.locator('.comparison-metrics tbody tr').filter({hasText:label}).locator('td');
 await expect(row('Mean round total')).toHaveText(['246.00','240.00','-6.00 points']);
 await expect(one.locator('.comparison-metrics tbody th').filter({hasText:'Mean round total'})).toHaveText('Mean round total out of 3002 / 2 rounds');
 await expect(row('Mean arrow score')).toHaveText(['8.20','8.00','-0.20 points / arrow']);
 await expect(row('Recovery')).toHaveText(['0 / 0 · Unavailable','0 / 0 · Unavailable','—']);
 await capture('10-comparison',one);
 const width=await one.locator('.comparison-metrics tbody tr').first().evaluate(el=>[el.clientWidth,...[el.firstElementChild!,el.lastElementChild!].map(c=>c.clientWidth)]);
 if(width[0]<650)expect(Math.min(...width.slice(1))).toBeGreaterThan(width[0]*.78);
 await press(one.getByRole('button',{name:/Review 2026-11-11/}));
 await expect(box('Individual round')).toHaveValue(rounds[1]);await expect(review).toContainText('238 / 300');
 await openSection(page,'Team tracker');
 const tracker=page.getByRole('region',{name:'Saved comparisons and team tracker'});
 const group=box('Archer group'),saved=box('Saved comparison view');
 await expect(group.locator('optgroup[label="Clubs"] option[value="club:'+clubId+'"]')).toHaveText('North Archers');
 await group.selectOption('club:'+clubId);
 await box('Team setup').selectOption(JSON.stringify([preset.id,1,'Recurve',18,'m','40 cm']));
 await box('Comparison period').selectOption({label:'November 2026'});
 const result=tracker.getByRole('region',{name:'Comparison results'}),team=result.getByRole('table',{name:'Archers overview'});
 const counts=result.locator('.tracker-counts dd');
 await expect(counts).toHaveText(['3','1','2','1']);
 await expect(team).not.toContainText('Alex F.');
 await expect(team).toContainText('Fran T.');
 await expect(team).toContainText('251.00');
 await expect(team).toContainText('242.00');
 await expect(team.locator('tr[aria-current=true]')).toContainText('Lee P.');
 await expect(result).toContainText('out of 300');
 await capture('14-club-dates',tracker);
 await press(tracker.getByText('Comparison settings',{exact:true}));
 await tracker.getByRole('textbox',{name:'Comparison name',exact:true}).fill('November club review');
 await press(tracker.getByRole('button',{name:'Save comparison view',exact:true}));
 await expect(saved.locator('option:checked')).toHaveText('November club review');
 const viewId=await saved.inputValue();
 const report=()=>send<{comparison:ComparisonViewResult}>('/coaching/comparison?viewId='+encodeURIComponent(viewId));
 const initial=(await report()).comparison;
 expect(initial.included.map(r=>[r.date,r.membershipPeriodId])).toEqual([['2026-11-18',secondPeriod],['2026-11-07',firstPeriod]]);
 expect(initial.excluded.filter(r=>r.archerId===people[0].id&&r.reason.includes('membership dates'))).toHaveLength(2);
 expect(initial.active.map(r=>r.archerId)).toEqual([people[2].id]);
 await saved.selectOption('');await saved.selectOption(viewId);
 await expect(group).toHaveValue('club:'+clubId);
 await expect(counts).toHaveText(['3','1','2','1']);
 await context.setOffline(true);
 await expect(tracker.getByText(/Reconnect to check club membership/)).toBeVisible();
 await expect(result).toHaveCount(0);
 await context.setOffline(false);
 await expect(counts).toHaveText(['3','1','2','1']);
 await send(membershipPath,command(lee,timeline('2026-11-12'),1));
 await expect(counts).toHaveText(['3','1','3','1']);
 expect((await report()).comparison.included.map(r=>r.membershipRevision)).toEqual([2,2,2]);
 await box('Comparison period').selectOption('custom');
 await page.getByLabel('Compare from',{exact:true}).fill('2026-11-12');
 await page.getByLabel('Compare through',{exact:true}).fill('2026-11-17');
 await expect(counts).toHaveText(['0','0','0','0']);
 await expect(result).toContainText('No permitted club members overlap these dates');
 await saved.selectOption('');
 await group.selectOption('team:'+cohortId);
 await box('Team setup').selectOption(JSON.stringify([preset.id,1,'Recurve',18,'m','40 cm']));
 await box('Comparison period').selectOption({label:'November 2026'});
 await expect(counts).toHaveText(['4','2','5','1']);
 const archer=(name:string)=>team.getByRole('row').filter({hasText:name});
 await expect(archer('Lee P.')).toContainText('251 → 241');await expect(archer('Lee P.')).toContainText('-10 points');
 await expect(archer('Alex F.').locator('[data-label=Practice]')).toContainText('0.00');
 await expect(archer('Fran T.').locator('[data-label=Practice]')).toContainText('—');
 await expect(archer('Priya S.').locator('[data-label=Competition]')).toContainText('—');
 const live=tracker.getByRole('region',{name:'Live tracker'});
 await expect(live).toContainText('Priya S.');await expect(live).toContainText('Received arrows 8 · 9');await expect(live).toContainText('17 points so far');
 await expect(archer('Priya S.')).toContainText('1 round in progress');
 if(await team.locator('thead').evaluate(el=>getComputedStyle(el).position)==='absolute')
  await expect(archer('Lee P.').locator('[data-label^=Gap]')).toHaveAttribute('data-label',/^Gap · Competition −\spractice$/);
 else await expect(team.getByRole('columnheader',{name:/^Gap/})).toHaveText('GapCompetition − practice');
 await capture('11-archers',tracker);
 await press(live.getByRole('button',{name:'Open end detail'}));
 await expect(box('Archer')).toHaveValue(people[2].id);await expect(box('Individual round')).toHaveValue(rounds[3]);
 await openSection(page,'Compare');await expect(one).not.toContainText('246.00');await openSection(page,'Team tracker');
 await press(archer('Lee P.').getByRole('button',{name:'Lee P.',exact:true}));
 await expect(box('Archer')).toHaveValue(people[0].id);await openSection(page,'Compare');await expect(row('Mean round total')).toHaveText(['246.00','240.00','-6.00 points']);
 await openSection(page,'Team tracker');await press(result.getByRole('button',{name:'Rounds',exact:true}));
 const log=result.getByRole('table',{name:'Completed benchmark rounds'});
 await expect(log.getByRole('row')).toHaveCount(6);
 const benchmark=result.getByRole('table',{name:'Practice competition comparison'});
 await expect(result).toContainText('1 in both · 1 practice only · 0 competition only');
 if(await result.locator('.benchmark-matrix').isVisible()){
  await expect(benchmark.getByRole('columnheader',{name:/half/})).toHaveText('2nd − 1st halfpoints');
  await expect(benchmark.getByRole('rowheader',{name:/^Gap/})).toHaveText('GapCompetition − practice');
  await expect(benchmark.locator('td[data-label="Mean round total"]')).toHaveText(['164.00','240.00','+76.00']);
 }else await expect(benchmark.locator('tbody tr').filter({hasText:'Mean round total'}).locator('td')).toHaveText(['164.00','240.00','+76.00 points']);
 await capture('12-benchmarks',result.locator('.comparison-sheet'));
 const cup=log.getByRole('row').filter({hasText:'Autumn cup'});
 await press(cup.getByRole('button',{name:/Autumn cup/}));
 await expect(result.getByRole('article',{name:'Round details'})).toContainText('238');
 await capture('13-round-log',result.locator('.tracker-rounds'));
 await press(cup.getByRole('button',{name:'1 note',exact:true}));
 await expect(box('Individual round')).toHaveValue(rounds[1]);await expect(page.locator('#end-detail')).toContainText('Check bow hand at full draw.');
 await openSection(page,'Team tracker');await box('Tracker sort').selectOption('date-asc');
 await expect(log.locator('tbody tr').first()).toContainText('Nov 7, 2026');
 await press(result.getByText('Columns',{exact:true}));
 const recovery=result.getByRole('checkbox',{name:'Recovery',exact:true});
 if(!await recovery.isChecked())await press(recovery);
 await expect(recovery).toBeChecked();
 await expect(cup.locator('[data-label=Recovery]')).toContainText('Unavailable');
 // A legitimate live correction must change both views exactly once without losing the selected row.
 const first=(await snapshot()).scores.find(s=>s.entryId===entries[0].id&&s.roundId===rounds[1]&&s.end===1)!;
 await send('/corrections',{operationId:uuid(),scoreId:first.id,expectedRevision:first.revision,marks:first.marks.map(m=>({...m,symbol:'9'})),orderKnown:true,outOfOrder:false,reason:'Keeper confirmed three nines.'});
 await openSection(page,'Compare');await expect(row('Mean round total')).toHaveText(['246.00','241.50','-4.50 points']);await openSection(page,'Team tracker');
 await expect(cup.locator('[data-label=Total]')).toHaveText('241');
 await expect(cup).toHaveAttribute('aria-current','true');
 await expect(counts).toHaveText(['4','2','5','1']);
 await expect(result.getByRole('article',{name:'Round details'})).toContainText('Autumn cup');
 await press(page.locator('.connection'));await expect(page.getByRole('status',{name:'Offline preparation'})).toContainText('Offline app prepared');
 await press(button('Close device status'));
 await context.setOffline(true);await reloadOffline(page);await enter(true);await nav('Coaching');await box('Archer').selectOption(people[0].id);
 await openSection(page,'Compare');await expect(row('Mean round total')).toHaveText(['246.00','241.50','-4.50 points']);await openSection(page,'Team tracker');
 await expect(counts).toHaveText(['4','2','5','1']);await expect(cup.locator('[data-label=Recovery]')).toContainText('Unavailable');
});
