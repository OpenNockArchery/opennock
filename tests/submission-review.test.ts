import {describe,expect,it} from 'vitest';
import {Hono} from 'hono';
import type {AppEnv} from '../src/server/index';
import type {EventAction,EventAuthority} from '../src/domain/event-management';
import {keptChains,keptReason,scoreDecisionSchema,type ScoreDecision} from '../src/domain/submission-review';
import {scoreRecordKey,type Event,type Grant,type Health,type Round,type ScoreEnd} from '../src/domain/types';
import {get} from '../src/server/db';
import {receive} from '../src/server/operations';
import {readScoreHistory} from '../src/server/score-history';
import {submissionOutcomes,submissionRoutes} from '../src/server/submission-review';
import {readEventOverview} from '../src/server/event-overview';
import {saveEventReview} from '../src/server/event-review';
import {workflowRoutes} from '../src/server/workflows';
import {submissionFixture} from './submission-review-fixture';

const narrow=(f:Awaited<ReturnType<typeof submissionFixture>>,actions:EventAction[])=>{
 const authority:EventAuthority={...f.authority,actions,history:f.authority.history.map(row=>({...row,definition:{...row.definition,actions}}))};
 f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='eventAuthorities' AND id=?").run(JSON.stringify(authority),authority.id);
};
const operationRow=(f:Awaited<ReturnType<typeof submissionFixture>>,id:string)=>f.sql.prepare('SELECT * FROM operations WHERE id=?').get(id) as Record<string,string>;

