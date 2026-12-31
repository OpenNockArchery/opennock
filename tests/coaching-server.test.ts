import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {afterEach,describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {evaluateGoal,type GoalDefinition,type Note} from '../src/domain/coaching';
import type {Grant,Round,ScoreEnd,User,LaneVisit,Person} from '../src/domain/types';
import {filterBootstrap,rawBootstrap} from '../src/server/access';
import {saveNote,saveGoal,declareActivity,saveGoalEvidence} from '../src/server/coaching';
import {commit,get,list,site,type Change,type Env} from '../src/server/db';
import {prepareRoundLaneVisits} from '../src/server/round-lanes';
import {loadRound} from '../src/server/rounds';
import {workflowRoutes} from '../src/server/workflows';
import type {AppEnv} from '../src/server/index';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);for(const file of ['0001_initial.sql','0002_operation_journal.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>)|undefined;
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){if(values.length>100)throw Error('Too many D1 parameters');return new Statement(this.query,values);}async first(){return sql.prepare(this.query).get(...this.values)??null;}async all(){return {results:sql.prepare(this.query).all(...this.values)};}}
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const before=beforeBatch;beforeBatch=undefined;if(before)await before();sql.exec('BEGIN');try{const result=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');return result;}catch(e){sql.exec('ROLLBACK');throw e;}}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},coach:User={id:'coach',name:'Coach',email:'coach@example.test',roles:['coach']},guardian:User={id:'guardian',name:'Guardian',email:'guardian@example.test',roles:['participant']},stranger:User={id:'stranger',name:'Stranger',email:'stranger@example.test',roles:['coach']};
 for(const user of [owner,coach,guardian,stranger])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 const sample=createSampleData('coaching'),event={...sample.events[0],status:'active' as const},entry={...sample.entries[0],groupId:null,laneId:null,unit:'m' as const,face:'40 cm'},person={...sample.people[0],id:entry.archerId,coachIds:[coach.id],guardianIds:[guardian.id]},preset={...sample.presets[0],ends:1,arrowsPerEnd:1,distance:entry.distance,face:entry.face};
 const round:Round={id:event.id,eventId:event.id,name:'Round 1',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',sealedAt:'2026-11-21T10:00:00.000Z',policyDeclarations:[{id:'policy',kind:'initial',policy:'single',scope:'whole-round',effectiveAt:'2026-11-21T10:00:00.000Z',actorId:owner.id}]};
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await save([{collection:'events',id:event.id,before:null,body:event},{collection:'entries',id:entry.id,before:null,body:entry},{collection:'people',id:person.id,before:null,body:person},{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},{collection:'rounds',id:round.id,before:null,body:round}]);
 const scope={eventId:event.id,roundId:round.id,entryId:entry.id},state=await site(db),context=(await loadRound(db,state,scope))!;
 await save(await prepareRoundLaneVisits(db,state,context,[entry.id],owner));const visit=(await list<LaneVisit>(db,1,'laneVisits'))[0];
 const score:ScoreEnd={id:'score-1',...scope,policyDeclarationId:'policy',keeperId:'keeper',keeperName:'Keeper',slot:'A',end:1,marks:[{id:'arrow-1',symbol:'9'}],revision:1,lastOperationId:'score-command',orderKnown:false,outOfOrder:false,source:'digital',actorId:'keeper',clientAt:'2026-11-21T10:00:00.000Z',receivedAt:'2026-11-21T10:00:01.000Z',laneVisitId:visit.id};await save([{collection:'scores',id:score.id,before:null,body:score}]);
 const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',owner);await next();});app.onError(e=>e instanceof HTTPException?e.getResponse():new Response('Unexpected error',{status:500}));workflowRoutes(app);
 const post=(path:string,body:unknown)=>app.request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},env);
 const data=(user=owner)=>site(db).then(state=>rawBootstrap(db,state,user));
 const activity=async(environment:'practice'|'competition'|'unknown'='practice',previousId:string|null=null)=>({id:crypto.randomUUID(),eventId:event.id,roundId:round.id,environment,occurredOn:'2026-11-21',reason:'Organizer confirms actual activity.',expectedPreviousId:previousId,expectedRevision:(await site(db)).revision});
 const definition:GoalDefinition={type:'score',target:9,startsOn:'2026-11-01',due:'2026-11-30',text:'A comparable round',criteria:{presetId:preset.id,presetVersion:preset.version,bow:entry.bow,distance:entry.distance,unit:entry.unit,face:entry.face,environments:['practice','competition'],doubleOnly:false}};
 const goalInput=(overrides:Partial<GoalDefinition>={})=>({id:'goal',commandId:crypto.randomUUID(),expectedVersion:0,archerId:person.id,...definition,...overrides});
 const noteInput=(id='note')=>({id,commandId:crypto.randomUUID(),expectedVersion:0,...scope,end:1,kind:'observation' as const,text:'Observe release timing without diagnosis.'});
 const revoke=async()=>{const before=(await get<Person>(db,1,'people',person.id))!;await save([{collection:'people',id:person.id,before,body:{...before.body,coachIds:[],guardianIds:[]}}]);};
 return {sql,db,env,owner,coach,guardian,stranger,event,entry,person,preset,round,score,scope,save,post,data,activity,goalInput,noteInput,revoke,beforeNextCommit:(callback:()=>Promise<void>)=>{beforeBatch=callback;}};
}

