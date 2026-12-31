import {Hono} from 'hono';
import type {AppEnv} from '../src/server';
import {workflowRoutes} from '../src/server/workflows';
import {evidenceRoutes} from '../src/server/evidence';
import {readScoreHistory} from '../src/server/score-history';
import {savePaperCheck,savePaperCardCheck} from '../src/server/paper-check';
import {checkIndependentKeepers} from '../src/server/assignment-lifecycle';
import {savePaperReassignment} from '../src/server/paper-reassignment';
import {targetVisitId,type PaperReassignment} from '../src/domain/paper-reassignment';
import {savePaperSourceChange} from '../src/server/paper-source-change';
import {readPaperCard,savePaperCard} from '../src/server/paper-cards';
import {readCardCopy} from '../src/server/card-copies';
import {PAPER_CHECK_AUDIT_BYTES,paperCheckCurrent} from '../src/domain/paper-check';
import {verifiedCardOrder} from '../src/domain/paper-order';
import {paperReopening} from '../src/domain/paper-source-change';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {commit,get,hash,now,site,type Env} from '../src/server/db';
import {startRestore,stageRestore,finishRestore} from '../src/server/staged-restore';
import {exportBundle,exportClubRecords,restoreBundle,type Bundle} from '../src/server/portability';
import {uploadFile} from '../src/server/restore-files';
import {receive} from '../src/server/operations';
import {aggregateKey} from '../src/server/validation';
import {createSampleData} from '../src/domain/seed';
import {saveRound,changeRound} from '../src/server/rounds';
import {saveMovement} from '../src/server/movements';
import {roundIdOf,scoreRecordKey} from '../src/domain/types';
import type {Evidence,Grant,Round,ScoreEnd,ScoreOperation,User} from '../src/domain/types';
import {evaluateClassification,type ClassificationAssignment,type ClassificationScheme,type FieldDefinition,type ProfileFieldValue} from '../src/domain/classification';
import {declareActivity,saveGoal,saveGoalEvidence,saveNote} from '../src/server/coaching';
import {canManageProgress,filterBootstrap,rawBootstrap} from '../src/server/access';
import {evaluateGoal,type GoalDefinition} from '../src/domain/coaching';
import {declareMembership,saveCohort,saveComparisonView} from '../src/server/cohorts';
import {reviewSettingsId,saveReviewSettings} from '../src/server/review-settings';
import {evaluateComparisonView,membershipAt,type ComparisonViewDefinition} from '../src/domain/cohorts';
import {defaultAnalysisMetrics} from '../src/domain/analysis';
import {activeClubAuthority,clubMembershipAt,type Club,type ClubAuthority,type ClubMembership,type ClubRevision} from '../src/domain/clubs';
import {clubNavigation,coachingRoster,rosterPermissions,saveClub,saveClubMembership} from '../src/server/clubs';
import {activeEventAuthority,type EventHost,type EventAuthority,type EventRegistration,type EventRevision} from '../src/domain/event-management';
import {eventNavigation} from '../src/server/event-management';
import {saveEventReview} from '../src/server/event-review';
import {runPhotoRetention} from '../src/server/photo-retention';
import {prepareOrderRecords,saveOrderSettings} from '../src/server/shooting-order';
import {orderDeclarationAt,type OrderRecord} from '../src/domain/shooting-order';
import {encodeCardRaster} from '../src/domain/card-raster';

const databases:DatabaseSync[]=[];
class MemoryR2 {
  objects=new Map<string,Uint8Array>();putCalls=0;deleteCalls=0;
  async put(key:string,value:ArrayBuffer|Uint8Array){this.putCalls++;this.objects.set(key,new Uint8Array(value instanceof Uint8Array?value:new Uint8Array(value)));return {};}
  async get(key:string){const value=this.objects.get(key);return value?{size:value.byteLength,arrayBuffer:async()=>value.slice().buffer}:null;}
  async head(key:string){const value=this.objects.get(key);return value?{size:value.byteLength}:null;}
  async list({prefix}:{prefix:string}){return {objects:[...this.objects].filter(([key])=>key.startsWith(prefix)).map(([key,value])=>({key,size:value.byteLength})),truncated:false};}
  deleteFailure=false;
  async delete(key:string){this.deleteCalls++;if(this.deleteFailure){this.deleteFailure=false;throw Error('Synthetic R2 failure');}this.objects.delete(key);}
}
async function fixture(name:string){
  const sql=new DatabaseSync(':memory:');databases.push(sql);
  for(const migration of ['0001_initial.sql','0002_operation_journal.sql','0010_club_scope_indexes.sql','0011_event_management.sql','0016_quick_practice.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  class Statement {
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
    bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit exceeded');return new Statement(this.query,values);}
    async first(){return sql.prepare(this.query).get(...this.values)??null;}
    execute(){const results=sql.prepare(this.query).all(...this.values),changes=Number(sql.prepare('SELECT changes() n').get()!.n);return {success:true,results,meta:{changes}};}
    async all(){return this.execute();}
    async run(){return this.execute();}
  }
  const db={prepare:(query:string)=>new Statement(query),batch:async(statements:Statement[])=>{
    sql.exec('BEGIN');
    try{const results=statements.map(s=>s.execute());sql.exec('COMMIT');return results;}
    catch(error){sql.exec('ROLLBACK');throw error;}
  }} as unknown as D1Database;
  const user:User={id:name+'-owner',name:'Synthetic '+name,email:name+'@example.test',roles:['admin']};
  sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(user.id,user.name,user.email,0,0);
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  // Retention tests move the JS clock. Session expiry is enforced by SQLite's clock.
  sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run(name+'-session',vi.getRealSystemTime()+3600000,name+'-synthetic-token',0,0,user.id);
  sql.exec('UPDATE site SET initialized=1 WHERE id=1');
  Object.defineProperty(user,'sessionId',{value:name+'-session'});
  const r2=new MemoryR2(),env:Env={DB:db,EVIDENCE:r2 as unknown as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
  await commit(db,await site(db),user,[{collection:'identities',id:user.id,before:null,body:user}],{kind:'owner-initialized'});
  return {sql,db,r2,env,user};
}
async function sourceArchive(paper=false){
  const source=await fixture('source'),state=await site(source.db),sample=createSampleData(state.site_id);
  await commit(source.db,state,source.user,Object.entries(sample).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),before:null,body}))),{kind:'sample-created'});
  const event=sample.events[0]!,entry=sample.entries[0]!;
  const grant:Grant={id:'source-grant',userId:source.user.id,keeperId:source.user.id,keeperName:source.user.name,eventId:event.id,entryIds:[entry.id],slot:'A',...(paper?{mode:'paper' as const}:{}),expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  await commit(source.db,await site(source.db),source.user,[{collection:'grants',id:grant.id,before:null,body:grant}]);
  const first:ScoreOperation={id:'score-operation-one',siteId:state.site_id,generation:state.generation,deviceId:'test-device',grantId:grant.id,eventId:event.id,entryId:entry.id,keeperId:grant.keeperId,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:[{id:'m1',symbol:'9'},{id:'m2',symbol:'9'},{id:'m3',symbol:'10'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:now()};
  const bytes=new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPdwAAAAASUVORK5CYII=','base64'));
  const evidence={id:'original-evidence',name:'synthetic.png',mimeType:'image/png',bytes:bytes.byteLength,hash:await hash(bytes.buffer),eventId:event.id,entryId:entry.id,slot:'A',kind:'scorecard',pageCount:1,pages:[{page:1,status:'bound',entryId:entry.id}],createdAt:now(),expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:source.user.id,objectKey:'source/original'};
  await source.r2.put(evidence.objectKey,bytes);
  await commit(source.db,await site(source.db),source.user,[{collection:'evidence',id:evidence.id,before:null,body:evidence}],{kind:'evidence-received',entryId:entry.id});
  if(paper)Object.assign(first,{source:'paper',evidenceId:evidence.id,evidencePage:1,writtenTotal:28});
  expect((await receive(source.env,source.user,first)).status).toBe('received');
  const second={...first,id:'score-operation-two',baseRevision:1,predecessorId:first.id,marks:first.marks.map((m,i)=>({...m,symbol:i===0?'8':m.symbol}))};
  expect((await receive(source.env,source.user,second)).status).toBe('received');
  return {source,bundle:await exportBundle(source.env,source.user),entry,first,second,evidence,bytes};
}
async function cardExtractArchive(){
 const f=await sourceArchive(),original=await get<Evidence>(f.source.db,1,'evidence',f.evidence.id);if(!original)throw new Error('Synthetic source evidence missing');
 const pending={...original.body,entryId:null,pages:[{page:1,status:'pending' as const}]};await commit(f.source.db,await site(f.source.db),f.source.user,[{collection:'evidence',id:original.body.id,before:original,body:pending}]);
 const sourceVersion=original.version+1,raster=encodeCardRaster(new Uint8ClampedArray([190,170,150,255]),1,1),createdAt=now(),objectKey=`${(await site(f.source.db)).site_id}/1/card-extract`,extract={originalId:f.evidence.id,originalHash:f.evidence.hash,originalVersion:sourceVersion,page:1,rotation:0 as const,sourceWidth:2,sourceHeight:2,x:0,y:0,width:1,height:1};
 const evidence:Evidence&{objectKey:string}={id:'card-extract',name:'Card extract.png',mimeType:'image/png',bytes:raster.length,hash:await hash(raster.buffer),eventId:f.evidence.eventId,entryId:f.entry.id,slot:'A',kind:'scorecard',extract,pageCount:1,pages:[{page:1,status:'bound',entryId:f.entry.id}],createdAt,expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:f.source.user.id,objectKey};
 await f.source.r2.put(objectKey,raster);await commit(f.source.db,await site(f.source.db),f.source.user,[{collection:'evidence',id:evidence.id,before:null,body:evidence}],{kind:'card-extract-created',entryId:f.entry.id,after:{id:evidence.id,eventId:evidence.eventId,roundId:roundIdOf(evidence),hash:evidence.hash,pageCount:1,sourceId:extract.originalId,sourceHash:extract.originalHash,sourceVersion:extract.originalVersion,page:extract.page,rotation:extract.rotation,sourceWidth:extract.sourceWidth,sourceHeight:extract.sourceHeight,region:[extract.x,extract.y,extract.width,extract.height]}});
 return {...f,evidence,raster,bundle:await exportBundle(f.source.env,f.source.user)};
}
async function separatedArchive(){
 const f=await cardExtractArchive(),{source}=f,originalId=f.evidence.extract!.originalId;
 const grant=(await get<Grant>(source.db,1,'grants','source-grant'))!;
 await commit(source.db,await site(source.db),source.user,[{collection:'grants',id:grant.id,before:grant,body:{...grant.body,revoked:true}}]);
 const entries=f.bundle.collections.entries.filter(entry=>entry.id!==f.entry.id&&entry.eventId===f.entry.eventId);
 async function addCopy(index:number,sourceVersion:number){
  const id='copy-'+index,entryId=entries[index].id,raster=encodeCardRaster(new Uint8ClampedArray([80,120,index,255]),1,1);
  const extract={...f.evidence.extract!,originalVersion:sourceVersion,x:1,y:index},objectKey='source/'+id;
  const copy={...f.evidence,id,entryId,objectKey,extract,pages:[{page:1,status:'bound',entryId}],hash:await hash(raster.buffer),bytes:raster.length};
  await source.r2.put(objectKey,raster);
  expect(await commit(source.db,await site(source.db),source.user,[{collection:'evidence',id,before:null,body:copy}],{
   kind:'card-extract-created',entryId,after:{id,eventId:copy.eventId,roundId:roundIdOf(copy),hash:copy.hash,pageCount:1,sourceId:originalId,
    sourceHash:extract.originalHash,sourceVersion,page:1,rotation:0,sourceWidth:2,sourceHeight:2,region:[extract.x,extract.y,1,1]}
  })).toBe(true);
 }
 await addCopy(0,2);
 const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',source.user);await next();});evidenceRoutes(app);
 const review=async(version:number,note:string)=>{
  const copyIds=[f.evidence.id,'copy-0',...(version>2?['copy-1']:[])].sort();
  const result=await app.request('/api/evidence/'+originalId,{method:'POST',headers:{'Content-Type':'application/json'},
   body:JSON.stringify({_version:version,entryId:null,pages:[{page:1,status:'split',note,areas:{count:copyIds.length,copyIds}}]})},source.env);
  expect(result.status,await result.clone().text()).toBe(200);
 };
 await review(2,'Two cards');await addCopy(1,3);await review(3,'Three cards');
 return {...f,originalId,bundle:await exportBundle(source.env,source.user)};
}
async function retentionArchive(name:string,failDelete=false){
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime('2026-10-01T10:00:00.000Z');
  const f=await sourceArchive();f.source.sql.exec(readFileSync(new URL('../migrations/0015_photo_retention.sql',import.meta.url),'utf8'));
  const event=f.bundle.collections.events.find(value=>value.id===f.entry.eventId)!,preset=f.bundle.collections.presets.find(value=>value.id===event.presetId&&value.version===event.presetVersion)!;
  const round:Round={id:event.id,eventId:event.id,name:'Synthetic retention session',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',policyDeclarations:[{id:'retention-policy',policy:'single',kind:'initial',effectiveAt:new Date().toISOString(),actorId:f.source.user.id,scope:'whole-round'}]};
  await commit(f.source.db,await site(f.source.db),f.source.user,[{collection:'rounds',id:round.id,before:null,body:round}]);
  const bytes=new Uint8Array([0xff,0xd8,0xff,0xd9]),objectKey=`${(await site(f.source.db)).site_id}/1/${name}`;
  const photo:Evidence&{objectKey:string}={id:name,name:name+'.jpg',mimeType:'image/jpeg',bytes:bytes.length,hash:await hash(bytes.buffer),eventId:event.id,roundId:round.id,entryId:f.entry.id,slot:null,kind:'photo',photoContext:{kind:'end',entryId:f.entry.id,end:1},pageCount:0,pages:[],createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:f.source.user.id,objectKey};
  await f.source.r2.put(objectKey,bytes);await commit(f.source.db,await site(f.source.db),f.source.user,[{collection:'evidence',id:photo.id,before:null,body:photo}]);
  const stored=await get<Round>(f.source.db,1,'rounds',round.id);await changeRound(f.source.env,f.source.user,round.id,'close',{expectedVersion:stored!.version});
  vi.setSystemTime(Date.now()+30*24*60*60*1000+1);
  if(failDelete)f.source.r2.deleteFailure=true;
  const retention=await runPhotoRetention(f.source.env);
  return {f,photo,bytes,objectKey,retention};
}
async function resign(bundle:Bundle){const {checksum:ignored,...body}=bundle;bundle.checksum=await hash(JSON.stringify(body));}
async function groupPhotoArchive(){
  const f=await sourceArchive(),{source,entry}=f,{sql,db,env,user}=source;
  for(const migration of ['0014_evidence_uploads.sql','0015_photo_retention.sql'])sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  const eventId=entry.eventId,roundId='group-photos',groupId=entry.groupId!,second=f.bundle.collections.entries.find(e=>e.groupId===groupId&&e.id!==entry.id) as typeof entry;
  const event=f.bundle.collections.events.find(e=>e.id===eventId);
  await saveRound(env,user,{id:roundId,eventId,name:'Group photos',presetId:event.presetId,presetVersion:event.presetVersion,recordPolicy:'single'});
  const {round}=await changeRound(env,user,roundId,'open',{expectedVersion:1});
  const destination={id:'later-group',eventId,laneId:entry.laneId,name:'Group 2',entryIds:[]};
  const prepared=[entry,second].map(e=>({id:'start-'+e.archerNumber,entryId:e.id,eventId,roundId,groupId,laneId:e.laneId,firstEnd:1,lastEnd:null,
    distance:e.distance,unit:e.unit,face:e.face,kind:'assignment',actorId:user.id,at:now()}));
  expect(await commit(db,await site(db),user,[
    {collection:'groups',id:destination.id,before:null,body:destination},
    ...prepared.map(body=>({collection:'laneVisits',id:body.id,before:null,body})),
  ])).toBe(true);
  const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',user);await next();});evidenceRoutes(app);
  const bytes=encodeCardRaster(new Uint8ClampedArray([58,77,82,255]),1,1);
  const photoContext={kind:'group' as const,groupId,end:2,assignmentIds:prepared.map(v=>v.id)};
  const form=new FormData();form.set('file',new File([bytes],'group.png',{type:'image/png'}));
  form.set('command',JSON.stringify({id:'save-group-photo',siteId:f.first.siteId,generation:1,actorId:user.id,eventId,roundId,entryId:null,
    slot:null,kind:'photo',name:'group.png',hash:await hash(bytes.buffer),bytes:bytes.length,photoContext}));
  const saved=await app.request('/api/evidence',{method:'POST',body:form},env);
  expect(saved.status,await saved.clone().text()).toBe(200);
  const {evidence}=await saved.json() as {evidence:Evidence};
  const laterIds:string[]=[];
  for(const [i,e] of [entry,second].entries()){
    const next=await saveMovement(env,user,{id:'reassign-'+i,eventId,roundId,kind:'entry-assignment',entryId:e.id,groupId:destination.id,
      laneId:e.laneId,firstEnd:2,reason:'Move to group 2.',entries:[{entryId:e.id,expectedVisitId:prepared[i].id,bow:e.bow,division:e.division,distance:e.distance,unit:e.unit,face:e.face}]});
    laterIds.push(next.visits[0].id);
  }
  return {source,first:f.first,secondScore:f.second,entry,photo:evidence,second,round,photoContext,
    later:{...photoContext,groupId:destination.id,assignmentIds:laterIds},bundle:await exportBundle(env,user)};
}
async function replacementScan(f:Awaited<ReturnType<typeof fixture>>,fromId:string,number=1){
 const state=await site(f.db),original=(await get<Evidence>(f.db,state.generation,'evidence',fromId))!;
 const bytes=encodeCardRaster(new Uint8ClampedArray([120,70,number,255]),1,1),id='rescan-'+number;
 const scan={...original.body,id,actorId:f.user.id,createdAt:now(),hash:await hash(bytes.buffer),bytes:bytes.length,
  objectKey:state.site_id+'/'+state.generation+'/'+id,restoredPageVersions:undefined};
 await f.r2.put(scan.objectKey,bytes);
 expect(await commit(f.db,state,f.user,[{collection:'evidence',id,before:null,body:scan}],{kind:'evidence-received',entryId:scan.entryId!})).toBe(true);
 const request={id:crypto.randomUUID(),siteId:state.site_id,generation:state.generation,actorId:f.user.id,
  from:{evidenceId:fromId,page:1,version:original.version},to:{evidenceId:id,page:1,version:1},reason:'Use the clearer scan.'};
 return {request,scan};
}
function accessRows(sql:DatabaseSync){return {members:sql.prepare('SELECT * FROM members ORDER BY user_id').all(),sessions:sql.prepare('SELECT * FROM "session" ORDER BY id').all()};}
async function classifiedArchive(){
  const f=await sourceArchive(),{source,entry}=f,at='2026-11-21T00:00:00.000Z';
  const profile:FieldDefinition={id:'profile-class',version:1,name:'Profile class',description:'Synthetic source',type:'choice',options:[{id:'child',label:'Child'},{id:'adult',label:'Adult'}],scope:'site',placement:'profile',editors:['admin']};
  const field:FieldDefinition={...profile,id:'event-class',name:'Event class',placement:'entry',options:[{id:'junior',label:'Junior'},{id:'senior',label:'Senior'}]};
  const setup={bow:entry.bow,distance:entry.distance,unit:'m' as const,face:entry.face!};
  const scheme:ClassificationScheme={id:'event-scheme',version:1,eventId:entry.eventId,name:'Synthetic divisions',referenceDate:'2026-11-21',bindings:[{id:'class',label:'Event class',fieldId:field.id,fieldVersion:1,source:{fieldId:profile.id,fieldVersion:1},valueMap:{child:'junior',adult:'senior'}}],nodes:[{id:'open',parentId:null,label:'Open',order:0,conditions:[]},{id:'junior',parentId:'open',label:'Junior',order:0,conditions:[{bindingId:'class',op:'eq',value:'junior'}]},{id:'senior',parentId:'open',label:'Senior',order:1,conditions:[{bindingId:'class',op:'eq',value:'senior'}]}],defaults:setup};
  const person:ProfileFieldValue={id:JSON.stringify([entry.archerId,profile.id,1]),personId:entry.archerId,fieldId:profile.id,fieldVersion:1,value:'child',actorId:source.user.id,at};
  const values=[{bindingId:'class',fieldId:field.id,fieldVersion:1,value:'junior',source:'profile' as const,sourceValueId:person.id,sourceFieldId:profile.id,sourceFieldVersion:1,sourceValueVersion:1,capturedAt:at}];
  const assignment:ClassificationAssignment={id:'original-classification',eventId:entry.eventId,roundId:'classified-round',entryId:entry.id,scheme:{id:scheme.id,version:1},sequence:1,values,setup,...evaluateClassification(scheme,[profile,field],values,setup),actorId:source.user.id,at,reason:'Initial private source capture.',requestHash:'synthetic-original'};
  const event=f.bundle.collections.events.find(event=>event.id===entry.eventId),round={id:assignment.roundId,eventId:entry.eventId,name:'Classified round',ordinal:2,presetId:event.presetId,presetVersion:event.presetVersion,status:'open',sealedAt:at,classificationPolicy:assignment.scheme,policyDeclarations:[{id:'classified-policy',policy:'single',kind:'initial',effectiveAt:at,actorId:source.user.id,scope:'whole-round'}]};
  const initial={fieldDefinitions:[profile,field],classificationSchemes:[scheme],profileFieldValues:[person],rounds:[round],classificationAssignments:[assignment]};
  expect(await commit(source.db,await site(source.db),source.user,Object.entries(initial).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),before:null,body}))),{kind:'synthetic-classification'})).toBe(true);
  const correctedValues=[{bindingId:'class',fieldId:field.id,fieldVersion:1,value:'senior',source:'entry' as const,capturedAt:at}],corrected:ClassificationAssignment={...assignment,id:'corrected-classification',sequence:2,previousId:assignment.id,values:correctedValues,...evaluateClassification(scheme,[profile,field],correctedValues,setup),reason:'Reviewed entry override.',requestHash:'synthetic-correction'};
  expect(await commit(source.db,await site(source.db),source.user,[{collection:'profileFieldValues',id:person.id,before:await get(source.db,1,'profileFieldValues',person.id),body:{...person,value:'adult'}},{collection:'classificationAssignments',id:corrected.id,before:null,body:corrected}],{kind:'synthetic-classification-correction'})).toBe(true);
  return {...f,profile,field,scheme,person,assignment,corrected,round,bundle:await exportBundle(source.env,source.user)};
}
async function coachingArchive(){
  const f=await sourceArchive(),{source,entry,second}=f,event=f.bundle.collections.events.find(item=>item.id===entry.eventId),preset=f.bundle.collections.presets.find(item=>item.id===event.presetId&&item.version===event.presetVersion);
  const activity=(await declareActivity(source.env,source.user,{id:'declared-practice',eventId:event.id,roundId:event.id,environment:'practice',occurredOn:'2026-11-21',reason:'Declared original practice.',expectedPreviousId:null,expectedRevision:(await site(source.db)).revision})).declaration;
  const noteInput={id:'private-note',commandId:'note-original',expectedVersion:0,eventId:event.id,roundId:event.id,entryId:entry.id,end:1,text:'Original private coaching observation.',kind:'reflection'};
  const firstNote=(await saveNote(source.env,source.user,noteInput)).note;
  expect((await receive(source.env,source.user,{...second,id:'score-operation-three',baseRevision:2,predecessorId:second.id,marks:second.marks.map((mark,index)=>index===0?{...mark,symbol:'10'}:mark)})).status).toBe('received');
  const note=(await saveNote(source.env,source.user,{...noteInput,commandId:'note-amendment',expectedVersion:1,text:'Revised private coaching observation.',reason:'Clarified the observation after reviewing the score correction.'})).note;
  const scoreDefinition:GoalDefinition={type:'score',target:50,startsOn:'2026-11-01',due:'2026-12-01',text:'Private comparable score goal.',criteria:{presetId:preset.id,presetVersion:preset.version,bow:entry.bow,distance:entry.distance,unit:'m',face:entry.face!,environments:['practice'],doubleOnly:false}};
  const scoreGoal=(await saveGoal(source.env,source.user,{...scoreDefinition,id:'score-goal',commandId:'score-goal-original',expectedVersion:0,archerId:entry.archerId})).goal;
  const definition:GoalDefinition={type:'process',target:3,startsOn:'2026-11-01',due:'2026-12-01',text:'Private process goal.',activitySource:'declared',unit:'sessions'};
  const processGoal=(await saveGoal(source.env,source.user,{...definition,id:'process-goal',commandId:'process-goal-original',expectedVersion:0,archerId:entry.archerId})).goal;
  const evidenceInput={id:'process-original',goalId:processGoal.id,goalVersion:1,quantity:2,unit:'sessions',occurredOn:'2026-11-21',text:'Private original practice evidence.',status:'confirmed',reason:'Original declared evidence.'};
  const original=(await saveGoalEvidence(source.env,source.user,{...evidenceInput,expectedRevision:(await site(source.db)).revision})).evidence;
  const revisedGoal=(await saveGoal(source.env,source.user,{...definition,id:processGoal.id,commandId:'process-goal-revision',expectedVersion:1,archerId:entry.archerId,text:'Private revised process goal.',reason:'Clarified the goal definition.'})).goal;
  const amended=(await saveGoalEvidence(source.env,source.user,{...evidenceInput,id:'process-amendment',goalVersion:2,rootId:original.id,previousId:original.id,quantity:4,reason:'Corrected the declared session count.',expectedRevision:(await site(source.db)).revision})).evidence;
  const retracted=(await saveGoalEvidence(source.env,source.user,{...evidenceInput,id:'process-retraction',goalVersion:2,rootId:original.id,previousId:amended.id,quantity:4,status:'retracted',reason:'Retracted duplicate declared evidence.',expectedRevision:(await site(source.db)).revision})).evidence;
  const retained=(await saveGoalEvidence(source.env,source.user,{...evidenceInput,id:'process-retained',goalVersion:2,quantity:3,reason:'Confirmed separate declared practice.',expectedRevision:(await site(source.db)).revision})).evidence;
  await declareActivity(source.env,source.user,{id:'corrected-practice',eventId:event.id,roundId:event.id,environment:'practice',occurredOn:'2026-11-22',reason:'Corrected the declared practice date.',expectedPreviousId:activity.id,expectedRevision:(await site(source.db)).revision});
  const data=filterBootstrap(await rawBootstrap(source.db,await site(source.db),source.user),source.user);
  const progress=data.goals.map(goal=>({id:goal.id,...evaluateGoal(goal,data),sourceRevision:0}));
  return {...f,activity,firstNote,note,scoreGoal,processGoal:revisedGoal,original,amended,retracted,retained,progress,bundle:await exportBundle(source.env,source.user)};
}
async function cohortArchive(rangeEnds=1){
  const f=await sourceArchive(),{source,entry,first}=f;
  const preset={...createSampleData('cohort-rules').presets[0],id:'cohort-short-rules',version:1,ends:rangeEnds,arrowsPerEnd:2,openingEnds:1,closingEnds:1};
  await commit(source.db,await site(source.db),source.user,[{collection:'presets',id:aggregateKey('presets',preset),before:null,body:preset}]);
  const refs=[];
  for(const [index,occurredOn] of ['2026-11-21','2026-11-23','2026-11-25'].entries()){
    const roundId='cohort-round-'+index;
    await saveRound(source.env,source.user,{id:roundId,eventId:entry.eventId,name:roundId,presetId:preset.id,presetVersion:1,recordPolicy:'single'});
    const {round}=await changeRound(source.env,source.user,roundId,'open',{expectedVersion:1});
    const prepared=await saveMovement(source.env,source.user,{id:'cohort-preparation-'+index,eventId:entry.eventId,roundId,kind:'entry-assignment',entryId:entry.id,groupId:entry.groupId,laneId:entry.laneId,firstEnd:1,reason:'Capture comparable shooting conditions before scoring.',entries:[{entryId:entry.id,expectedVisitId:null,bow:entry.bow,division:entry.division,distance:entry.distance,unit:entry.unit,face:entry.face}]});
    const grant:Grant={id:'cohort-grant-'+index,userId:source.user.id,keeperId:source.user.id,keeperName:source.user.name,eventId:entry.eventId,roundId,policyDeclarationId:round.policyDeclarations[0].id,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
    await commit(source.db,await site(source.db),source.user,[{collection:'grants',id:grant.id,before:null,body:grant}]);
    for(let end=1;end<=rangeEnds;end++)expect((await receive(source.env,source.user,{...first,id:`cohort-score-${index}-${end}`,end,grantId:grant.id,roundId,policyDeclarationId:grant.policyDeclarationId,laneVisitId:prepared.visits[0].id,marks:[{id:`cohort-mark-${index}-${end}-1`,symbol:String(rangeEnds===1?8+index:2+2*end)},{id:`cohort-mark-${index}-${end}-2`,symbol:String(rangeEnds===1?10:4+2*end)}]})).status).toBe('received');
    await declareActivity(source.env,source.user,{id:'cohort-activity-'+index,eventId:entry.eventId,roundId,environment:index===0?'practice':'competition',occurredOn,reason:'Explicit comparison activity.',expectedPreviousId:null,expectedRevision:(await site(source.db)).revision});
    refs.push({eventId:entry.eventId,roundId,entryId:entry.id});
  }
  const before=await exportBundle(source.env,source.user),secondPerson=before.collections.people.find(person=>person.id!==entry.archerId)!;
  const cohortInput={id:'history-team',commandId:'team-original',expectedVersion:0,name:'Private original team',archerIds:[entry.archerId],coachIds:[]};
  const originalCohort=(await saveCohort(source.env,source.user,cohortInput)).cohort;
  let previousId:string|null=null;
  const memberships=[];
  for(const [index,effectiveOn] of ['2026-11-20','2026-11-22','2026-11-24'].entries()){
    const {membership}=await declareMembership(source.env,source.user,{id:'membership-'+index,cohortId:originalCohort.id,archerId:entry.archerId,effectiveOn,member:index!==1,reason:['Initial affiliation.','Left the team.','Rejoined the team.'][index],expectedPreviousId:previousId,expectedRevision:(await site(source.db)).revision});
    memberships.push(membership);previousId=membership.id;
  }
  const cohort=(await saveCohort(source.env,source.user,{...cohortInput,commandId:'team-revision',expectedVersion:1,name:'Private revised team',archerIds:[entry.archerId,secondPerson.id],reason:'Add an unscored archer without inventing historical membership.'})).cohort;
  const definition:ComparisonViewDefinition={population:{kind:'cohort',cohortId:cohort.id},from:'2026-11-20',to:'2026-11-26',setup:{presetId:preset.id,presetVersion:1,bow:entry.bow,distance:entry.distance,unit:'m',face:entry.face!},metrics:{algorithmVersion:'1',earlierPosition:1,laterPosition:2,openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true,precision:2},includeProvisional:false,doubleOnly:false,selection:{kind:'matching'},display:{tab:'archers',sort:'date-asc',columns:['total','positions','coverage']}};
  const viewInput={id:'private-comparison',commandId:'comparison-original',expectedVersion:0,name:'Private original comparison',definition};
  const originalView=(await saveComparisonView(source.env,source.user,viewInput)).view;
  const view=(await saveComparisonView(source.env,source.user,{...viewInput,commandId:'comparison-revision',expectedVersion:1,name:'Private revised comparison',definition:{...definition,...(rangeEnds===3?{metrics:{...defaultAnalysisMetrics(preset),halfComparison:'mean-end',ranges:{firstHalf:{from:1,to:2},secondHalf:{from:3,to:3},opening:{from:2,to:3},closing:{from:3,to:3}}}}:{}),selection:{kind:'explicit',rounds:refs},display:{...definition.display,tab:'rounds',sort:'date-desc'}},reason:'Retain the original definition while selecting explicit rounds.'})).view;
  const futureCohort=(await saveCohort(source.env,source.user,{...cohortInput,id:'future-team',commandId:'future-team-original',name:'Later unrelated team'})).cohort;
  const {round:futureRound}=await saveRound(source.env,source.user,{id:'future-comparison-round',eventId:entry.eventId,name:'Later unrelated round',presetId:preset.id,presetVersion:1,recordPolicy:'single'});
  const data=await rawBootstrap(source.db,await site(source.db),source.user),filtered=filterBootstrap(data,source.user),access={archerIds:filtered.people.filter(person=>canManageProgress(source.user,person,data)).map(person=>person.id),cohortIds:filtered.cohorts.map(cohort=>cohort.id)};
  const comparison={...evaluateComparisonView(view.definition,filtered,access),sourceRevision:0};
  const bundle=await exportBundle(source.env,source.user);
  expect(bundle.collections.scores).toEqual(before.collections.scores);expect(bundle.collections.laneVisits).toEqual(before.collections.laneVisits);
  return {...f,preset,refs,cohort,originalCohort,memberships,originalView,view,futureCohort,futureRound,comparison,bundle};
}
function rewriteClassification(bundle:Bundle,collection:string,id:string,mutate:(item:any)=>void){for(const row of bundle.journal.filter(row=>row.collection===collection&&JSON.parse(row.body).id===id)){const item=JSON.parse(row.body);mutate(item);row.body=JSON.stringify(item);}for(const item of bundle.collections[collection].filter(item=>item.id===id))mutate(item);}
function appendClassification(bundle:Bundle,collection:string,item:any,version=1,deleted=0){const original=bundle.journal.at(-1)!;bundle.journal.push({...original,seq:++bundle.revision,collection,entity_id:aggregateKey(collection,item),version,body:JSON.stringify(item),deleted});const index=bundle.collections[collection].findIndex(value=>aggregateKey(collection,value)===aggregateKey(collection,item));if(index>=0){if(deleted)bundle.collections[collection].splice(index,1);else bundle.collections[collection][index]=item;}else if(!deleted)bundle.collections[collection].push(item);}
function rewriteJournalRow(bundle:Bundle,row:Bundle['journal'][number],mutate:(item:any)=>void){const item=JSON.parse(row.body);mutate(item);row.body=JSON.stringify(item);const projection=bundle.collections[row.collection].find(value=>aggregateKey(row.collection,value)===row.entity_id);if(projection)mutate(projection);}
function removeJournalRow(bundle:Bundle,row:Bundle['journal'][number]){bundle.journal=bundle.journal.filter(item=>item!==row);bundle.journal.forEach((item,index)=>item.seq=index+1);bundle.revision=bundle.journal.length;bundle.collections[row.collection]=bundle.collections[row.collection].filter(item=>aggregateKey(row.collection,item)!==row.entity_id);}
afterEach(()=>{vi.useRealTimers();for(const db of databases.splice(0))db.close();});

describe('portable event participation without imported organizer permissions',()=>{
  it('retains host, registration decisions and membership evidence through two restores without activating organizers',async()=>{
    const source=await fixture('event-source'),target=await fixture('event-target'),state=await site(source.db),targetState=await site(target.db),sample=createSampleData(state.site_id);
    const event={...sample.events[0],id:'portable-event',name:'Synthetic visiting archer event',date:'2026-06-01',status:'draft' as const},preset=sample.presets.find(item=>item.id===event.presetId&&item.version===event.presetVersion)!;
    const account:User={id:'portable-organizer',name:'Synthetic event organizer',email:'organizer@example.test',roles:['participant']};
    const person={id:'portable-visitor',name:'Synthetic visitor',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]};
    const revision=<T>(definition:T,version=1,previousId?:string):EventRevision<T>=>({id:crypto.randomUUID(),version,...(previousId?{previousId}:{}),at:now(),actorId:source.user.id,actorName:source.user.name,reason:'Explicit synthetic participation review.',commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),definition});
    const clubDefinition={name:'Visiting club',active:true},club:Club={id:'visitor-club',...clubDefinition,revision:1,history:[revision(clubDefinition)]};
    const membershipDefinition={clubId:club.id,personId:person.id,periods:[{id:'visitor-period',joinedOn:'2026-01-01',leftOn:null}]},membership:ClubMembership={id:'visitor-membership',...membershipDefinition,revision:1,history:[revision(membershipDefinition)]};
    const hostDefinition={eventId:event.id,host:{kind:'independent' as const,name:'Synthetic independent host'},registrationOpen:true},host:EventHost={id:event.id,...hostDefinition,revision:1,history:[revision(hostDefinition)]};
    const authorityDefinition={eventId:event.id,userId:account.id,actions:['register'] as EventAuthority['actions'],revoked:false,expiresAt:null,issuedSiteId:targetState.site_id,issuedGeneration:targetState.generation+1},authority:EventAuthority={id:'portable-event-authority',...authorityDefinition,revision:1,history:[revision(authorityDefinition)]};
    const registrationDefinition={eventId:event.id,entryId:'portable-entry',personId:person.id,bow:'Recurve',state:'requested' as const,hostRef:{id:host.id,version:1},representation:{kind:'club' as const,clubId:club.id,clubVersion:1,name:club.name},representationSource:{kind:'membership' as const,membershipId:membership.id,membershipVersion:1,periodId:'visitor-period',effectiveOn:'2026-06-01'},setup:{name:person.name,archerNumber:'Visitor-1',division:'',distance:preset.distance,unit:preset.unit,face:preset.face,shootingOrder:false},decisionReason:null};
    const requested:EventRegistration={id:'portable-registration',...registrationDefinition,revision:1,history:[revision(registrationDefinition)]};
    const initial=[['identities',account],['people',person],['presets',preset],['events',event],['clubs',club],['clubMemberships',membership],['eventHosts',host],['eventAuthorities',authority],['eventRegistrations',requested]] as const;
    expect(await commit(source.db,state,source.user,initial.map(([collection,body])=>({collection,id:aggregateKey(collection,body),before:null,body})))).toBe(true);
    const acceptedDefinition={...registrationDefinition,state:'accepted' as const},accepted:EventRegistration={...requested,...acceptedDefinition,revision:2,history:[...requested.history,revision(acceptedDefinition,2,requested.history[0].id)]};
    const entry={id:accepted.entryId,eventId:event.id,archerId:person.id,bow:accepted.bow,...accepted.setup,status:'accepted',groupId:null,laneId:null};
    expect(await commit(source.db,await site(source.db),source.user,[{collection:'entries',id:entry.id,before:null,body:entry},{collection:'eventRegistrations',id:accepted.id,before:await get(source.db,1,'eventRegistrations',accepted.id),body:accepted}])).toBe(true);
    // A later corrected membership must not rewrite the accepted entry's source.
    const correctedDefinition={...membershipDefinition,periods:[{...membershipDefinition.periods[0],leftOn:'2026-03-01'}]},corrected:ClubMembership={...membership,...correctedDefinition,revision:2,history:[...membership.history,revision(correctedDefinition,2,membership.history[0].id)]};
    expect(await commit(source.db,await site(source.db),source.user,[{collection:'clubMemberships',id:membership.id,before:await get(source.db,1,'clubMemberships',membership.id),body:corrected}])).toBe(true);
    source.sql.prepare('INSERT INTO event_authority_activations VALUES(?,?,?)').run(1,authority.id,1);
    const bundle=await exportBundle(source.env,source.user);expect(Object.keys(bundle.collections)).not.toContain('event_authority_activations');
    expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);const again=await exportBundle(target.env,target.user),restored=await site(target.db);
    for(const collection of ['eventHosts','eventAuthorities','eventRegistrations','entries','clubMemberships'])expect(again.collections[collection]).toEqual(bundle.collections[collection]);
    expect(target.sql.prepare('SELECT * FROM event_authority_activations').all()).toEqual([]);
    expect(activeEventAuthority(authority,{siteId:restored.site_id,generation:restored.generation,eventId:event.id,userId:account.id,action:'register',at:now()},undefined)).toBe(false);
    target.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(account.id,account.name,account.email,0,0);target.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(account.id,JSON.stringify(account.roles));
    expect(await eventNavigation(target.db,restored,account)).toEqual([]);
    const next=await fixture('event-second-target');expect((await restoreBundle(next.env,next.user,again)).ok).toBe(true);expect((await exportBundle(next.env,next.user)).collections.eventRegistrations).toEqual([accepted]);
    expect(next.sql.prepare('SELECT * FROM event_authority_activations').all()).toEqual([]);
    const corrupt=structuredClone(bundle);
    rewriteClassification(corrupt,'eventRegistrations',accepted.id,item=>{item.hostRef={id:'missing-host',version:1};for(const revision of item.history)revision.definition.hostRef={id:'missing-host',version:1};});await resign(corrupt);
    const rejected=await fixture('event-corrupt-target'),unchanged=await site(rejected.db);
    await expect(restoreBundle(rejected.env,rejected.user,corrupt)).rejects.toThrow(/host/i);
    expect(await site(rejected.db)).toEqual(unchanged);expect(rejected.r2.putCalls).toBe(0);expect(rejected.sql.prepare('SELECT * FROM event_authority_activations').all()).toEqual([]);
  });
});