describe('scores kept after access ends',()=>{
 it('shows one end in plain terms and accepts the scorer’s exact arrows',async()=>{
  const f=await submissionFixture(),first=f.op(['9']),second=f.op(['9','X'],first),last=f.op(['9','X','M'],second);
  await f.revoke();
  expect((await f.send(first,second,last)).map(row=>row.status)).toEqual(['rejected','rejected','rejected']);
  const kept=operationRow(f,last.id),view=await f.list();
  expect(view).toMatchObject({kind:'submissions',total:1,more:false,scoring:false});
  expect(view.items).toEqual([expect.objectContaining({id:last.id,archer:'Synthetic Archer',archerNumber:'1',roundName:'Late round',group:'Target 4',end:1,slot:'A',keeper:f.other.name,enteredBy:null,
   clientAt:last.clientAt,why:'The scorer’s access had ended when this score arrived.',symbols:['9','X','M'],total:19,earlier:[['9'],['9','X']],earlierCount:2,follows:null,current:[],published:false,acceptIssue:null})]);
  expect(JSON.stringify(view)).not.toMatch(/email|deviceId|grantId|private-public-token/);
  const command=f.choose(last.id,'accepted'),receipt=await f.decide(command),score=(await f.score(last))!;
  expect(receipt.result).toEqual({submissionId:last.id,outcome:'accepted',score:{id:score.id,revision:1}});
  expect(score.body).toMatchObject({marks:last.marks,keeperId:f.other.id,keeperName:f.other.name,actorId:f.other.id,clientAt:last.clientAt,orderKnown:true,outOfOrder:false,revision:1,lastOperationId:command.commandId,roundId:'late',policyDeclarationId:'late-initial'});
  // The rejected edit is evidence and never changes.
  expect(operationRow(f,last.id)).toEqual(kept);
  const decision=(await get<ScoreDecision>(f.db,1,'scoreDecisions',last.id))!.body;
  expect(scoreDecisionSchema.parse(decision)).toMatchObject({outcome:'accepted',operationIds:[first.id,second.id,last.id],submittedBy:f.other.id,actorId:f.manager.id,actorName:f.manager.name,reason:'Checked with the scorer.'});
  expect(f.sql.prepare("SELECT actor_id,reason FROM audit WHERE kind='submission-accepted'").all()).toEqual([{actor_id:f.manager.id,reason:'Checked with the scorer.'}]);
  expect((await f.round()).sealedAt).toBeTruthy();
  expect((await f.list()).items).toEqual([]);
  expect((await readScoreHistory(f.db,1,score.body)).rows).toEqual([expect.objectContaining({kind:'submission-accepted',actor:f.manager.name,keeper:f.other.name,reason:'Checked with the scorer.',symbols:['9','X','M']})]);
 });

 it('dismisses without touching the current score',async()=>{
  const f=await submissionFixture(),online=f.op(['9']);
  await f.send(online);const late=f.op(['9','8'],online);await f.revoke();await f.send(late);
  const before=(await f.score(online))!,item=(await f.list()).items[0];
  expect(item).toMatchObject({symbols:['9','8'],current:[{scoreId:before.id,revision:1,version:before.version,keeper:f.other.name,symbols:['9'],conflict:false}]});
  await f.decide(f.choose(late.id,'dismissed',f.heads(item.current),'The scorer was on the wrong target.'));
  expect(await f.score(online)).toEqual(before);
  expect((await f.list()).total).toBe(0);
  await expect(f.decide(f.choose(late.id,'accepted',f.heads(item.current)))).rejects.toMatchObject({status:409,message:'This score has already been reviewed.'});
 });

 it('replaces a current score only against the exact version compared',async()=>{
  const f=await submissionFixture(),online=f.op(['9']);
  await f.send(online);const late=f.op(['9','8','7'],online);await f.revoke();await f.send(late);
  const seen=f.heads((await f.list()).items[0].current),before=(await f.score(online))!;
  for(const current of [[],[{...seen[0],revision:2}],[{...seen[0],version:seen[0].version+1}]])for(const outcome of ['accepted','dismissed'] as const)
   await expect(f.decide(f.choose(late.id,outcome,current))).rejects.toMatchObject({status:409,message:'The current score changed. Compare it again before deciding.'});
  await saveEventReview(f.env,f.manager,'north',{commandId:crypto.randomUUID(),eventId:'north',expectedGeneration:1,kind:'correction',input:{scoreId:before.id,expectedVersion:1,marks:[{id:'mark-0',symbol:'10'}],orderKnown:true,outOfOrder:false,laneVisitId:null,reason:'Card checked.'}});
  await expect(f.decide(f.choose(late.id,'accepted',seen))).rejects.toMatchObject({status:409});
  expect((await f.score(online))!.body.marks).toEqual([{id:'mark-0',symbol:'10'}]);
  const next=f.heads((await f.list()).items[0].current);expect(next[0].revision).toBe(2);
  await f.decide(f.choose(late.id,'accepted',next));
  expect((await f.score(online))!.body).toMatchObject({revision:3,marks:late.marks,actorId:f.other.id});
 });

 it('fails when the score changes between the check and the commit',async()=>{
  const f=await submissionFixture(),online=f.op(['9']);
  await f.send(online);const late=f.op(['9','8'],online);await f.revoke();await f.send(late);
  const seen=f.heads((await f.list()).items[0].current);
  f.before(()=>f.edit<ScoreEnd>('scores',seen[0].scoreId,score=>({...score,revision:2,lastOperationId:'meanwhile',marks:[{id:'mark-0',symbol:'7'}]})));
  await expect(f.decide(f.choose(late.id,'accepted',seen))).rejects.toMatchObject({status:409});
  expect((await f.score(online))!.body).toMatchObject({revision:2,lastOperationId:'meanwhile'});
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection='scoreDecisions'").get()).toEqual({n:0});
 });

 it('returns the same receipt after a lost response and rejects a reused command',async()=>{
  const f=await submissionFixture(),late=f.op(['9','8','7']);await f.revoke();await f.send(late);
  const command=f.choose(late.id,'accepted');f.lose();
  const receipt=await f.decide(command),counts=f.counts();
  expect(await f.decide(command)).toEqual(receipt);expect(f.counts()).toEqual(counts);
  await expect(f.decide({...command,input:{...command.input,outcome:'dismissed'}})).rejects.toMatchObject({status:409});
  await expect(f.decide(command,f.owner)).rejects.toMatchObject({status:403});
  expect((await f.score(late))!.body.revision).toBe(1);
 });

 it('has one winner when two officials decide together',async()=>{
  const f=await submissionFixture(),late=f.op(['9','8','7']);await f.revoke();await f.send(late);
  let other:Promise<unknown>|undefined;
  f.before(async()=>{other=f.decide(f.choose(late.id,'dismissed'),f.owner);await other;});
  await expect(f.decide(f.choose(late.id,'accepted'))).rejects.toMatchObject({status:409});
  await expect(other).resolves.toMatchObject({result:{outcome:'dismissed'}});
  expect(await f.score(late)).toBeNull();
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE collection='scoreDecisions'").get()).toEqual({n:1});
 });

 it('rolls everything back when any write fails',async()=>{
  const f=await submissionFixture(),late=f.op(['9','8','7']);await f.revoke();await f.send(late);
  for(const index of [2,4,6]){const before=f.counts();f.fail(index);await expect(f.decide(f.choose(late.id,'accepted'))).rejects.toMatchObject({status:503});expect(f.counts()).toEqual(before);}
  expect((await f.list()).total).toBe(1);
 });
});