describe('durable coaching workflows',()=>{
 it('requires stable write command identities before accepting notes or goals',async()=>{
  const f=await fixture(),{commandId:noteCommand,...note}=f.noteInput(),{commandId:goalCommand,...goal}=f.goalInput();
  await expect(saveNote(f.env,f.coach,note)).rejects.toMatchObject({status:400});await expect(saveGoal(f.env,f.coach,goal)).rejects.toMatchObject({status:400});
  expect(await list(f.db,1,'notes')).toHaveLength(0);expect(await list(f.db,1,'goals')).toHaveLength(0);
 });
 it('evaluates received single practice and published competition, then recomputes corrections without rewriting note context',async()=>{
  const f=await fixture();const activity=await declareActivity(f.env,f.owner,await f.activity()),{goal}=await saveGoal(f.env,f.coach,f.goalInput()),{note}=await saveNote(f.env,f.coach,f.noteInput());
  expect(evaluateGoal(goal,await f.data())).toMatchObject({status:'achieved',value:9});expect(note.history![0].context).toMatchObject({total:9,scoreRefs:[{id:f.score.id,revision:1}],activityDeclarationId:activity.declaration.id});
  expect(evaluateGoal(goal,filterBootstrap(await f.data(f.guardian),f.guardian)).value).toBe(9);
  await declareActivity(f.env,f.owner,await f.activity('competition',activity.declaration.id));expect(evaluateGoal(goal,await f.data()).value).toBeNull();
  expect((await f.post('/api/publish',f.scope)).status).toBe(400); // Publication strictly accepts event and round, not an entry.
  expect((await f.post('/api/publish',{eventId:f.event.id,roundId:f.round.id})).status).toBe(200);expect(evaluateGoal(goal,await f.data()).value).toBe(9);
  const corrected=await f.post('/api/corrections',{operationId:'correction',scoreId:f.score.id,expectedRevision:1,marks:[{id:'arrow-1',symbol:'8'}],orderKnown:false,outOfOrder:false,reason:'Reviewed original card.'});expect(corrected.status).toBe(200);
  expect(evaluateGoal(goal,await f.data()).value).toBeNull();expect((await get<Note>(f.db,1,'notes',note.id))!.body.history![0].context).toEqual(note.history![0].context);
  expect((await f.post('/api/publish',{eventId:f.event.id,roundId:f.round.id})).status).toBe(200);expect(evaluateGoal(goal,await f.data())).toMatchObject({status:'in-progress',value:8});expect(evaluateGoal(goal,await f.data()).included[0].scoreRefs).toEqual([{id:'score-1',revision:2}]);
 });
 it('replays exact note commands, rejects stale drafts and context edits, and retains named authors through profile changes',async()=>{
  const f=await fixture(),input=f.noteInput();f.beforeNextCommit(async()=>{await saveNote(f.env,f.coach,input);});const first=await saveNote(f.env,f.coach,input);expect(await saveNote(f.env,f.coach,input)).toEqual(first);expect((await list<Note>(f.db,1,'notes'))[0].history).toHaveLength(1);
  const edit={...input,commandId:'amend-note',expectedVersion:1,text:'Clarified observation.',reason:'Clarify the original language.'};
  const second=await saveNote(f.env,{...f.coach,name:'Renamed Coach'},edit);expect(second.note.authorName).toBe('Coach');expect(second.note.history![1].actorName).toBe('Renamed Coach');expect(second.note.history![0]).toEqual(first.note.history![0]);
  await expect(saveNote(f.env,f.coach,{...edit,commandId:'stale-edit'})).rejects.toMatchObject({status:409});
  await expect(saveNote(f.env,f.coach,{...edit,text:'Changed retry content.'})).rejects.toMatchObject({status:409});
  await expect(saveNote(f.env,f.owner,{...edit,commandId:'other-author',expectedVersion:2})).rejects.toMatchObject({status:403});
  await expect(saveNote(f.env,f.coach,{...edit,commandId:'different-end',expectedVersion:2,end:null})).rejects.toMatchObject({status:403});
  expect((await saveNote(f.env,f.coach,input)).note.revision).toBe(2);await f.revoke();await expect(saveNote(f.env,f.coach,input)).rejects.toMatchObject({status:403});
 });
 it('keeps goal definitions and explicit process evidence versioned without double counting retries or retractions',async()=>{
  const f=await fixture(),input=f.goalInput({type:'process',target:3,criteria:undefined,activitySource:'declared',unit:'routines'});f.beforeNextCommit(async()=>{await saveGoal(f.env,f.coach,input);});const original=await saveGoal(f.env,f.coach,input);expect(await saveGoal(f.env,f.coach,input)).toEqual(original);
  const evidence={id:'evidence',goalId:'goal',goalVersion:1,quantity:3,unit:'routines',occurredOn:'2026-11-21',text:'Three deliberate routines observed.',status:'confirmed' as const,reason:'Direct coaching observation.',expectedRevision:(await site(f.db)).revision};
  f.beforeNextCommit(async()=>{await saveGoalEvidence(f.env,f.guardian,evidence);});const saved=await saveGoalEvidence(f.env,f.guardian,evidence);expect(await saveGoalEvidence(f.env,f.guardian,evidence)).toEqual(saved);expect(await list(f.db,1,'goalEvidence')).toHaveLength(1);expect(evaluateGoal(original.goal,await f.data())).toMatchObject({status:'achieved',value:3});
  const revised=await saveGoal(f.env,{...f.coach,name:'Renamed Coach'},{...input,commandId:'goal-revision',expectedVersion:1,target:4,reason:'Increase target after reviewing progress.'});expect(revised.goal.authorName).toBe('Coach');expect(revised.goal.history![1].actorName).toBe('Renamed Coach');expect(evaluateGoal(revised.goal,await f.data())).toMatchObject({status:'in-progress',value:3});
  await expect(saveGoal(f.env,f.coach,{...input,commandId:'stale-goal'})).rejects.toMatchObject({status:409});
  await expect(saveGoal(f.env,f.coach,{...input,commandId:'change-unit',expectedVersion:2,unit:'sessions',reason:'Wrong kind.'})).rejects.toMatchObject({status:400});
  const retract={...evidence,id:'retraction',rootId:'evidence',previousId:'evidence',goalVersion:2,status:'retracted' as const,reason:'Withdraw mistaken observation.',expectedRevision:(await site(f.db)).revision};
  await expect(saveGoalEvidence(f.env,f.coach,retract)).rejects.toMatchObject({status:403});await saveGoalEvidence(f.env,f.guardian,retract);expect(evaluateGoal(revised.goal,await f.data())).toMatchObject({status:'no-data',value:null});expect(await list(f.db,1,'goalEvidence')).toHaveLength(2);
 });
 it('serializes activity revisions and validates dates, sources, units and current versions',async()=>{
  const f=await fixture(),input=await f.activity();f.beforeNextCommit(async()=>{await declareActivity(f.env,f.owner,input);});const first=await declareActivity(f.env,f.owner,input);expect(await declareActivity(f.env,f.owner,input)).toEqual(first);expect(await list(f.db,1,'activityDeclarations')).toHaveLength(1);
  await expect(declareActivity(f.env,f.coach,await f.activity())).rejects.toMatchObject({status:403});await expect(declareActivity(f.env,f.owner,{...await f.activity('practice',first.declaration.id),occurredOn:'2026-02-30'})).rejects.toMatchObject({status:400});
  await expect(declareActivity(f.env,f.owner,await f.activity('practice'))).rejects.toMatchObject({status:409});
  await expect(saveGoal(f.env,f.coach,f.goalInput({startsOn:'2026-12-01'}))).rejects.toMatchObject({status:400});
  await saveGoal(f.env,f.coach,f.goalInput({type:'activity',target:2,criteria:undefined,activitySource:'declared',unit:'sessions'}));
  const evidence={id:'bad-evidence',goalId:'goal',goalVersion:1,quantity:1,unit:'sessions',occurredOn:'2026-11-21',text:'Attended session.',status:'confirmed',reason:'Direct observation.',expectedRevision:(await site(f.db)).revision};
  for(const change of [{goalVersion:2},{unit:'points'},{quantity:0},{occurredOn:'2026-02-30'}])await expect(saveGoalEvidence(f.env,f.guardian,{...evidence,...change})).rejects.toBeInstanceOf(HTTPException);
  expect(await list(f.db,1,'goalEvidence')).toHaveLength(0);
 });
 it('rejects relationship revocation and restore races before durable coaching effects',async()=>{
  for(const kind of ['note','goal','evidence'] as const){const f=await fixture();if(kind==='evidence')await saveGoal(f.env,f.coach,f.goalInput({type:'process',criteria:undefined,activitySource:'declared',unit:'routines'}));
   const evidence={id:'evidence',goalId:'goal',goalVersion:1,quantity:1,unit:'routines',occurredOn:'2026-11-21',text:'Observed.',status:'confirmed',reason:'Observed directly.',expectedRevision:(await site(f.db)).revision};
   f.beforeNextCommit(f.revoke);await expect(kind==='note'?saveNote(f.env,f.coach,f.noteInput()):kind==='goal'?saveGoal(f.env,f.coach,f.goalInput()):saveGoalEvidence(f.env,f.coach,evidence)).rejects.toMatchObject({status:403});
   expect(await list(f.db,1,kind==='note'?'notes':kind==='goal'?'goals':'goalEvidence')).toHaveLength(0);
  }
  const f=await fixture();f.beforeNextCommit(async()=>{f.sql.prepare('UPDATE site SET generation=generation+1').run();});await expect(saveNote(f.env,f.coach,f.noteInput())).rejects.toMatchObject({status:409});expect(await list(f.db,1,'notes')).toHaveLength(0);
 });
 it('does not replay private history after membership removal or a new independent keeper assignment',async()=>{
  const f=await fixture(),input=f.noteInput();await saveNote(f.env,f.coach,input);const before=(await get<Round>(f.db,1,'rounds',f.round.id))!;
  const grant:Grant={id:'blind-coach',eventId:f.event.id,roundId:f.round.id,entryIds:[f.entry.id],userId:f.coach.id,keeperId:f.coach.id,keeperName:f.coach.name,slot:'A',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  await f.save([{collection:'rounds',id:f.round.id,before,body:{...before.body,policyDeclarations:[{...before.body.policyDeclarations[0],policy:'double'}]}},{collection:'grants',id:grant.id,before:null,body:grant}]);await expect(saveNote(f.env,f.coach,input)).rejects.toMatchObject({status:403});
  const other=await fixture(),command=other.goalInput();await saveGoal(other.env,other.coach,command);other.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(other.coach.id);await expect(saveGoal(other.env,other.coach,command)).rejects.toMatchObject({status:403});
 });
 it('upgrades a legacy note with a maximum-length identity without inventing old score context',async()=>{
  const f=await fixture(),legacy:Note={id:'n'.repeat(200),...f.scope,end:1,authorId:f.coach.id,authorName:f.coach.name,text:'Original historical note.',createdAt:'2026-11-01T00:00:00.000Z',updatedAt:'2026-11-02T00:00:00.000Z'};await f.save([{collection:'notes',id:legacy.id,before:null,body:legacy}]);
  const {note}=await saveNote(f.env,f.coach,{...f.noteInput(legacy.id),expectedVersion:1,text:'Clarified original note.',reason:'Clarify historical wording.'});expect(note.history).toHaveLength(2);expect(note.history![0]).toMatchObject({version:1,text:legacy.text,context:{total:null,sourceRevision:0,scoreRefs:[]}});expect(note.history![1].context.total).toBe(9);
 });
});