describe('portable round review settings',()=>{
  async function reviewArchive(){
    const f=await cohortArchive(3),state=await site(f.source.db),scope=f.refs[0],metrics=defaultAnalysisMetrics(f.preset);
    const command=(expectedVersion:number,low:number)=>({commandId:'settings-'+expectedVersion,siteId:state.site_id,generation:state.generation,...scope,presetId:f.preset.id,presetVersion:1,expectedVersion,
      metrics:{...metrics,lowShotThreshold:low,ranges:{...metrics.ranges,opening:{from:2,to:3}}}});
    await saveReviewSettings(f.source.env,f.source.user,command(0,4));
    await saveReviewSettings(f.source.env,f.source.user,command(1,7));
    return {...f,id:await reviewSettingsId(f.source.user.id,scope),bundle:await exportBundle(f.source.env,f.source.user)};
  }
  it('restores every version with the same low-shot threshold and ranges, twice, for their author only',async()=>{
    const f=await reviewArchive(),target=await fixture('settings-target'),next=await fixture('settings-second-target');
    const [saved]=f.bundle.collections.reviewSettings;
    expect(saved).toMatchObject({id:f.id,revision:2,metrics:{lowShotThreshold:7,ranges:{opening:{from:2,to:3}}}});
    expect(saved.history.map((h:any)=>h.metrics.lowShotThreshold)).toEqual([4,7]);
    const history=(bundle:Bundle)=>bundle.journal.filter(row=>row.collection==='reviewSettings').map(row=>[row.entity_id,row.version,row.body]);
    expect(history(f.bundle)).toHaveLength(2);
    expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    const again=await exportBundle(target.env,target.user);
    expect(again.collections.reviewSettings).toEqual([saved]);expect(history(again)).toEqual(history(f.bundle));
    const raw=await rawBootstrap(target.db,await site(target.db),target.user);
    expect(raw.reviewSettings).toHaveLength(1);expect(filterBootstrap(raw,target.user).reviewSettings).toEqual([]);
    // The same account reads them again once it signs in at the restored site.
    expect(filterBootstrap(raw,f.source.user).reviewSettings).toMatchObject([{revision:2,metrics:saved.metrics}]);
    expect((await restoreBundle(next.env,next.user,again)).ok).toBe(true);
    expect(history(await exportBundle(next.env,next.user))).toEqual(history(f.bundle));
  });
  it('refuses rewritten, moved or unrelated settings before changing the destination',async()=>{
    const f=await reviewArchive();
    const cases:Record<string,[RegExp,(bundle:Bundle)=>unknown]>={
      prefix:[/Earlier review settings were rewritten/,bundle=>rewriteClassification(bundle,'reviewSettings',f.id,item=>{if(item.revision===2)item.history[0].metrics.lowShotThreshold=1;})],
      author:[/different account or round/,bundle=>rewriteClassification(bundle,'reviewSettings',f.id,item=>{item.authorId='someone-else';for(const h of item.history)h.actorId='someone-else';})],
      actor:[/does not match its schema/,bundle=>rewriteClassification(bundle,'reviewSettings',f.id,item=>{item.history.at(-1).actorId='someone-else';})],
      head:[/does not match its schema/,bundle=>rewriteClassification(bundle,'reviewSettings',f.id,item=>{item.metrics.lowShotThreshold=2;})],
      early:[/invalid or deleted history/,bundle=>{const row=bundle.journal.find(row=>row.collection==='reviewSettings'&&row.version===1)!,item=JSON.parse(row.body);item.metrics.lowShotThreshold=2;row.body=JSON.stringify(item);}],
      moved:[/different account or round/,bundle=>rewriteClassification(bundle,'reviewSettings',f.id,item=>{item.roundId=f.refs[1].roundId;})],
      range:[/do not match their round/,bundle=>rewriteClassification(bundle,'reviewSettings',f.id,item=>{for(const m of [item.metrics,...item.history.map((h:any)=>h.metrics)])m.ranges.closing.to=4;})],
      format:[/do not match their round/,bundle=>rewriteClassification(bundle,'reviewSettings',f.id,item=>{for(const h of item.history)h.presetVersion=9;})],
      missing:[/missing a version/,bundle=>{bundle.journal=bundle.journal.filter(row=>row.collection!=='reviewSettings'||row.version!==1);bundle.journal.find(row=>row.collection==='reviewSettings')!.version=1;bundle.journal.forEach((row,index)=>row.seq=index+1);bundle.revision=bundle.journal.length;}],
      deleted:[/invalid or deleted history/,bundle=>appendClassification(bundle,'reviewSettings',structuredClone(bundle.collections.reviewSettings[0]),3,1)],
      projection:[/projection does not match/,bundle=>{bundle.collections.reviewSettings[0].metrics.lowShotThreshold=2;}],
    };
    for(const [mode,[message,change]] of Object.entries(cases)){
      const bundle=structuredClone(f.bundle);change(bundle);await resign(bundle);
      const target=await fixture('settings-'+mode),before=await site(target.db);
      await expect(restoreBundle(target.env,target.user,bundle),mode).rejects.toThrow(message);
      expect(await site(target.db),mode).toEqual(before);expect(target.r2.putCalls,mode).toBe(0);
    }
    // A record for a round that never existed keeps a valid identity of its own.
    const bundle=structuredClone(f.bundle),stray=structuredClone(bundle.collections.reviewSettings[0]),target=await fixture('settings-stray');
    stray.roundId='missing-round';stray.id=await reviewSettingsId(stray.authorId,stray);stray.history=[{...stray.history[0]}];stray.revision=1;stray.commandId=stray.history[0].id;stray.metrics=stray.history[0].metrics;stray.updatedAt=stray.createdAt;
    appendClassification(bundle,'reviewSettings',stray);await resign(bundle);
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/missing, future or unrelated round/);
  });
  it('accepts an older export without review settings',async()=>{
    const f=await sourceArchive();delete f.bundle.collections.reviewSettings;await resign(f.bundle);
    const target=await fixture('older-settings');expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    expect((await exportBundle(target.env,target.user)).collections.reviewSettings).toEqual([]);
  });
});

describe('portable club affiliation without imported execution permissions',()=>{
  it('retains corrected membership and authority history through two restores but never imports activations',async()=>{
    const source=await fixture('club-source'),target=await fixture('club-target'),state=await site(source.db),targetState=await site(target.db);
    const account:User={id:'club-roster-account',name:'Synthetic club roster account',email:'club-roster@example.test',roles:['participant']};
    const person={id:'club-person',name:'Synthetic club member',bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]};
    const revision=<T>(definition:T,version=1,previousId?:string):ClubRevision<T>=>({id:crypto.randomUUID(),version,...(previousId?{previousId}:{}),at:now(),actorId:source.user.id,actorName:source.user.name,reason:'Reviewed club declaration.',commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),definition});
    const clubDefinition={name:'Synthetic North Club',active:true},club:Club={id:'north-club',...clubDefinition,revision:1,history:[revision(clubDefinition)]};
    const memberDefinition={clubId:club.id,personId:person.id,periods:[{id:'first-period',joinedOn:'2026-01-01',leftOn:null}]},membership:ClubMembership={id:'north-member',...memberDefinition,revision:1,history:[revision(memberDefinition)]};
    // Even source scope deliberately matching the destination's next generation
    // is insufficient to authorize access: local activation is nonportable.
    const authorityDefinition={clubId:club.id,userId:account.id,actions:['roster'] as ClubAuthority['actions'],revoked:false,expiresAt:null,issuedSiteId:targetState.site_id,issuedGeneration:targetState.generation+1};
    const authority:ClubAuthority={id:'north-authority',...authorityDefinition,revision:1,history:[revision(authorityDefinition)]};
    expect(await commit(source.db,state,source.user,[{collection:'identities',id:account.id,before:null,body:account},{collection:'people',id:person.id,before:null,body:person},{collection:'clubs',id:club.id,before:null,body:club},{collection:'clubMemberships',id:membership.id,before:null,body:membership},{collection:'clubAuthorities',id:authority.id,before:null,body:authority}])).toBe(true);
    const correctedDefinition={...memberDefinition,periods:[{...memberDefinition.periods[0],leftOn:'2026-06-01'},{id:'rejoined-period',joinedOn:'2026-09-01',leftOn:null}]};
    const corrected:ClubMembership={...membership,...correctedDefinition,revision:2,history:[...membership.history,revision(correctedDefinition,2,membership.history[0].id)]};
    expect(await commit(source.db,await site(source.db),source.user,[{collection:'clubMemberships',id:membership.id,before:await get(source.db,state.generation,'clubMemberships',membership.id),body:corrected}])).toBe(true);
    source.sql.prepare('INSERT INTO club_authority_activations VALUES(?,?,?)').run(state.generation,authority.id,authority.revision);
    const bundle=await exportBundle(source.env,source.user);
    expect(Object.keys(bundle.collections)).not.toContain('club_authority_activations');
    expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    const restoredState=await site(target.db),again=await exportBundle(target.env,target.user);
    for(const collection of ['clubs','clubMemberships','clubAuthorities'])expect(again.collections[collection]).toEqual(bundle.collections[collection]);
    expect(target.sql.prepare('SELECT * FROM club_authority_activations').all()).toEqual([]);
    const scope={siteId:restoredState.site_id,generation:restoredState.generation,clubId:club.id,userId:account.id,action:'roster' as const,at:now()};
    expect(activeClubAuthority(authority,scope,undefined)).toBe(false);
    // Make the restored historical account active explicitly; the club grant
    // must still remain unavailable, independently of restored member fences.
    target.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(account.id,account.name,account.email,0,0);
    target.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(account.id,JSON.stringify(account.roles));
    expect(await clubNavigation(target.db,restoredState,account)).toEqual([]);
    expect(clubMembershipAt(again.collections.clubMemberships,{clubId:club.id,personId:person.id},'2026-07-01').status).toBe('not-member');
    expect(clubMembershipAt(again.collections.clubMemberships,{clubId:club.id,personId:person.id},'2026-09-01').status).toBe('member');
    const next=await fixture('club-second-target');expect((await restoreBundle(next.env,next.user,again)).ok).toBe(true);
    expect((await exportBundle(next.env,next.user)).collections.clubMemberships).toEqual([corrected]);
    expect(next.sql.prepare('SELECT * FROM club_authority_activations').all()).toEqual([]);
  });
  it('rejects an invalid club history before changing destination state',async()=>{
    const source=await fixture('bad-club-source'),target=await fixture('bad-club-target'),before=await site(target.db),bundle=await exportBundle(source.env,source.user);
    const definition={name:'Invalid history',active:true},body={id:'bad-club',...definition,revision:1,history:[{id:'first-revision',version:1,at:now(),actorId:'missing-account',actorName:'Missing source actor',reason:'Invalid source reference.',commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),definition}]};
    appendClassification(bundle,'clubs',body);await resign(bundle);
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/future account/);
    expect(await site(target.db)).toEqual(before);expect(target.r2.putCalls).toBe(0);expect(target.sql.prepare('SELECT * FROM club_authority_activations').all()).toEqual([]);
  });
});