describe('who may review kept scores',()=>{
 it('needs the event’s correction permission',async()=>{
  const f=await submissionFixture(),late=f.op(['9']);await f.revoke();await f.send(late);
  for(const user of [f.other])await expect(f.list(user)).rejects.toMatchObject({status:403});
  await expect(f.decide(f.choose(late.id,'accepted'),f.other)).rejects.toMatchObject({status:403});
  narrow(f,['publish','prepare','monitor','manage-access']);
  await expect(f.list()).rejects.toMatchObject({status:403});
  await expect(f.decide(f.choose(late.id,'accepted'))).rejects.toMatchObject({status:403});
  narrow(f,['correct']);expect((await f.list()).total).toBe(1);
  expect((await f.list(f.owner)).total).toBe(1);
  await f.edit<Grant>('grants',f.grant.id,grant=>({...grant,revoked:false,actions:['score','correct']}));
  await expect(f.list(f.other)).rejects.toMatchObject({status:403});
 });

 it('stays inside the authorized event',async()=>{
  const f=await submissionFixture(),late=f.op(['9']);await f.revoke();await f.send(late);
  const {decideSubmission,readSubmissions}=await import('../src/server/submission-review'),command={...f.choose(late.id,'accepted'),eventId:'south'};
  await expect(decideSubmission(f.env,f.manager,'south',command)).rejects.toMatchObject({status:403});
  await expect(decideSubmission(f.env,f.owner,'south',command)).rejects.toMatchObject({status:403});
  expect((await readSubmissions(f.env,f.owner,'south',{})).items).toEqual([]);
  await expect(f.decide({...f.choose(late.id,'accepted'),expectedGeneration:2})).rejects.toMatchObject({status:409});
  await expect(f.decide(f.choose(late.id,'accepted',[],'  '))).rejects.toMatchObject({status:400});
 });

 it('rechecks the official when the decision commits',async()=>{
  const f=await submissionFixture(),late=f.op(['9']);await f.revoke();await f.send(late);const before=f.counts();
  f.before(async()=>narrow(f,['audience']));
  await expect(f.decide(f.choose(late.id,'accepted'))).rejects.toMatchObject({status:403});
  expect(f.counts()).toEqual(before);
 });

 it('never shows an active keeper the other independent record',async()=>{
  const f=await submissionFixture('double'),late=f.op(['9','8','7']);await f.revoke();await f.send(late);
  const blind:Grant={...f.grant,id:'blind',userId:f.manager.id,keeperId:f.manager.id,keeperName:f.manager.name,slot:'B',entryIds:['entry'],revoked:false};
  await f.seed([{collection:'grants',id:blind.id,before:null,body:blind}]);
  const view=await f.list();
  expect(view).toMatchObject({items:[],total:0,scoring:true});
  const before=f.counts();
  await expect(f.decide(f.choose(late.id,'dismissed'))).rejects.toMatchObject({status:403,message:'This score is unavailable for review.'});
  expect(f.counts()).toEqual(before);
  expect((await f.list(f.owner)).items).toHaveLength(1);
  // An old receipt cannot outlive the boundary either.
  await f.edit<Grant>('grants','blind',grant=>({...grant,revoked:true}));
  const command=f.choose(late.id,'accepted');await f.decide(command);
  await f.edit<Grant>('grants','blind',grant=>({...grant,revoked:false}));
  await expect(f.decide(command)).rejects.toMatchObject({status:403});
 });

 it('counts for the event overview only the late scores this official can open',async()=>{
  const f=await submissionFixture('double'),count=async(user=f.manager,scoring=true)=>(await readEventOverview(f.env,user,'north',scoring)).lateScores;
  expect(await count()).toBeUndefined();
  const first=f.op(['9']),late=f.op(['9','8','7'],first),other=f.op(['5'],null,{end:2});await f.revoke();await f.send(first,late,other);
  expect(await count()).toEqual({waiting:2,more:false});expect(await count(f.manager,false)).toBeUndefined();
  const blind:Grant={...f.grant,id:'blind',userId:f.manager.id,keeperId:f.manager.id,keeperName:f.manager.name,slot:'B',entryIds:['entry'],revoked:false};
  await f.seed([{collection:'grants',id:blind.id,before:null,body:blind}]);
  expect(await count()).toBeUndefined();expect(await count(f.owner)).toEqual({waiting:2,more:false});
  await f.edit<Grant>('grants','blind',grant=>({...grant,revoked:true}));
  await f.decide(f.choose(late.id,'dismissed'));expect(await count()).toEqual({waiting:1,more:false});
  narrow(f,['monitor']);expect(await count()).toBeUndefined();
 });

 it('leaves an active keeper’s own late scores to someone else, whether or not another keeper has scored',async()=>{
  const f=await submissionFixture('double');
  const own:Grant={...f.grant,id:'own',userId:f.manager.id,keeperId:f.manager.id,keeperName:f.manager.name,entryIds:['entry'],revoked:true};
  await f.seed([{collection:'grants',id:own.id,before:null,body:own}]);
  const late=f.op(['9'],null,{grantId:'own',keeperId:f.manager.id});
  expect((await receive(f.env,f.manager,late)).status).toBe('rejected');
  await f.edit<Grant>('grants','own',grant=>({...grant,revoked:false}));
  const hidden=async()=>{
   expect(await f.list()).toMatchObject({items:[],total:0,more:false,scoring:true});
   await expect(f.decide(f.choose(late.id,'dismissed'))).rejects.toMatchObject({status:403,message:'This score is unavailable for review.'});
  };
  await hidden();
  const theirs=f.op(['7']);expect((await f.send(theirs))[0].status).toBe('received');
  await hidden();expect(JSON.stringify(await f.list())).not.toContain('"7"');
  // Another official can decide it now, and this one can once their scoring ends.
  expect((await f.list(f.owner)).items.map(item=>item.id)).toEqual([late.id]);
  await f.edit<Grant>('grants','own',grant=>({...grant,revoked:true}));
  expect((await f.list()).items.map(item=>item.id)).toEqual([late.id]);
 });

 it('tells the scorer only what happened to their own edits',async()=>{
  const f=await submissionFixture(),first=f.op(['9']),last=f.op(['9','8'],first),waiting=f.op(['7'],null,{end:2});
  await f.revoke();await f.send(first,last,waiting);await f.decide(f.choose(last.id,'dismissed',[],'Wrong archer.'));
  const ids=[first.id,last.id,waiting.id,'unknown'],result=await submissionOutcomes(f.env,f.other,{operationIds:ids});
  expect(result.outcomes).toHaveLength(2);
  expect(result.outcomes).toEqual(expect.arrayContaining([first.id,last.id].map(operationId=>({operationId,submissionId:last.id,outcome:'dismissed',reason:'Wrong archer.',at:expect.any(String)}))));
  expect((await submissionOutcomes(f.env,f.manager,{operationIds:ids})).outcomes).toEqual([]);
  await expect(submissionOutcomes(f.env,f.other,{operationIds:Array(201).fill('x')})).rejects.toMatchObject({status:400});
  await expect(submissionOutcomes(f.env,f.other,{operationIds:ids,eventId:'north'})).rejects.toMatchObject({status:400});
 });

 it('serves the same rules over HTTP and counts only waiting scores in health',async()=>{
  const f=await submissionFixture(),first=f.op(['9']),last=f.op(['9','8'],first),other=f.op(['7'],null,{end:2});
  await f.revoke();await f.send(first,last,other);
  const app=new Hono<AppEnv>();let user=f.owner;app.use('*',async(c,next)=>{c.set('user',user);await next();});submissionRoutes(app);workflowRoutes(app);
  const health=async()=>await (await app.request('/api/health',{},f.env)).json() as Health;
  let report=await health();
  expect(report.waitingScores).toEqual([{eventId:'north',name:'North event',count:2}]);
  expect(report.alerts.find(alert=>alert.code==='RETAINED_SUBMISSIONS')?.message).toBe('2 scores weren’t accepted and need review.');
  const path='/api/event-management/north/operations/submissions',post=(body:unknown)=>app.request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},f.env);
  expect((await app.request(path,{},f.env)).status).toBe(200);
  expect((await app.request(path+'?entryId=entry',{},f.env)).status).toBe(400);
  for(const id of [last.id,other.id])expect((await post(f.choose(id,'dismissed'))).status).toBe(200);
  report=await health();
  expect(report.waitingScores).toEqual([]);expect(report.rejectedOperations).toBe(3);
  expect(report.alerts.some(alert=>alert.code==='RETAINED_SUBMISSIONS')).toBe(false);
  user=f.other;expect((await app.request(path,{},f.env)).status).toBe(403);
 });
});

