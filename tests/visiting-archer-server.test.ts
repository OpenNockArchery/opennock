import {describe,expect,it} from 'vitest';
import {defaultAnalysisMetrics,type Comparison} from '../src/domain/analysis';
import {changeEnd,createPractice,type PracticeLibrary} from '../src/domain/quick-practice';
import type {User} from '../src/domain/types';
import {app} from '../src/server/index';
import {clubId,compound,eventId,guestName,home,memberName,recurve,visitingArcherFixture as fixture} from './visiting-archer-fixture';

const once={
 visitor:{Recurve:[[recurve.id,30]],Compound:[[compound.id,37]]},
 all:{Recurve:[[recurve.id,30],[home.id,14]].sort(),Compound:[[compound.id,37]]},
 club:{Recurve:[[home.id,14]],Compound:[]},
};
// Pooled figures, worked out by hand from the arrows above: [rounds, archers, arrows, total, mean round, mean arrow].
const none=[0,0,0,0,null,null];
const pooled={
 visitor:{Recurve:[1,1,4,30,30,7.5],Compound:[1,1,4,37,37,9.25]},
 all:{Recurve:[2,2,8,44,22,5.5],Compound:[1,1,4,37,37,9.25]},
 club:{Recurve:[1,1,4,14,14,3.5],Compound:none},
};
const figures=({rounds,archers,arrows,total,meanScore,arrowMean}:Comparison['competition'])=>[rounds,archers,arrows,total,meanScore,arrowMean];
async function expectOnce(f:Awaited<ReturnType<typeof fixture>>){
 for(const name of ['visitor','all','club'] as const)for(const bow of ['Recurve','Compound'] as const){
  const label=name+' '+bow,result=await f.comparison(name,bow),expected=once[name][bow] as [string,number][];
  expect(result.included.map(row=>[row.entryId,row.analysis.total]).sort(),label).toEqual(expected);
  expect(figures(result.comparison.competition),label).toEqual(pooled[name][bow]);
  expect(figures(result.comparison.practice),label).toEqual(none);
  expect(result.comparison.competition,label).toMatchObject({duplicateRounds:0,excludedRounds:0,activeRounds:0});
  expect([result.coverage.competition.rounds,result.coverage.competition.expectedArrows,result.coverage.practice.rounds],label)
   .toEqual([pooled[name][bow][0],pooled[name][bow][2],0]);
  // Each archer's own line is separate from the group's.
  expect(result.archers.filter(row=>row.hasEligibleRounds).map(row=>[row.archerId,row.comparison.competition.total]).sort(),label)
   .toEqual(expected.map(([entry,total])=>[entry===home.id?'omar':f.nora.id,total]).sort());
 }
}