describe('portable teams, effective membership and private comparisons',()=>{
  it('reproduces a dated club comparison without copying grants, owner access or a roster snapshot',async()=>{
    const {source,entry,view,refs}=await cohortArchive();
    const clubId='comparison-club';
    const command=(id:string,definition:object)=>({id,definition,expectedGeneration:1,expectedVersion:0,commandId:crypto.randomUUID(),reason:'Synthetic transfer review.'});
    await saveClub(source.env,source.user,command(clubId,{name:'North club',active:true}));
    await saveClubMembership(source.env,source.user,clubId,command('member',{clubId,personId:entry.archerId,periods:[
      {id:'first',joinedOn:'2026-11-21',leftOn:'2026-11-23'},{id:'return',joinedOn:'2026-11-25',leftOn:null}
    ]}));
    const saved=(await saveComparisonView(source.env,source.user,{commandId:'club-view',expectedVersion:0,id:'club-comparison',name:'Club results',definition:{...view.definition,population:{kind:'club',clubId}}})).view;
    await saveClub(source.env,source.user,command('later-club',{name:'Later club',active:true}));
    const compute=async(db:typeof source)=>{
      const state=await site(db.db),data=await rawBootstrap(db.db,state,db.user);
      const filtered=filterBootstrap(data,db.user,await rosterPermissions(db.db,state,db.user));
      const retained=data.comparisonViews!.find(item=>item.id===saved.id)!;
      expect(retained.definition.population).toEqual({kind:'club',clubId});
      expect(filtered.comparisonViews?.some(item=>item.id===saved.id)).toBe(db===source);
      const clubRoster=await coachingRoster(db.db,state,db.user,clubId);
      return {...evaluateComparisonView(retained.definition,filtered,{archerIds:[entry.archerId],cohortIds:[],clubRoster}),sourceRevision:0};
    };
    const before=await compute(source);
    expect(before.included.map(r=>[r.roundId,r.membershipPeriodId])).toEqual([[refs[2].roundId,'return'],[refs[0].roundId,'first']]);
    const bundle=await exportBundle(source.env,source.user),target=await fixture('target-club-comparison');
    expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    expect(await compute(target)).toEqual(before);
    for(const id of ['missing-club','later-club']){
      const bad=structuredClone(bundle),empty=await fixture(id);
      rewriteClassification(bad,'comparisonViews',saved.id,item=>{item.definition.population.clubId=id;item.history[0].definition.population.clubId=id;});
      await resign(bad);
      const original=await site(empty.db);
      await expect(restoreBundle(empty.env,empty.user,bad)).rejects.toThrow(/missing or future population/);
      expect(await site(empty.db)).toEqual(original);expect(empty.r2.putCalls).toBe(0);
    }
  });
  it('restores exact scope and view histories, historical affiliation and numeric comparisons without transferring view ownership',async()=>{
    const f=await cohortArchive(),target=await fixture('cohort-target');
    expect(f.comparison.status).toBe('ready');expect(f.comparison.included.map(row=>row.roundId),JSON.stringify({active:f.comparison.active,excluded:f.comparison.excluded})).toEqual([f.refs[2].roundId,f.refs[0].roundId]);
    expect(f.comparison.included.map(row=>row.membershipId)).toEqual([f.memberships[2].id,f.memberships[0].id]);
    expect(f.comparison.comparison.practice.meanScore).toBe(18);expect(f.comparison.comparison.competition.meanScore).toBe(20);
    expect(f.comparison.excluded).toEqual(expect.arrayContaining([expect.objectContaining({roundId:f.refs[1].roundId,reason:'The archer was not a declared cohort member on this activity date.'})]));
    expect(f.comparison.roster.some(row=>row.membership==='unknown')).toBe(true);
    expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    const again=await exportBundle(target.env,target.user);
    for(const collection of ['cohorts','cohortMemberships','comparisonViews','activityDeclarations','scores','laneVisits'])expect(again.collections[collection]).toEqual(f.bundle.collections[collection]);
    const history=(bundle:Bundle)=>bundle.journal.filter(row=>['cohorts','cohortMemberships','comparisonViews'].includes(row.collection)).map(row=>[row.collection,row.entity_id,row.version,row.body]);
    expect(history(again)).toEqual(history(f.bundle));
    const raw=await rawBootstrap(target.db,await site(target.db),target.user),filtered=filterBootstrap(raw,target.user);
    expect(filtered.comparisonViews).toEqual([]);expect(raw.comparisonViews![0].authorId).toBe(f.source.user.id);
    const access={archerIds:filtered.people.filter(person=>canManageProgress(target.user,person,raw)).map(person=>person.id),cohortIds:filtered.cohorts.map(cohort=>cohort.id)};
    expect({...evaluateComparisonView(f.view.definition,filtered,access),sourceRevision:0}).toEqual(f.comparison);
    expect(evaluateComparisonView(f.view.definition,filtered,{archerIds:[],cohortIds:[]}).status).toBe('invalid');
    expect(membershipAt(raw.cohortMemberships!,{cohortId:f.cohort.id,archerId:f.entry.archerId},'2026-11-21')).toMatchObject({status:'member',membership:{id:f.memberships[0].id}});
    const secondTarget=await fixture('cohort-second-target');expect((await restoreBundle(secondTarget.env,secondTarget.user,again)).ok).toBe(true);
    expect(history(await exportBundle(secondTarget.env,secondTarget.user))).toEqual(history(f.bundle));
  });
  it('rejects forged references, rewritten definitions, membership chains and projection mismatches before destination writes',async()=>{
    const f=await cohortArchive();
    for(const mode of ['team-person','team-prefix','team-projection','membership-missing-team','membership-future-team','membership-person','membership-fork','membership-backdate','membership-predecessor','membership-rewrite','membership-projection','view-population','view-future-team','view-future-round','view-missing-round','view-rule','view-prefix','view-author','view-metric-version','view-projection']){
      const bundle=structuredClone(f.bundle);
      if(mode==='team-person')rewriteClassification(bundle,'cohorts',f.cohort.id,item=>{item.archerIds[0]='missing-person';for(const revision of item.history)revision.definition.archerIds[0]='missing-person';});
      else if(mode==='team-prefix')rewriteClassification(bundle,'cohorts',f.cohort.id,item=>{if(item.revision===2)item.history[0].definition.name='Rewritten original team.';});
      else if(mode==='team-projection')bundle.collections.cohorts.find(item=>item.id===f.cohort.id)!.name='Unjournaled name';
      else if(mode==='membership-fork')appendClassification(bundle,'cohortMemberships',{...f.memberships[1],id:'forked-membership'});
      else if(mode==='membership-rewrite')appendClassification(bundle,'cohortMemberships',{...f.memberships[0],reason:'Rewritten immutable reason.'},2);
      else if(mode==='membership-projection')bundle.collections.cohortMemberships[0].reason='Unjournaled reason';
      else if(mode.startsWith('membership-'))for(const membership of f.memberships)rewriteClassification(bundle,'cohortMemberships',membership.id,item=>{
        if(mode==='membership-missing-team')item.cohortId='missing-team';else if(mode==='membership-future-team')item.cohortId=f.futureCohort.id;else if(mode==='membership-person')item.archerId='missing-person';else if(mode==='membership-backdate'&&item.sequence===2)item.effectiveOn='2026-11-19';else if(mode==='membership-predecessor'&&item.sequence===2)item.previousId=f.memberships[2].id;
      });
      else if(mode==='view-projection')bundle.collections.comparisonViews[0].name='Unjournaled view';
      else rewriteClassification(bundle,'comparisonViews',f.view.id,item=>{
        if(mode==='view-prefix'){if(item.revision===2)item.history[0].definition.metrics.precision=5;return;}
        if(mode==='view-author'){if(item.revision===2)item.history[1].actorId='another-author';return;}
        for(const definition of [item.definition,...item.history.map((revision:any)=>revision.definition)]){
          if(mode==='view-population')definition.population={kind:'archers',archerIds:['missing-person']};
          else if(mode==='view-future-team')definition.population={kind:'cohort',cohortId:f.futureCohort.id};
          else if(mode==='view-future-round'||mode==='view-missing-round')definition.selection={kind:'explicit',rounds:[{...f.refs[0],roundId:mode==='view-future-round'?f.futureRound.id:'missing-round'}]};
          else if(mode==='view-rule')definition.setup.presetVersion=999;
          else if(mode==='view-metric-version')definition.metrics.algorithmVersion='999';
        }
      });
      await resign(bundle);const target=await fixture('invalid-'+mode),before=await site(target.db),access=accessRows(target.sql);
      await expect(restoreBundle(target.env,target.user,bundle),mode).rejects.toThrow(/team|archer|membership|comparison|projection|schema|definition/i);
      expect(await site(target.db),mode).toEqual(before);expect(accessRows(target.sql),mode).toEqual(access);expect(target.r2.putCalls,mode).toBe(0);
    }
  });
  it('retains legacy and explicit normalized metric revisions and reproduces independently calculated ranges after restore',async()=>{
    const f=await cohortArchive(3),target=await fixture('range-target');
    expect(f.view.history.map(row=>row.definition.metrics.algorithmVersion)).toEqual(['1','2']);
    expect(f.view.history[0]).toEqual(f.originalView.history[0]);
    for(const row of f.comparison.included){
      expect(row.analysis.total).toBe(42);expect(row.analysis.halves.first).toMatchObject({from:1,to:2,total:24,mean:12,expectedEnds:2,complete:true});
      expect(row.analysis.halves.second).toMatchObject({from:3,to:3,total:18,mean:18,expectedEnds:1,complete:true});
      expect(row.analysis.halves.difference).toBe(6);expect(row.analysis.opening).toMatchObject({from:2,to:3,total:32,mean:16});expect(row.analysis.closing).toMatchObject({from:3,to:3,total:18,mean:18});
    }
    expect(f.comparison.comparison.practice.meanHalfDifference).toBe(6);expect(f.comparison.comparison.competition.meanHalfDifference).toBe(6);
    expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    const raw=await rawBootstrap(target.db,await site(target.db),target.user),data=filterBootstrap(raw,target.user),access={archerIds:data.people.map(person=>person.id),cohortIds:data.cohorts.map(cohort=>cohort.id)};
    expect({...evaluateComparisonView(f.view.definition,data,access),sourceRevision:0}).toEqual(f.comparison);
    expect((await exportBundle(target.env,target.user)).collections.comparisonViews).toEqual(f.bundle.collections.comparisonViews);
    for(const mode of ['past-end','legacy-prefix','unpaired-half','overlap','normalization']){
      const bundle=structuredClone(f.bundle);rewriteClassification(bundle,'comparisonViews',f.view.id,item=>{
        if(item.revision!==2)return;
        if(mode==='legacy-prefix'){item.history[0].definition.metrics.openingEnds=2;return;}
        for(const metrics of [item.definition.metrics,item.history[1].definition.metrics]){
          if(mode==='past-end')metrics.ranges.closing.to=4;else if(mode==='unpaired-half')metrics.ranges.firstHalf=null;else if(mode==='overlap')metrics.ranges.secondHalf.from=2;else metrics.halfComparison='automatic';
        }
      });await resign(bundle);const bad=await fixture('range-'+mode),before=await site(bad.db);
      await expect(restoreBundle(bad.env,bad.user,bundle)).rejects.toThrow(/comparison|metric|schema/i);expect(await site(bad.db)).toEqual(before);expect(bad.r2.putCalls).toBe(0);
    }
  });
  it('accepts older bundles without unused membership and saved-view collections',async()=>{
    const f=await sourceArchive();for(const collection of ['cohortMemberships','comparisonViews'])delete f.bundle.collections[collection];await resign(f.bundle);
    const target=await fixture('legacy-comparisons');expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    const again=await exportBundle(target.env,target.user);expect(again.collections.cohortMemberships).toEqual([]);expect(again.collections.comparisonViews).toEqual([]);
  });
  it('pins an untouched compatibility round when a saved comparison explicitly selects it, then restores that reference',async()=>{
    const source=await fixture('unprepared-source'),sample=createSampleData('unprepared'),state=await site(source.db);
    await commit(source.db,state,source.user,Object.entries(sample).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),before:null,body}))));
    const entry=sample.entries[0],event=sample.events[0],preset=sample.presets[0];
    expect(await get(source.db,state.generation,'rounds',event.id)).toBeNull();
    expect((await rawBootstrap(source.db,await site(source.db),source.user)).rounds).toEqual([expect.objectContaining({id:event.id,_version:0})]);
    const definition:ComparisonViewDefinition={population:{kind:'archers',archerIds:[entry.archerId]},from:'2026-11-01',to:'2026-11-30',setup:{presetId:preset.id,presetVersion:1,bow:entry.bow,distance:entry.distance,unit:'m',face:entry.face!},metrics:{algorithmVersion:'1',earlierPosition:1,laterPosition:2,openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true,precision:2},includeProvisional:false,doubleOnly:false,selection:{kind:'explicit',rounds:[{eventId:event.id,roundId:event.id,entryId:entry.id}]},display:{tab:'rounds',sort:'date-asc',columns:['total']}};
    const {view}=await saveComparisonView(source.env,source.user,{id:'unprepared-view',commandId:'unprepared-view-original',expectedVersion:0,name:'Unprepared round selection',definition});
    expect((await get(source.db,state.generation,'rounds',event.id))?.version).toBe(1);
    const bundle=await exportBundle(source.env,source.user),roundRow=bundle.journal.find(row=>row.collection==='rounds'&&row.entity_id===event.id)!,viewRow=bundle.journal.find(row=>row.collection==='comparisonViews')!;
    expect(roundRow.seq).toBeLessThan(viewRow.seq);expect(bundle.collections.scores).toEqual([]);
    const target=await fixture('unprepared-target');expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    expect((await exportBundle(target.env,target.user)).collections.comparisonViews[0].definition).toEqual(view.definition);
  });
});

describe('portable coaching observations and defined progress',()=>{
  it('round trips private history, original score contexts, declarations and amended or retracted evidence through two restores',async()=>{
    const f=await coachingArchive(),target=await fixture('coaching-target');
    expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    const again=await exportBundle(target.env,target.user);
    for(const collection of ['notes','goals','activityDeclarations','goalEvidence','scores'])expect(again.collections[collection]).toEqual(f.bundle.collections[collection]);
    const note=again.collections.notes.find(item=>item.id===f.note.id);expect(note.history.map((revision:any)=>revision.context.total)).toEqual([27,29]);expect(note.history.map((revision:any)=>revision.context.scoreRefs[0].revision)).toEqual([2,3]);
    const data=filterBootstrap(await rawBootstrap(target.db,await site(target.db),target.user),target.user);
    expect(data.goals.map(goal=>({id:goal.id,...evaluateGoal(goal,data),sourceRevision:0}))).toEqual(f.progress);
    expect(evaluateGoal(data.goals.find(goal=>goal.id===f.processGoal.id)!,data)).toMatchObject({status:'achieved',value:3,qualifying:1});
    const secondTarget=await fixture('coaching-second-target');expect((await restoreBundle(secondTarget.env,secondTarget.user,again)).ok).toBe(true);
    expect((await exportBundle(secondTarget.env,secondTarget.user)).collections.notes).toEqual(f.bundle.collections.notes);
  });
  it('rejects rewritten history, future or unrelated references and malformed chains before target writes',async()=>{
    const f=await coachingArchive();
    for(const mode of ['note-prefix','note-scope','note-calculation','note-score-version','note-activity','goal-prefix','goal-author','goal-rule','activity-fork','activity-scope','activity-rewrite','evidence-fork','evidence-goal','evidence-person','evidence-version','evidence-author','evidence-rewrite']){
      const bundle=structuredClone(f.bundle);
      if(mode==='note-prefix'){const row=bundle.journal.find(row=>row.collection==='notes'&&row.version===2)!,item=JSON.parse(row.body);item.history[0].text='Rewritten earlier observation.';row.body=JSON.stringify(item);bundle.collections.notes=[item];}
      else if(mode==='note-scope')rewriteClassification(bundle,'notes',f.note.id,item=>{if(item.revision===2)item.end=null;});
      else if(mode==='note-calculation')rewriteClassification(bundle,'notes',f.note.id,item=>{item.history[0].context.total=999;});
      else if(mode==='note-score-version')rewriteClassification(bundle,'notes',f.note.id,item=>{item.history[0].context.scoreRefs[0].revision=3;});
      else if(mode==='note-activity')rewriteClassification(bundle,'notes',f.note.id,item=>{item.history[0].context.activityDeclarationId='corrected-practice';});
      else if(mode==='goal-prefix')rewriteClassification(bundle,'goals',f.processGoal.id,item=>{if(item.revision===2)item.history[0].definition.text='Rewritten original definition.';});
      else if(mode==='goal-author')rewriteClassification(bundle,'goals',f.processGoal.id,item=>{if(item.revision===2)item.history[1].actorId='other-author';});
      else if(mode==='goal-rule')rewriteClassification(bundle,'goals',f.scoreGoal.id,item=>{item.criteria.presetVersion=999;item.history[0].definition.criteria.presetVersion=999;});
      else if(mode==='activity-fork')appendClassification(bundle,'activityDeclarations',{...bundle.collections.activityDeclarations.at(-1),id:'activity-fork'});
      else if(mode==='activity-scope')rewriteClassification(bundle,'activityDeclarations',f.activity.id,item=>{item.roundId='missing-round';});
      else if(mode==='activity-rewrite')appendClassification(bundle,'activityDeclarations',{...f.activity,reason:'Rewritten reason.'},2);
      else if(mode==='evidence-fork')appendClassification(bundle,'goalEvidence',{...f.retracted,id:'evidence-fork'});
      else if(mode==='evidence-rewrite')appendClassification(bundle,'goalEvidence',{...f.original,quantity:99},2);
      else rewriteClassification(bundle,'goalEvidence',f.original.id,item=>{if(mode==='evidence-goal')item.goalId=f.scoreGoal.id;else if(mode==='evidence-person')item.archerId='different-person';else if(mode==='evidence-version')item.goalVersion=2;else item.actorId='other-author';});
      await resign(bundle);const target=await fixture('invalid-'+mode),before=await site(target.db);
      await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/note|goal|Goal|activity|Activity|coaching|schema/i);expect(await site(target.db)).toEqual(before);expect(target.r2.putCalls).toBe(0);
    }
  });
  it('carries who a note was for and when it was shared, and rejects a changed answer',async()=>{
    const f=await coachingArchive(),{source}=f,edit={id:f.note.id,eventId:f.note.eventId,roundId:f.note.roundId,entryId:f.note.entryId,end:f.note.end,kind:f.note.kind,reason:'Sharing changed.'};
    for(const [index,shared] of [true,false,true].entries())await saveNote(source.env,source.user,{...edit,commandId:'share-'+index,expectedVersion:2+index,text:'Sharing step '+index,shared});
    const bundle=await exportBundle(source.env,source.user),target=await fixture('shared-note-target');
    expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    const {collections:{notes}}=await exportBundle(target.env,target.user);
    expect(notes).toEqual(bundle.collections.notes);
    expect(notes.find(item=>item.id===f.note.id)).toMatchObject({side:'coach',shared:true});
    expect(notes.find(item=>item.id===f.note.id).history.map((item:any)=>!!item.shared)).toEqual([false,false,true,false,true]);
    const changes:((item:any)=>void)[]=[
      item=>{if(item.revision===5)item.side='archer';},item=>{if(item.revision===5)delete item.side;},
      item=>{if(item.revision===5)delete item.shared;},item=>{if(item.revision===5)item.history[3].shared=true;},
    ];
    for(const [index,change] of changes.entries()){
      const changed=structuredClone(bundle);rewriteClassification(changed,'notes',f.note.id,change);await resign(changed);
      const refused=await fixture('changed-sharing-'+index);await expect(restoreBundle(refused.env,refused.user,changed)).rejects.toThrow(/note|schema/i);
    }
  });
  it('accepts notes exported before sharing existed, and keeps them private',async()=>{
    const f=await coachingArchive(),bundle=structuredClone(f.bundle);
    rewriteClassification(bundle,'notes',f.note.id,item=>{delete item.side;});await resign(bundle);
    const target=await fixture('older-note-target');expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    const note=(await exportBundle(target.env,target.user)).collections.notes.find(item=>item.id===f.note.id);
    expect(note).not.toHaveProperty('side');expect(note).not.toHaveProperty('shared');expect(note.history).toEqual(f.note.history);
  });
  it('preserves a legacy note observation honestly when its first captured context is added',async()=>{
    const f=await sourceArchive(),legacy={id:'legacy-observation',eventId:f.entry.eventId,entryId:f.entry.id,end:1,authorId:f.source.user.id,authorName:f.source.user.name,text:'Retained older observation.',createdAt:'2026-11-01T00:00:00.000Z',updatedAt:'2026-11-02T00:00:00.000Z'};
    await commit(f.source.db,await site(f.source.db),f.source.user,[{collection:'notes',id:legacy.id,before:null,body:legacy}]);
    const revised=(await saveNote(f.source.env,f.source.user,{id:legacy.id,eventId:legacy.eventId,entryId:legacy.entryId,end:legacy.end,commandId:'legacy-amendment',expectedVersion:1,text:'New clarification.',reason:'Added a dated clarification.'})).note;
    expect(revised.history?.[0]).toMatchObject({version:1,text:legacy.text,at:legacy.updatedAt,context:{sourceRevision:0,scoreRefs:[],total:null}});
    const target=await fixture('legacy-note-target');expect((await restoreBundle(target.env,target.user,await exportBundle(f.source.env,f.source.user))).ok).toBe(true);
  });
  it('accepts earlier archives without unused coaching collections',async()=>{
    const f=await sourceArchive();delete f.bundle.collections.activityDeclarations;delete f.bundle.collections.goalEvidence;await resign(f.bundle);
    const target=await fixture('legacy-coaching-target');expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
  });
  it('rejects an activity declaration whose round is created later in the archive',async()=>{
    const f=await sourceArchive(),bundle=structuredClone(f.bundle),round={...bundle.collections.rounds[0],id:'future-activity-round',ordinal:2};
    appendClassification(bundle,'activityDeclarations',{id:'premature-activity',eventId:f.entry.eventId,roundId:round.id,sequence:1,environment:'practice',occurredOn:'2026-11-21',actorId:f.source.user.id,at:now(),reason:'Synthetic activity placed before its round exists.',requestHash:'synthetic-future-round'});
    appendClassification(bundle,'rounds',round);await resign(bundle);
    const target=await fixture('future-activity-target'),before=await site(target.db);
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow('An activity declaration references a missing or unrelated round.');
    expect(await site(target.db)).toEqual(before);expect(target.r2.putCalls).toBe(0);
  });
});

describe('portable typed classification and private source history',()=>{
  it('round trips definitions, exact source revisions and reasoned classification without reinterpreting current profile values',async()=>{
    const f=await classifiedArchive(),target=await fixture('classified-target');
    expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    const again=await exportBundle(target.env,target.user);
    for(const collection of ['fieldDefinitions','profileFieldValues','classificationSchemes','classificationAssignments','rounds','scores'])expect(again.collections[collection]).toEqual(f.bundle.collections[collection]);
    const original=again.collections.classificationAssignments.find(value=>value.id===f.assignment.id);
    expect(original).toMatchObject({status:'eligible',divisionId:'junior',values:[{value:'junior',sourceValueVersion:1}]});
    expect(again.collections.profileFieldValues[0].value).toBe('adult');
    expect(again.collections.classificationAssignments.find(value=>value.id===f.corrected.id)).toMatchObject({divisionId:'senior',previousId:f.assignment.id});
    expect(again.journal.filter(row=>row.collection==='profileFieldValues').map(row=>[row.version,JSON.parse(row.body).value])).toEqual([[1,'child'],[2,'adult']]);
    expect(again.evidenceFiles).toEqual(f.bundle.evidenceFiles);
  });
  it('rejects rewritten or deleted immutable definitions, schemes and assignments before evidence writes',async()=>{
    const f=await classifiedArchive();
    for(const [collection,item] of [['fieldDefinitions',f.field],['classificationSchemes',f.scheme],['classificationAssignments',f.assignment]] as const){
      for(const mode of ['change','delete']){
        const bundle=structuredClone(f.bundle),changed={...item,...(collection==='classificationAssignments'?{reason:'Rewritten reason'}:{name:'Rewritten name'})};
        appendClassification(bundle,collection,changed,2,mode==='delete'?1:0);await resign(bundle);
        const target=await fixture(collection+'-'+mode),before=await site(target.db);
        await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow('rewritten or deleted');expect(await site(target.db)).toEqual(before);expect(target.r2.putCalls).toBe(0);
      }
    }
  });
  it('rejects forged evaluation, private source references, forked corrections and changed sealed policy',async()=>{
    const f=await classifiedArchive();
    for(const mode of ['evaluation','source-revision','source-value','source-person','source-identity','future-source','fork','sealed-policy','global-policy','event-template']){
      const bundle=structuredClone(f.bundle);
      if(mode==='fork')appendClassification(bundle,'classificationAssignments',{...f.corrected,id:'competing-correction'});
      else if(mode==='sealed-policy')appendClassification(bundle,'rounds',{...f.round,classificationPolicy:undefined},2);
      else if(mode==='global-policy')rewriteClassification(bundle,'classificationSchemes',f.scheme.id,item=>{delete item.eventId;});
      else if(mode==='event-template')rewriteClassification(bundle,'classificationSchemes',f.scheme.id,item=>{item.sourceTemplate={id:f.scheme.id,version:f.scheme.version};});
      else if(mode==='source-person')rewriteClassification(bundle,'profileFieldValues',f.person.id,item=>{item.personId=f.bundle.collections.people.find(person=>person.id!==f.person.personId).id;});
      else if(mode==='source-identity'){const row=bundle.journal.find(row=>row.collection==='profileFieldValues')!,item=JSON.parse(row.body);item.fieldVersion=2;row.body=JSON.stringify(item);}
      else rewriteClassification(bundle,'classificationAssignments',f.assignment.id,item=>{if(mode==='evaluation'){item.divisionId='senior';item.path=['Open','Senior'];}else if(mode==='source-revision')item.values[0].sourceValueVersion=999;else if(mode==='future-source'){item.values[0].sourceValueVersion=2;item.values[0].value='senior';item.divisionId='senior';item.path=['Open','Senior'];}else item.values[0].value='senior';});
      await resign(bundle);const target=await fixture(mode),before=await site(target.db);
      await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/classification|profile|Classification|Pinned/);expect(await site(target.db)).toEqual(before);expect(target.r2.putCalls).toBe(0);
    }
  });
  it('accepts unknown declared profile sources without fabricating a source revision',async()=>{
    const f=await classifiedArchive(),values=[{bindingId:'class',fieldId:f.field.id,fieldVersion:1,value:null,source:'profile' as const,sourceFieldId:f.profile.id,sourceFieldVersion:1,capturedAt:f.assignment.at}],unknown={...f.corrected,id:'unknown-classification',sequence:3,previousId:f.corrected.id,values,...evaluateClassification(f.scheme,[f.field,f.profile],values,f.assignment.setup)};
    expect(await commit(f.source.db,await site(f.source.db),f.source.user,[{collection:'classificationAssignments',id:unknown.id,before:null,body:unknown}])).toBe(true);
    const bundle=await exportBundle(f.source.env,f.source.user),target=await fixture('unknown-target');expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    expect((await exportBundle(target.env,target.user)).collections.classificationAssignments.at(-1)).toMatchObject({status:'unknown',divisionId:null});
  });
  it('accepts older bundles that omit all unused classification collections',async()=>{
    const f=await sourceArchive();for(const collection of ['fieldDefinitions','profileFieldValues','classificationSchemes','classificationAssignments'])delete f.bundle.collections[collection];await resign(f.bundle);
    const target=await fixture('legacy-classification');expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    expect((await exportBundle(target.env,target.user)).collections.classificationAssignments).toEqual([]);
  });
});