describe('linked and awkward submissions',()=>{
 it('keeps a late child with its rejected parent instead of disputing the current score',async()=>{
  const f=await submissionFixture(),first=f.op(['9']),child=f.op(['9','8'],first);
  await f.revoke();await f.send(first);
  await f.revoke(false);
  const replacement=f.op(['10']);expect((await f.send(replacement))[0].status).toBe('received');
  // The phone still holds an edit that was blocked before it was ever sent.
  expect((await f.send(child))[0]).toMatchObject({status:'rejected',reason:'An earlier edit to this end is waiting for review. Work is retained for an official to review.'});
  expect((await f.score(first))!.body.conflict).toBeUndefined();
  const view=await f.list();expect(view.items).toEqual([expect.objectContaining({id:child.id,symbols:['9','8'],earlier:[['9']],why:'The scorer’s access had ended when this score arrived.'})]);
  await expect(f.decide(f.choose(first.id,'accepted',f.heads(view.items[0].current)))).rejects.toMatchObject({status:409,message:'A later edit to this score arrived. Review the latest arrows.'});
 });

 it('reviews a child that arrives after its parent was accepted as a new change',async()=>{
  const f=await submissionFixture(),first=f.op(['9']),child=f.op(['9','8'],first);
  await f.revoke();await f.send(first);await f.decide(f.choose(first.id,'accepted'));
  expect((await f.send(child))[0].status).toBe('rejected');
  const item=(await f.list()).items[0];
  expect(item).toMatchObject({id:child.id,follows:'accepted',earlierCount:0,current:[{revision:1,symbols:['9']}],acceptIssue:null});
  await f.decide(f.choose(child.id,'accepted',f.heads(item.current)));
  expect((await f.score(first))!.body).toMatchObject({revision:2,marks:child.marks});
  expect((await get<ScoreDecision>(f.db,1,'scoreDecisions',child.id))!.body.operationIds).toEqual([child.id]);
 });

 it('detects a child that arrives while the parent is being decided',async()=>{
  const f=await submissionFixture(),first=f.op(['9']),child=f.op(['9','8'],first);
  await f.revoke();await f.send(first);
  f.before(async()=>{await f.send(child);});
  await expect(f.decide(f.choose(first.id,'accepted'))).rejects.toMatchObject({status:409});
  expect(await f.score(first)).toBeNull();expect((await f.list()).items[0].id).toBe(child.id);
 });

 it('will not put two keepers in one slot',async()=>{
  const f=await submissionFixture(),late=f.op(['9','8','7']);await f.revoke();await f.send(late);
  const grant:Grant={...f.grant,id:'replacement',userId:f.owner.id,keeperId:f.owner.id,keeperName:f.owner.name,revoked:false};
  await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
  expect((await receive(f.env,f.owner,f.op(['10','10','10'],null,{grantId:grant.id,keeperId:f.owner.id}))).status).toBe('received');
  const item=(await f.list()).items[0];
  expect(item.current).toEqual([expect.objectContaining({keeper:f.owner.name,symbols:['10','10','10'],total:30})]);
  expect(item.acceptIssue).toBe('Another keeper has scored this end. If these arrows are right, correct that score first, then dismiss this one.');
  await expect(f.decide(f.choose(late.id,'accepted',f.heads(item.current)))).rejects.toMatchObject({status:409,message:item.acceptIssue});
  await f.decide(f.choose(late.id,'dismissed',f.heads(item.current)));
 });

 it('sends a published round back to review when a late score is accepted',async()=>{
  const f=await submissionFixture(),late=f.op(['9','8','7']);await f.revoke();
  const publication={at:'2026-12-20T12:00:00.000Z',actorId:f.owner.id,revision:1};
  await f.edit<Round>('rounds','late',round=>({...round,status:'closed',sealedAt:publication.at,publication:{...publication,snapshotId:'snapshot'}}));
  await f.edit<Event>('events','north',event=>({...event,status:'published',publication}));
  await f.send(late);
  expect((await f.list()).items[0]).toMatchObject({published:true,acceptIssue:null});
  const second=f.op(['7'],null,{end:2});await f.send(second);await f.decide(f.choose(second.id,'dismissed'));
  expect((await f.round()).status).toBe('closed');expect((await f.round()).publication).toBeDefined();
  await f.decide(f.choose(late.id,'accepted'));
  expect(await f.round()).toMatchObject({status:'open'});expect((await f.round()).publication).toBeUndefined();
  const event=(await get<Event>(f.db,1,'events','north'))!.body;expect(event.status).toBe('review');expect(event.publication).toBeUndefined();
 });

 it('explains what cannot be accepted and still allows it to be dismissed',async()=>{
  const f=await submissionFixture();
  const stranger=f.op(['9'],null,{keeperId:'someone-else'}),bad=f.op(['9','8','7','6'],null,{end:2}),far=f.op(['9'],null,{end:9});
  await f.revoke();await f.send(stranger,bad,far);
  const items=(await f.list()).items,issue=(id:string)=>items.find(item=>item.id===id)!.acceptIssue;
  expect(issue(stranger.id)).toBe('This score doesn’t match the scorer’s assignment.');
  expect(issue(bad.id)).toBe('The arrows don’t fit this round.');expect(issue(far.id)).toBe('The arrows don’t fit this round.');
  for(const id of [stranger.id,bad.id,far.id]){await expect(f.decide(f.choose(id,'accepted'))).rejects.toMatchObject({status:409});await f.decide(f.choose(id,'dismissed'));}
  expect((await f.list()).total).toBe(0);
 });

 it('asks for conflicting edits to be settled first',async()=>{
  const f=await submissionFixture(),online=f.op(['9']);await f.send(online);
  const late=f.op(['9','8'],online);await f.revoke();await f.send(late);
  await f.edit<ScoreEnd>('scores',(await f.score(online))!.id,score=>({...score,conflict:true}));
  expect((await f.list()).items[0]).toMatchObject({current:[{conflict:true}],acceptIssue:'This end has conflicting edits. Settle them in Corrections first.'});
 });

 it('pages a long offline session in shooting order',async()=>{
  const f=await submissionFixture();await f.revoke();
  // Two archers, ten devices' worth of separate edits for each of four ends.
  for(const entryId of ['second','entry'])for(let end=1;end<=4;end++)for(let device=0;device<3;device++)await f.send(f.op(['9'],null,{entryId,end,deviceId:'phone-'+device}));
  const first=await f.list(),rest=await f.list(f.manager,{offset:'20'});
  expect(first).toMatchObject({total:24,more:true,offset:0});expect(first.items).toHaveLength(20);
  expect(rest).toMatchObject({total:24,more:false,offset:20});expect(rest.items).toHaveLength(4);
  expect(first.items.slice(0,12).every(item=>item.archer==='Synthetic Archer')).toBe(true);
  expect(new Set([...first.items,...rest.items].map(item=>item.id)).size).toBe(24);
 });

 it('refers to an unsynced order setting only when the server holds it',async()=>{
  const f=await submissionFixture(),orderDeclaration={recordId:'order-record:missing',declarationId:crypto.randomUUID()};
  const late=f.op(['9'],null,{orderDeclaration});await f.revoke();await f.send(late);await f.decide(f.choose(late.id,'accepted'));
  const score=(await f.score(late))!.body;expect(score.orderKnown).toBe(true);expect(score.orderDeclaration).toBeUndefined();
  expect(JSON.parse(operationRow(f,late.id).body).orderDeclaration).toEqual(orderDeclaration);
 });
});

