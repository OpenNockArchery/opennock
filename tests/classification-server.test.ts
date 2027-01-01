import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {afterEach,describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {ClassificationAssignment,ClassificationScheme,FieldDefinition,ProfileFieldValue} from '../src/domain/classification';
import type {Event,Grant,Round,ScoreEnd,User,LaneVisit} from '../src/domain/types';
import {filterBootstrap,rawBootstrap} from '../src/server/access';
import {assignClassification,previewClassification,saveClassificationScheme,saveFieldDefinition,saveProfileField,setClassificationPolicy} from '../src/server/classification';
import {commit,get,list,site,type Change,type Env} from '../src/server/db';
import {prepareRoundLaneVisits} from '../src/server/round-lanes';
import {loadRound} from '../src/server/rounds';
import {workflowRoutes} from '../src/server/workflows';
import type {AppEnv} from '../src/server/index';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);for(const file of ['0001_initial.sql','0002_operation_journal.sql','0016_quick_practice.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>)|undefined;
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){if(values.length>100)throw Error('Too many D1 parameters');return new Statement(this.query,values);}async first(){return sql.prepare(this.query).get(...this.values)??null;}async all(){return {results:sql.prepare(this.query).all(...this.values)};}}
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const before=beforeBatch;beforeBatch=undefined;if(before)await before();sql.exec('BEGIN');try{const result=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');return result;}catch(e){sql.exec('ROLLBACK');throw e;}}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},coach:User={id:'coach',name:'Coach',email:'coach@example.test',roles:['coach']},guardian:User={id:'guardian',name:'Guardian',email:'guardian@example.test',roles:['participant']},stranger:User={id:'stranger',name:'Stranger',email:'stranger@example.test',roles:['coach']};
 for(const user of [owner,coach,guardian,stranger])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 const sample=createSampleData('classification'),event={...sample.events[0],status:'active' as const},entry={...sample.entries[0],bow:'Barebow',division:'Legacy category',groupId:null,laneId:null,unit:'m' as const,face:'40 cm'},person={...sample.people[0],id:entry.archerId,coachIds:[coach.id],guardianIds:[guardian.id]},preset={...sample.presets[0],ends:1,arrowsPerEnd:1,distance:entry.distance,face:entry.face};
 const round:Round={id:event.id,eventId:event.id,name:'Round 1',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'draft',policyDeclarations:[{id:'policy',kind:'initial',policy:'single',scope:'whole-round',effectiveAt:'2026-11-21T10:00:00.000Z',actorId:owner.id} as Round['policyDeclarations'][number]]};
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await save([{collection:'events',id:event.id,before:null,body:event},{collection:'entries',id:entry.id,before:null,body:entry},{collection:'people',id:person.id,before:null,body:person},{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},{collection:'rounds',id:round.id,before:null,body:round}]);
 const field:FieldDefinition={id:'age-band',version:1,name:'Age band',description:'Age grouping without collecting a birth date',type:'choice',options:[{id:'junior',label:'Junior'},{id:'senior',label:'Senior'}],scope:'site',placement:'both',editors:['admin','coach','guardian']};
 const experience:FieldDefinition={...field,id:'experience',name:'Experience',options:[{id:'beginner',label:'Beginner'},{id:'advanced',label:'Advanced'}],editors:['admin']};
 for(const value of [field,experience])await saveFieldDefinition(env,owner,{field:value});
 const scheme:ClassificationScheme={id:'event-scheme',version:1,eventId:event.id,name:'Age and experience',referenceDate:'2026-11-21',bindings:[field,experience].map(f=>({id:f.id,label:f.name,fieldId:f.id,fieldVersion:1,source:{fieldId:f.id,fieldVersion:1}})),nodes:[{id:'junior',parentId:null,label:'Junior',order:1,conditions:[{bindingId:'age-band',op:'eq',value:'junior'}]},{id:'junior-beginner',parentId:'junior',label:'Beginner',order:1,conditions:[{bindingId:'experience',op:'eq',value:'beginner'}]},{id:'senior',parentId:null,label:'Senior',order:2,conditions:[{bindingId:'age-band',op:'eq',value:'senior'}]},{id:'senior-beginner',parentId:'senior',label:'Beginner',order:1,conditions:[{bindingId:'experience',op:'eq',value:'beginner'}]}]};
 await saveClassificationScheme(env,owner,{scheme});
 for(const [fieldId,value] of [['age-band','junior'],['experience','beginner']])await saveProfileField(env,owner,{personId:person.id,fieldId,fieldVersion:1,value,expectedVersion:0});
 const scope={eventId:event.id,roundId:round.id,entryId:entry.id};
 const pin=()=>setClassificationPolicy(env,owner,{eventId:event.id,roundId:round.id,scheme:{id:scheme.id,version:1},expectedRevision:0});
 await setClassificationPolicy(env,owner,{eventId:event.id,roundId:round.id,scheme:{id:scheme.id,version:1},expectedRevision:(await site(db)).revision});
 const command=async(values:Record<string,string|null>={},actor=owner)=>{const preview=await previewClassification(env,actor,{...scope,values});return {id:crypto.randomUUID(),...scope,values,expectedRevision:preview.revision,expectedPreviousId:preview.previousId,previewHash:preview.previewHash,reason:'Review the actual declared entry classification.'};};
 const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',owner);await next();});app.onError(e=>e instanceof HTTPException?e.getResponse():new Response('Unexpected error',{status:500}));workflowRoutes(app);
 const post=(path:string,body:unknown)=>app.request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},env);
 const score=async()=>{const state=await site(db),context=(await loadRound(db,state,scope))!;const visits=await prepareRoundLaneVisits(db,state,context,[entry.id],owner);if(visits.length)await save(visits);const visit=(await list<LaneVisit>(db,1,'laneVisits'))[0];const body:ScoreEnd={id:'score-1',...scope,policyDeclarationId:'policy',keeperId:'keeper',keeperName:'Keeper',slot:'A',end:1,marks:[{id:'arrow-1',symbol:'9'}],revision:1,lastOperationId:'score-command',orderKnown:false,outOfOrder:false,source:'digital',actorId:'keeper',clientAt:'2026-11-21T10:00:00.000Z',receivedAt:'2026-11-21T10:00:01.000Z',laneVisitId:visit.id};await save([{collection:'scores',id:body.id,before:null,body}]);return body;};
 return {sql,db,env,owner,coach,guardian,stranger,event,entry,person,preset,round,field,experience,scheme,scope,save,command,score,post,pin,beforeNextCommit:(callback:()=>Promise<void>)=>{beforeBatch=callback;}};
}