describe('portable manual paper comparisons',()=>{
  async function comparisonFixture(withOrder=false,sortedSymbols?:string[],singleEnd=false){
    const source=await fixture('checked'),{db,user,sql,env}=source,state=await site(db),sample=createSampleData(state.site_id);
    const entry=sample.entries[0],event=sample.events[0];event.status='active';event.recordPolicy='double';
    if(singleEnd){
      sample.entries=[entry];sample.groups[0].entryIds=[entry.id];
      Object.assign(sample.presets[0],{ends:1,openingEnds:1,closingEnds:1});
      sample.laneVisits.push({id:'visit',eventId:event.id,entryId:entry.id,groupId:entry.groupId,laneId:entry.laneId,
        firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40 cm',at:now(),actorId:user.id,
        setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber}});
    }
    const digital:User={id:'digital',name:'Digital keeper',email:'digital@example.test',roles:['scorer']};
    const paper:User={id:'paper',name:'Paper keeper',email:'paper@example.test',roles:['scorer']};
    for(const actor of [digital,paper]){
      sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(actor.id,actor.name,actor.email,0,0);
      sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(actor.id,JSON.stringify(actor.roles));
    }
    const bytes=new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPdwAAAAASUVORK5CYII=','base64'));
    const evidence={id:'bound-card',eventId:event.id,entryId:entry.id,slot:'B' as const,kind:'scorecard' as const,name:'scorecard.png',mimeType:'image/png',
      bytes:bytes.length,hash:await hash(bytes.buffer),pageCount:1,pages:[{page:1,status:'bound' as const,entryId:entry.id}],
      jobStatus:'complete' as const,actorId:paper.id,createdAt:now(),expiresAt:null,hold:false,keep:false,objectKey:'private/check-card'};
    await source.r2.put(evidence.objectKey,bytes);sample.evidence.push(evidence);
    const grants:Grant[]=[digital,paper].map((actor,index)=>({id:'grant-'+actor.id,eventId:event.id,userId:actor.id,keeperId:actor.id,keeperName:actor.name,
      entryIds:[entry.id],slot:index?'B':'A',actions:['score'],mode:index?'paper':'digital',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}));
    sample.grants.push(...grants);
    expect(await commit(db,state,user,Object.entries(sample).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),before:null,body}))))).toBe(true);
    const operations:ScoreOperation[]=grants.map(grant=>({
      id:'score-'+grant.slot,siteId:state.site_id,generation:1,deviceId:'device-'+grant.slot,grantId:grant.id,eventId:event.id,entryId:entry.id,
      keeperId:grant.keeperId,slot:grant.slot,end:1,baseRevision:0,predecessorId:null,source:grant.mode!,kind:'marks',clientAt:now(),
      ...(singleEnd?{laneVisitId:'visit'}:{}),
      marks:['10','9','8'].map((symbol,index)=>({id:grant.slot+index,symbol})),orderKnown:false,outOfOrder:false,
      ...(grant.mode==='paper'?{evidenceId:evidence.id,evidencePage:1,writtenTotal:27}:{})
    }));
    if(sortedSymbols){
      operations[1].sortedImport=true;
      operations[1].marks=sortedSymbols.map((symbol,index)=>({id:'B'+index,symbol}));
    }
    expect(await receive(env,digital,operations[0])).toMatchObject({status:'received',revision:1});
    expect(await receive(env,paper,operations[1])).toMatchObject({status:'received',revision:1});
    const input={id:crypto.randomUUID(),paperId:scoreRecordKey(operations[1]),paperRevision:1,otherId:scoreRecordKey(operations[0]),otherRevision:1,evidenceVersion:1};
    if(withOrder){
      const api=new Hono<AppEnv>();api.use('*',async(c,next)=>{c.set('user',user);await next();});workflowRoutes(api);
      const command={operationId:crypto.randomUUID(),scoreId:input.paperId,expectedRevision:1,marks:operations[1].marks,orderKnown:false,outOfOrder:false,
        reason:'Record the sequence on the original card.',cardOrder:{symbols:['8','10','9'],evidenceVersion:1}};
      const response=await api.request('/api/corrections',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(command)},env);
      expect(response.status,await response.text()).toBe(200);input.paperRevision++;
    }
    return {source,event,evidence,digital,paper,operations,input};
  }
  it('restores sorted imports and a later verified card order independently through two fresh sites',async()=>{
    const f=await comparisonFixture(true,['10','9','8']);
    await savePaperCheck(f.source.env,f.source.user,f.input);
    let archive=await exportBundle(f.source.env,f.source.user);
    for(const name of ['sorted-review','sorted-review-again']){
      const target=await fixture(name);
      expect((await restoreBundle(target.env,target.user,archive)).ok).toBe(true);
      const score=(await get<ScoreEnd>(target.db,2,'scores',f.input.paperId))!.body;
      const page=(await get<Evidence>(target.db,2,'evidence',f.evidence.id))!;
      expect(score).toMatchObject({sortedImport:true,orderKnown:false,outOfOrder:false,paperCheck:{id:f.input.id,paperRevision:3}});
      expect(score.orderDeclaration).toBeUndefined();
      expect(score.marks.map(mark=>mark.symbol)).toEqual(['10','9','8']);
      expect(verifiedCardOrder(score,{...page.body,_version:page.version})?.marks.map(mark=>mark.symbol)).toEqual(['8','10','9']);
      archive=await exportBundle(target.env,target.user);
      expect(archive.collections.grants.every(item=>item.revoked)).toBe(true);
      expect(archive.journal.filter(row=>row.collection==='scores'&&row.entity_id===score.id).map(row=>JSON.parse(row.body).sortedImport)).toEqual([true,true,true]);
    }
  });
  it('preserves a sorted import through an unreadable arrow, a later edit, conflict, correction and deletion',async()=>{
    const f=await comparisonFixture(false,['8','?','10']),{env,user,db}=f.source,first=f.operations[1];
    const edit={...first,id:'paper-edit',baseRevision:1,predecessorId:first.id,marks:['8','10','9'].map((symbol,i)=>({...first.marks[i],symbol}))};
    expect((await receive(env,f.paper,edit)).status).toBe('received');
    expect((await receive(env,f.paper,{...edit,id:'other-edit',marks:first.marks})).status).toBe('conflict');
    const before=await get<ScoreEnd>(db,1,'scores',f.input.paperId),commandId=crypto.randomUUID();
    await saveEventReview(env,user,f.event.id,{commandId,eventId:f.event.id,expectedGeneration:1,kind:'correction',
      input:{scoreId:f.input.paperId,expectedVersion:2,conflictVersion:before!.version,marks:edit.marks,orderKnown:false,outOfOrder:false,laneVisitId:null,reason:'Check the unreadable arrow against the original.'}});
    expect((await receive(env,f.paper,{...edit,id:'paper-delete',kind:'delete',baseRevision:3,predecessorId:commandId,marks:edit.marks.slice(1)})).status).toBe('received');
    // Unsupported attempts are retained in quarantine without rewriting provenance.
    expect((await receive(env,f.paper,{...edit,id:'rejected-sequence',kind:'sequence',baseRevision:4,predecessorId:'paper-delete'})).status).toBe('rejected');
    let archive=await exportBundle(env,user);
    for(const name of ['sorted-changes','sorted-changes-again']){
      const target=await fixture(name);
      expect((await restoreBundle(target.env,target.user,archive)).ok).toBe(true);
      archive=await exportBundle(target.env,target.user);
      const history=archive.journal.filter(row=>row.collection==='scores'&&row.entity_id===f.input.paperId).map(row=>JSON.parse(row.body) as ScoreEnd);
      expect(history.map(item=>item.revision)).toEqual([1,2,2,3,4]);
      expect(history.every(item=>item.sortedImport&&!item.orderKnown&&!item.outOfOrder&&!item.orderDeclaration)).toBe(true);
      expect(history[0].marks[1].symbol).toBe('?');expect(history.at(-1)!.marks).toEqual(edit.marks.slice(1));
      expect(archive.operations.find(op=>op.id==='rejected-sequence')?.status).toBe('rejected');
    }
  });
  it('checks the importing and editing assignments in their own sites after a second restore',async()=>{
    const f=await comparisonFixture(false,['10','9','8']),first=f.operations[1];
    const {env,user,db,sql}=await fixture('sorted-edit');
    expect((await restoreBundle(env,user,await exportBundle(f.source.env,f.source.user))).ok).toBe(true);
    const state=await site(db),old=(await get<Grant>(db,state.generation,'grants',first.grantId))!.body;
    expect(old.revoked).toBe(true);
    const transcriber:User={id:'new-transcriber',name:'New transcriber',email:'new-transcriber@example.test',roles:['scorer']};
    sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(transcriber.id,transcriber.name,transcriber.email,0,0);
    sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(transcriber.id,JSON.stringify(transcriber.roles));
    const grant:Grant={...old,id:'new-task',revoked:false,userId:transcriber.id};
    expect(await commit(db,state,user,[{collection:'grants',id:grant.id,before:null,body:grant}])).toBe(true);
    const edit={...first,id:'new-edit',siteId:state.site_id,generation:state.generation,grantId:grant.id,
      baseRevision:1,predecessorId:first.id,marks:first.marks.slice(1)};
    expect(await receive(env,transcriber,edit)).toMatchObject({status:'received',revision:2});
    const next=await fixture('sorted-edit-again');
    expect((await restoreBundle(next.env,next.user,await exportBundle(env,user))).ok).toBe(true);
    expect((await get<ScoreEnd>(next.db,2,'scores',f.input.paperId))!.body).toMatchObject({
      sortedImport:true,orderKnown:false,actorId:transcriber.id,keeperId:first.keeperId,marks:edit.marks,revision:2
    });
  });
  it('preserves sorted provenance in the original publication format, including the second keeper',async()=>{
    const f=await comparisonFixture(false,['10','9','8'],true),{user,env}=f.source;
    await savePaperCheck(env,user,f.input);
    const api=new Hono<AppEnv>();api.use('*',async(c,next)=>{c.set('user',user);await next();});workflowRoutes(api);
    const response=await api.request('/api/publish',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({eventId:f.event.id})},env);
    expect(response.status,await response.text()).toBe(200);
    const archive=await exportBundle(env,user),target=await fixture('sorted-publication');
    expect((await restoreBundle(target.env,target.user,archive)).ok).toBe(true);
    const publication=archive.collections.publications[0],copy=publication.results[0].ends[0].partner;
    expect(copy).toMatchObject({id:f.input.paperId,sortedImport:true,orderKnown:false});
    delete copy.sortedImport;copy.orderKnown=true;
    archive.journal.find(row=>row.collection==='publications')!.body=JSON.stringify(publication);
    await resign(archive);
    const changed=await fixture('changed-publication');
    await expect(restoreBundle(changed.env,changed.user,archive)).rejects.toThrow(/published sorted paper import/i);
    expect(changed.r2.putCalls).toBe(0);
  });
  it('rejects rewritten sorted import history before writing objects, even with recalculated checksums',async()=>{
    const f=await comparisonFixture(false,['10','9','8']),first=f.operations[1];
    const edit={...first,id:'paper-edit',baseRevision:1,predecessorId:first.id,marks:[...first.marks].reverse()};
    expect((await receive(f.source.env,f.paper,edit)).status).toBe('received');
    const original=await exportBundle(f.source.env,f.source.user);
    for(const mode of ['missing-flag','forged-flag','strip-first','strip-last','drop-source','missing-edit-flag',
      'order-known','out-of-order','sequence','order-command','first-undo','not-sorted','missing-arrow','moved-page',
      'wrong-slot','wrong-grant','revoked-grant','no-page','forged-audit','wrong-receipt','actor','predecessor','missing-original',
      'wrong-site','wrong-generation','wrong-policy']){
      const archive=structuredClone(original);
      const records=archive.journal.filter(row=>row.collection==='scores'&&row.entity_id===f.input.paperId);
      const [initial,later]=records.map(row=>JSON.parse(row.body));
      const [initialOp,laterOp]=records.map(row=>archive.operations.find(op=>op.mutation_id===row.mutation_id)!);
      const [capture,change]=[initialOp,laterOp].map(op=>JSON.parse(op.body));
      if(mode==='missing-flag'){delete initial.sortedImport;delete later.sortedImport;}
      if(mode==='forged-flag'){delete capture.sortedImport;delete change.sortedImport;}
      if(mode==='strip-first'){delete initial.sortedImport;delete capture.sortedImport;}
      if(mode==='strip-last'){delete later.sortedImport;delete change.sortedImport;}
      if(mode==='drop-source')delete capture.sortedImport;
      if(mode==='missing-edit-flag')delete change.sortedImport;
      if(mode==='order-known')initial.orderKnown=capture.orderKnown=true;
      if(mode==='out-of-order')later.outOfOrder=change.outOfOrder=true;
      if(mode==='sequence')change.kind='sequence';
      if(mode==='order-command')change.kind='order';
      if(mode==='first-undo')capture.kind='undo';
      if(mode==='not-sorted')initial.marks=capture.marks=[first.marks[2],first.marks[0],first.marks[1]];
      if(mode==='missing-arrow')initial.marks=capture.marks=first.marks.slice(1);
      if(mode==='moved-page')later.evidencePage=change.evidencePage=2;
      if(mode==='wrong-slot')initial.slot=capture.slot=later.slot=change.slot='A';
      if(mode==='wrong-site')capture.siteId='foreign-site';
      if(mode==='wrong-generation')change.generation=2;
      if(mode==='wrong-policy')capture.policyDeclarationId='missing-policy';
      if(mode==='wrong-receipt')initialOp.receipt=JSON.stringify({...JSON.parse(initialOp.receipt),revision:2});
      if(mode==='actor')initial.actorId=initialOp.actor_id=f.digital.id;
      if(mode==='predecessor')change.predecessorId='another-operation';
      if(mode==='wrong-grant'||mode==='revoked-grant'){
        const grant=archive.collections.grants.find(item=>item.id===capture.grantId)!;
        if(mode==='wrong-grant')grant.mode='digital';else grant.revoked=true;
        archive.journal.find(row=>row.collection==='grants'&&row.entity_id===grant.id)!.body=JSON.stringify(grant);
      }
      if(mode==='no-page'){
        const evidence=archive.collections.evidence[0];evidence.pages=[{page:1,status:'pending'}];
        archive.journal.find(row=>row.collection==='evidence')!.body=JSON.stringify(evidence);
      }
      // Keep the journal projection, command, receipt linkage and audit in
      // agreement unless that exact link is what this case is testing.
      for(const [index,op,command,score] of [[0,initialOp,capture,initial],[1,laterOp,change,later]] as const){
        op.body=JSON.stringify(command);op.payload_hash=await hash(op.body);
        const row=records[index],audit=archive.audit.find(item=>item.mutation_id===row.mutation_id)!;
        row.body=JSON.stringify(score);audit.after_json=row.body;
        if(index===1)audit.before_json=JSON.stringify(initial);
        if(index===0&&mode==='forged-audit')audit.after_json=JSON.stringify({...initial,sortedImport:undefined});
        audit.kind='score-'+command.kind;audit.actor_id=op.actor_id;
        archive.journal.find(item=>item.mutation_id===row.mutation_id&&item.collection==='_commits')!.body=JSON.stringify({actorId:op.actor_id,kind:audit.kind});
      }
      if(mode==='missing-original')archive.operations=archive.operations.filter(item=>item!==initialOp);
      archive.collections.scores=archive.collections.scores.map(item=>item.id===later.id?later:item);
      await resign(archive);
      const target=await fixture('changed-import-'+mode);
      await expect(restoreBundle(target.env,target.user,archive),mode).rejects.toThrow(/sorted paper import/i);
      expect(target.r2.putCalls,mode).toBe(0);expect((await site(target.db)).generation,mode).toBe(1);
    }
  });
  async function checkedArchive(withOrder=false){
    const f=await comparisonFixture(withOrder);
    await savePaperCheck(f.source.env,f.source.user,f.input);
    return {...f,bundle:await exportBundle(f.source.env,f.source.user)};
  }
  async function checkedCardArchive(){
    const f=await comparisonFixture(true),{source,operations,input,digital,paper}=f,{sql,db,env,user}=source;
    const relief:User={id:'relief',name:'Relief keeper',email:'relief@example.test',roles:['scorer']};
    sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(relief.id,relief.name,relief.email,0,0);
    sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(relief.id,JSON.stringify(relief.roles));
    const grant=(await get<Grant>(db,1,'grants',operations[0].grantId))!.body;
    const reliefGrant={...grant,id:'grant-relief',userId:relief.id,keeperId:relief.id,keeperName:relief.name};
    expect(await commit(db,await site(db),user,[{collection:'grants',id:reliefGrant.id,before:null,body:reliefGrant}])).toBe(true);
    const checks=[input],paperOperations=[operations[1]];
    for(const end of [3,6]){
      const keeper=end===3?relief:digital;
      const next=(op:ScoreOperation)=>({...op,id:op.id+'-'+end,end,marks:op.marks.map(m=>({...m,id:m.id+'-'+end}))});
      const other={...next(operations[0]),keeperId:keeper.id,grantId:keeper===relief?reliefGrant.id:grant.id},written=next(operations[1]);
      expect((await receive(env,keeper,other)).status).toBe('received');
      expect((await receive(env,paper,written)).status).toBe('received');
      checks.push({...input,id:crypto.randomUUID(),paperId:scoreRecordKey(written),paperRevision:1,otherId:scoreRecordKey(other)});
      paperOperations.push(written);
    }
    const receipt=await savePaperCardCheck(env,user,{checks});
    expect(receipt.checks.map(check=>check.id)).toEqual(checks.map(check=>check.id));
    const bundle=await exportBundle(env,user);
    return {...f,checks,paperOperations,bundle};
  }
  async function changedCardArchive(){
    const f=await checkedCardArchive(),{source,evidence,checks}=f,{env,user}=source;
    const {request,scan}=await replacementScan(source,evidence.id);
    const card={cardId:'scorecard',siteId:request.siteId,generation:request.generation};
    const part=(item:Evidence)=>({originalId:item.id,originalHash:item.hash,originalVersion:1,page:1,rotation:0,sourceWidth:1,sourceHeight:1,x:0,y:0,width:1,height:1});
    await savePaperCard(env,user,{...card,kind:'create',eventId:evidence.eventId,roundId:evidence.eventId,entryId:evidence.entryId,
      keeperId:f.paper.id,slot:'B',commandId:crypto.randomUUID(),expectedRevision:0,captureId:'first',parts:[part(evidence)],status:'readable'});
    const replace=async (item:Evidence,revision:number)=>savePaperCard(env,user,{...card,kind:'replace',commandId:crypto.randomUUID(),
      expectedRevision:revision,captureId:'replacement-'+revision,parts:[part(item)],status:'readable'});
    await replace(scan,1);
    const scores=[checks[0],checks[2]].map(check=>({id:check.paperId,revision:check.paperRevision+1}));
    const input={...request,scores};
    const result=await savePaperSourceChange(env,user,input);
    expect(result.changed).toEqual(scores.map(score=>({...score,revision:score.revision+1})));
    const next=await replacementScan(source,scan.id,2);
    await replace(next.scan,2);
    await savePaperSourceChange(env,user,{...next.request,scores:[result.changed[1]]});
    return {...f,input,scan,next:next.scan,bundle:await exportBundle(env,user)};
  }
  it('restores selected ends to their exact capture revisions, retaining earlier checks and the skipped end',async()=>{
    const f=await changedCardArchive();
    let bundle=f.bundle;
    for(const name of ['scan-target','scan-again']){
      const target=await fixture(name);
      expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
      bundle=await exportBundle(target.env,target.user);
      expect(bundle.evidenceFiles).toEqual(f.bundle.evidenceFiles);
      expect(bundle.operations.map(op=>op.body)).toEqual(f.bundle.operations.map(op=>op.body));
      const changed=bundle.audit.filter(item=>item.kind==='paper-source-change').map(item=>JSON.parse(item.after_json!));
      expect(changed.map(item=>item.link).sort((a,b)=>a.revision-b.revision)).toEqual([
        {cardId:'scorecard',revision:2,captureId:'replacement-1'},{cardId:'scorecard',revision:3,captureId:'replacement-2'}]);
      const ends=f.checks.map(ref=>bundle.collections.scores.find(score=>score.id===ref.paperId));
      expect(ends.map(score=>score.evidenceId)).toEqual([f.scan.id,f.evidence.id,f.next.id]);
      expect(ends.map(score=>score.revision)).toEqual([4,2,4]);
      expect(ends.map(score=>score.paperCheck?.id)).toEqual([undefined,f.checks[1].id,undefined]);
      expect(ends[0].paperCardOrder).toBeUndefined();
      const prior=JSON.parse(bundle.audit.find(item=>item.kind==='paper-source-change'&&JSON.parse(item.after_json!).request.id===f.input.id)!.before_json!);
      expect(prior[0].paperCardOrder.evidenceId).toBe(f.evidence.id);
      expect(prior.map((score:ScoreEnd)=>score.paperCheck?.id)).toEqual([f.checks[0].id,f.checks[2].id]);
      expect(ends[0].marks).toEqual(prior[0].marks);
    }
  });
  it('keeps sorted import provenance and no inferred arrow order through a scan change and two restores',async()=>{
    const f=await comparisonFixture(true,['10','9','8'],true),{env,user}=f.source;
    await savePaperCheck(env,user,f.input);
    const api=new Hono<AppEnv>();api.use('*',async(c,next)=>{c.set('user',user);await next();});workflowRoutes(api);
    const response=await api.request('/api/publish',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({eventId:f.event.id})},env);
    expect(response.status,await response.text()).toBe(200);
    const {request,scan}=await replacementScan(f.source,f.evidence.id);
    const published=await exportBundle(env,user);
    const reopen=paperReopening(published.collections.events[0],published.collections.rounds[0]);
    expect(reopen).toBeDefined();
    await savePaperSourceChange(env,user,{...request,reopen,scores:[{id:f.input.paperId,revision:f.input.paperRevision+1}]});
    await savePaperCheck(env,user,{...f.input,id:crypto.randomUUID(),paperRevision:f.input.paperRevision+2});
    let bundle=await exportBundle(env,user);
    for(const name of ['sorted-scan','sorted-again']){
      const target=await fixture(name);
      await restoreBundle(target.env,target.user,bundle);
      bundle=await exportBundle(target.env,target.user);
      const score=bundle.collections.scores.find(item=>item.id===f.input.paperId);
      expect(bundle.collections.publications[0].results[0].ends[0].partner.evidenceId).toBe(f.evidence.id);
      expect(bundle.collections.events[0].status).toBe('review');
      expect(bundle.collections.events[0].publication).toBeUndefined();
      expect(bundle.collections.rounds[0].status).toBe('open');
      expect(bundle.collections.rounds[0].publication).toBeUndefined();
      expect(bundle.collections.rounds[0].closedAt).toBeUndefined();
      expect(score).toMatchObject({sortedImport:true,orderKnown:false,outOfOrder:false,marks:f.operations[1].marks,evidenceId:scan.id,
        paperCheck:{paperRevision:score.revision}});
      expect(score.paperCardOrder).toBeUndefined();
    }
    const audit=bundle.audit.find(item=>item.kind==='paper-source-change')!;
    const after=JSON.parse(audit.after_json!);
    delete after.request.reopen;
    audit.after_json=JSON.stringify(after);
    await resign(bundle);
    const target=await fixture('stale-publication');
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/paper score source/);
    expect(target.r2.putCalls).toBe(0);
  });
  it('rejects altered scan history, forged page changes and stale capture references before writing either file',async()=>{
    const f=await changedCardArchive();
    for(const mode of ['before','marker','actor','audit','extra-audit','reason','site','generation','source-version','target-version',
      'unbound','wrong-slot','wrong-archer','missing-link','future-link','old-link','forged-link','replayed-id','stale','marks','keeper',
      'revision','card-order','check','operation','reverse','hidden-edit','extra-fields','extra-round','approval-time','version']){
      const bundle=structuredClone(f.bundle);
      const audit=bundle.audit.find(item=>item.kind==='paper-source-change'&&JSON.parse(item.after_json!).request.id===f.input.id)!;
      const block=bundle.journal.filter(row=>row.mutation_id===audit.mutation_id),marker=block.at(-1)!;
      const before=JSON.parse(audit.before_json!),after=JSON.parse(audit.after_json!),request=after.request;
      const score=after.scores[0],replacement=bundle.collections.evidence.find(item=>item.id===f.scan.id);
      if(mode==='before')before[0].actorId='someone-else';
      if(mode==='marker')marker.body=JSON.stringify({kind:audit.kind,actorId:'someone-else'});
      if(mode==='actor')request.actorId='someone-else';
      if(mode==='audit')bundle.audit=bundle.audit.filter(item=>item!==audit);
      if(mode==='extra-audit')bundle.audit.push({...audit,id:crypto.randomUUID()});
      if(mode==='reason')request.reason='Different reason';
      if(mode==='site')request.siteId='different-site';
      if(mode==='generation')request.generation++;
      if(mode==='source-version')request.from.version++;
      if(mode==='target-version')request.to.version++;
      if(mode==='unbound')replacement.pages=[{page:1,status:'pending'}];
      if(mode==='wrong-slot')replacement.slot='A';
      if(mode==='wrong-archer')replacement.pages[0].entryId='other';
      if(mode==='missing-link')delete after.link;
      if(mode==='future-link')after.link={cardId:'scorecard',revision:3,captureId:'replacement-2'};
      if(mode==='old-link')after.link={cardId:'scorecard',revision:1,captureId:'first'};
      if(mode==='forged-link')after.link.cardId='another-card';
      if(mode==='replayed-id')request.id=JSON.parse(bundle.audit.find(item=>item.kind===audit.kind&&item.id!==audit.id)!.after_json!).request.id;
      if(mode==='stale')request.scores[0].revision--;
      if(mode==='marks')score.marks[0].symbol='6';
      if(mode==='keeper')score.keeperName='Someone else';
      if(mode==='revision')score.revision++;
      if(mode==='card-order')score.paperCardOrder=before[0].paperCardOrder;
      if(mode==='check')score.paperCheck=before[0].paperCheck;
      if(mode==='operation')bundle.operations[0].mutation_id=audit.mutation_id;
      if(mode==='hidden-edit')score.orderKnown=true;
      if(mode==='extra-fields')after.unrelated=true;
      if(mode==='approval-time')audit.at='2025-01-01T00:00:00.000Z';
      if(mode==='version')block[0].version++;
      bundle.journal.find(row=>row.collection==='evidence'&&row.entity_id===replacement.id)!.body=JSON.stringify(replacement);
      bundle.collections.scores=bundle.collections.scores.map(item=>item.id===score.id?score:item);
      block[0].body=JSON.stringify(score);
      if(mode==='reverse'){
        before.reverse();request.scores.reverse();after.scores.reverse();
        const [left,right]=block;
        [left.body,right.body]=[right.body,left.body];[left.entity_id,right.entity_id]=[right.entity_id,left.entity_id];
        [left.version,right.version]=[right.version,left.version];
      }
      if(mode==='extra-round'){
        const round=bundle.journal.find(row=>row.collection==='rounds')!;
        bundle.journal.splice(bundle.journal.indexOf(marker),0,{...round,mutation_id:marker.mutation_id,at:marker.at,version:round.version+1});
        bundle.journal.forEach((row,i)=>row.seq=i+1);bundle.revision=bundle.journal.length;
      }
      audit.before_json=JSON.stringify(before);audit.after_json=JSON.stringify(after);
      await resign(bundle);
      const target=await fixture('forged-'+mode);
      await expect(restoreBundle(target.env,target.user,bundle),mode).rejects.toThrow(/paper score source|capture piece|paper-card association/i);
      expect(target.r2.putCalls,mode).toBe(0);expect((await site(target.db)).generation,mode).toBe(1);
    }
  });
  it('rejects an unrecorded switch even after stripping both the scan audit and marker from an unchecked score',async()=>{
    const f=await comparisonFixture(),{env,user}=f.source;
    const {request}=await replacementScan(f.source,f.evidence.id);
    await savePaperSourceChange(env,user,{...request,scores:[{id:f.input.paperId,revision:1}]});
    const bundle=await exportBundle(env,user),audit=bundle.audit.find(item=>item.kind==='paper-source-change')!;
    bundle.audit=bundle.audit.filter(item=>item!==audit);
    const marker=bundle.journal.find(row=>row.collection==='_commits'&&row.mutation_id===audit.mutation_id)!;
    marker.body=JSON.stringify({kind:'mutation',actorId:user.id});
    await resign(bundle);
    const target=await fixture('unrecorded-source');
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/paper score source/);
    expect(target.r2.putCalls).toBe(0);
  });
  it('allows a later note on a replaced original but rejects a different page binding or a rewritten capture command',async()=>{
    const f=await comparisonFixture(),{env,user}=f.source;
    const {request}=await replacementScan(f.source,f.evidence.id);
    await savePaperSourceChange(env,user,{...request,scores:[{id:f.input.paperId,revision:1}]});
    const api=new Hono<AppEnv>();api.use('*',async(c,next)=>{c.set('user',user);await next();});evidenceRoutes(api);
    const response=await api.request('/api/evidence/'+f.evidence.id,{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({_version:1,pages:[{...f.evidence.pages[0],note:'Earlier photo.'}]})},env);
    expect(response.status,await response.text()).toBe(200);
    const archive=await exportBundle(env,user),copy=await fixture('later-note');
    await restoreBundle(copy.env,copy.user,archive);
    for(const mode of ['entry','status','slot','capture']){
      const altered=structuredClone(archive);
      if(mode==='capture'){
        const op=altered.operations.find(item=>item.id===f.operations[1].id)!;
        op.body=JSON.stringify({...JSON.parse(op.body),evidenceId:request.to.evidenceId});
        op.payload_hash=await hash(op.body);
      }else{
        const page=altered.collections.evidence.find(item=>item.id===f.evidence.id);
        if(mode==='entry')page.entryId=page.pages[0].entryId='other';
        if(mode==='status')page.pages[0].status='excluded';
        if(mode==='slot')page.slot='A';
        const row=altered.journal.find(item=>item.collection==='evidence'&&item.entity_id===page.id&&item.version===2)!;
        row.body=JSON.stringify(page);altered.audit.find(item=>item.mutation_id===row.mutation_id)!.after_json=row.body;
      }
      await resign(altered);
      const target=await fixture('changed-'+mode);
      await expect(restoreBundle(target.env,target.user,altered),mode).rejects.toThrow(/retained scorecard page|paper score source/);
      expect(target.r2.putCalls).toBe(0);
    }
  });
  it('restores one page with nonconsecutive ends and different digital keepers twice',async()=>{
    const f=await checkedCardArchive();let archive=f.bundle;
    for(const name of ['card-check-one','card-check-two']){
      const target=await fixture(name);
      expect((await restoreBundle(target.env,target.user,archive)).ok).toBe(true);
      archive=await exportBundle(target.env,target.user);
      const trail=archive.audit.filter(row=>row.kind==='paper-card-check');
      expect(trail).toHaveLength(1);
      const rows=archive.journal.filter(row=>row.mutation_id===trail[0].mutation_id);
      expect(rows.map(row=>row.collection)).toEqual(['scores','scores','scores','_commits']);
      const scores:ScoreEnd[]=rows.slice(0,-1).map(row=>JSON.parse(row.body));
      expect(scores.map(row=>row.end)).toEqual([1,3,6]);
      expect(scores.map(row=>row.paperCheck?.id)).toEqual(f.checks.map(item=>item.id));
      expect(scores.map(row=>row.revision)).toEqual([3,2,2]);
      expect(scores[0].paperCardOrder?.scoreRevision).toBe(2);
      expect(JSON.parse(trail[0].after_json!)).toEqual(scores);
      expect(archive.collections.scores).toEqual(f.bundle.collections.scores);
      for(const score of scores){
        const other=archive.collections.scores.find(row=>row.id===score.paperCheck!.otherId)!;
        expect(paperCheckCurrent(score,other)).toBe(true);
        const checked=(await readScoreHistory(target.db,2,score,undefined,true)).rows[0];
        expect(checked).toMatchObject({kind:'paper-check',checker:f.source.user.name,checkedAt:score.paperCheck!.at,revision:score.revision});
        expect((await readScoreHistory(target.db,2,score)).rows[0]).not.toHaveProperty('checker');
      }
      expect(archive.evidenceFiles).toEqual(f.bundle.evidenceFiles);
    }
  });
  it('allows a later paper edit and single-end check and rejects reusing a prior page check ID',async()=>{
    const f=await checkedCardArchive(),{env,user}=f.source,old=f.paperOperations[1];
    const edit={...old,id:'edit-end-three',baseRevision:2,predecessorId:old.id,marks:[...old.marks].reverse()};
    expect((await receive(env,f.paper,edit)).status).toBe('received');
    await savePaperCheck(env,user,{...f.checks[1],id:crypto.randomUUID(),paperRevision:3});
    const bundle=await exportBundle(env,user);let current=bundle;
    for(const name of ['checked-correction','checked-correction-again']){
      const target=await fixture(name);
      await restoreBundle(target.env,target.user,current);
      current=await exportBundle(target.env,target.user);
      expect(current.audit.filter(row=>['paper-card-check','paper-check'].includes(row.kind)).map(row=>row.kind).sort()).toEqual(['paper-card-check','paper-check']);
      expect(f.checks.map(item=>current.collections.scores.find(row=>row.id===item.paperId).revision)).toEqual([3,4,2]);
      const changed=current.collections.scores.find(row=>row.id===f.checks[1].paperId)!;
      expect((await readScoreHistory(target.db,2,changed)).rows.filter(row=>row.kind==='paper-check').map(row=>row.revision)).toEqual([4,2]);
    }
    const audit=bundle.audit.find(row=>row.kind==='paper-check')!;
    const head=bundle.journal.find(row=>row.collection==='scores'&&row.mutation_id===audit.mutation_id)!;
    const forged=JSON.parse(head.body);forged.paperCheck.id=f.checks[0].id;
    head.body=JSON.stringify(forged);audit.after_json=head.body;
    bundle.collections.scores=bundle.collections.scores.map(row=>row.id===head.entity_id?forged:row);
    await resign(bundle);const denied=await fixture('duplicate-check');
    await expect(restoreBundle(denied.env,denied.user,bundle)).rejects.toThrow(/paper check/i);
    expect(denied.r2.putCalls).toBe(0);
  });
  it('rejects re-signed changes to the shared page, order, audit, reviewer and commit boundaries before importing anything',async()=>{
    const {bundle}=await checkedCardArchive();
    for(const mode of ['wrong-entry','wrong-actor','duplicate-id','wrong-time','wrong-name','wrong-page','wrong-keeper','wrong-version','mixed-slot',
      'cross-end','missing-check','before-order','after-order','before-short','after-short','before-extra','scalar-audit','partial','one-end',
      'out-of-order','interleaved','different-commit-time','single-kind','missing-marker','wrong-marker','missing-audit','duplicate-audit','oversize','unknown-kind']){
      const altered=structuredClone(bundle),audit=altered.audit.find(row=>row.kind==='paper-card-check')!;
      const block=altered.journal.filter(row=>row.mutation_id===audit.mutation_id),marker=block.at(-1)!;
      const before=JSON.parse(audit.before_json!),after=JSON.parse(audit.after_json!);
      if(mode==='wrong-entry')audit.entry_id='another-archer';
      if(mode==='wrong-actor')audit.actor_id='another-reviewer';
      if(mode==='duplicate-id')after[1].paperCheck.id=after[0].paperCheck.id;
      if(mode==='wrong-time')after[1].paperCheck.at=new Date(Date.parse(after[1].paperCheck.at)-1).toISOString();
      if(mode==='wrong-name')after[1].paperCheck.checkerName='Another reviewer';
      if(mode==='wrong-page')after[1].evidencePage=2;
      if(mode==='wrong-keeper')after[1].keeperId='different-paper-keeper';
      if(mode==='wrong-version')after[1].paperCheck.evidenceVersion++;
      if(mode==='mixed-slot')after[1].slot='A';
      if(mode==='cross-end')after[1].paperCheck.otherId=after[2].paperCheck.otherId;
      if(mode==='missing-check')delete after[1].paperCheck;
      if(mode==='out-of-order'){
        [block[1].entity_id,block[2].entity_id]=[block[2].entity_id,block[1].entity_id];
        [before[1],before[2]]=[before[2],before[1]];[after[1],after[2]]=[after[2],after[1]];
      }
      for(const [i,score] of after.entries()){
        block[i].body=JSON.stringify(score);
        altered.collections.scores=altered.collections.scores.map(item=>item.id===block[i].entity_id?score:item);
      }
      if(mode==='before-order')before.reverse();
      if(mode==='after-order')after.reverse();
      if(mode==='before-short')before.pop();
      if(mode==='after-short')after.pop();
      if(mode==='before-extra')before.push(before[0]);
      if(mode==='partial'){
        altered.journal=altered.journal.filter(row=>row!==block[1]);
        altered.collections.scores=altered.collections.scores.map(item=>item.id===block[1].entity_id?before[1]:item);
      }
      if(mode==='one-end'){
        // Keep both audit arrays and projected heads consistent with an invalid one-end card check.
        altered.journal=altered.journal.filter(row=>row!==block[1]&&row!==block[2]);
        altered.collections.scores=altered.collections.scores.map(item=>before.slice(1).find((score:ScoreEnd)=>score.id===item.id)??item);
        before.length=1;after.length=1;marker.seq=block[0].seq+1;
      }
      if(mode==='interleaved'){
        const position=altered.journal.indexOf(block[1]),seq=block[1].seq,id=crypto.randomUUID();
        for(const row of altered.journal.slice(position))row.seq++;
        altered.journal.splice(position,0,{...marker,mutation_id:id,entity_id:id,seq,body:JSON.stringify({kind:'mutation',actorId:audit.actor_id})});
        altered.revision++;
      }
      if(mode==='different-commit-time')block[1].at=new Date(Date.parse(block[0].at)+1).toISOString();
      if(mode==='single-kind')audit.kind='paper-check';
      if(mode==='missing-marker')altered.journal=altered.journal.filter(row=>row!==marker);
      if(mode==='wrong-marker')marker.body=JSON.stringify({kind:'paper-check',actorId:audit.actor_id});
      if(mode==='missing-audit')altered.audit=altered.audit.filter(row=>row!==audit);
      audit.before_json=JSON.stringify(mode==='scalar-audit'?before[0]:before);
      audit.after_json=JSON.stringify(mode==='scalar-audit'?after[0]:after);
      if(mode==='duplicate-audit')altered.audit.push({...audit,id:crypto.randomUUID()});
      if(mode==='oversize')audit.before_json=' '.repeat(PAPER_CHECK_AUDIT_BYTES)+audit.before_json;
      if(mode==='unknown-kind')audit.kind='paper-card-unknown';
      await resign(altered);const target=await fixture('rejected-card-'+mode);
      const expected=mode==='unknown-kind'?/paper-card audit has no matching portable command/i:/paper check|round score identity/i;
      await expect(restoreBundle(target.env,target.user,altered),mode).rejects.toThrow(expected);
      expect((await site(target.db)).generation,mode).toBe(1);expect(target.r2.putCalls,mode).toBe(0);
    }
  });

  it('restores an unchanged checked pair twice with the original checker, operation and bound page',async()=>{
    const f=await checkedArchive();let bundle=f.bundle;
    for(const name of ['first-paper-check','second-paper-check']){
      const target=await fixture(name);expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
      const paper=(await get<ScoreEnd>(target.db,2,'scores',f.input.paperId))!.body,other=(await get<ScoreEnd>(target.db,2,'scores',f.input.otherId))!.body;
      expect(paperCheckCurrent(paper,other)).toBe(true);
      expect(paper).toMatchObject({revision:2,actorId:f.paper.id,lastOperationId:f.operations[1].id,paperCheck:{id:f.input.id,actorId:f.source.user.id,
        checkerName:f.source.user.name,paperRevision:2,otherRevision:1,evidenceVersion:1}});
      expect(other.revision).toBe(1);
      bundle=await exportBundle(target.env,target.user);expect(bundle.collections.scores).toEqual(f.bundle.collections.scores);
      expect(bundle.evidenceFiles).toEqual(f.bundle.evidenceFiles);
      expect(bundle.audit.filter(row=>row.kind==='paper-check')).toHaveLength(1);
    }
  });
  it('keeps a reviewed card sequence separate from the check when a later ruling changes the round policy',async()=>{
    const f=await checkedArchive(true);
    const round=await get<Round>(f.source.db,1,'rounds',f.event.id);
    await changeRound(f.source.env,f.source.user,f.event.id,'policy',{expectedVersion:round!.version,policy:'single',reason:'Revisit this round after the paper comparison.'});
    let archive=await exportBundle(f.source.env,f.source.user);
    for(const name of ['paper-order-review','paper-order-review-again']){
      const target=await fixture(name);
      expect((await restoreBundle(target.env,target.user,archive)).ok).toBe(true);
      const score=(await get<ScoreEnd>(target.db,2,'scores',f.input.paperId))!.body;
      const page=(await get<Evidence>(target.db,2,'evidence',f.evidence.id))!;
      expect(score.paperCheck).toMatchObject({id:f.input.id,paperRevision:3,otherRevision:1,evidenceVersion:1});
      expect(score.paperCardOrder?.scoreRevision).toBe(2);
      expect(verifiedCardOrder(score,{...page.body,_version:page.version})?.marks.map(m=>m.symbol)).toEqual(['8','10','9']);
      archive=await exportBundle(target.env,target.user);
    }
  });
  it('accepts historical checks without an identity row, then validates each later change against its own history',async()=>{
    const f=await checkedArchive();
    const missing=structuredClone(f.bundle);
    missing.journal=missing.journal.filter(row=>row.collection!=='identities');
    missing.collections.identities=[];await resign(missing);
    const target=await fixture('old-identity');
    expect((await restoreBundle(target.env,target.user,missing)).ok).toBe(true);
    const edit={...f.operations[0],id:'digital-edit',baseRevision:1,predecessorId:f.operations[0].id,marks:[...f.operations[0].marks].reverse()};
    expect(await receive(f.source.env,f.digital,edit)).toMatchObject({status:'received',revision:2});
    const stale=await fixture('stale-check');
    expect((await restoreBundle(stale.env,stale.user,await exportBundle(f.source.env,f.source.user))).ok).toBe(true);
    const paper=(await get<ScoreEnd>(stale.db,2,'scores',f.input.paperId))!.body,other=(await get<ScoreEnd>(stale.db,2,'scores',f.input.otherId))!.body;
    expect(paper.paperCheck?.id).toBe(f.input.id);expect(paperCheckCurrent(paper,other)).toBe(false);
    const forged=await exportBundle(f.source.env,f.source.user);
    const changed=forged.journal.find(row=>row.collection==='scores'&&row.entity_id===f.input.otherId&&row.version===2)!;
    const old={...JSON.parse(changed.body),revision:1};changed.body=JSON.stringify(old);
    forged.collections.scores=forged.collections.scores.map(score=>score.id===old.id?old:score);
    await resign(forged);const spoofed=await fixture('restored-old-approval');
    await expect(restoreBundle(spoofed.env,spoofed.user,forged)).rejects.toThrow(/paper check/i);
    await savePaperCheck(f.source.env,f.source.user,{...f.input,id:crypto.randomUUID(),paperRevision:2,otherRevision:2});
    const corrected=await fixture('checked-again');
    expect((await restoreBundle(corrected.env,corrected.user,await exportBundle(f.source.env,f.source.user))).ok).toBe(true);
    expect((await get<ScoreEnd>(corrected.db,2,'scores',f.input.paperId))!.body.paperCheck).toMatchObject({paperRevision:3,otherRevision:2});
  });
  it.each(['edit','correction','conflict'] as const)('accepts removal of a check by an attributable paper %s',async mode=>{
    const f=await checkedArchive(),{env,user}=f.source;
    if(mode==='correction'){
      await saveEventReview(env,user,f.event.id,{commandId:crypto.randomUUID(),eventId:f.event.id,expectedGeneration:1,kind:'correction',
        input:{scoreId:f.input.paperId,expectedVersion:2,marks:f.operations[1].marks,orderKnown:false,outOfOrder:false,laneVisitId:null,reason:'Review the original again.'}});
    }else{
      const edit={...f.operations[1],id:'paper-edit',baseRevision:mode==='edit'?2:1,predecessorId:f.operations[1].id,marks:[...f.operations[1].marks].reverse()};
      expect((await receive(env,f.paper,edit)).status).toBe(mode==='edit'?'received':'conflict');
    }
    const target=await fixture('changed-paper');
    expect((await restoreBundle(target.env,target.user,await exportBundle(env,user))).ok).toBe(true);
    expect((await get<ScoreEnd>(target.db,2,'scores',f.input.paperId))!.body.paperCheck).toBeUndefined();
  });
  it('rejects re-signed changes to the check, actor, independent record, source evidence, mutation or approval',async()=>{
    const {bundle,input}=await checkedArchive();
    for(const mode of ['wrong-actor','checker-name','audit-missing','before','after','commit','paper-actor','operation','revision','partner','reference','page','version','approval','policy','visible','extra-audit','time','paper-revision','draft','withdrawn']){
      const altered=structuredClone(bundle),audit=altered.audit.find(row=>row.kind==='paper-check')!;
      const row=altered.journal.find(row=>row.collection==='scores'&&row.mutation_id===audit.mutation_id)!;
      const inject=(record:Bundle['journal'][number],patch:(value:any)=>void)=>{
        const value=JSON.parse(record.body);patch(value);record.body=JSON.stringify(value);
        altered.collections[record.collection]=altered.collections[record.collection].map(item=>item.id===value.id?value:item);
      };
      const extra=(patch:(score:any)=>void)=>{inject(row,patch);audit.after_json=row.body;};
      if(mode==='wrong-actor')audit.actor_id='someone-else';
      if(mode==='checker-name')extra(score=>score.paperCheck.checkerName='Different reviewer');
      if(mode==='audit-missing')altered.audit=altered.audit.filter(item=>item!==audit);
      if(mode==='extra-audit')altered.audit.push({...audit,id:crypto.randomUUID()});
      if(mode==='before')audit.before_json=null;
      if(mode==='after')audit.after_json=audit.before_json;
      if(mode==='commit')altered.journal.find(item=>item.collection==='_commits'&&item.mutation_id===row.mutation_id)!.body=JSON.stringify({actorId:'forged',kind:'paper-check'});
      if(mode==='paper-actor')extra(score=>score.actorId='different-keeper');
      if(mode==='operation')extra(score=>score.lastOperationId='new-operation');
      if(mode==='revision')extra(score=>score.paperCheck.otherRevision++);
      if(mode==='partner')inject(altered.journal.find(item=>item.collection==='scores'&&item.entity_id===input.otherId)!,score=>score.marks[1].symbol='6');
      if(mode==='reference')extra(score=>score.paperCheck.otherId=score.id);
      if(mode==='version')extra(score=>score.paperCheck.evidenceVersion++);
      if(mode==='page')inject(altered.journal.find(item=>item.collection==='evidence')!,value=>value.pages[0].status='excluded');
      if(mode==='approval')extra(score=>delete score.paperCheck);
      if(mode==='policy')inject(altered.journal.find(item=>item.collection==='rounds')!,value=>value.policyDeclarations[0].policy='single');
      if(mode==='visible')extra(score=>score.visibleCheck=score.paperCheck);
      if(mode==='time')extra(score=>score.paperCheck.at='2001-01-01T01:00:00.000Z');
      if(mode==='paper-revision')extra(score=>score.paperCheck.paperRevision++);
      if(mode==='draft')inject(altered.journal.find(item=>item.collection==='rounds')!,value=>value.status='draft');
      if(mode==='withdrawn')inject(altered.journal.find(item=>item.collection==='entries'&&item.entity_id===audit.entry_id)!,value=>value.status='withdrawn');
      await resign(altered);
      const target=await fixture('rejected-'+mode);
      await expect(restoreBundle(target.env,target.user,altered),mode).rejects.toThrow(/paper check|score history/i);
      expect((await site(target.db)).generation,mode).toBe(1);expect(target.r2.putCalls,mode).toBe(0);
    }
  });
});