describe('what an official may accept',()=>{
 it('never moves late arrows to another shooting setup',async()=>{
  const f=await submissionFixture();await f.setups();
  const online=f.op(['9'],null,{laneVisitId:'near'});expect((await f.send(online))[0].status).toBe('received');
  const late=f.op(['9','8'],online,{laneVisitId:'far'});
  expect((await f.send(late))[0]).toMatchObject({status:'rejected',reason:expect.stringContaining('captured assignment')});
  const item=(await f.list()).items[0],before=await f.score(online);
  // Both setups are on screen, so the refusal can be checked.
  expect(item).toMatchObject({why:'The shooting setup had changed.',setup:'50 m · 40cm',current:[{setup:'Target 4 · 18 m · 40cm'}],
   acceptIssue:'The shooting setup is different from the current score. If these arrows are right, correct that score first, then dismiss this one.'});
  await expect(f.decide(f.choose(late.id,'accepted',f.heads(item.current)))).rejects.toMatchObject({status:409,message:item.acceptIssue});
  expect(await f.score(online)).toEqual(before);
  // A missing setup is a difference too.
  const bare=f.op(['9','7'],online);await f.send(bare);
  expect((await f.list()).items.find(row=>row.id===bare.id)).toMatchObject({setup:null,acceptIssue:item.acceptIssue});
  await f.decide(f.choose(late.id,'dismissed',f.heads(item.current)));
 });

 it('flags a new score captured on a setup that end does not use',async()=>{
  const f=await submissionFixture();await f.setups();
  const wrong=f.op(['9'],null,{laneVisitId:'far'}),right=f.op(['8'],null,{laneVisitId:'far',end:3});
  await f.revoke();await f.send(wrong,right);
  const items=(await f.list()).items;
  expect(items.map(item=>[item.end,item.setup,item.setupReview])).toEqual([[1,'50 m · 40cm',true],[3,'50 m · 40cm',false]]);
  for(const op of [wrong,right])await f.decide(f.choose(op.id,'accepted'));
  expect((await f.score(wrong))!.body).toMatchObject({laneVisitId:'far',contextReview:{expectedVisitId:'near'}});
  expect((await f.score(right))!.body.contextReview).toBeUndefined();
 });

 it('refuses a card entered by the keeper of the other record, whatever happens to that assignment',async()=>{
  const f=await submissionFixture('double'),{source}=await f.paper(),late=f.op(['9','8','7'],null,source);
  expect((await f.send(late))[0]).toMatchObject({status:'rejected',reason:'A keeper cannot enter the other record. Work is retained for an official to review.'});
  const issue='This person also kept the other record. Someone else must enter this card.';
  const refused=async()=>{
   expect((await f.list()).items).toEqual([expect.objectContaining({id:late.id,why:'The scorer was also keeping the other record.',acceptIssue:issue})]);
   const before=f.counts();await expect(f.decide(f.choose(late.id,'accepted'))).rejects.toMatchObject({status:409,message:issue});expect(f.counts()).toEqual(before);
  };
  await refused();
  await f.revoke();await refused();
  await f.edit<Grant>('grants',f.grant.id,grant=>({...grant,entryIds:['second']}));await refused();
  await f.decide(f.choose(late.id,'dismissed'));
 });

 it('recognizes the same person behind a linked archer profile or a moved card',async()=>{
  const f=await submissionFixture('double'),{source}=await f.paper(f.manager.id),late=f.op(['9'],null,source);
  await f.edit<Grant>('grants','paper',grant=>({...grant,revoked:true}));expect((await receive(f.env,f.manager,late)).status).toBe('rejected');
  expect((await f.list(f.owner)).items[0].acceptIssue).toBeNull();
  // The digital keeper of A is the archer named on card B.
  const link=(user:string,person:string)=>f.sql.prepare('INSERT INTO archer_profiles(person_id,user_id,generation,code) VALUES(?,?,1,?)').run(person,user,person);
  link(f.other.id,'paper-keeper');
  expect((await f.list(f.owner)).items[0].acceptIssue).toBe('This person also kept the other record. Someone else must enter this card.');
  f.sql.exec('DELETE FROM archer_profiles');expect((await f.list(f.owner)).items[0].acceptIssue).toBeNull();
  // Linking the account while the decision commits stops it.
  f.before(async()=>{link(f.other.id,'paper-keeper');});
  await expect(f.decide(f.choose(late.id,'accepted'),f.owner)).rejects.toMatchObject({status:409});
  expect(await f.score(late)).toBeNull();f.sql.exec('DELETE FROM archer_profiles');
  // A reassigned card leaves a score without any assignment for this archer.
  const head:ScoreEnd={id:'moved-card',eventId:'north',roundId:'late',entryId:'entry',keeperId:f.manager.id,keeperName:'Moved keeper',slot:'A',end:2,marks:[],revision:1,lastOperationId:'moved',orderKnown:false,outOfOrder:false,source:'paper',actorId:f.owner.id,clientAt:late.clientAt,receivedAt:late.clientAt};
  await f.seed([{collection:'scores',id:head.id,before:null,body:head}]);
  expect((await f.list(f.owner)).items[0].acceptIssue).toBe('This person also kept the other record. Someone else must enter this card.');
 });

 it('checks the original page again before accepting a card score',async()=>{
  const f=await submissionFixture('double'),{source}=await f.paper(f.manager.id),late=f.op(['9'],null,source);
  await f.edit<Grant>('grants','paper',grant=>({...grant,revoked:true}));await receive(f.env,f.manager,late);
  const pages=(status:string)=>f.edit<{pages:object[]}>('evidence','card',card=>({...card,pages:card.pages.map(page=>({...page,status}))}));
  await pages('unassigned');
  await expect(f.decide(f.choose(late.id,'accepted'),f.owner)).rejects.toMatchObject({status:409,message:'This paper score can’t be accepted. Bind the original paper page to this round, entry and keeper slot first.'});
  expect(await f.score(late)).toBeNull();
  await pages('bound');await f.decide(f.choose(late.id,'accepted'),f.owner);
  expect((await f.score(late))!.body).toMatchObject({evidenceId:'card',marks:late.marks});
 });

 it('will not replace a stored record the official was not shown',async()=>{
  const f=await submissionFixture('double'),late=f.op(['9','8','7']);await f.revoke();await f.send(late);
  // The record key has no slot, so this same keeper’s Record B shares it.
  const id=scoreRecordKey(late),head:ScoreEnd={id,eventId:'north',roundId:'late',entryId:'entry',keeperId:f.other.id,keeperName:f.other.name,slot:'B',end:1,marks:[{id:'unseen',symbol:'X'}],revision:1,lastOperationId:'unseen',orderKnown:true,outOfOrder:false,source:'digital',actorId:f.other.id,clientAt:late.clientAt,receivedAt:late.clientAt};
  await f.seed([{collection:'scores',id,before:null,body:head}]);
  const before=await f.score(late),item=(await f.list()).items[0],issue='This scorer’s other record is stored for this end. Correct that score instead.';
  expect(item).toMatchObject({current:[],acceptIssue:issue});
  await expect(f.decide(f.choose(late.id,'accepted'))).rejects.toMatchObject({status:409,message:issue});
  expect(await f.score(late)).toEqual(before);await f.decide(f.choose(late.id,'dismissed'));
 });

 it('says when an end is unfinished, because more arrows may still be on the phone',async()=>{
  const f=await submissionFixture();await f.revoke();await f.send(f.op(['9']),f.op(['9','8','7'],null,{end:2}),f.op(['9','8','7','6'],null,{end:3}));
  expect((await f.list()).items.map(item=>item.unfinished)).toEqual([{arrows:1,of:3},null,null]);
 });
});