// Reads the stranger check leaves out, each with the reason.
const elsewhere:Record<string,string>={
 '/api/ready':'Public readiness flag. It reads no records.',
 '/api/access/reauth':'Restarts the hosting provider sign-in. It returns no data.',
 '/api/hosted/sign-in':'Hosted sign-in redirect; hosted identity is off here. See hosted-routes.test.ts.',
 '/api/hosted/account':'Hosted only and limited to the caller. See hosted-routes.test.ts.',
 '/api/hosted/workspaces':'Hosted only and limited to the caller. See hosted-routes.test.ts.',
 '/api/admin/hosted/members':'Hosted only. See hosted-members tests.',
 '/api/admin/hosted/members/:id':'Hosted only. See hosted-members tests.',
 '/api/admin/hosted/ownership/review/:id':'Hosted only. See hosted-members tests.',
 '/api/admin/hosted/invitations':'Hosted only. See hosted-invitations tests.',
 '/api/evidence/:id/file':'Paper originals. This event has no paper file. See the evidence tests.',
 '/api/card-copies/:id':'Paper copies. This event has no paper file. See the paper card tests.',
 '/api/paper-cards':'Paper cards. This event has none. See the paper card tests.',
 '/api/paper-cards/:id':'Paper cards. This event has none. See the paper card tests.',
 '/api/export/file':'Club export files need an export ticket. Refused below; see the club export tests.',
 '/api/restore/files':'Import progress needs an import in progress. Refused below; see the club import tests.',
};
describe('visiting archer results',()=>{
 it('counts each of two bows once through a lost reply, an identical retry and publication',async()=>{
  const f=await fixture();
  await f.enter('Open');await f.compare();
  expect((await f.boot(f.guest)).grants).toEqual([]);
  expect(f.sql.prepare("SELECT json_extract(body,'$.personId') AS person FROM aggregates WHERE collection='clubMemberships'").all()).toEqual([{person:'omar'}]);
  const grant=await f.assign(),batch=await f.operations(grant);
  // Registration alone never permits scoring, including with someone else's assignment.
  for(const user of [f.guest,f.stranger])
   expect((await f.deliver(batch.map(op=>({...op,id:crypto.randomUUID()})),user)).every(receipt=>receipt.status==='rejected')).toBe(true);
  expect((await f.boot()).scores).toEqual([]);

  f.loseReply();
  const first=await f.deliver(batch);
  const saved=f.stored(),again=await f.deliver(batch);
  expect(first.map(receipt=>receipt.revision)).toEqual(batch.map(()=>1));
  expect(again).toEqual(first.map(receipt=>({...receipt,status:'duplicate'})));
  expect(f.stored()).toEqual(saved);
  expect((await f.boot()).scores).toHaveLength(6);

  // Without a declared date and activity, neither view can place the round.
  expect(await f.counted('all','Recurve')).toEqual([]);
  await f.declare();
  await expectOnce(f);
  expect(await f.progress()).toEqual([[compound.id,'Compound',null],[recurve.id,'Recurve',null]]);
  await f.post(f.admin,'publish',{eventId,roundId:eventId});
  await expectOnce(f);
  const official=[[compound.id,'Compound',37],[recurve.id,'Recurve',30]];
  expect(await f.progress()).toEqual(official);
  expect(await f.progress(f.guest)).toEqual(official);

  const published=f.stored();
  expect(await f.deliver(batch)).toEqual(again);
  expect(f.stored()).toEqual(published);
  await expectOnce(f);
  expect(await f.progress()).toEqual(official);
  // The same operation identity can never carry different arrows.
  const altered={...batch[0],marks:batch[0].marks.map(mark=>({...mark,symbol:'10'}))};
  expect((await f.deliver([altered])).map(({status,revision})=>({status,revision}))).toEqual([{status:'rejected',revision:undefined}]);
  expect(f.stored()).toEqual(published);
  const score=(await f.boot()).scores.find(row=>row.entryId===batch[0].entryId&&row.end===batch[0].end)!;
  expect(score.marks).toEqual(batch[0].marks);expect(score.revision).toBe(1);
 });

 it('needs a division for both bows before their results can be official',async()=>{
  const f=await fixture();
  await f.enter('');
  await f.deliver(await f.operations(await f.assign()));
  const refused=await f.send(f.admin,'publish',{eventId,roundId:eventId});
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain('2 accepted entries need complete, agreed scores');
  expect((await f.boot()).rounds!.every(round=>!round.publication)).toBe(true);
 });

 it('keeps home practice out of every club record and private records away from an unrelated account',async()=>{
  const f=await fixture();
  await f.enter('Open');await f.compare();
  await f.deliver(await f.operations(await f.assign()));
  await f.declare();
  const official='event-management/'+eventId,results='events/'+eventId+'/results';
  const entrants=[guestName,memberName,f.nora.id,recurve.id,compound.id,home.id];
  // While the event still takes guests, an unrelated archer can open it but sees nobody in it.
  const open=JSON.stringify(await f.read(f.stranger,official));
  for(const secret of entrants)expect(open).not.toContain(secret);
  const review=crypto.randomUUID();
  await f.post(f.admin,official+'/operations/publication-reviews',{reviewId:review,roundId:eventId,expectedGeneration:f.generation,expectedVersion:Number(f.sql.prepare("SELECT version FROM aggregates WHERE collection='rounds' AND id=?").get(eventId)!.version)});
  await f.post(f.admin,'publish',{eventId,roundId:eventId});
  const goalId=crypto.randomUUID();
  await f.post(f.admin,'goals',{id:goalId,commandId:crypto.randomUUID(),archerId:f.nora.id,type:'process',target:3,startsOn:'2026-12-01',due:'2026-12-31',text:'Steady release',activitySource:'declared',unit:'routines'});
  const before=JSON.stringify((await f.boot()).scores),scoreId=(await f.boot()).scores[0].id;

  // Use the same bow, distance and format as the event, with a better score.
  const practice=createPractice([guestName],{ends:2,perEnd:2,unit:'m',distance:18});
  practice.guests[0].self=true;
  for(const end of [1,2])for(let arrow=0;arrow<2;arrow++)practice.changes.push(changeEnd(practice,practice.guests[0].code,end,{value:'X'}));
  practice.finished=true;
  const quick=(user:User,body:object)=>f.send(user,'quick-practice',{actor:user.id,siteId:f.siteId,generation:f.generation,...body});
  const kept=await quick(f.guest,{action:'save',practice});
  expect(kept.status,await kept.clone().text()).toBe(200);
  const library=async(user:User)=>await (await quick(user,{action:'library',offset:0})).json() as PracticeLibrary;
  const mine=await library(f.guest);
  expect(mine.practices).toHaveLength(1);expect(mine.cards).toHaveLength(1);
  const secrets=[practice.id,mine.cards[0].id,practice.guests[0].code];

  await expectOnce(f);
  expect(await f.progress()).toEqual([[compound.id,'Compound',37],[recurve.id,'Recurve',30]]);
  expect(JSON.stringify((await f.boot()).scores)).toBe(before);
  for(const path of ['bootstrap',official,official+'/live',official+'/operations/review?kind=publish','export',
   ...(['visitor','all','club'] as const).map(name=>'coaching/comparison?viewId='+f.view(name,'Recurve'))]){
   const body=JSON.stringify(await f.read(f.admin,path));
   for(const secret of secrets)expect(body,path).not.toContain(secret);
  }
  for(const user of [f.admin,f.stranger]){
   expect(await library(user)).toMatchObject({practices:[],cards:[]});
   expect((await quick(user,{action:'read',id:practice.id})).status).toBe(404);
   expect((await quick(user,{action:'read',id:practice.id,actor:f.guest.id})).status).toBe(403);
  }

  // The visitor's own review settings stay out of everything the organizer reads in the app.
  const current=await f.boot(),round=current.rounds!.find(item=>item.id===eventId)!,preset=current.presets.find(item=>item.id===round.presetId&&item.version===round.presetVersion)!;
  const settings=(entryId=recurve.id)=>({commandId:crypto.randomUUID(),siteId:f.siteId,generation:f.generation,eventId,roundId:eventId,entryId,expectedVersion:0,presetId:round.presetId,presetVersion:round.presetVersion,metrics:defaultAnalysisMetrics(preset)});
  const mySettings=settings();
  await f.post(f.guest,'coaching/review-settings',mySettings);
  expect((await f.boot(f.guest)).reviewSettings).toMatchObject([{commandId:mySettings.commandId,entryId:recurve.id}]);
  for(const path of ['bootstrap','audit','health',official,official+'/live',results,official+'/operations/review?kind=publish'])
   expect(JSON.stringify(await f.read(f.admin,path)),path).not.toContain(mySettings.commandId);
  secrets.push(mySettings.commandId);

  const records=[...entrants,...secrets],own=JSON.stringify(await f.boot(f.stranger));
  for(const secret of records)expect(own).not.toContain(secret);
  // Every registered read is requested here or listed in `elsewhere`. A new route fails this test until it is placed.
  const at='/api/event-management/:eventId',registration='registration-'+compound.id;
  const closed:Record<string,string[]>={
   '/api/export':['export'],'/api/audit':['audit'],'/api/health':['health'],'/api/admin/users':['admin/users'],'/api/admin/invites':['admin/invites'],'/api/admin/password-resets':['admin/password-resets'],'/api/admin/members':['admin/members'],
   '/api/events/:id/results':[results],[at]:[official],[at+'/live']:[official+'/live'],
   [at+'/overview']:[official+'/overview'],[at+'/operations/submissions']:[official+'/operations/submissions'],'/api/check-in/checkers':['check-in/checkers?eventId='+eventId],
   [at+'/relationship']:[official+'/relationship?kind=registration&bow=Compound&targetId='+f.nora.id],
   [at+'/history']:[official+'/history?kind=registration&id='+registration],
   [at+'/operations/audience']:[official+'/operations/audience'],[at+'/operations/preparation']:[official+'/operations/preparation'],
   [at+'/operations/hold/access']:[official+'/operations/hold/access?date='+new Date(Date.now()+14*86_400_000).toISOString().slice(0,10)],
   [at+'/operations/preparation/accounts']:[official+'/operations/preparation/accounts'],
   [at+'/operations/divisions']:[official+'/operations/divisions',official+'/operations/divisions?entryId='+compound.id],
   [at+'/operations/review']:[official+'/operations/review?kind=publish&roundId='+eventId,
    official+'/operations/review?kind=correction&roundId='+eventId+'&entryId='+compound.id],
   [at+'/operations/publication-reviews/:reviewId']:[official+'/operations/publication-reviews/'+review],
   '/api/coaching/comparison':['coaching/comparison?viewId='+f.view('visitor','Compound'),'coaching/comparison?viewId='+f.view('club','Recurve')],
   '/api/coaching/club-roster':['coaching/club-roster?clubId='+clubId],'/api/coaching/progress':['coaching/progress?goalId='+goalId],
   '/api/clubs/:clubId':['clubs/'+clubId],'/api/clubs/:clubId/history':['clubs/'+clubId+'/history?kind=membership&id=omar-membership'],
   '/api/clubs/:clubId/relationship':['clubs/'+clubId+'/relationship?kind=membership&targetId=omar'],
   '/api/score-conflicts':['score-conflicts?scoreId='+scoreId],'/api/paper-review':['paper-review?scoreId='+scoreId],
   '/api/paper-review/previous':['paper-review/previous?revision=1&scoreId='+scoreId],'/api/public/:token':['public/'+eventId],[at.replace(':eventId','options')]:['event-management/options'],
  };
  // These answer any signed-in account, and must simply contain nobody else.
  const shared:Record<string,string[]>={'/api/bootstrap':['bootstrap'],'/api/changes':['changes'],'/api/session':['session'],'/api/password-reset/last':['password-reset/last'],
   '/api/event-management':['event-management'],'/api/clubs':['clubs'],'/api/archer-export':['archer-export'],'/api/archer-export/archers':['archer-export/archers']};
  const registered=app.routes.filter(route=>route.method==='GET').map(route=>route.path);
  expect([...new Set(registered)].sort()).toEqual([...Object.keys(closed),...Object.keys(shared),...Object.keys(elsewhere)].sort());
  const ask=async(user:User,path:string)=>{const response=await f.get(user,path);return {status:response.status,body:await response.text()};};
  // Three have nothing to show anyone here: no link was shared, no edit conflicted and no paper was used.
  const empty=['/api/public/:token','/api/score-conflicts','/api/paper-review/previous'];
  for(const [route,paths] of Object.entries(closed))for(const path of paths){
   const refused=await ask(f.stranger,path);
   expect([403,404],path).toContain(refused.status);
   for(const secret of records)expect(refused.body,path).not.toContain(secret);
   // The same address works for the organizer, so a mistyped one cannot pass as a refusal.
   expect((await ask(f.admin,path)).status,path).toBe(empty.includes(route)?404:200);
  }
  for(const path of ['export/file?ticket=none&id=none','restore/files?job=none'])expect((await ask(f.stranger,path)).status,path).toBe(403);
  for(const path of Object.values(shared).flat()){
   const answer=await ask(f.stranger,path);
   expect(answer.status,path).toBe(200);
   for(const secret of records)expect(answer.body,path).not.toContain(secret);
  }
  // Commands that would answer an organizer with someone's record refuse this account first.
  const order=(kind:string,input:object)=>({commandId:crypto.randomUUID(),eventId,expectedGeneration:f.generation,kind,input});
  const heads=()=>f.sql.prepare('SELECT collection,id,version FROM aggregates ORDER BY collection,id').all(),unchanged=heads();
  for(const [path,body] of [
   ['event-management/registration',f.registration(compound,f.nora,'withdrawn','Open',2)],
   ['publish',{eventId,roundId:eventId}],
   [official+'/operations/divisions',order('add-division',{entries:[{entryId:compound.id,division:'Open',expectedVersion:1}],afterScoring:true,reason:'Mine now'})],
   [official+'/operations/review',order('correction',{scoreId,expectedVersion:1,marks:[{id:'a',symbol:'9'}],orderKnown:false,outOfOrder:false,laneVisitId:null,reason:'Mine now'})],
   [official+'/operations/publication-reviews',{reviewId:crypto.randomUUID(),roundId:eventId,expectedGeneration:f.generation,expectedVersion:1}],
   [official+'/operations/publication-reviews/'+review+'/advance',{expectedGeneration:f.generation,after:null}],
   ['corrections',{operationId:crypto.randomUUID(),scoreId,expectedRevision:1,marks:[{id:'a',symbol:'9'}],orderKnown:false,outOfOrder:false,reason:'Mine now'}],
   ['goals',{id:goalId,commandId:crypto.randomUUID(),expectedVersion:1,archerId:f.nora.id,type:'process',target:4,startsOn:'2026-12-01',due:'2026-12-31',text:'Changed',activitySource:'declared',unit:'routines'}],
   ['coaching/review-settings',settings()],['coaching/review-settings',mySettings],
   ['admin/people',{item:{...f.nora,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]}}],
   ['admin/import/preview',{csv:'name,bow\n'+guestName+',Recurve'}],
  ] as [string,object][]){
   const response=await f.send(f.stranger,path,body),text=await response.text();
   expect([403,404],path+' '+text).toContain(response.status);
   for(const secret of records)expect(text,path).not.toContain(secret);
  }
  expect(heads()).toEqual(unchanged);
  // Entering an event gives the visitor no organizer access either.
  const theirs=[at,'/api/events/:id/results',at+'/relationship',at+'/history','/api/coaching/progress'];
  for(const [route,paths] of Object.entries(closed))if(!theirs.includes(route))for(const path of paths)
   expect([403,404],'visitor '+path).toContain((await ask(f.guest,path)).status);
  const operational=f.logs.join('\n')+JSON.stringify(f.sql.prepare('SELECT * FROM metrics').all());
  expect(operational).toContain('/api/event-management/:eventId');
  for(const secret of [guestName,memberName,f.guest.email,...secrets])expect(operational).not.toContain(secret);
 });
});