describe('fresh-target portable restore',()=>{
  async function paperRulingArchive(){
    const f=await sourceArchive(true),{source,entry}=f,scoreId=scoreRecordKey(f.first);
    const current=await get<ScoreEnd>(source.db,1,'scores',scoreId);
    if(!current)throw new Error('Synthetic paper score record missing');
    const input={commandId:crypto.randomUUID(),eventId:entry.eventId,expectedGeneration:1,kind:'correction',input:{scoreId,expectedVersion:current.body.revision,marks:current.body.marks,orderKnown:current.body.orderKnown,outOfOrder:current.body.outOfOrder,laneVisitId:current.body.laneVisitId??null,reason:'Reviewed the original paper total against the complete marks.',writtenTotalAction:'accept-calculated'}};
    await saveEventReview(source.env,source.user,entry.eventId,input);
    const bundle=await exportBundle(source.env,source.user);return {...f,scoreId,bundle};
  }
  it('retains legacy and two explicit rounds, policy declarations, raw commands and associations through re-export',async()=>{
    const {source,entry,first,evidence}=await sourceArchive(),eventId=entry.eventId;
    const preset={...createSampleData('rules').presets[0],id:'short-round',version:1,ends:1,arrowsPerEnd:2,openingEnds:1,closingEnds:1};
    await commit(source.db,await site(source.db),source.user,[{collection:'presets',id:aggregateKey('presets',preset),before:null,body:preset}]);
    for(const [index,roundId] of ['morning-round','evening-round'].entries()){
      await saveRound(source.env,source.user,{id:roundId,eventId,name:roundId,presetId:preset.id,presetVersion:1,recordPolicy:'single'});
      const opened=await changeRound(source.env,source.user,roundId,'open',{expectedVersion:1}),round=opened.round;
      const grant:Grant={id:`grant-${roundId}`,userId:source.user.id,keeperId:source.user.id,keeperName:source.user.name,eventId,roundId,policyDeclarationId:round.policyDeclarations[0].id,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
      const note={id:`note-${roundId}`,entryId:entry.id,eventId,roundId,end:1,authorId:source.user.id,authorName:source.user.name,text:roundId,createdAt:now(),updatedAt:now()};
      await commit(source.db,await site(source.db),source.user,[{collection:'grants',id:grant.id,before:null,body:grant},{collection:'notes',id:note.id,before:null,body:note}]);
      const op:ScoreOperation={...first,id:`op-${roundId}`,grantId:grant.id,roundId,policyDeclarationId:grant.policyDeclarationId,marks:[{id:`m-${index}-1`,symbol:String(8+index)},{id:`m-${index}-2`,symbol:'10'}]};
      expect((await receive(source.env,source.user,op)).status).toBe('received');
      if(index===0)await changeRound(source.env,source.user,roundId,'policy',{expectedVersion:2,policy:'double',reason:'Require independent verification of the entire morning round.'});
    }
    const bundle=await exportBundle(source.env,source.user),target=await fixture('round-target');
    await restoreBundle(target.env,target.user,bundle);const again=await exportBundle(target.env,target.user);
    expect(bundle.collections.rounds).toHaveLength(3);expect(again.collections.rounds).toEqual(bundle.collections.rounds);
    expect(again.collections.scores).toEqual(bundle.collections.scores);expect(again.collections.notes).toEqual(bundle.collections.notes);
    expect(new Set(again.collections.scores.map(score=>scoreRecordKey(score))).size).toBe(3);
    expect(again.operations.map(({id,body,payload_hash,receipt,actor_id})=>({id,body,payload_hash,receipt,actor_id}))).toEqual(bundle.operations.map(({id,body,payload_hash,receipt,actor_id})=>({id,body,payload_hash,receipt,actor_id})));
    expect(again.evidenceFiles).toEqual(bundle.evidenceFiles);expect(again.collections.evidence[0]).toMatchObject({id:evidence.id,eventId});
    expect(again.collections.grants.every(grant=>grant.revoked)).toBe(true);
    const corrupt=structuredClone(bundle),roundRow=corrupt.journal.find(row=>row.collection==='rounds'&&JSON.parse(row.body).id==='morning-round')!;
    const altered=JSON.parse(roundRow.body);altered.policyDeclarations[0].policy='double';roundRow.body=JSON.stringify(altered);await resign(corrupt);
    const rejected=await fixture('round-rewrite-target');await expect(restoreBundle(rejected.env,rejected.user,corrupt)).rejects.toThrow('rewritten');expect(rejected.r2.putCalls).toBe(0);
  });
  it('preserves shooting-order preference snapshots and round history through two restores without activating grants',async()=>{
    const f=await sourceArchive(),{source,entry}=f,event=f.bundle.collections.events.find(item=>item.id===entry.eventId)!;
    const legacyGrant=(await get<Grant>(source.db,1,'grants','source-grant'))!.body;
    const legacyOrderChanges=await prepareOrderRecords(source.db,await site(source.db),legacyGrant,source.user);
    expect(legacyOrderChanges).toHaveLength(1);
    expect((legacyOrderChanges[0]!.body as OrderRecord).history[0]).toMatchObject({enabled:false,kind:'initial',firstEnd:1});
    expect(await commit(source.db,await site(source.db),source.user,legacyOrderChanges,{kind:'shooting-order-legacy-snapshot'})).toBe(true);

    const sourceState=await site(source.db);
    const preferenceReceipt=await saveOrderSettings(source.env,source.user,{commandId:crypto.randomUUID(),siteId:sourceState.site_id,generation:sourceState.generation,grantId:legacyGrant.id,entryId:entry.id,preference:{expectedVersion:0,enabled:true}});
    expect(preferenceReceipt.preference).toMatchObject({keeperId:source.user.id,archerId:entry.archerId,revision:1,enabled:true});

    const firstRound=await saveRound(source.env,source.user,{id:'order-round-next',eventId:event.id,name:'Order preference snapshot round',presetId:event.presetId,presetVersion:event.presetVersion,recordPolicy:'single'});
    const {round}=await changeRound(source.env,source.user,firstRound.round.id,'open',{expectedVersion:firstRound.round._version});
    const nextGrant:Grant={id:'order-round-next-grant',userId:source.user.id,keeperId:source.user.id,keeperName:source.user.name,eventId:event.id,roundId:round.id,policyDeclarationId:round.policyDeclarations[0]!.id,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
    const prepared=await prepareOrderRecords(source.db,await site(source.db),nextGrant,source.user);
    expect(prepared).toHaveLength(1);
    expect((prepared[0]!.body as OrderRecord).history[0]).toMatchObject({enabled:true,kind:'initial',firstEnd:1,preference:{revision:1,enabled:true}});
    expect(await commit(source.db,await site(source.db),source.user,[{collection:'grants',id:nextGrant.id,before:null,body:nextGrant},...prepared],{kind:'shooting-order-preparation'})).toBe(true);

    const beforeRoundChange=await site(source.db);
    const roundReceipt=await saveOrderSettings(source.env,source.user,{commandId:crypto.randomUUID(),siteId:beforeRoundChange.site_id,generation:beforeRoundChange.generation,grantId:nextGrant.id,entryId:entry.id,round:{expectedVersion:1,firstEnd:2,enabled:false}});
    expect(roundReceipt.record?.history).toHaveLength(2);
    expect(orderDeclarationAt(roundReceipt.record,1)?.enabled).toBe(true);
    expect(orderDeclarationAt(roundReceipt.record,2)?.enabled).toBe(false);
    const beforePreferenceChange=await site(source.db);
    const changedPreference=await saveOrderSettings(source.env,source.user,{commandId:crypto.randomUUID(),siteId:beforePreferenceChange.site_id,generation:beforePreferenceChange.generation,grantId:nextGrant.id,entryId:entry.id,preference:{expectedVersion:1,enabled:false}});
    expect(changedPreference.preference).toMatchObject({revision:2,enabled:false});
    expect(roundReceipt.record?.history[0]).toMatchObject({enabled:true,preference:{revision:1,enabled:true}});

    const bundle=await exportBundle(source.env,source.user),target=await fixture('order-round-target');
    expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    const firstExport=await exportBundle(target.env,target.user);
    expect(firstExport.collections.orderPreferences).toEqual(bundle.collections.orderPreferences);
    expect(firstExport.collections.orderRecords).toEqual(bundle.collections.orderRecords);
    expect(firstExport.collections.orderChanges).toEqual(bundle.collections.orderChanges);
    expect(firstExport.collections.orderRecords.find(item=>item.roundId===round.id)?.history[0]).toMatchObject({enabled:true,preference:{revision:1,enabled:true}});
    expect(firstExport.collections.orderPreferences.find(item=>item.revision===2)).toMatchObject({enabled:false,revision:2});
    expect(firstExport.collections.grants.every(grant=>grant.revoked)).toBe(true);

    const secondTarget=await fixture('order-round-second-target');
    expect((await restoreBundle(secondTarget.env,secondTarget.user,firstExport)).ok).toBe(true);
    const secondExport=await exportBundle(secondTarget.env,secondTarget.user);
    expect(secondExport.collections.orderPreferences).toEqual(firstExport.collections.orderPreferences);
    expect(secondExport.collections.orderRecords).toEqual(firstExport.collections.orderRecords);
    expect(secondExport.collections.orderChanges).toEqual(firstExport.collections.orderChanges);
    expect(secondExport.collections.grants.every(grant=>grant.revoked)).toBe(true);

    const foreignKeeper=structuredClone(bundle),preferenceRows=foreignKeeper.journal.filter(row=>row.collection==='orderPreferences');
    for(const row of preferenceRows)rewriteJournalRow(foreignKeeper,row,item=>{item.keeperId='different-keeper';});
    await resign(foreignKeeper);
    const foreignTarget=await fixture('order-foreign-keeper-target'),foreignBefore=await site(foreignTarget.db);
    await expect(restoreBundle(foreignTarget.env,foreignTarget.user,foreignKeeper)).rejects.toThrow(/shooting-order|shooting order/i);
    expect(await site(foreignTarget.db)).toEqual(foreignBefore);expect(foreignTarget.r2.putCalls).toBe(0);

    const changedPrefix=structuredClone(bundle),changedRecordId=roundReceipt.record!.id,recordRevision=changedPrefix.journal.find(row=>row.collection==='orderRecords'&&row.entity_id===changedRecordId&&row.version===2)!;
    rewriteJournalRow(changedPrefix,recordRevision,item=>{item.history[0].actorId='different-preparer';});
    await resign(changedPrefix);
    const prefixTarget=await fixture('order-prefix-target'),prefixBefore=await site(prefixTarget.db);
    await expect(restoreBundle(prefixTarget.env,prefixTarget.user,changedPrefix)).rejects.toThrow(/shooting-order|shooting order/i);
    expect(await site(prefixTarget.db)).toEqual(prefixBefore);expect(prefixTarget.r2.putCalls).toBe(0);

    const missingAssignment=structuredClone(bundle),assignment=missingAssignment.journal.find(row=>row.collection==='grants'&&row.entity_id===nextGrant.id)!;
    removeJournalRow(missingAssignment,assignment);await resign(missingAssignment);
    const assignmentTarget=await fixture('order-missing-assignment-target'),assignmentBefore=await site(assignmentTarget.db);
    await expect(restoreBundle(assignmentTarget.env,assignmentTarget.user,missingAssignment)).rejects.toThrow(/shooting-order|shooting order/i);
    expect(await site(assignmentTarget.db)).toEqual(assignmentBefore);expect(assignmentTarget.r2.putCalls).toBe(0);

    const orphanReceipt=structuredClone(bundle),orphan=orphanReceipt.journal.find(row=>row.collection==='orderChanges'&&JSON.parse(row.body).preference?.revision===2)!;
    removeJournalRow(orphanReceipt,orphan);await resign(orphanReceipt);
    const orphanTarget=await fixture('order-orphan-receipt-target'),orphanBefore=await site(orphanTarget.db);
    await expect(restoreBundle(orphanTarget.env,orphanTarget.user,orphanReceipt)).rejects.toThrow(/shooting-order|shooting order/i);
    expect(await site(orphanTarget.db)).toEqual(orphanBefore);expect(orphanTarget.r2.putCalls).toBe(0);
  });
  it('restores history and original bytes into an isolated fresh target without changing access',async()=>{
    const {bundle,entry,first,second,evidence,bytes}=await sourceArchive(),target=await fixture('target');
    const access=accessRows(target.sql),before=await site(target.db);
    const result=await restoreBundle(target.env,target.user,bundle);expect(result.ok).toBe(true);
    const after=await site(target.db);expect(after.generation).toBe(before.generation+1);expect(after.site_id).toBe(before.site_id);
    expect(accessRows(target.sql)).toEqual(access);
    const scoreRows=target.sql.prepare("SELECT body FROM aggregates WHERE generation=? AND collection='scores'").all(after.generation);
    const score=JSON.parse(String(scoreRows[0]!.body)) as ScoreEnd;
    expect(score).toMatchObject({entryId:entry.id,revision:2,lastOperationId:second.id,actorId:bundle.operations.find(o=>o.id===second.id)!.actor_id});
    expect(score.marks.map(m=>m.symbol)).toEqual(['8','9','10']);
    const stored=await get<{objectKey:string}>(target.db,after.generation,'evidence',evidence.id);
    expect(target.r2.objects.get(stored!.body.objectKey)).toEqual(bytes);
    const again=await exportBundle(target.env,target.user);
    expect(again.operations.filter(o=>o.id===first.id||o.id===second.id)).toHaveLength(2);
    expect(again.audit.filter(a=>a.entry_id===entry.id&&a.kind==='score-marks')).toHaveLength(2);
    const versions=again.journal.filter(j=>j.collection==='scores'&&JSON.parse(j.body).entryId===entry.id);
    expect(versions).toHaveLength(2);expect(new Set(versions.map(j=>j.mutation_id)).size).toBe(2);
    expect(again.collections.grants!.every(g=>g.revoked)).toBe(true);
    expect(again.collections.identities!.some(identity=>identity.id===target.user.id)).toBe(true);
    const provenance=again.journal.filter(j=>j.collection==='_commits').map(j=>JSON.parse(j.body)).find(x=>x.kind==='site-restored');
    expect(provenance).toMatchObject({sourceSiteId:bundle.siteId,sourceGeneration:bundle.generation,sourceRevision:bundle.revision,checksum:bundle.checksum});
    expect(provenance.sourceSequenceMap).toHaveLength(bundle.journal.length);
    expect((await receive(target.env,target.user,first)).status).toBe('rejected');
  });
  it('rejects corrupt original bytes before any R2 write or target mutation',async()=>{
    const {bundle}=await sourceArchive(),target=await fixture('corrupt-target'),before=await site(target.db),access=accessRows(target.sql);
    bundle.evidenceFiles[0]!.base64=Buffer.from('corrupt').toString('base64');await resign(bundle);
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow('checksum');
    expect(target.r2.putCalls).toBe(0);expect(await site(target.db)).toEqual(before);expect(accessRows(target.sql)).toEqual(access);
  });
  it('round-trips a card extract with its source history and flattened pixels',async()=>{
    const f=await cardExtractArchive(),target=await fixture('card-extract-target');expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    const again=await exportBundle(target.env,target.user),restored=again.collections.evidence.find(value=>value.id===f.evidence.id)!;
    expect(restored.extract).toEqual(f.evidence.extract);expect(again.evidenceFiles.find(file=>file.id===f.evidence.id)).toEqual(f.bundle.evidenceFiles.find(file=>file.id===f.evidence.id));
  });
  it('retains separated pages, later copies and exact image bytes over successive restore hops',async()=>{
    const f=await separatedArchive();
    let bundle=f.bundle;
    for(const name of ['first','second','third']){
      const target=await fixture(name+'-split');
      expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
      const next=await exportBundle(target.env,target.user);
      expect(next.collections.evidence.find(file=>file.id===f.originalId)).toMatchObject({entryId:null,pages:[{page:1,status:'split',note:'Three cards'}]});
      const copies=next.collections.evidence.filter(file=>file.extract);
      expect(copies).toHaveLength(3);
      for(const copy of copies){
        expect(copy.objectKey).not.toBe(bundle.collections.evidence.find(file=>file.id===copy.id)!.objectKey);
        expect(next.evidenceFiles.find(file=>file.id===copy.id)).toEqual(f.bundle.evidenceFiles.find(file=>file.id===copy.id));
      }
      bundle=next;
    }
  });
  it('preserves prior area approvals and a later withdrawal after two restores, even before rechecking the page',async()=>{
    const f=await separatedArchive(),app=new Hono<AppEnv>();
    app.use('*',async(c,next)=>{c.set('user',f.source.user);await next();});evidenceRoutes(app);
    const result=await app.request('/api/evidence/copy-0/withdraw-copy',{method:'POST',headers:{'Content-Type':'application/json'},
     body:JSON.stringify({_version:1,originalVersion:4,reason:'wrong-archer'})},f.source.env);
    expect(result.status,await result.clone().text()).toBe(200);
    const initial=await exportBundle(f.source.env,f.source.user);
    let bundle=initial;
    for(const name of ['first','second']){
      const target=await fixture(name+'-withdrawn');
      expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
      bundle=await exportBundle(target.env,target.user);
      const stopped=bundle.collections.evidence.find(file=>file.id==='copy-0');
      expect(stopped.withdrawal).toMatchObject({actorId:f.source.user.id,reason:'wrong-archer',originalVersion:4});
      expect(bundle.collections.evidence.find(file=>file.id===f.originalId).pages[0].areas)
       .toEqual({count:3,copyIds:['card-extract','copy-0','copy-1']});
      expect(bundle.evidenceFiles.find(file=>file.id==='copy-0')).toEqual(initial.evidenceFiles.find(file=>file.id==='copy-0'));
      expect(bundle.audit.filter(a=>a.kind==='card-copy-withdrawn')).toHaveLength(1);
    }
    for(const change of ['actor','reason','area','source','receipt','marker','missing']){
      const bad=structuredClone(initial);
      const note=bad.audit.find(a=>a.kind==='card-copy-withdrawn')!;
      const original=bad.journal.find(row=>row.entity_id===f.originalId&&row.mutation_id===note.mutation_id)!;
      const copy=bad.journal.find(row=>row.entity_id==='copy-0'&&row.mutation_id===note.mutation_id)!;
      const value=JSON.parse(copy.body);
      if(change==='actor')note.actor_id='other';
      if(change==='reason')note.reason='duplicate';
      if(change==='area'){
        const approval=bad.journal.find(row=>row.entity_id===f.originalId&&row.version===4)!;
        const data=JSON.parse(approval.body);data.pages[0].areas.copyIds[0]='wrong-id';approval.body=JSON.stringify(data);
      }
      if(change==='source')original.body=JSON.stringify({...JSON.parse(original.body),hold:true});
      if(change==='receipt')bad.audit=bad.audit.filter(a=>a!==note);
      if(change==='marker')bad.journal.find(row=>row.collection==='_commits'&&row.mutation_id===note.mutation_id)!.body='{}';
      if(change==='missing'){
        value.withdrawal.originalVersion=3;
        copy.body=note.after_json=JSON.stringify(value);
      }
      await resign(bad);
      const target=await fixture(change+'-withdrawn');
      await expect(restoreBundle(target.env,target.user,bad)).rejects.toThrow(/stopped|withdrawal|copies|decision|scan changed|history|mismatch|inconsistent/i);
      expect(target.r2.putCalls).toBe(0);
    }
  });
  it('rejects a split before the second distinct crop, even when a third copy and a later valid review exist',async()=>{
    const {bundle}=await separatedArchive(),second=bundle.journal.find(row=>row.collection==='evidence'&&row.entity_id==='copy-0')!;
    const seq=bundle.journal.map(row=>row.seq);
    const later=bundle.journal.filter(row=>row.mutation_id===second.mutation_id);
    bundle.journal=bundle.journal.filter(row=>row.mutation_id!==second.mutation_id);
    const third=bundle.journal.findIndex(row=>row.collection==='evidence'&&row.entity_id==='copy-1');
    bundle.journal.splice(third,0,...later);bundle.journal.forEach((row,i)=>{row.seq=seq[i];});
    await resign(bundle);
    const target=await fixture('premature-split');
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/two entries/);
    expect(target.r2.putCalls).toBe(0);
  });
  it('rejects reassigned, undocumented or rewritten split history before restoring files',async()=>{
    const f=await separatedArchive();
    for(const change of ['entry','audit','slot']){
      const bundle=structuredClone(f.bundle),row=bundle.journal.find(value=>value.collection==='evidence'&&value.entity_id===f.originalId&&value.version===3)!;
      const item=JSON.parse(row.body);
      if(change==='entry')item.pages[0].entryId=f.entry.id;
      if(change==='slot')item.slot='B';
      row.body=JSON.stringify(item);
      if(change==='audit')bundle.audit=bundle.audit.filter(a=>a.mutation_id!==row.mutation_id);
      await resign(bundle);
      const target=await fixture(change+'-split');
      await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/separated|evidence history/i);
      expect(target.r2.putCalls).toBe(0);
    }
  });
  it('rejects a replacement object key even on an actual restore if it points to a different card',async()=>{
    const f=await separatedArchive(),first=await fixture('key-first');
    await restoreBundle(first.env,first.user,f.bundle);
    const bundle=await exportBundle(first.env,first.user),copy=bundle.collections.evidence.find(file=>file.id==='copy-0')!;
    const row=bundle.journal.find(value=>value.collection==='evidence'&&value.entity_id===copy.id&&value.version===2)!;
    copy.objectKey=bundle.collections.evidence.find(file=>file.id==='copy-1')!.objectKey;
    row.body=JSON.stringify(copy);await resign(bundle);
    const target=await fixture('key-second');
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/storage key/i);
    expect(target.r2.putCalls).toBe(0);
  });
  it('rejects a card extract whose original source reference is forged before R2 writes',async()=>{
    const f=await cardExtractArchive(),bundle=structuredClone(f.bundle),row=bundle.journal.find(item=>item.collection==='evidence'&&JSON.parse(item.body).id===f.evidence.id)!;
    const forged=JSON.parse(row.body);forged.extract.originalId='missing-original';row.body=JSON.stringify(forged);bundle.collections.evidence=bundle.collections.evidence.map(item=>item.id===forged.id?forged:item);await resign(bundle);
    const target=await fixture('card-extract-forged-target');await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/source record|extract/i);expect(target.r2.putCalls).toBe(0);
  });
  it('rejects missing extract creation attribution before restoring any pixels',async()=>{
    const f=await cardExtractArchive(),bundle=structuredClone(f.bundle),row=bundle.journal.find(item=>item.collection==='evidence'&&JSON.parse(item.body).id===f.evidence.id)!,audit=bundle.audit.find(item=>item.mutation_id===row.mutation_id&&item.kind==='card-extract-created')!;
    audit.actor_id='different-actor';await resign(bundle);
    const target=await fixture('card-extract-attribution-target');await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/attributed|audit/i);expect(target.r2.putCalls).toBe(0);
  });
  it('rejects a same-hash extract retargeted to a different valid source version',async()=>{
    const f=await cardExtractArchive(),bundle=structuredClone(f.bundle),row=bundle.journal.find(item=>item.collection==='evidence'&&JSON.parse(item.body).id===f.evidence.id)!;
    const forged=JSON.parse(row.body);forged.extract.originalVersion=1;row.body=JSON.stringify(forged);bundle.collections.evidence=bundle.collections.evidence.map(item=>item.id===forged.id?forged:item);await resign(bundle);
    const target=await fixture('card-extract-version-target');await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/attributed|audit/i);expect(target.r2.putCalls).toBe(0);
  });
  it('rejects a populated target without changing existing records or access',async()=>{
    const {bundle}=await sourceArchive(),target=await fixture('populated-target');
    await commit(target.db,await site(target.db),target.user,[{collection:'people',id:'preserved-person',before:null,body:{id:'preserved-person',name:'Existing synthetic person'}}]);
    const before=await site(target.db),access=accessRows(target.sql);
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow('empty club');
    expect(target.r2.putCalls).toBe(0);expect(await site(target.db)).toEqual(before);expect(accessRows(target.sql)).toEqual(access);
    expect((await get<{name:string}>(target.db,before.generation,'people','preserved-person'))!.body.name).toBe('Existing synthetic person');
  });
  it('rejects another active member without deactivating that account or deleting sessions',async()=>{
    const {bundle}=await sourceArchive(),target=await fixture('member-target');
    target.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run('another-admin',JSON.stringify(['admin']));
    const before=await site(target.db),access=accessRows(target.sql);
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow('empty club');
    expect(target.r2.putCalls).toBe(0);expect(await site(target.db)).toEqual(before);expect(accessRows(target.sql)).toEqual(access);
  });
  it('rejects pending enrollment without consuming or changing the invitation',async()=>{
    const {bundle}=await sourceArchive(),target=await fixture('invited-target');
    target.sql.prepare('INSERT INTO invites(id,token_hash,email,name,roles,expires_at,created_by) VALUES(?,?,?,?,?,?,?)').run('pending','synthetic-hash','invited@example.test','Invited',JSON.stringify(['scorer']),'2099-01-01T00:00:00.000Z',target.user.id);
    const invitations=target.sql.prepare('SELECT * FROM invites').all();
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow('empty club');
    expect(target.r2.putCalls).toBe(0);expect(target.sql.prepare('SELECT * FROM invites').all()).toEqual(invitations);
  });
  it('cleans prepared evidence after a confirmed pre-commit database failure',async()=>{
    const {bundle}=await sourceArchive(),target=await fixture('failure-target'),before=await site(target.db),access=accessRows(target.sql);
    target.db.batch=async()=>{throw Error('Synthetic database failure before commit');};
    await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow('Synthetic database failure');
    expect(target.r2.putCalls).toBe(1);expect(target.r2.objects.size).toBe(0);expect(target.r2.deleteCalls).toBe(1);
    expect(await site(target.db)).toEqual(before);expect(accessRows(target.sql)).toEqual(access);
  });
  it('preserves evidence when the database committed but its response was lost',async()=>{
    const {bundle}=await sourceArchive(),target=await fixture('lost-response');
    const originalBatch=target.db.batch.bind(target.db);
    target.db.batch=async statements=>{await originalBatch(statements);throw Error('Synthetic lost commit response');};
    expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    expect((await site(target.db)).generation).toBe(2);
    expect(target.r2.objects.size).toBe(1);expect(target.r2.deleteCalls).toBe(0);
  });
  it('preserves observed paper order through two private storage moves, rejecting changed pages and forged moves',async()=>{
    const {source,scoreId,evidence}=await paperRulingArchive();
    const record=(await get<ScoreEnd>(source.db,1,'scores',scoreId))!.body;
    const api=new Hono<AppEnv>();
    api.use('*',async(context,next)=>{context.set('user',source.user);await next();});
    workflowRoutes(api);
    const command={operationId:crypto.randomUUID(),scoreId,expectedRevision:record.revision,marks:record.marks,
      orderKnown:record.orderKnown,outOfOrder:record.outOfOrder,reason:'Original page checked.',
      cardOrder:{symbols:['10','8','9'],evidenceVersion:1}};
    const response=await api.request('/api/corrections',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(command)},source.env);
    expect(response.status,await response.text()).toBe(200);
    const check=async(target:Awaited<ReturnType<typeof fixture>>,bundle:Bundle)=>{
      expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
      const score=(await get<ScoreEnd>(target.db,2,'scores',scoreId))!.body;
      const page=await get<Evidence>(target.db,2,'evidence',evidence.id);
      expect(score.marks.map(m=>m.symbol)).toEqual(['8','9','10']);
      expect((await readScoreHistory(target.db,2,score)).rows[0]).toMatchObject({actor:source.user.name,reason:command.reason});
      expect(verifiedCardOrder(score,{...page!.body,_version:page!.version})?.marks.map(m=>m.symbol)).toEqual(command.cardOrder.symbols);
      expect(verifiedCardOrder(score,{...page!.body,_version:page!.version+1})).toBeUndefined();
      return exportBundle(target.env,target.user);
    };
    const once=await check(await fixture('order-target'),await exportBundle(source.env,source.user));
    await check(await fixture('order-target-two'),once);
    const altered=structuredClone(once);
    const row=[...altered.journal].reverse().find(item=>item.collection==='evidence'&&item.entity_id===evidence.id)!;
    const changed={...JSON.parse(row.body),keep:true};
    row.body=JSON.stringify(changed);
    altered.collections.evidence=altered.collections.evidence.map(item=>item.id===changed.id?changed:item);
    await resign(altered);
    const rejected=await fixture('forged-order-target');
    await expect(restoreBundle(rejected.env,rejected.user,altered)).rejects.toThrow(/paper total|original correction|audit/i);
    expect(rejected.r2.putCalls).toBe(0);
  });
  it('restores a digital keeper’s total, reviewed sum and original arrows twice, with no invented paper reference',async()=>{
    const {source,second,entry}=await sourceArchive();
    const recorded={...second,id:'recorded-total',writtenTotal:28,baseRevision:2,predecessorId:second.id};
    expect((await receive(source.env,source.user,recorded)).status).toBe('received');
    const scoreId=scoreRecordKey(second);
    const input={commandId:crypto.randomUUID(),eventId:entry.eventId,expectedGeneration:1,kind:'correction',
      input:{scoreId,expectedVersion:3,marks:second.marks,orderKnown:second.orderKnown,outOfOrder:second.outOfOrder,
        laneVisitId:second.laneVisitId??null,reason:'Recounted all three arrows with the keeper.',writtenTotalAction:'accept-calculated'}};
    await saveEventReview(source.env,source.user,entry.eventId,input);
    let bundle=await exportBundle(source.env,source.user);
    for(const name of ['entered-total-one','entered-total-two']){
      const target=await fixture(name);
      expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
      const restored=(await get<ScoreEnd>(target.db,2,'scores',scoreId))!.body;
      expect(restored).toMatchObject({source:'digital',writtenTotal:28,marks:second.marks,keeperId:second.keeperId,
        writtenTotalRuling:{source:'digital',writtenTotal:28,calculatedTotal:27,marks:second.marks,actorId:source.user.id,reason:input.input.reason}});
      expect(restored.writtenTotalRuling).not.toHaveProperty('evidenceId');
      const history=await readScoreHistory(target.db,2,restored);
      expect(history.rows[1]).toMatchObject({writtenTotal:28,symbols:['8','9','10']});
      expect(history.rows[0]).toMatchObject({reason:input.input.reason,writtenTotal:28,acceptedTotal:27});
      bundle=await exportBundle(target.env,target.user);
    }
    for(const patch of [{source:'paper'},{calculatedTotal:28},{writtenTotal:29},{evidenceId:'original-evidence',evidencePage:1}]){
      const changed=structuredClone(bundle);
      const row=changed.journal.find(item=>item.collection==='scores'&&JSON.parse(item.body).writtenTotalRuling)!;
      const altered=JSON.parse(row.body);
      Object.assign(altered.writtenTotalRuling,patch);
      row.body=JSON.stringify(altered);
      changed.collections.scores=changed.collections.scores.map(item=>item.id===scoreId?altered:item);
      await resign(changed);
      const rejected=await fixture('invalid-digital-total'),before=await site(rejected.db);
      await expect(restoreBundle(rejected.env,rejected.user,changed)).rejects.toThrow();
      expect(await site(rejected.db)).toEqual(before);
      expect(rejected.r2.putCalls).toBe(0);
    }
  });
  it('round-trips an accepted paper total ruling and original evidence bytes',async()=>{
    const f=await paperRulingArchive(),target=await fixture('paper-ruling-target');expect((await restoreBundle(target.env,target.user,f.bundle)).ok).toBe(true);
    const restored=await get<ScoreEnd>(target.db,2,'scores',f.scoreId),sourceScore=f.bundle.collections.scores.find(score=>score.id===f.scoreId)!;
    expect(restored?.body.writtenTotal).toBe(sourceScore.writtenTotal);expect(restored?.body.writtenTotalRuling).toMatchObject({scoreId:f.scoreId,actorId:f.source.user.id,evidenceId:f.evidence.id,evidencePage:1,writtenTotal:sourceScore.writtenTotal});
    const again=await exportBundle(target.env,target.user);expect(again.evidenceFiles).toEqual(f.bundle.evidenceFiles);expect(again.collections.scores.find(score=>score.id===f.scoreId)?.writtenTotalRuling).toEqual(restored?.body.writtenTotalRuling);
    const secondTarget=await fixture('paper-ruling-second-target');expect((await restoreBundle(secondTarget.env,secondTarget.user,again)).ok).toBe(true);expect((await get<ScoreEnd>(secondTarget.db,2,'scores',f.scoreId))!.body.writtenTotalRuling).toEqual(restored?.body.writtenTotalRuling);
  });
  it('retains a ruling against its original scan without carrying it over to the replacement',async()=>{
    const {source,bundle:original,scoreId,evidence}=await paperRulingArchive();
    const prior=original.collections.scores.find(score=>score.id===scoreId)!;
    const {request,scan}=await replacementScan(source,evidence.id);
    await savePaperSourceChange(source.env,source.user,{...request,scores:[{id:scoreId,revision:prior.revision}]});
    let bundle=await exportBundle(source.env,source.user);
    for(const name of ['replaced-ruling','replaced-ruling-again']){
      const target=await fixture(name);
      await restoreBundle(target.env,target.user,bundle);
      bundle=await exportBundle(target.env,target.user);
      const current=bundle.collections.scores.find(score=>score.id===scoreId);
      expect(current).toMatchObject({marks:prior.marks,writtenTotal:prior.writtenTotal,evidenceId:scan.id});
      expect(current.writtenTotalRuling).toBeUndefined();
      const audit=bundle.audit.find(item=>item.kind==='paper-source-change')!;
      expect(JSON.parse(audit.before_json!)[0].writtenTotalRuling).toEqual(prior.writtenTotalRuling);
    }
  });
  it('rejects a forged ruling even when an attacker recomputes the bundle checksum',async()=>{
    const f=await paperRulingArchive(),bundle=structuredClone(f.bundle),row=bundle.journal.find(item=>item.collection==='scores'&&JSON.parse(item.body).writtenTotalRuling)!;
    const forged=JSON.parse(row.body);forged.writtenTotalRuling.reason='Forged adjudication';row.body=JSON.stringify(forged);bundle.collections.scores=bundle.collections.scores.map(score=>score.id===forged.id?forged:score);await resign(bundle);
    const target=await fixture('paper-ruling-forged-target'),before=await site(target.db);await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/paper total|original correction|audit/i);expect(await site(target.db)).toEqual(before);expect(target.r2.putCalls).toBe(0);
  });
  it('round-trips a formally cleared ruling without dropping its historical decision',async()=>{
    const f=await paperRulingArchive(),score=await get<ScoreEnd>(f.source.db,1,'scores',f.scoreId);
    if(!score)throw new Error('Synthetic ruled score record missing');
    const input={commandId:crypto.randomUUID(),eventId:score.body.eventId,expectedGeneration:1,kind:'correction',input:{scoreId:f.scoreId,expectedVersion:score.body.revision,marks:score.body.marks,orderKnown:score.body.orderKnown,outOfOrder:score.body.outOfOrder,laneVisitId:score.body.laneVisitId??null,reason:'Clear the earlier total ruling after a second evidence review.',writtenTotalAction:'clear-ruling'}};
    await saveEventReview(f.source.env,f.source.user,score.body.eventId,input);expect((await get<ScoreEnd>(f.source.db,1,'scores',f.scoreId))!.body.writtenTotalRuling).toBeUndefined();
    const bundle=await exportBundle(f.source.env,f.source.user),target=await fixture('paper-ruling-cleared-target');expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    expect((await get<ScoreEnd>(target.db,2,'scores',f.scoreId))!.body.writtenTotalRuling).toBeUndefined();
  });
  it('restores a group photo twice across same-end moves, then expires it using its original subjects',async()=>{
    const f=await groupPhotoArchive(),{source,photo,photoContext}=f;
    let bundle=f.bundle;
    for(const name of ['first-group','second-group']){
      const target=await fixture(name);
      expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
      const restored=await get<Evidence&{objectKey:string}>(target.db,2,'evidence',photo.id);
      expect(restored?.body).toMatchObject({photoContext,entryId:null,slot:null});
      expect(target.r2.objects.has(restored!.body.objectKey)).toBe(true);
      bundle=await exportBundle(target.env,target.user);
    }
    const round=await get<Round>(source.db,1,'rounds',f.round.id);
    await changeRound(source.env,source.user,f.round.id,'close',{expectedVersion:round!.version});
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+31*86400000);
    expect(await runPhotoRetention(source.env)).toMatchObject({checked:1,deleted:1,errors:0});
    const expired=await exportBundle(source.env,source.user),target=await fixture('expired-group');
    expect(expired.evidenceFileExclusions).toMatchObject([{id:photo.id,reason:'photo-expired'}]);
    expect((await restoreBundle(target.env,target.user,expired)).ok).toBe(true);
    const retained=await get<Evidence&{objectKey?:string}>(target.db,2,'evidence',photo.id);
    expect(retained?.body).toMatchObject({photoContext,deletion:{deletedAt:expect.any(String)}});
    expect(retained?.body.objectKey).toBeUndefined();
  });
  it('holds a group photo when a second original subject has a conflicting score after a move',async()=>{
    const f=await groupPhotoArchive(),{db,env,user}=f.source;
    const grant:Grant={id:'second-task',eventId:f.round.eventId,roundId:f.round.id,policyDeclarationId:f.round.policyDeclarations[0].id,
      userId:user.id,keeperId:user.id,keeperName:user.name,entryIds:[f.second.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
    expect(await commit(db,await site(db),user,[{collection:'grants',id:grant.id,before:null,body:grant}])).toBe(true);
    const operation={...f.first,id:'after-move',grantId:grant.id,entryId:f.second.id,roundId:f.round.id,
      policyDeclarationId:grant.policyDeclarationId,end:2,laneVisitId:f.later.assignmentIds[1]};
    expect((await receive(env,user,operation)).status).toBe('received');
    expect((await receive(env,user,{...operation,id:'other-score',marks:f.secondScore.marks})).status).toBe('conflict');
    const round=await get<Round>(db,1,'rounds',f.round.id);
    await changeRound(env,user,f.round.id,'close',{expectedVersion:round!.version});
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+31*86400000);
    expect(await runPhotoRetention(env)).toMatchObject({checked:1,deleted:0,held:1,errors:0});
    expect(f.source.r2.deleteCalls).toBe(0);
  });
  it('rejects a forged group, end, assignment, entry or keeper even with a recalculated archive checksum',async()=>{
    const f=await groupPhotoArchive(),target=await fixture('forged-group');
    for(const patch of [{entryId:f.entry.id},{slot:'B'},{photoContext:{...f.photoContext,end:1}},
      {photoContext:{...f.photoContext,groupId:f.later.groupId}},{photoContext:f.later}]){
      const altered=structuredClone(f.bundle);
      const row=altered.journal.find(r=>r.collection==='evidence'&&r.entity_id===f.photo.id)!;
      rewriteJournalRow(altered,row,item=>Object.assign(item,patch));
      // Even matching edits to the upload audit cannot make a later assignment
      // exist before its journal row. End 1 alone was valid at both points.
      if(patch.photoContext?.end===2){
        const receipt=altered.audit.find(a=>a.mutation_id===row.mutation_id&&a.kind==='evidence-received')!;
        receipt.after_json=JSON.stringify({...JSON.parse(receipt.after_json!),...patch});
      }
      await resign(altered);
      await expect(restoreBundle(target.env,target.user,altered)).rejects.toThrow(/group photo/i);
      expect(target.r2.putCalls).toBe(0);
    }
    const alias=structuredClone(f.bundle),paper=alias.journal.find(row=>row.collection==='evidence'&&row.entity_id!==f.photo.id)!;
    rewriteJournalRow(alias,paper,item=>Object.assign(item,{hash:f.photo.hash,bytes:f.photo.bytes}));
    const picture=alias.evidenceFiles.find(file=>file.id===f.photo.id)!;
    alias.evidenceFiles=alias.evidenceFiles.map(file=>file.id===paper.entity_id?{...picture,id:file.id}:file);
    await resign(alias);
    await expect(restoreBundle(target.env,target.user,alias)).rejects.toThrow(/group photo/i);
    expect(target.r2.putCalls).toBe(0);
  });
  it('stages a v3 archive, retries a failed transaction and restores only the live original',async()=>{
    const {f,photo}=await retentionArchive('expired-staged-photo');
    const {checksum,journal,audit,operations,...metadata}=await exportBundle(f.source.env,f.source.user);
    expect(metadata.version).toBe(3);
    expect(metadata.evidenceFiles).toHaveLength(1);
    vi.useRealTimers();
    const {env,user,db,sql,r2}=await fixture('staged-photo-owner');
    for(const name of ['0020_staged_restore.sql','0024_club_archives.sql'])sql.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
    const state=await site(db);
    const {id}=await startRestore(env,user,{siteId:state.site_id,generation:state.generation,revision:state.revision,checksum});
    await stageRestore(env,user,{id,index:0,pages:[{kind:'journal',rows:journal},{kind:'audit',rows:audit},{kind:'operations',rows:operations}]});
    expect(r2.putCalls).toBe(0);
    const finish=()=>finishRestore(env,user,{id,parts:1,checksum,metadata});
    sql.exec("CREATE TRIGGER fail_photo BEFORE UPDATE OF generation ON site BEGIN SELECT RAISE(ABORT,'photo rollback'); END;");
    await expect(finish()).rejects.toThrow('photo rollback');
    expect(await site(db)).toEqual(state);
    expect(r2.putCalls).toBe(1);expect(r2.deleteCalls).toBe(1);expect(r2.objects.size).toBe(0);
    sql.exec('DROP TRIGGER fail_photo');
    const result=await finish();
    expect(result.report.evidenceFiles).toBe(1);
    expect(await finish()).toEqual(result);
    expect(r2.putCalls).toBe(2);expect(r2.objects.size).toBe(1);
    const copy=await exportBundle(env,user);
    expect(copy.evidenceFiles).toEqual(metadata.evidenceFiles);
    expect(copy.evidenceFileExclusions).toEqual(metadata.evidenceFileExclusions);
    expect(copy.collections.evidence.find(item=>item.id===photo.id).objectKey).toBeUndefined();
    expect(sql.prepare('SELECT count(*) AS n FROM restore_pages').get()?.n).toBe(0);
  });
  it('carries an expired photo through format 4 as a record without a file',async()=>{
    const {f,photo}=await retentionArchive('expired-listed-photo'),{env:sourceEnv,user:sourceUser,r2:sourceFiles}=f.source;
    const records=await exportClubRecords(sourceEnv,sourceUser);
    expect(records.evidenceFiles.map(file=>file.id)).toEqual(['original-evidence']);
    expect(records.evidenceFileExclusions).toEqual([{id:photo.id,reason:'photo-expired',deletedAt:expect.any(String)}]);
    vi.useRealTimers();
    const {env,user,db,sql,r2}=await fixture('listed-photo-owner');
    for(const name of ['0003_auth_admission.sql','0020_staged_restore.sql','0024_club_archives.sql'])sql.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
    const {checksum,journal,audit,operations,...metadata}=records,state=await site(db);
    const {id}=await startRestore(env,user,{siteId:state.site_id,generation:state.generation,revision:state.revision,checksum});
    await stageRestore(env,user,{id,index:0,pages:[{kind:'journal',rows:journal},{kind:'audit',rows:audit},{kind:'operations',rows:operations}]});
    const [file]=records.evidenceFiles,body=sourceFiles.objects.get('source/original')!;
    await uploadFile(env,user,{job:id,id:file!.id,hash:file!.hash,bytes:String(file!.bytes),type:file!.mimeType},new Request('https://club.example.test',{method:'POST',body:body as BodyInit}));
    const without=metadata.evidenceFileExclusions;
    await expect(finishRestore(env,user,{id,parts:1,checksum,metadata:{...metadata,evidenceFileExclusions:[]}})).rejects.toThrow(/checksum/);
    expect(await finishRestore(env,user,{id,parts:1,checksum,metadata})).toMatchObject({ok:true,report:{evidenceFiles:1}});
    expect(r2.objects.size).toBe(1);
    const again=await exportClubRecords(env,user);
    expect(again.evidenceFileExclusions).toEqual(without);
    expect(again.evidenceFiles).toEqual(records.evidenceFiles);
  });
  it('exports and restores confirmed photo tombstones as v3 exclusions without resurrecting bytes',async()=>{
    const f=await retentionArchive('expired-photo');expect(f.retention).toMatchObject({deleted:1,errors:0});
    const keepBytes=new Uint8Array([0xff,0xd8,0xff,0xd9]),kept:Evidence&{objectKey:string}={...f.photo,id:'kept-photo',name:'kept.jpg',hash:await hash(keepBytes.buffer),bytes:keepBytes.length,keep:true,objectKey:'source/kept-photo'};
    await f.f.source.r2.put(kept.objectKey,keepBytes);await commit(f.f.source.db,await site(f.f.source.db),f.f.source.user,[{collection:'evidence',id:kept.id,before:null,body:kept}]);
    const bundle=await exportBundle(f.f.source.env,f.f.source.user);expect(bundle.version).toBe(3);expect(bundle.evidenceFiles.map(file=>file.id)).toContain('kept-photo');expect(bundle.evidenceFiles.map(file=>file.id)).not.toContain(f.photo.id);expect(bundle.evidenceFileExclusions).toEqual([{id:f.photo.id,reason:'photo-expired',deletedAt:(await get<Evidence>(f.f.source.db,1,'evidence',f.photo.id))!.body.deletion!.deletedAt}]);
    const target=await fixture('retention-restore-target');expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    const expired=await get<Evidence&{objectKey?:string}>(target.db,2,'evidence',f.photo.id),restoredKept=await get<Evidence&{objectKey:string}>(target.db,2,'evidence','kept-photo');
    expect(expired?.body).toMatchObject({kind:'photo',deletion:{id:expect.any(String),deletedAt:expect.any(String)},photoContext:f.photo.photoContext});expect(expired?.body.objectKey).toBeUndefined();expect(restoredKept?.body.keep).toBe(true);expect(target.r2.objects.has(restoredKept!.body.objectKey)).toBe(true);expect([...target.r2.objects.keys()].some(key=>key.endsWith('/'+f.photo.id))).toBe(false);
    const retentionAudits=bundle.audit.filter(row=>row.kind==='photo-expiry-requested'||row.kind==='photo-expired');expect(retentionAudits.map(row=>row.kind).sort()).toEqual(['photo-expired','photo-expiry-requested']);
    expect(target.sql.prepare("SELECT kind FROM audit WHERE generation=2 AND kind LIKE 'photo-%'").all().map((row:any)=>row.kind).sort()).toEqual(['photo-expired','photo-expiry-requested']);
    const again=await exportBundle(target.env,target.user);expect(again.version).toBe(3);expect(again.evidenceFileExclusions).toEqual(bundle.evidenceFileExclusions);expect(again.evidenceFiles.map(file=>file.id)).not.toContain(f.photo.id);
  });
  it('blocks exports while physical deletion is pending',async()=>{
    const f=await retentionArchive('pending-photo',true);expect(f.retention.errors).toBe(1);
    await expect(exportBundle(f.f.source.env,f.f.source.user)).rejects.toThrow(/pending|retry/i);
  });
  it('rejects missing live bytes and tampered expiry audit before writing restored objects',async()=>{
    const f=await retentionArchive('invalid-photo');
    const missing=structuredClone(await exportBundle(f.f.source.env,f.f.source.user));missing.evidenceFiles=missing.evidenceFiles.filter(file=>file.id!=='original-evidence');await resign(missing);
    const missingTarget=await fixture('retention-missing-live-target');await expect(restoreBundle(missingTarget.env,missingTarget.user,missing)).rejects.toThrow(/missing evidence files/i);expect(missingTarget.r2.putCalls).toBe(0);
    const corrupt=structuredClone(await exportBundle(f.f.source.env,f.f.source.user)),request=corrupt.audit.find(row=>row.kind==='photo-expiry-requested');expect(request).toBeDefined();request!.after_json=JSON.stringify({deletion:{id:'forged-expiry'}});await resign(corrupt);
    const badTarget=await fixture('retention-forged-audit-target');await expect(restoreBundle(badTarget.env,badTarget.user,corrupt)).rejects.toThrow(/expiry request|retention audit/i);expect(badTarget.r2.putCalls).toBe(0);
    const reviewed=structuredClone(await exportBundle(f.f.source.env,f.f.source.user)),scoreRow=[...reviewed.journal].reverse().find(row=>row.collection==='scores')!;
    const conflicted=JSON.parse(scoreRow.body);conflicted.conflict=true;const conflictRow={...scoreRow,seq:0,mutation_id:'synthetic-unresolved-review',version:scoreRow.version+1,body:JSON.stringify(conflicted)},claimIndex=reviewed.journal.findIndex(row=>row.collection==='evidence'&&JSON.parse(row.body).id===f.photo.id&&JSON.parse(row.body).deletion&&!JSON.parse(row.body).deletion.deletedAt);
    reviewed.journal.splice(claimIndex,0,conflictRow);reviewed.journal.forEach((row,index)=>row.seq=index+1);reviewed.revision=reviewed.journal.length;reviewed.collections.scores=reviewed.collections.scores.map(item=>item.id===conflicted.id?conflicted:item);await resign(reviewed);
    const reviewTarget=await fixture('retention-unresolved-review-target');await expect(restoreBundle(reviewTarget.env,reviewTarget.user,reviewed)).rejects.toThrow(/review was required|expiry/i);expect(reviewTarget.r2.putCalls).toBe(0);
    const changed=structuredClone(await exportBundle(f.f.source.env,f.f.source.user)),confirmed=changed.journal.find(row=>row.collection==='evidence'&&JSON.parse(row.body).id===f.photo.id&&JSON.parse(row.body).deletion?.deletedAt)!;
    const altered=JSON.parse(confirmed.body);altered.keep=true;confirmed.body=JSON.stringify(altered);changed.collections.evidence=changed.collections.evidence.map(item=>item.id===altered.id?altered:item);const expiredAudit=changed.audit.find(row=>row.kind==='photo-expired'&&row.after_json);expiredAudit!.after_json=confirmed.body;await resign(changed);
    const changedTarget=await fixture('retention-changed-tombstone-target');await expect(restoreBundle(changedTarget.env,changedTarget.user,changed)).rejects.toThrow(/retained metadata|deletion confirmation/i);expect(changedTarget.r2.putCalls).toBe(0);
    const backdated=structuredClone(await exportBundle(f.f.source.env,f.f.source.user)),closed=backdated.journal.find(row=>row.collection==='rounds'&&JSON.parse(row.body).status==='closed')!;
    const alteredRound=JSON.parse(closed.body);alteredRound.closedAt='2026-01-01T00:00:00.000Z';closed.body=JSON.stringify(alteredRound);backdated.collections.rounds=backdated.collections.rounds.map(item=>item.id===alteredRound.id?alteredRound:item);await resign(backdated);
    const closeTarget=await fixture('retention-backdated-close-target');await expect(restoreBundle(closeTarget.env,closeTarget.user,backdated)).rejects.toThrow(/close timestamp|anchor/i);expect(closeTarget.r2.putCalls).toBe(0);
  });
});