describe('what an active keeper can infer',()=>{
 it('gives the same counts on every page and whatever anyone else scores',async()=>{
  const f=await submissionFixture('double');
  const own:Grant={...f.grant,id:'own',userId:f.manager.id,keeperId:f.manager.id,keeperName:f.manager.name,entryIds:['entry'],revoked:true};
  await f.seed([{collection:'grants',id:own.id,before:null,body:own}]);
  // 24 of this official’s own ends and 22 from someone else for another archer.
  for(let n=0;n<24;n++)await receive(f.env,f.manager,f.op(['9'],null,{grantId:'own',keeperId:f.manager.id,end:n%4+1,deviceId:'own-'+n}));
  await f.revoke();for(let n=0;n<22;n++)await f.send(f.op(['8'],null,{entryId:'second',end:n%4+1,deviceId:'other-'+n}));
  expect([(await f.list()).total,(await f.list(f.manager,{offset:'40'})).total]).toEqual([46,46]);
  await f.edit<Grant>('grants','own',grant=>({...grant,revoked:false}));
  const pages=async()=>{const rows=[];for(const offset of ['0','20'])rows.push(await f.list(f.manager,{offset}));return rows;};
  const quiet=await pages();
  expect(quiet.map(page=>[page.items.length,page.total,page.more])).toEqual([[20,22,true],[2,22,false]]);
  expect(quiet.flatMap(page=>page.items).every(item=>item.archer==='Second Archer')).toBe(true);
  // Another keeper scores three of those ends in the same slot, and one in the other.
  await f.revoke(false);
  for(let end=1;end<=3;end++)expect((await f.send(f.op(['7'],null,{end})))[0].status).toBe('received');
  await f.revoke();await f.send(f.op(['7'],null,{end:4,deviceId:'late'}));
  const counts=(rows:Awaited<ReturnType<typeof pages>>)=>rows.map(({revision,...page})=>page);
  expect(counts(await pages())).toEqual(counts(quiet));
 });
});

describe('grouping kept edits',()=>{
 const edit=(id:string,predecessorId:string|null,baseRevision:number,patch={})=>({id,predecessorId,baseRevision,actorId:'a',deviceId:'d',eventId:'e',entryId:'x',keeperId:'a',slot:'A' as 'A'|'B',end:1,...patch});
 const ids=(rows:ReturnType<typeof edit>[])=>keptChains(rows).map(chain=>chain.map(row=>row.id));
 it('joins only true predecessors from the same device and record',()=>{
  expect(ids([edit('3','2',2),edit('1',null,0),edit('2','1',1)])).toEqual([['1','2','3']]);
  for(const patch of [{end:2},{actorId:'b'},{deviceId:'z'},{keeperId:'b'},{baseRevision:5},{slot:'B' as const}])expect(ids([edit('1',null,0),{...edit('2','1',1),...patch}])).toHaveLength(2);
  expect(ids([edit('2','gone',1)])).toEqual([['2']]);
 });
 it('uses plain reasons',()=>{expect(keptReason('This event requires the formal correction path.')).toBe('The results were already closed or published.');expect(keptReason('This round is closed. An organizer can still correct its scores.')).toBe('The results were already closed or published.');expect(keptReason('Something new.')).toBe('Something new.');});
});

