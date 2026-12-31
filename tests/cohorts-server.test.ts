import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {Person,User,Cohort} from '../src/domain/types';
import type {ComparisonViewDefinition} from '../src/domain/cohorts';
import {defaultAnalysisMetrics} from '../src/domain/analysis';
import {comparisonViewDefinitionSchema} from '../src/server/cohorts-schema';
import {canCoach,filterBootstrap,rawBootstrap} from '../src/server/access';
import {saveCohort,declareMembership,saveComparisonView} from '../src/server/cohorts';
import {commit,get,list,site,type Change,type Env} from '../src/server/db';
const databases:DatabaseSync[]=[];
afterEach(()=>databases.splice(0).forEach(db=>db.close()));
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);for(const file of ['0001_initial.sql','0002_operation_journal.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>)|undefined;
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter bound');return new Statement(this.query,values);}async first(){return sql.prepare(this.query).get(...this.values)??null;}async all(){return {results:sql.prepare(this.query).all(...this.values)};}}
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const hook=beforeBatch;beforeBatch=undefined;if(hook)await hook();sql.exec('BEGIN');try{const result=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');return result;}catch(e){sql.exec('ROLLBACK');throw e;}}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},coach:User={id:'coach',name:'Coach',email:'coach@example.test',roles:['coach']},other:User={id:'other',name:'Other',email:'other@example.test',roles:['coach']};
 for(const user of [owner,coach,other]){sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(user.id,user.name,user.email,0,0);}
 const sample=createSampleData('cohorts'),person={...sample.people[0],coachIds:[coach.id]},outsider={...sample.people[1],coachIds:[]},preset=sample.presets[0];
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await save([{collection:'people',id:person.id,before:null,body:person},{collection:'people',id:outsider.id,before:null,body:outsider},{collection:'presets',id:preset.id+'@'+preset.version,before:null,body:preset}]);
 const data=(user=owner)=>site(db).then(state=>rawBootstrap(db,state,user));
 const cohortInput={id:'cohort',commandId:'create-cohort',expectedVersion:0,name:'Club team',archerIds:[person.id],coachIds:[coach.id]};
 const membership=async(id='join',effectiveOn='2026-11-01',member=true,expectedPreviousId:string|null=null)=>({id,cohortId:'cohort',archerId:person.id,effectiveOn,member,expectedPreviousId,expectedRevision:(await site(db)).revision,reason:'Reviewed dated team roster.'});
 const definition:ComparisonViewDefinition={population:{kind:'archers',archerIds:[person.id]},from:'2026-11-01',to:'2026-11-30',setup:{presetId:preset.id,presetVersion:preset.version,bow:'Recurve',distance:18,unit:'m',face:'40 cm'},metrics:{algorithmVersion:'1',earlierPosition:1,laterPosition:3,openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:false,precision:2},includeProvisional:false,doubleOnly:false,selection:{kind:'matching'},display:{tab:'archers',sort:'date-desc',columns:['total','coverage']}};
 const viewInput={id:'view',commandId:'create-view',expectedVersion:0,name:'November comparison',definition};
 return {sql,db,env,owner,coach,other,person,outsider,preset,save,data,cohortInput,membership,definition,viewInput,beforeNextCommit:(hook:()=>Promise<void>)=>{beforeBatch=hook;}};
}
describe('effective cohorts and saved comparison workflows',()=>{
 it('retains the original v1 serialization used by durable command fingerprints',async()=>{
  const f=await fixture();expect(JSON.stringify(comparisonViewDefinitionSchema.parse(f.definition))).toBe(JSON.stringify(f.definition));
 });
 it('separates current coaching authority from dated membership and replays exact metadata commands',async()=>{
  const f=await fixture();await expect(saveCohort(f.env,f.owner,{...f.cohortInput,id:' team '})).rejects.toMatchObject({status:400});f.beforeNextCommit(async()=>{await saveCohort(f.env,f.owner,f.cohortInput);});const saved=await saveCohort(f.env,f.owner,f.cohortInput);expect(await saveCohort(f.env,f.owner,f.cohortInput)).toEqual(saved);expect(saved.cohort.history).toHaveLength(1);
  await declareMembership(f.env,f.owner,{...await f.membership(),archerId:f.outsider.id});const data=await f.data();expect(canCoach(f.coach,f.outsider,data)).toBe(false);expect(filterBootstrap(data,f.coach).cohortMemberships).toHaveLength(0);
  await expect(saveCohort(f.env,f.coach,f.cohortInput)).rejects.toMatchObject({status:403});await expect(saveCohort(f.env,f.owner,{...f.cohortInput,name:'Changed retry'})).rejects.toMatchObject({status:409});
  const revised=await saveCohort(f.env,f.owner,{...f.cohortInput,commandId:'scope-revised',expectedVersion:1,name:'Renamed club',archerIds:[],reason:'Separate explicit access from historical membership.'});expect(revised.cohort.history).toHaveLength(2);expect(revised.cohort.history![0]).toEqual(saved.cohort.history![0]);
 });
 it('serializes membership declarations, retains prior dates and does not duplicate uncertain retries',async()=>{
  const f=await fixture();await saveCohort(f.env,f.owner,f.cohortInput);const input=await f.membership();f.beforeNextCommit(async()=>{await declareMembership(f.env,f.owner,input);});const first=await declareMembership(f.env,f.owner,input);expect(await declareMembership(f.env,f.owner,input)).toEqual(first);
  await expect(declareMembership(f.env,f.owner,{...input,effectiveOn:'2026-11-02'})).rejects.toMatchObject({status:409});
  await declareMembership(f.env,f.owner,await f.membership('leave','2026-11-20',false,'join'));
  await expect(declareMembership(f.env,f.owner,await f.membership('retroactive','2026-11-10',true,'leave'))).rejects.toMatchObject({status:400});
  await expect(declareMembership(f.env,f.owner,await f.membership('stale','2026-11-21',true,'join'))).rejects.toMatchObject({status:409});
  await expect(declareMembership(f.env,f.other,await f.membership('denied'))).rejects.toMatchObject({status:403});expect(await list(f.db,1,'cohortMemberships')).toHaveLength(2);
 });
 it('keeps saved comparison definitions author-private and rejects stale, unauthorized or changed retries',async()=>{
  const f=await fixture();f.beforeNextCommit(async()=>{await saveComparisonView(f.env,f.coach,f.viewInput);});const first=await saveComparisonView(f.env,f.coach,f.viewInput);expect(await saveComparisonView(f.env,f.coach,f.viewInput)).toEqual(first);
  const revised=await saveComparisonView(f.env,{...f.coach,name:'New display name'},{...f.viewInput,commandId:'revise-view',expectedVersion:1,name:'Defined recovery',reason:'Use a reviewed trigger.',definition:{...f.definition,metrics:{...f.definition.metrics,recoveryTrigger:5}}});expect(revised.view.history[0]).toEqual(first.view.history[0]);expect(revised.view.authorName).toBe('Coach');expect(revised.view.history[1].actorName).toBe('New display name');
  expect(filterBootstrap(await f.data(f.owner),f.owner).comparisonViews).toHaveLength(0);expect(filterBootstrap(await f.data(f.coach),f.coach).comparisonViews).toHaveLength(1);
  // Administrators can read the audit, so it says who saved and when, never what.
  const audited=f.sql.prepare("SELECT kind,actor_id,entry_id,before_json,after_json,reason FROM audit WHERE kind='coaching-comparison-saved'").all().map(row=>({...row}));
  expect(audited).toEqual([1,2].map(()=>({kind:'coaching-comparison-saved',actor_id:f.coach.id,entry_id:null,before_json:null,after_json:null,reason:null})));
  await expect(saveComparisonView(f.env,f.coach,{...f.viewInput,name:'Changed replay'})).rejects.toMatchObject({status:409});await expect(saveComparisonView(f.env,f.coach,{...f.viewInput,commandId:'stale'})).rejects.toMatchObject({status:409});
  await expect(saveComparisonView(f.env,f.owner,{...f.viewInput,commandId:'other',expectedVersion:2,reason:'Other author'})).rejects.toMatchObject({status:403});
  await expect(saveComparisonView(f.env,f.coach,{...f.viewInput,id:'unsafe',commandId:'unsafe',definition:{...f.definition,population:{kind:'archers',archerIds:[f.outsider.id]}}})).rejects.toMatchObject({status:403});
  const before=(await get<Person>(f.db,1,'people',f.person.id))!;await f.save([{collection:'people',id:f.person.id,before,body:{...before.body,coachIds:[]}}]);expect(filterBootstrap(await f.data(f.coach),f.coach).comparisonViews).toHaveLength(0);await expect(saveComparisonView(f.env,f.coach,f.viewInput)).rejects.toMatchObject({status:403});
 });
 it('rejects permission and restore races without durable effects',async()=>{
  const f=await fixture();f.beforeNextCommit(async()=>{const before=(await get<Person>(f.db,1,'people',f.person.id))!;await f.save([{collection:'people',id:f.person.id,before,body:{...before.body,coachIds:[]}}]);});await expect(saveComparisonView(f.env,f.coach,f.viewInput)).rejects.toMatchObject({status:403});expect(await list(f.db,1,'comparisonViews')).toHaveLength(0);
  const g=await fixture();await saveCohort(g.env,g.owner,g.cohortInput);const input=await g.membership();g.beforeNextCommit(async()=>{g.sql.exec('UPDATE site SET generation=generation+1');});await expect(declareMembership(g.env,g.owner,input)).rejects.toMatchObject({status:409});expect(await list(g.db,1,'cohortMemberships')).toHaveLength(0);
 });
 it('pins an explicit compatibility round so its saved relationship can restore',async()=>{
  const f=await fixture(),sample=createSampleData('cohorts'),event={...sample.events[0],presetId:f.preset.id,presetVersion:f.preset.version,status:'draft'},entry={...sample.entries[0],eventId:event.id,archerId:f.person.id};
  await f.save([{collection:'events',id:event.id,before:null,body:event},{collection:'entries',id:entry.id,before:null,body:entry}]);expect(await list(f.db,1,'rounds')).toHaveLength(0);
  await saveComparisonView(f.env,f.coach,{...f.viewInput,definition:{...f.definition,selection:{kind:'explicit',rounds:[{eventId:event.id,roundId:event.id,entryId:entry.id}]}}});
  expect(await list(f.db,1,'rounds')).toMatchObject([{id:event.id,eventId:event.id,status:'draft',presetId:f.preset.id}]);
 });
 it('preserves legacy scope without inventing a historical author and validates pinned metric ranges',async()=>{
  const f=await fixture(),legacy:Cohort={id:'legacy',name:'Earlier team',archerIds:[f.person.id],coachIds:[f.coach.id]};await f.save([{collection:'cohorts',id:legacy.id,before:null,body:legacy}]);const saved=await saveCohort(f.env,f.owner,{...f.cohortInput,id:legacy.id,expectedVersion:1,reason:'Retain original scope and revise name.'});expect(saved.cohort.history![0]).toMatchObject({legacy:true,actorId:null,at:null,definition:{name:legacy.name,archerIds:legacy.archerIds,coachIds:legacy.coachIds}});
  await expect(saveComparisonView(f.env,f.coach,{...f.viewInput,definition:{...f.definition,metrics:{...f.definition.metrics,openingEnds:1000}}})).rejects.toMatchObject({status:400});
 });
 it('revises legacy metrics into explicit normalized ranges with exact replay and immutable earlier definitions',async()=>{
  const f=await fixture(),original=await saveComparisonView(f.env,f.coach,f.viewInput),metrics={...defaultAnalysisMetrics(f.preset),ranges:{firstHalf:{from:1,to:4},secondHalf:{from:5,to:10},opening:{from:2,to:3},closing:{from:8,to:10}},halfComparison:'mean-end' as const};
  const input={...f.viewInput,commandId:'explicit-ranges',expectedVersion:1,reason:'Explicitly normalize unequal half lengths.',definition:{...f.definition,metrics}};
  f.beforeNextCommit(async()=>{await saveComparisonView(f.env,f.coach,input);});const revised=await saveComparisonView(f.env,f.coach,input);
  expect(await saveComparisonView(f.env,f.coach,input)).toEqual(revised);expect(revised.view.history).toHaveLength(2);expect(revised.view.history[0]).toEqual(original.view.history[0]);expect(revised.view.definition.metrics).toEqual(metrics);
  await expect(saveComparisonView(f.env,f.coach,{...input,definition:{...input.definition,metrics:{...metrics,halfComparison:'total'}}})).rejects.toMatchObject({status:409});
 });
 it('rejects invalid explicit ranges and unsupported normalization before storing a definition',async()=>{
  const f=await fixture(),metrics=defaultAnalysisMetrics(f.preset);
  for(const bad of [
   {...metrics,ranges:{...metrics.ranges,opening:{from:0,to:2}}},
   {...metrics,ranges:{...metrics.ranges,closing:{from:9,to:11}}},
   {...metrics,ranges:{...metrics.ranges,firstHalf:{from:3,to:2}}},
   {...metrics,ranges:{...metrics.ranges,firstHalf:{from:1,to:6},secondHalf:{from:6,to:10}}},
   {...metrics,ranges:{...metrics.ranges,firstHalf:null,secondHalf:null}},
   {...metrics,ranges:{...metrics.ranges,firstHalf:null}},
   {...metrics,halfComparison:'automatic'},
   {...metrics,openingEnds:1},
  ])await expect(saveComparisonView(f.env,f.coach,{...f.viewInput,definition:{...f.definition,metrics:bad}})).rejects.toMatchObject({status:400});
  expect(await list(f.db,1,'comparisonViews')).toHaveLength(0);
 });
});