it('never exports private practices with site records or restores over a private account',async()=>{
 const {bundle}=await sourceArchive();
 const f=await fixture('private-target');
 const key=crypto.randomUUID(),expiry=Date.now()+60000;
 f.sql.prepare('INSERT INTO quick_practices VALUES(1,?,?,?,?,1,1,?)').run(f.user.id,key,expiry,Date.now(),JSON.stringify({name:'Private archer'}));
 expect(JSON.stringify(await exportBundle(f.env,f.user))).not.toContain('Private archer');
 await expect(restoreBundle(f.env,f.user,bundle)).rejects.toMatchObject({status:409});
 f.sql.prepare('DELETE FROM quick_practices WHERE id=?').run(key);
 f.sql.prepare('INSERT INTO personal_practice_cards VALUES(1,?,?,?,?,NULL,?,?,?)').run(f.user.id,key,'A4C7',f.user.id,Date.now(),crypto.randomUUID(),JSON.stringify({name:'Private archer'}));
 expect(JSON.stringify(await exportBundle(f.env,f.user))).not.toContain('Private archer');
 await expect(restoreBundle(f.env,f.user,bundle)).rejects.toMatchObject({status:409});
 expect(f.sql.prepare('SELECT * FROM personal_practice_cards').all()).toHaveLength(1);
});