describe('captured classification workflows',()=>{
 it('captures different rules and entry values for the same person in two events without rewriting either history',async()=>{
  const f=await fixture(),first=await assignClassification(f.env,f.owner,await f.command()),otherEvent={...f.event,id:'other-event'},otherEntry={...f.entry,id:'other-entry',eventId:otherEvent.id},otherRound:Round={...f.round,id:otherEvent.id,eventId:otherEvent.id};
  await f.save([{collection:'events',id:otherEvent.id,before:null,body:otherEvent},{collection:'entries',id:otherEntry.id,before:null,body:otherEntry},{collection:'rounds',id:otherRound.id,before:null,body:otherRound}]);
  const scheme:ClassificationScheme={...f.scheme,id:'other-scheme',eventId:otherEvent.id,nodes:[{id:'open',parentId:null,label:'Open',order:1,conditions:[]},{id:'advanced',parentId:'open',label:'Advanced',order:1,conditions:[{bindingId:'experience',op:'eq',value:'advanced'}]}]};
  await saveClassificationScheme(f.env,f.owner,{scheme});await setClassificationPolicy(f.env,f.owner,{eventId:otherEvent.id,roundId:otherRound.id,scheme:{id:scheme.id,version:1},expectedRevision:(await site(f.db)).revision});
  const scope={eventId:otherEvent.id,roundId:otherRound.id,entryId:otherEntry.id,values:{experience:'advanced'}},preview=await previewClassification(f.env,f.owner,scope);
  const second=await assignClassification(f.env,f.owner,{...scope,id:'other-capture',reason:'This event explicitly classifies the entry using its own experience declaration.',expectedRevision:preview.revision,expectedPreviousId:null,previewHash:preview.previewHash});
  expect(first.assignment.path).toEqual(['Junior','Beginner']);expect(second.assignment.path).toEqual(['Open','Advanced']);
  expect(first.assignment.values.find(v=>v.bindingId==='experience')).toMatchObject({value:'beginner',source:'profile'});expect(second.assignment.values.find(v=>v.bindingId==='experience')).toMatchObject({value:'advanced',source:'entry'});
  await saveProfileField(f.env,f.owner,{personId:f.person.id,fieldId:f.field.id,fieldVersion:1,value:'senior',expectedVersion:1});
  expect((await get<ClassificationAssignment>(f.db,1,'classificationAssignments',first.assignment.id))!.body).toEqual(first.assignment);expect((await get<ClassificationAssignment>(f.db,1,'classificationAssignments',second.assignment.id))!.body).toEqual(second.assignment);
 });
 it('offers a guardian only their linked profile and permitted field definitions even before an event entry exists',async()=>{
  const f=await fixture(),profile={...f.person,id:'not-entered',name:'Linked profile',guardianIds:[f.guardian.id,'another-guardian'],coachIds:[],fields:{privateLegacy:'not disclosed'}};
  await f.save([{collection:'people',id:profile.id,before:null,body:profile}]);
  await saveProfileField(f.env,f.owner,{personId:profile.id,fieldId:f.field.id,fieldVersion:1,value:'junior',expectedVersion:0});
  await saveProfileField(f.env,f.owner,{personId:profile.id,fieldId:f.experience.id,fieldVersion:1,value:'advanced',expectedVersion:0});
  const data=filterBootstrap(await rawBootstrap(f.db,await site(f.db),f.guardian),f.guardian);
  expect(data.people.find(p=>p.id===profile.id)).toMatchObject({fields:{},guardianIds:[f.guardian.id],coachIds:[]});
  expect(data.profileFieldValues!.filter(v=>v.personId===profile.id).map(v=>v.fieldId)).toEqual([f.field.id]);
  expect(data.fieldDefinitions!.map(v=>v.id)).toEqual([f.field.id]);
  expect(data.entries.some(e=>e.archerId===profile.id)).toBe(false);
 });
 it('keeps typed definitions, profile sources and event rules immutable after capture',async()=>{
  const f=await fixture(),first=await assignClassification(f.env,f.owner,await f.command());expect(first.assignment).toMatchObject({status:'eligible',divisionId:'junior-beginner',path:['Junior','Beginner'],sequence:1});
  expect(first.assignment.values.map(v=>[v.value,v.sourceValueVersion])).toEqual([['junior',1],['beginner',1]]);
  await expect(saveFieldDefinition(f.env,f.owner,{field:{...f.field,name:'Overwritten'}})).rejects.toMatchObject({status:409});
  await saveFieldDefinition(f.env,f.owner,{field:{...f.field,version:2,name:'Renamed future field'}});
  await saveClassificationScheme(f.env,f.owner,{scheme:{...f.scheme,version:2,name:'Future scheme'}});
  await saveProfileField(f.env,f.coach,{personId:f.person.id,fieldId:f.field.id,fieldVersion:1,value:'senior',expectedVersion:1});
  expect((await get<ClassificationAssignment>(f.db,1,'classificationAssignments',first.assignment.id))!.body).toEqual(first.assignment);
  await expect(setClassificationPolicy(f.env,f.owner,{eventId:f.event.id,roundId:f.round.id,scheme:{id:f.scheme.id,version:2},expectedRevision:(await site(f.db)).revision})).rejects.toMatchObject({status:409});
  const next=await previewClassification(f.env,f.owner,{...f.scope,values:{}});expect(next.candidate.path).toEqual(['Senior','Beginner']);expect(next.previousId).toBe(first.assignment.id);
 });
 it('enforces declared field editors, typed choices, scope and stale profile values',async()=>{
  const f=await fixture(),request={personId:f.person.id,fieldId:f.field.id,fieldVersion:1,value:'senior',expectedVersion:1};
  await expect(saveProfileField(f.env,f.stranger,request)).rejects.toMatchObject({status:403});
  const restricted={...f.field,id:'coach-only',editors:['coach'] as FieldDefinition['editors']};await saveFieldDefinition(f.env,f.owner,{field:restricted});
  await expect(saveProfileField(f.env,{...f.owner,roles:['admin','coach']},{...request,fieldId:restricted.id,expectedVersion:0})).rejects.toMatchObject({status:403});
  await expect(saveProfileField(f.env,f.guardian,{...request,fieldId:f.experience.id,value:'advanced'})).rejects.toMatchObject({status:403});
  await expect(saveProfileField(f.env,f.coach,{...request,value:12})).rejects.toMatchObject({status:400});
  expect((await saveProfileField(f.env,f.guardian,request)).value.value).toBe('senior');
  await expect(saveProfileField(f.env,f.coach,request)).rejects.toMatchObject({status:409});
  const saved=(await list<ProfileFieldValue>(f.db,1,'profileFieldValues')).find(v=>v.fieldId===f.field.id)!;expect(saved.value).toBe('senior');expect(saved.actorId).toBe(f.guardian.id);
 });
 it('requires the exact reviewed revision and content, replays one command, and preserves concurrent history',async()=>{
  const f=await fixture(),command={...await f.command(),id:'preview'};await expect(assignClassification(f.env,f.owner,{...command,values:{'age-band':'senior'}})).rejects.toMatchObject({status:409});
  const first=await assignClassification(f.env,f.owner,command);expect(await assignClassification(f.env,f.owner,command)).toEqual(first);
  await expect(assignClassification(f.env,f.owner,{...command,reason:'Different reason'})).rejects.toMatchObject({status:409});
  const reviewed=await previewClassification(f.env,f.owner,{...f.scope,values:{'age-band':'senior'}});expect(reviewed.impact.after[0].division).toBe('Senior / Beginner');
  const next=await f.command({'age-band':'senior'});f.beforeNextCommit(async()=>{await saveProfileField(f.env,f.owner,{personId:f.person.id,fieldId:f.field.id,fieldVersion:1,value:'senior',expectedVersion:1});});
  await expect(assignClassification(f.env,f.owner,next)).rejects.toMatchObject({status:409});expect(await list(f.db,1,'classificationAssignments')).toHaveLength(1);
  const retry=await f.command({'age-band':'senior'});expect((await assignClassification(f.env,f.owner,retry)).assignment.sequence).toBe(2);
 });
 it('previews placement changes, reopens publication, retains raw scores, visits and earlier publication, then permits reviewed republishing',async()=>{
  const f=await fixture();const first=await assignClassification(f.env,f.owner,await f.command()),score=await f.score(),visits=await list(f.db,1,'laneVisits');
  const published=await f.post('/api/publish',{eventId:f.event.id,roundId:f.round.id});expect(published.status).toBe(200);const oldRound=(await get<Round>(f.db,1,'rounds',f.round.id))!.body;
  const preview=await previewClassification(f.env,f.owner,{...f.scope,values:{'age-band':'senior'}});expect(preview.impact.before).toEqual([expect.objectContaining({division:'Junior / Beginner',rank:1,total:9})]);expect(preview.impact.after).toEqual([expect.objectContaining({division:'Senior / Beginner',rank:1,total:9})]);expect(preview.impact.publishedSnapshotId).toBe(oldRound.publication!.snapshotId);
  const second=await assignClassification(f.env,f.owner,await f.command({'age-band':'senior'}));expect(second.assignment.previousId).toBe(first.assignment.id);
  expect((await get<ScoreEnd>(f.db,1,'scores',score.id))!.body).toEqual(score);expect(await list(f.db,1,'laneVisits')).toEqual(visits);expect(await list(f.db,1,'publications')).toHaveLength(1);
  expect((await get<Round>(f.db,1,'rounds',f.round.id))!.body.publication).toBeUndefined();expect((await get<Event>(f.db,1,'events',f.event.id))!.body.status).toBe('review');
  expect((await f.post('/api/publish',{eventId:f.event.id,roundId:f.round.id})).status).toBe(200);expect(await list(f.db,1,'publications')).toHaveLength(2);
 });
 it('keeps unresolved classifications unranked and observable without disclosing private values to scorers',async()=>{
  const f=await fixture();await assignClassification(f.env,f.owner,await f.command({'age-band':null}));await f.score();
  expect((await f.post('/api/publish',{eventId:f.event.id,roundId:f.round.id})).status).toBe(409);
  const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',f.owner);await next();});workflowRoutes(app);const report=await (await app.request('/api/health',{},f.env)).json() as {alerts:{code:string;message:string}[]};expect(report.alerts.find(a=>a.code==='CLASSIFICATION_REVIEW')!.message).toMatch(/^Entries that need a division review: 1\./);expect(JSON.stringify(report.alerts)).not.toContain('junior');
  const grant:Grant={id:'scorer-grant',eventId:f.event.id,roundId:f.round.id,entryIds:[f.entry.id],userId:f.stranger.id,keeperId:f.stranger.id,keeperName:'Scorer',slot:'A',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};await f.save([{collection:'grants',id:grant.id,before:null,body:grant}]);
  const filtered=filterBootstrap(await rawBootstrap(f.db,await site(f.db),f.stranger),f.stranger);expect(filtered.profileFieldValues).toEqual([]);expect(filtered.classificationAssignments![0]).toMatchObject({values:[],issues:[],reason:'',requestHash:''});expect(filtered.classificationAssignments![0].impact).toBeUndefined();
 });
 it('blocks private impact review for a combined admin and independent keeper',async()=>{
  const f=await fixture(),originalCommand=await f.command();await assignClassification(f.env,f.owner,originalCommand);const round=await get<Round>(f.db,1,'rounds',f.round.id),double:Round={...round!.body,policyDeclarations:[{...round!.body.policyDeclarations[0],policy:'double'}]};
  const grant:Grant={id:'blind-owner',eventId:f.event.id,roundId:f.round.id,entryIds:[f.entry.id],userId:f.owner.id,keeperId:f.owner.id,keeperName:f.owner.name,slot:'A',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};await f.save([{collection:'rounds',id:f.round.id,before:round,body:double},{collection:'grants',id:grant.id,before:null,body:grant}]);
  await expect(previewClassification(f.env,f.owner,{...f.scope,values:{}})).rejects.toMatchObject({status:403});await expect(assignClassification(f.env,f.owner,originalCommand)).rejects.toMatchObject({status:403});expect(await list(f.db,1,'classificationAssignments')).toHaveLength(1);
 });
 it('rejects an oversized valid scheme before changing any durable history',async()=>{
  const f=await fixture(),textField:FieldDefinition={...f.field,id:'long-text',type:'text',options:[]};await saveFieldDefinition(f.env,f.owner,{field:textField});
  const large:ClassificationScheme={id:'large-scheme',version:1,eventId:f.event.id,name:'Large scheme',referenceDate:'2026-11-21',bindings:[{id:'text',label:'Text field',fieldId:textField.id,fieldVersion:1}],nodes:Array.from({length:150},(_,index)=>({id:`division-${index}`,parentId:null,label:`Division ${index}`,order:index,conditions:Array.from({length:10},()=>({bindingId:'text',op:'eq' as const,value:'x'.repeat(1000)}))}))};
  const bytes=new TextEncoder().encode(JSON.stringify({scheme:large})).byteLength;
  expect(bytes).toBeGreaterThan(900_000);expect(bytes).toBeLessThan(2_000_000);
  const before=await site(f.db),journal=f.sql.prepare('SELECT COUNT(*) AS count FROM journal').get(),audit=f.sql.prepare('SELECT COUNT(*) AS count FROM audit').get(),schemes=await list(f.db,1,'classificationSchemes');
  await expect(saveClassificationScheme(f.env,f.owner,{scheme:large})).rejects.toMatchObject({status:400,message:expect.stringContaining('size limit')});
  expect(await site(f.db)).toEqual(before);expect(await list(f.db,1,'classificationSchemes')).toEqual(schemes);
  expect(f.sql.prepare('SELECT COUNT(*) AS count FROM journal').get()).toEqual(journal);expect(f.sql.prepare('SELECT COUNT(*) AS count FROM audit').get()).toEqual(audit);
 });
 it('requires another impact review after a score changes the reviewed numeric totals',async()=>{
  const f=await fixture(),first=await assignClassification(f.env,f.owner,await f.command()),score=await f.score(),command=await f.command({'age-band':'senior'});
  const scoreBefore=await get<ScoreEnd>(f.db,1,'scores',score.id),corrected={...score,revision:2,marks:[{id:'arrow-1',symbol:'8'}],lastOperationId:'score-correction'};
  await f.save([{collection:'scores',id:score.id,before:scoreBefore,body:corrected}]);
  await expect(assignClassification(f.env,f.owner,command)).rejects.toMatchObject({status:409});
  expect((await list<ClassificationAssignment>(f.db,1,'classificationAssignments')).map(item=>item.id)).toEqual([first.assignment.id]);
  const preview=await previewClassification(f.env,f.owner,{...f.scope,values:{'age-band':'senior'}});
  expect(preview.impact.before).toEqual([expect.objectContaining({division:'Junior / Beginner',total:8,rank:1})]);
  expect(preview.impact.after).toEqual([expect.objectContaining({division:'Senior / Beginner',total:8,rank:1})]);
  const saved=await assignClassification(f.env,f.owner,{...command,expectedRevision:preview.revision,expectedPreviousId:preview.previousId,previewHash:preview.previewHash});
  expect(saved.assignment.impact).toEqual(preview.impact);expect((await get<ScoreEnd>(f.db,1,'scores',score.id))!.body).toEqual(corrected);
 });
 it('rechecks a scoped coaching relationship in the same commit as a profile value',async()=>{
  const f=await fixture(),before=(await list<ProfileFieldValue>(f.db,1,'profileFieldValues')).find(item=>item.fieldId===f.field.id)!;
  f.beforeNextCommit(async()=>{const person=await get(f.db,1,'people',f.person.id);await f.save([{collection:'people',id:f.person.id,before:person,body:{...f.person,coachIds:[]}}]);});
  await expect(saveProfileField(f.env,f.coach,{personId:f.person.id,fieldId:f.field.id,fieldVersion:1,value:'senior',expectedVersion:1})).rejects.toMatchObject({status:409});
  expect((await list<ProfileFieldValue>(f.db,1,'profileFieldValues')).find(item=>item.fieldId===f.field.id)).toEqual(before);
  await expect(saveProfileField(f.env,f.coach,{personId:f.person.id,fieldId:f.field.id,fieldVersion:1,value:'senior',expectedVersion:1})).rejects.toMatchObject({status:403});
 });
 it('gives a retried profile value its original receipt, and none for another value, account or lost access',async()=>{
  const f=await fixture(),value={personId:f.person.id,fieldId:'age-band',fieldVersion:1,value:'senior',expectedVersion:1};
  const saved=await saveProfileField(f.env,f.coach,value),revision=(await site(f.db)).revision;
  expect(await saveProfileField(f.env,f.coach,value)).toEqual(saved);
  await expect(saveProfileField(f.env,f.coach,{...value,value:'junior'})).rejects.toMatchObject({status:409});
  await expect(saveProfileField(f.env,f.owner,value)).rejects.toMatchObject({status:409});await expect(saveProfileField(f.env,f.stranger,value)).rejects.toMatchObject({status:403});
  expect((await site(f.db)).revision).toBe(revision);
 });
});