async function linkedArchive(){
  const {source,evidence,entry}=await sourceArchive(true);
  const grant=(await get<Grant>(source.db,1,'grants','source-grant'))!;
  await commit(source.db,await site(source.db),source.user,[{collection:'grants',id:grant.id,before:grant,body:{...grant.body,revoked:true}}]);
  const {scan}=await replacementScan(source,evidence.id);
  const before=(await get<Evidence>(source.db,1,'evidence',scan.id))!;
  const page={page:1,status:'replaced' as const,entryId:entry.id,linkedPage:{evidenceId:evidence.id,page:1,version:1}};
  const after={...before.body,pages:[page]};
  expect(await commit(source.db,await site(source.db),source.user,[{collection:'evidence',id:scan.id,before,body:after}],
    {kind:'evidence-reviewed',entryId:entry.id,before:before.body,after})).toBe(true);
  return {page,id:scan.id,archive:await exportBundle(source.env,source.user)};
}

describe('original page decisions survive backup and restore',()=>{
  it('keeps linked pages, original files and prior scores across fresh sites',async()=>{
    const {page,id,archive}=await linkedArchive();
    let bundle=archive;
    for(const label of ['first','second']){
      const target=await fixture('links-'+label);
      expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
      const next=await exportBundle(target.env,target.user);
      expect(next.collections.evidence.find(file=>file.id===id)?.pages).toEqual([page]);
      for(const file of archive.evidenceFiles)expect(next.evidenceFiles.find(other=>other.id===file.id)).toEqual(file);
      expect(next.collections.scores).toEqual(archive.collections.scores);
      bundle=next;
    }
  });
  it('rejects invalid references or missing review history before copying any bytes',async()=>{
    const {id,archive}=await linkedArchive();
    for(const change of ['version','page','cycle','no audit','different audit']){
      const bundle=structuredClone(archive);
      const row=bundle.journal.find(r=>r.collection==='evidence'&&r.entity_id===id&&r.version===2)!;
      const item=JSON.parse(row.body);
      if(change==='version')item.pages[0].linkedPage.version=2;
      if(change==='page')item.pages[0].linkedPage.page=2;
      if(change==='cycle')item.pages[0].linkedPage={evidenceId:id,page:1,version:2};
      if(change==='different audit')item.pages[0].status='duplicate';
      if(change==='no audit')bundle.audit=bundle.audit.filter(a=>a.mutation_id!==row.mutation_id);
      else if(change!=='different audit')bundle.audit.find(a=>a.mutation_id===row.mutation_id)!.after_json=JSON.stringify(item);
      row.body=JSON.stringify(item);
      bundle.collections.evidence.find(file=>file.id===id)!.pages=item.pages;
      await resign(bundle);
      const target=await fixture('bad-linked-page');
      await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/page to keep|linked page|evidence history/i);
      expect(target.r2.putCalls).toBe(0);
    }
  });
});

async function issuedPartsArchive(){
 const {source,evidence,entry}=await sourceArchive();
 source.sql.exec(readFileSync(new URL('../migrations/0014_evidence_uploads.sql',import.meta.url),'utf8'));
 const grant=(await get<Grant>(source.db,1,'grants','source-grant'))!;
 await commit(source.db,await site(source.db),source.user,[{collection:'grants',id:grant.id,before:grant,body:{...grant.body,revoked:true}}]);
 const {scan}=await replacementScan(source,evidence.id);
 const state=await site(source.db),eventId=entry.eventId;
 const parts=[scan,evidence].map(original=>({originalId:original.id,originalHash:original.hash,originalVersion:1,page:1,
    rotation:0,sourceWidth:1,sourceHeight:1,x:0,y:0,width:1,height:1}));
 const ref={cardId:'assembled-card',captureId:'two-scans',total:2,revision:1};
 await savePaperCard(source.env,source.user,{siteId:state.site_id,generation:1,kind:'create',eventId,roundId:eventId,
   entryId:entry.id,slot:'A',keeperId:null,commandId:crypto.randomUUID(),expectedRevision:0,cardId:ref.cardId,
   captureId:ref.captureId,parts,status:'readable'});
 const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',source.user);await next();});evidenceRoutes(app);
 const ids:string[]=[];
 for(const n of [2,1]){
   const bytes=encodeCardRaster(new Uint8ClampedArray([91,47,n,255]),1,1);
   const cmd={id:crypto.randomUUID(),siteId:state.site_id,generation:1,actorId:source.user.id,eventId,roundId:eventId,entryId:entry.id,
     slot:'A',kind:'scorecard',name:'part.png',bytes:bytes.length,hash:await hash(bytes.buffer),extract:parts[n-1],cardPart:{...ref,number:n}};
   const body=new FormData();body.set('command',JSON.stringify(cmd));body.set('file',new File([bytes],cmd.name,{type:'image/png'}));
   const response=await app.request('/api/evidence',{method:'POST',body},source.env);
   expect(response.status).toBe(200);
   ids[n-1]=(await response.json() as {evidence:Evidence}).evidence.id;
 }
 return {bundle:await exportBundle(source.env,source.user),ids,source,parts,ref,app};
}

function scanAccess(source:Awaited<ReturnType<typeof fixture>>,user=source.user){
 const app=new Hono<AppEnv>();
 app.use('*',async(c,next)=>{c.set('user',user);await next();});evidenceRoutes(app);
 const post=(path:string,body:unknown)=>app.request('/api/evidence/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)},source.env);
 return {
  pause:(fileId:string,version:number)=>post(fileId+'/pause-sharing',{_version:version,reason:'wrong-archer'}),
  file:(id:string)=>app.request('/api/evidence/'+id+'/file',{},source.env),
  view:async()=>filterBootstrap(await rawBootstrap(source.db,await site(source.db),user),user),
  post,
 };
}

describe('pausing a misfiled original scan',()=>{
 it('keeps received scores and blocks edits, new transcriptions and same-byte aliases including after a lost response',async()=>{
  const f=await sourceArchive(true),{source,evidence,first,second}=f;
  const {db,user,sql,env,r2}=source,api=scanAccess(source),alias={...evidence,id:'other-scan',name:'copy.png',objectKey:'source/other-scan'};
  await r2.put(alias.objectKey,f.bytes);
  await commit(db,await site(db),user,[{collection:'evidence',id:alias.id,before:null,body:alias}]);
  const grant=(await get<Grant>(db,1,'grants','source-grant'))!;
  expect((await api.pause(evidence.id,1)).status).toBe(404); // Admin is also the assigned keeper.
  await commit(db,await site(db),user,[{collection:'grants',id:grant.id,before:grant,body:{...grant.body,revoked:true}}]);
  expect((await scanAccess(source,{...user,roles:['scorer']}).pause(evidence.id,1)).status).toBe(403);
  expect((await api.pause(evidence.id,2)).status).toBe(409);
  expect((await api.post(evidence.id+'/pause-sharing',{_version:1,reason:'wrong-archer',entryId:'somebody-else'})).status).toBe(400);
  expect((await api.post(evidence.id,{_version:1,pauseSharing:{reason:'wrong-archer'}})).status).toBe(400);
  const before=await site(db);
  sql.exec('UPDATE "session" SET expiresAt=0');
  expect((await api.pause(evidence.id,1)).ok).toBe(false);
  expect((await site(db)).revision).toBe(before.revision);
  sql.prepare('UPDATE "session" SET expiresAt=?').run(Date.now()+3600000);
  const result=await api.pause(evidence.id,1);
  expect(result.status,await result.clone().text()).toBe(200);
  const value=await result.json() as {evidence:Evidence&{_version:number}};
  expect(value.evidence).toMatchObject({id:evidence.id,sharingPaused:true,_version:2,hold:false,keep:false,
   pauseSharing:{reason:'wrong-archer',originalVersion:1,actorId:user.id}});
  expect(value.evidence).not.toHaveProperty('objectKey');
  const revision=(await site(db)).revision;
  expect(await (await api.pause(evidence.id,1)).json()).toEqual(value);
  expect((await api.pause(alias.id,1)).status).toBe(409);
  expect((await api.file(evidence.id)).status).toBe(200);
  expect((await api.post(alias.id,{_version:1,keep:true})).status).toBe(403);
  expect((await api.post(evidence.id,{_version:2,keep:true})).status).toBe(403);
  const adminView=await api.view();
  expect(adminView.evidence.map(file=>[file.id,file.sharingPaused]).sort()).toEqual([[evidence.id,true],[alias.id,true]].sort());
  expect((await site(db)).revision).toBe(revision);
  const replacement={...grant.body,id:'paper-again'};
  await commit(db,await site(db),user,[{collection:'grants',id:replacement.id,before:null,body:replacement}]);
  expect((await api.view()).evidence).toEqual([]);
  for(const id of [alias.id,evidence.id]){
   expect((await api.file(id)).status).toBe(404);
   const op={...second,id:'blocked-'+id,grantId:replacement.id,baseRevision:2,predecessorId:second.id,evidenceId:id};
   expect(await receive(env,user,op)).toMatchObject({status:'rejected',reason:expect.stringContaining('scan is unavailable')});
   expect(await receive(env,user,{...first,id:'blocked-new-'+id,grantId:replacement.id,evidenceId:id,end:2})).toMatchObject({status:'rejected'});
  }
  expect(await receive(env,user,second)).toMatchObject({status:'duplicate'});
  const bundle=await exportBundle(env,user);
  expect(bundle.collections.scores).toEqual(f.bundle.collections.scores);
  expect(bundle.audit.filter(a=>a.kind==='paper-sharing-paused')).toHaveLength(1);
  const target=await fixture('retained-scores');
  expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
  expect((await exportBundle(target.env,target.user)).collections.scores).toEqual(f.bundle.collections.scores);
 });

 it('protects every separated copy through two restores and rejects rewritten decisions and later release',async()=>{
  const {source,originalId,evidence}=await separatedArchive(),api=scanAccess(source);
  expect((await api.pause(evidence.id,1)).status).toBe(404);
  expect((await api.view()).cardCopies).toHaveLength(3);
  expect((await readCardCopy(source.env,source.user,evidence.id)).status).toBe(200);
  expect((await api.pause(originalId,4)).status).toBe(200);
  const initial=await exportBundle(source.env,source.user);
  let bundle=initial;
  for(const name of ['pause-one','pause-two']){
   const target=await fixture(name);
   expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
   bundle=await exportBundle(target.env,target.user);
   expect(bundle.evidenceFiles).toEqual(initial.evidenceFiles);
   expect(bundle.audit.filter(a=>a.kind==='paper-sharing-paused')).toHaveLength(1);
   const view=await scanAccess(target).view();
   expect(view.evidence).toHaveLength(4);
   expect(view.evidence.every(file=>file.sharingPaused)).toBe(true);
   expect(view.cardCopies).toEqual([]);
   await expect(readCardCopy(target.env,target.user,evidence.id)).rejects.toMatchObject({status:404});
  }
  for(const change of ['actor','marker','audit','version','time','metadata','release']){
   const bad=structuredClone(initial),note=bad.audit.find(a=>a.kind==='paper-sharing-paused')!;
   const row=bad.journal.find(r=>r.entity_id===originalId&&r.mutation_id===note.mutation_id)!;
   if(change==='actor')note.actor_id='other';
   if(change==='marker')bad.journal.find(r=>r.collection==='_commits'&&r.mutation_id===row.mutation_id)!.body=JSON.stringify({kind:'evidence-reviewed',actorId:source.user.id});
   if(change==='audit')bad.audit.splice(bad.audit.indexOf(note),1);
   if(change==='release'){
    const item=JSON.parse(row.body);delete item.pauseSharing;
    delete bad.collections.evidence.find(file=>file.id===originalId).pauseSharing;
    bad.journal.push({...row,version:row.version+1,seq:++bad.revision,mutation_id:'release',body:JSON.stringify(item)});
   }
   if(['metadata','time','version'].includes(change)){
    rewriteJournalRow(bad,row,item=>{
     if(change==='metadata')item.hold=true;
     if(change==='time')item.pauseSharing.at='2020-01-01T00:00:00.000Z';
     if(change==='version')item.pauseSharing.originalVersion=1;
    });
    note.after_json=row.body;
   }
   const target=await fixture('altered-'+change);
   await resign(bad);
   await expect(restoreBundle(target.env,target.user,bad)).rejects.toThrow(/scan pause/i);
   expect(target.r2.putCalls).toBe(0);
  }
 });

 it('stops all private parts of a combined logical card but keeps unrelated originals intact',async()=>{
  const {source,parts,ids,ref,app}=await issuedPartsArchive(),{user,db,env}=source,api=scanAccess(source);
  const card=(await readPaperCard(env,user,ref.cardId)).card;
  for(const id of ids)expect((await readCardCopy(env,user,id)).status).toBe(200);
  expect((await api.pause(parts[0].originalId,1)).status).toBe(200);
  const view=await api.view();
  expect(view.evidence.filter(f=>f.sharingPaused).map(f=>f.id).sort()).toEqual([parts[0].originalId,...ids].sort());
  expect((await readPaperCard(env,user,ref.cardId)).card).toEqual(card);
  for(const id of ids)await expect(readCardCopy(env,user,id)).rejects.toMatchObject({status:404});
  const puts=source.r2.putCalls;
  const upload=async(bytes:Uint8Array<ArrayBuffer>,fields:Record<string,unknown>={})=>{
   const form=new FormData();
   const command={id:crypto.randomUUID(),siteId:(await site(db)).site_id,generation:1,actorId:user.id,eventId:card.eventId,
    roundId:card.roundId,entryId:card.entryId,slot:'A',kind:'scorecard',name:'renamed.png',bytes:bytes.length,hash:await hash(bytes.buffer),...fields};
   form.set('command',JSON.stringify(command));form.set('file',new File([bytes],command.name,{type:'image/png'}));
   return app.request('/api/evidence',{method:'POST',body:form},env);
  };
  for(const id of ids){
   const stored=(await get<Evidence&{objectKey:string}>(db,1,'evidence',id))!;
   expect((await upload(source.r2.objects.get(stored.body.objectKey)!.slice())).status).toBe(404);
  }
  const newBytes=encodeCardRaster(new Uint8ClampedArray([91,47,44,255]),1,1);
  expect((await upload(newBytes,{extract:{...parts[0],originalVersion:2}})).status).toBe(403);
  expect((await upload(newBytes,{extract:parts[1],cardPart:{...ref,number:2}})).status).toBe(404);
  expect(source.r2.putCalls).toBe(puts);
  await expect(savePaperCard(env,user,{siteId:(await site(db)).site_id,generation:1,kind:'review',commandId:crypto.randomUUID(),
   cardId:card.id,expectedRevision:card.revision,status:'excluded'})).rejects.toMatchObject({status:403});
  const bundle=await exportBundle(env,user),target=await fixture('paused-parts');
  expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
  expect((await scanAccess(target).view()).evidence.filter(f=>f.sharingPaused).map(f=>f.id).sort()).toEqual([parts[0].originalId,...ids].sort());
 });
});

describe('private copies from several original areas',()=>{
 it('preserves the exact captures and issued areas through successive restores',async()=>{
   const {bundle,ids}=await issuedPartsArchive();
   let current=bundle;
   for(const name of ['first-parts','second-parts']){
     const target=await fixture(name);
     expect((await restoreBundle(target.env,target.user,current)).ok).toBe(true);
     current=await exportBundle(target.env,target.user);
     for(const id of ids){
       const item=bundle.collections.evidence.find(file=>file.id===id)!;
       expect(current.collections.evidence.find(file=>file.id===id)).toMatchObject({cardPart:item.cardPart,extract:item.extract});
       expect(current.evidenceFiles.find(file=>file.id===id)).toEqual(bundle.evidenceFiles.find(file=>file.id===id));
     }
     expect(current.collections.scores).toEqual(bundle.collections.scores);
   }
 });
 it('checks the subject, position, capture and approval at the time of issue even if a backup is recomputed',async()=>{
   const {bundle,ids}=await issuedPartsArchive();
   for(const attack of ['position','total','card','version','source','audit','stripped','archer']){
     const changed=structuredClone(bundle);
     const row=changed.journal.find(r=>r.collection==='evidence'&&r.entity_id===ids[0])!;
     const item=JSON.parse(row.body);
     const audit=changed.audit.find(a=>a.mutation_id===row.mutation_id)!;
     const detail=JSON.parse(audit.after_json!);
     if(attack==='position')item.cardPart.number=2;
     if(attack==='total')item.cardPart.total=3;
     if(attack==='card')item.cardPart.cardId='different-card';
     if(attack==='version')item.cardPart.revision=2;
     if(attack==='source')item.cardPart.captureId='different-capture';
     if(attack==='archer')item.entryId=changed.collections.entries.find(e=>e.id!==item.entryId)!.id;
     if(attack==='audit')delete detail.cardPart;
     else if(attack==='stripped')delete item.cardPart;
     else detail.cardPart=item.cardPart;
     audit.after_json=JSON.stringify(detail);row.body=JSON.stringify(item);
     const head=changed.collections.evidence.find(file=>file.id===item.id)!;
     if(attack==='stripped')delete head.cardPart;else Object.assign(head,item);
     await resign(changed);
     const target=await fixture('altered-parts');
     await expect(restoreBundle(target.env,target.user,changed)).rejects.toThrow(/card part|extract|evidence history/i);
     expect(target.r2.putCalls).toBe(0);
   }
 });
});

async function misfiledOriginal(){
 const f=await sourceArchive(true),{source,first,entry,evidence}=f,{db,env,user}=source;
 const next={...first,id:'second-end',end:2,marks:first.marks.map(m=>({...m,id:'end2-'+m.id}))};
 expect((await receive(env,user,next)).status).toBe('received');
 const grant=(await get<Grant>(db,1,'grants',first.grantId))!;
 const data=await rawBootstrap(db,await site(db),user);
 const to=data.entries.find(row=>row.eventId===entry.eventId&&row.archerId!==entry.archerId)!;
 const heads=data.scores.filter(s=>s.evidenceId===evidence.id).sort((a,b)=>a.end-b.end);
 const request:PaperReassignment={siteId:data.siteId,generation:data.generation,actorId:user.id,id:crypto.randomUUID(),
  evidenceId:evidence.id,evidenceVersion:1,fromEntryId:entry.id,toEntryId:to.id,reason:'The number on the card identifies the other archer.',
  scores:heads.map(s=>({id:s.id,revision:s.revision,laneVisitId:targetVisitId(data.laneVisits,s,to.id)??null}))};
 const submit=(change:Partial<PaperReassignment>={})=>savePaperReassignment(env,user,{...request,...change});
 await expect(submit()).rejects.toMatchObject({status:403});
 await commit(db,await site(db),user,[{collection:'grants',id:grant.id,before:grant,body:{...grant.body,revoked:true}}]);
 return {...f,request,recorded:heads,to,submit,grant};
}

describe('correcting the archer on a scored paper card',()=>{
 it('moves the whole original once, preserves both receipts and survives two restores',async()=>{
  const f=await misfiledOriginal(),{source,request,submit,to,evidence,recorded}=f;
  const {db,user,env,sql}=source;
  const response={id:request.id,evidenceId:evidence.id,fromEntryId:f.entry.id,toEntryId:to.id,ends:[1,2]};
  const post=async()=>{
   const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',user);await next();});workflowRoutes(app);
   const result=await app.request('/api/paper-reassignments',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(request)},env);
   expect(result.headers.get('cache-control')).toContain('no-store');
   expect(result.status).toBe(200);return result.json();
  };
  expect(await post()).toEqual(response);
  expect((await scanAccess(source).view()).evidence.find(item=>item.id===evidence.id)).toMatchObject({reassigned:true});
  const revision=(await site(db)).revision;
  expect(await post()).toEqual(response);
  await expect(submit({reason:'Another reason'})).rejects.toMatchObject({status:409});
  await expect(submit({id:crypto.randomUUID()})).rejects.toMatchObject({status:409});
  expect((await site(db)).revision).toBe(revision);
  expect(sql.prepare("SELECT count(*) n FROM audit WHERE kind='paper-reassignment'").get()!.n).toBe(1);
  for(const old of recorded){
   expect(await get(db,1,'scores',old.id)).toBeNull();
   const id=scoreRecordKey({...old,entryId:to.id});
   const current=(await get<ScoreEnd>(db,1,'scores',id))!;
   expect(current.body).toMatchObject({entryId:to.id,marks:old.marks,receivedAt:old.receivedAt,clientAt:old.clientAt,
    actorId:old.actorId,keeperId:old.keeperId,slot:old.slot,orderKnown:old.orderKnown,end:old.end,revision:1,
    writtenTotal:old.writtenTotal,evidenceId:evidence.id,evidencePage:1,lastOperationId:request.id});
   expect(current.body).not.toHaveProperty('laneVisitId');
   const limited=(await readScoreHistory(db,1,current.body,undefined,true)).rows;
   expect(limited[0]).not.toHaveProperty('reassignment');
   expect(JSON.stringify(limited)).not.toContain(request.reason);
   const full=(await readScoreHistory(db,1,current.body,undefined,true,undefined,true)).rows;
   expect(full[0]).toMatchObject({actor:user.name,reassignment:{actor:user.name,reason:request.reason}});
  }
  let archive=await exportBundle(env,user);
  const scores=archive.collections.scores;
  for(const name of ['right-entry','right-entry-again']){
   expect(archive.collections.evidence[0]).not.toHaveProperty('reassigned');
   const target=await fixture(name);
   expect((await restoreBundle(target.env,target.user,archive)).ok).toBe(true);
   archive=await exportBundle(target.env,target.user);
   expect(archive.collections.scores).toEqual(scores);
   expect(archive.collections.evidence[0]).toMatchObject({entryId:to.id,hash:evidence.hash,pages:[{entryId:to.id}]});
   expect(archive.audit.filter(a=>a.kind==='paper-reassignment')).toHaveLength(1);
   expect(archive.journal.filter(j=>j.collection==='scores'&&j.deleted)).toHaveLength(2);
  }
 });
 it('rejects a different person claiming the same slot or the same keeper claiming the opposite one, before or after transfer',async()=>{
  const {source,submit,to,grant}=await misfiledOriginal(),{db,user}=source;
  const candidate={...grant.body,id:'other-slot',slot:'B' as const,entryIds:[to.id]};
  const other={...candidate,id:'different-keeper',slot:'A' as const,keeperId:'another-keeper',userId:'other-scribe'};
  await commit(db,await site(db),user,[{collection:'grants',id:other.id,before:null,body:other}]);
  await expect(submit()).rejects.toMatchObject({status:409});
  await commit(db,await site(db),user,[{collection:'grants',id:other.id,before:await get(db,1,'grants',other.id),body:{...other,revoked:true}}]);
  await submit();
  const review=async(item:Grant)=>checkIndependentKeepers(db,await site(db),item,[]);
  await expect(review(candidate)).rejects.toMatchObject({status:400});
  await expect(review(other)).rejects.toMatchObject({status:400});
  await expect(review({...candidate,keeperId:'independent-keeper',userId:'independent-keeper',mode:'digital'})).resolves.toBeDefined();
 });
 it('rejects a revoked opposing assignment and accounts linked to the archer or original keeper',async()=>{
  const {source,submit,to,grant}=await misfiledOriginal(),{db,user,sql}=source;
  sql.prepare('INSERT INTO archer_profiles(generation,user_id,code,person_id) VALUES(1,?,?,?)').run(grant.body.userId,'A3C5',to.archerId);
  await expect(submit()).rejects.toMatchObject({status:409});
  sql.prepare('UPDATE archer_profiles SET person_id=? WHERE generation=1').run('keeper-profile');
  const other={...grant.body,id:'other-keeper',keeperId:'keeper-profile',userId:'different-scribe',slot:'B',entryIds:[to.id],revoked:true};
  await commit(db,await site(db),user,[{collection:'grants',id:other.id,before:null,body:other}]);
  await expect(submit()).rejects.toMatchObject({status:409});
 });
 it('rolls back a concurrent change, a lost session or a linked copy without retiring a single end',async()=>{
  const {source,request,submit,evidence,recorded}=await misfiledOriginal(),{db,sql,user,r2}=source;
  const read=r2.get.bind(r2);
  vi.spyOn(r2,'get').mockImplementationOnce(async key=>{
   await commit(db,await site(db),user,[],{kind:'concurrent-refresh'});
   return read(key);
  }).mockImplementationOnce(async key=>{
   sql.prepare('UPDATE "session" SET expiresAt=0 WHERE userId=?').run(user.id);
   return read(key);
  });
  await expect(submit()).rejects.toMatchObject({status:409});
  await expect(submit()).rejects.toMatchObject({status:409});
  sql.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').run(Date.now()+60000,user.id);
  const copy={...evidence,id:'identical-scan'};
  await commit(db,await site(db),user,[{collection:'evidence',id:copy.id,before:null,body:copy}]);
  await expect(submit()).rejects.toMatchObject({status:409});
  expect(sql.prepare('SELECT id FROM operations WHERE id=?').get(request.id)).toBeUndefined();
  expect((await get<Evidence>(db,1,'evidence',evidence.id))!.version).toBe(1);
  for(const score of recorded)expect((await get<ScoreEnd>(db,1,'scores',score.id))!.body.revision).toBe(score.revision);
 });
 it('keeps an explicitly hidden scan private and reopens only the closed round the organizer saw',async()=>{
  const {source,evidence,to,submit,request}=await misfiledOriginal(),{env,user,db}=source;
  expect((await scanAccess(source).pause(evidence.id,1)).status).toBe(200);
  const round=(await get<Round>(db,1,'rounds',evidence.eventId))!;
  await changeRound(env,user,round.id,'close',{expectedVersion:round.version});
  const data=await rawBootstrap(db,await site(db),user),closed=data.rounds!.find(r=>r.id===round.id)!;
  const reopen=paperReopening(data.events.find(e=>e.id===round.id)!,closed);
  expect(reopen).toBeTruthy();
  await expect(submit({evidenceVersion:2})).rejects.toMatchObject({status:409});
  await expect(submit({reopen})).rejects.toMatchObject({status:409});
  expect((await submit({evidenceVersion:2,reopen})).id).toBe(request.id);
  expect((await get<Round>(db,1,'rounds',round.id))!.body.status).toBe('open');
  const file=(await get<Evidence>(db,1,'evidence',evidence.id))!.body;
  expect(file).toMatchObject({entryId:to.id,pauseSharing:{actorId:user.id,originalVersion:1}});
  const archive=await exportBundle(env,user),target=await fixture('paused-move');
  expect((await restoreBundle(target.env,target.user,archive)).ok).toBe(true);
  expect((await exportBundle(target.env,target.user)).collections.evidence[0]).toMatchObject({entryId:to.id,pauseSharing:file.pauseSharing});
 });
 it('rejects stale, partial, reordered or fabricated requests and missing originals before writing',async()=>{
  const {source,submit,request,entry,evidence}=await misfiledOriginal(),{db,user,r2,env}=source;
  const version=(await site(db)).revision;
  await expect(savePaperReassignment(env,{...user,roles:['coach']},request)).rejects.toMatchObject({status:403});
  await expect(submit({actorId:'another-account'})).rejects.toMatchObject({status:403});
  await expect(submit({reason:'  '})).rejects.toMatchObject({status:400});
  await expect(submit({toEntryId:entry.id})).rejects.toMatchObject({status:400});
  for(const change of [{siteId:'another-site'},{generation:9},{evidenceVersion:9},{toEntryId:'other-entry'},
   {scores:request.scores.slice(0,1)},{scores:[...request.scores].reverse()},
   {scores:request.scores.map(s=>({...s,laneVisitId:'other-lane'}))},{scores:request.scores.map(s=>({...s,revision:1}))}]){
   await expect(submit(change)).rejects.toMatchObject({status:409});
  }
  await r2.put(evidence.objectKey,new Uint8Array(evidence.bytes));
  await expect(submit()).rejects.toMatchObject({status:503});
  await r2.delete(evidence.objectKey);
  await expect(submit()).rejects.toMatchObject({status:503});
  expect((await site(db)).revision).toBe(version);
 });
});
