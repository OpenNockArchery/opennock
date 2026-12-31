import {afterEach,describe,expect,it} from 'vitest';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {commit,get,hash,site,type Env} from '../src/server/db';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';
import {aggregateKey} from '../src/server/validation';
import {standings} from '../src/domain/scoring';
import {publicationPartDigest,rankPublicationSummaries,summarizePublicationStanding,type PublicationPart,type PublicationV2} from '../src/domain/publications';
import {scoreRecordKey,type Event,type Grant,type Round,type ScoreOperation,type User} from '../src/domain/types';
import {receive} from '../src/server/operations';
import {startPublicationReview,advancePublicationReview,publishReviewedRound} from '../src/server/publication-reviews';
import {evaluateClassification,type ClassificationAssignment,type ClassificationScheme} from '../src/domain/classification';
import {publicationInputs} from './publications-fixture';
import {audienceSettings,type AudienceSettings} from '../src/domain/audiences';
import {readAudienceResults,updateAudienceSettings} from '../src/server/audiences';

const databases:DatabaseSync[]=[];
async function fixture(name:string){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const migration of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
 class Statement {
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit exceeded');return new Statement(this.query,values);}
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
  execute(){const results=sql.prepare(this.query).all(...this.values),changes=Number(sql.prepare('SELECT changes() n').get()!.n);return {success:true,results,meta:{changes}};}
  async all(){return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),batch:async(statements:Statement[])=>{sql.exec('BEGIN');try{const results=statements.map(statement=>statement.execute());sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 const user:User={id:name+'-owner',name:'Synthetic '+name,email:name+'@example.test',roles:['admin']};
 sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(user.id,user.name,user.email,0,0);
 sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 sql.exec('UPDATE site SET initialized=1 WHERE id=1');
 const env:Env={DB:db,EVIDENCE:{get:async()=>null,put:async()=>{},delete:async()=>{}} as unknown as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
 await commit(db,await site(db),user,[{collection:'identities',id:user.id,before:null,body:user}],{kind:'owner-initialized'});
 return {sql,db,env,user};
}
async function archive(classified=false,{withdrawnConflict=false}={}){
 const source=await fixture('source'),f=publicationInputs(),state=await site(source.db);
 if(withdrawnConflict){
  f.entries[0].status='withdrawn';
  f.scores.find(score=>score.entryId===f.entries[0].id&&score.end===1&&score.slot==='B')!.conflict=true;
 }
 const scheme:ClassificationScheme={id:'pinned-division',version:1,eventId:f.event.id,name:'Frozen division',referenceDate:'2026-11-22',bindings:[],nodes:[{id:'open',parentId:null,label:'Open',order:0,conditions:[]}]};
 if(classified)f.round.classificationPolicy={id:scheme.id,version:1};
 const assignments:ClassificationAssignment[]=classified?f.entries.map(entry=>{const setup={bow:entry.bow,distance:entry.distance,unit:entry.unit??'m',face:entry.face??f.preset.face};return {id:`class-${entry.id}`,eventId:f.event.id,roundId:f.round.id,entryId:entry.id,scheme:{id:scheme.id,version:1},sequence:1,values:[],setup,...evaluateClassification(scheme,[],[],setup),actorId:source.user.id,at:f.at,reason:'Pinned classification',requestHash:'synthetic'};}):[];
 const classification={round:f.round,assignments,schemes:classified?[scheme]:[]};
 const records={classificationSchemes:classification.schemes,classificationAssignments:assignments,presets:[...f.sample.presets,f.preset],events:[f.event],rounds:[f.round],people:f.sample.people,entries:f.entries,laneVisits:f.laneVisits,scores:f.scores};
 expect(await commit(source.db,state,source.user,Object.entries(records).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),body,before:null}))))).toBe(true);
 const legacy={id:'legacy-publication',eventId:f.event.id,roundId:f.round.id,at:f.at,actorId:source.user.id,sourceRevision:(await site(source.db)).revision,round:f.round,preset:f.preset,policyDeclarations:f.round.policyDeclarations,results:standings(f.entries,f.scores,f.preset,'double',f.round.id,f.laneVisits)};
 await commit(source.db,await site(source.db),source.user,[{collection:'publications',id:legacy.id,body:legacy,before:null}]);
 expect((await exportBundle(source.env,source.user)).version).toBe(1);
 const sourceRevision=(await site(source.db)).revision,id='bounded-publication';
 const round:Round={...f.round,status:'closed',publication:{at:f.at,actorId:source.user.id,revision:sourceRevision,snapshotId:id}};
 const parts:PublicationPart[]=f.entries.map(entry=>({schemaVersion:1,id:`part-${entry.id}`,publicationId:id,eventId:f.event.id,roundId:round.id,entryId:entry.id,sourceRevision,entry,scores:f.scores.filter(score=>score.entryId===entry.id),laneVisits:f.laneVisits.filter(visit=>visit.entryId===entry.id),classificationAssignments:assignments.filter(assignment=>assignment.entryId===entry.id),result:{...standings([entry],f.scores,f.preset,'double',round.id,f.laneVisits,classification)[0],rank:null,gap:null,tied:false}}));
 const publication:PublicationV2={schemaVersion:2,evaluatorVersion:1,id,eventId:f.event.id,roundId:round.id,at:f.at,actorId:source.user.id,sourceRevision,round,policyDeclarations:round.policyDeclarations,preset:f.preset,results:rankPublicationSummaries(parts.map(part=>summarizePublicationStanding(part.result,f.preset,round)),classification),parts:await Promise.all(parts.map(async part=>({id:part.id,entryId:part.entryId,hash:await publicationPartDigest(part)})))};
 await commit(source.db,await site(source.db),source.user,[{collection:'rounds',id:round.id,body:round,before:await get(source.db,state.generation,'rounds',round.id)},...parts.map(part=>({collection:'publicationParts',id:part.id,body:part,before:null})),{collection:'publications',id,body:publication,before:null}]);
 return {source,bundle:await exportBundle(source.env,source.user),publication,parts,legacy};
}
async function resign(bundle:Bundle){const {checksum,...body}=bundle;bundle.checksum=await hash(JSON.stringify(body));}
function replace(bundle:Bundle,collection:string,id:string,edit:(value:any)=>void){
 const head=bundle.collections[collection].find(value=>value.id===id);edit(head);
 for(const row of bundle.journal.filter(row=>row.collection===collection&&row.entity_id===id)){const value=JSON.parse(row.body);edit(value);row.body=JSON.stringify(value);}
}
afterEach(()=>{for(const db of databases.splice(0))db.close();});

describe('portable bounded immutable publication evidence',()=>{
 it('keeps the venue arrows choice through a restore, with every audience closed until an official shares again',async()=>{
  const {source}=await archive(),eventId=publicationInputs().event.id,head=async(db:D1Database)=>(await get<Event>(db,(await site(db)).generation,'events',eventId))!;
  const save=async(at:Awaited<ReturnType<typeof fixture>>,patch:Partial<AudienceSettings>)=>{const event=await head(at.db);return (await updateAudienceSettings(at.env,at.user,eventId,{commandId:crypto.randomUUID(),expectedVersion:event.version,reason:'Venue screen',
   participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers',settings:{...audienceSettings(event.body),...patch}})).event;};
  // Without the setting, the archive and the restored event have no such field.
  const plain=await fixture('plain');await restoreBundle(plain.env,plain.user,await exportBundle(source.env,source.user));
  expect((await head(plain.db)).body.audience).not.toHaveProperty('venueArrows');
  await save(source,{venueArrows:true});
  const target=await fixture('arrows');await restoreBundle(target.env,target.user,await exportBundle(source.env,source.user));
  expect((await head(target.db)).body.audience).toMatchObject({venueArrows:true,venueSharing:false,venuePublished:false});
  for(const [at,arrows] of [[plain,undefined],[target,{end:2,symbols:['10']}]] as const){
   const event=await save(at,{venueSharing:true,venuePublished:true}),round=publicationInputs().round.id;
   const view=await readAudienceResults(at.env,{token:event.venueToken!,round});
   expect(view.mode).toBe('published');expect(view.rows.find(row=>row.archerNumber==='1')?.lastArrows).toEqual(arrows);
  }
 });
 it('restores an actual staged engine activation with genuine canonical score receipts',async()=>{
  const source=await fixture('engine-source'),f=publicationInputs(2,2),state=await site(source.db);
  const partner:User={id:'engine-partner',name:'Synthetic independent partner',email:'partner@example.test',roles:['scorer']};
  source.sql.prepare('INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(partner.id,partner.name,partner.email,0,0);
  source.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(partner.id,JSON.stringify(partner.roles));
  const grants:Grant[]=([source.user,partner] as const).map((user,index)=>({id:'engine-grant-'+index,userId:user.id,keeperId:user.id,keeperName:user.name,eventId:f.event.id,roundId:f.round.id,policyDeclarationId:f.round.policyDeclarations[0].id,entryIds:f.entries.map(entry=>entry.id),slot:index?'B':'A',mode:'digital',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}));
  const records={identities:[partner],presets:[...f.sample.presets,f.preset],events:[{...f.event,status:'active'}],rounds:[f.round],people:f.sample.people,entries:f.entries,laneVisits:f.laneVisits,grants};
  expect(await commit(source.db,state,source.user,Object.entries(records).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),body,before:null}))))).toBe(true);
  const operations:ScoreOperation[]=[];
  for(const entry of f.entries)for(let end=1;end<=f.preset.ends;end++)for(const [index,user] of [source.user,partner].entries()){
   const grant=grants[index],operation:ScoreOperation={id:crypto.randomUUID(),siteId:state.site_id,generation:1,deviceId:'engine-device-'+index,grantId:grant.id,eventId:f.event.id,roundId:f.round.id,policyDeclarationId:grant.policyDeclarationId,entryId:entry.id,keeperId:user.id,slot:grant.slot,end,baseRevision:0,predecessorId:null,marks:[{id:crypto.randomUUID(),symbol:'10'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:f.at,laneVisitId:'visit-'+entry.id};
   expect(await receive(source.env,user,operation)).toMatchObject({status:'received',revision:1});operations.push(operation);
   expect((await get(source.db,1,'scores',scoreRecordKey(operation)))?.body).toMatchObject({lastOperationId:operation.id});
  }
  let view=await startPublicationReview(source.env,source.user,f.event.id,{reviewId:crypto.randomUUID(),expectedGeneration:1,roundId:f.round.id,expectedVersion:(await get(source.db,1,'rounds',f.round.id))!.version});
  const reviewedRevision=view.revision;expect(await commit(source.db,await site(source.db),source.user,[{collection:'events',id:'unrelated-event',before:null,body:{...f.event,id:'unrelated-event',name:'Unrelated club event'}}])).toBe(true);while(view.status==='building')view=await advancePublicationReview(source.env,source.user,f.event.id,view.reviewId,{expectedGeneration:1,after:view.after});
  expect(view.preview).toMatchObject({ready:true,accepted:2,unresolved:0});expect(view.revision).toBeGreaterThan(reviewedRevision);
  const command={commandId:crypto.randomUUID(),eventId:f.event.id,expectedGeneration:1,kind:'publish-reviewed',input:{reviewId:view.reviewId,roundId:f.round.id,expectedVersion:view.preview!.roundVersion,sourceRevision:view.preview!.sourceRevision,digest:view.preview!.digest,reason:'Reviewed both independent keeper records.'}};
  const receipt=await publishReviewedRound(source.env,source.user,f.event.id,command),snapshotId=(receipt.result as {snapshotId:string}).snapshotId,bundle=await exportBundle(source.env,source.user);
  expect(bundle.version).toBe(2);expect(bundle.operations).toHaveLength(8);expect(bundle.collections.publications).toHaveLength(1);expect(bundle.collections.publicationParts).toHaveLength(2);
  const manifestRow=bundle.journal.find(row=>row.collection==='publications'&&row.entity_id===snapshotId)!,partRows=bundle.journal.filter(row=>row.collection==='publicationParts');
  expect(new Set(partRows.map(row=>row.mutation_id))).toEqual(new Set([manifestRow.mutation_id]));expect(partRows.every(row=>row.seq>manifestRow.seq)).toBe(true);expect(bundle.collections.publications[0].sourceRevision).toBe(reviewedRevision);
  expect(bundle.journal.some(row=>row.collection.startsWith('publication_review'))).toBe(false);
  const target=await fixture('engine-target');await restoreBundle(target.env,target.user,bundle);
  const restored=await exportBundle(target.env,target.user);expect(restored.collections.publications).toEqual(bundle.collections.publications);expect(restored.collections.publicationParts).toEqual(bundle.collections.publicationParts);
  expect(restored.operations.map(operation=>[operation.id,operation.body,operation.receipt])).toEqual(bundle.operations.map(operation=>[operation.id,operation.body,operation.receipt]));
  expect(target.sql.prepare('SELECT COUNT(*) n FROM publication_reviews').get()).toEqual({n:0});expect(target.sql.prepare('SELECT COUNT(*) n FROM publication_review_parts').get()).toEqual({n:0});
  expect(restored.collections.grants.every(grant=>grant.revoked)).toBe(true);
  const final=await fixture('engine-final');await restoreBundle(final.env,final.user,restored);expect((await exportBundle(final.env,final.user)).collections.publications).toEqual(bundle.collections.publications);
 });

 it('round trips mixed old/new snapshots twice through real SQLite, preserving hashes and results',async()=>{
  const f=await archive();expect(f.bundle.version).toBe(2);
  const target=await fixture('target');await restoreBundle(target.env,target.user,f.bundle);
  const second=await exportBundle(target.env,target.user);expect(second.version).toBe(2);
  expect(second.collections.publications).toEqual(f.bundle.collections.publications);expect(second.collections.publicationParts).toEqual(f.bundle.collections.publicationParts);
  const final=await fixture('final');await restoreBundle(final.env,final.user,second);
  const last=await exportBundle(final.env,final.user);expect(last.collections.publications).toEqual(f.bundle.collections.publications);expect(last.collections.publicationParts).toEqual(f.bundle.collections.publicationParts);
 });
 it('preserves evaluator 1 visibility for an older withdrawn conflict and rejects a rewritten flag',async()=>{
  const f=await archive(false,{withdrawnConflict:true}),target=await fixture('target');
  const original=f.publication.results.find(row=>row.entry.status==='withdrawn')!;
  expect(original).toMatchObject({status:'invalid',visibility:{withheld:false,knownMarks:true,lastRecordedEnd:2,lastEndStatus:'valid'}});
  await restoreBundle(target.env,target.user,f.bundle);
  const restored=await exportBundle(target.env,target.user);
  expect(restored.collections.publications).toEqual(f.bundle.collections.publications);
  replace(f.bundle,'publications',f.publication.id,value=>{
   value.results.find((row:{entryId:string})=>row.entryId===original.entryId).visibility.withheld=true;
  });
  await resign(f.bundle);
  const fresh=await fixture('fresh');
  await expect(restoreBundle(fresh.env,fresh.user,f.bundle)).rejects.toThrow(/visibility/);
 });
 it('recomputes pinned classification after restoring the compact snapshot',async()=>{
  const f=await archive(true),target=await fixture('target');await restoreBundle(target.env,target.user,f.bundle);
  const exported=await exportBundle(target.env,target.user);expect(exported.collections.publications.find(value=>value.id===f.publication.id).results).toEqual(f.publication.results);
  expect(f.publication.results.every(row=>row.classificationStatus==='eligible'&&row.entry.division==='Open')).toBe(true);
 });
 it('rejects v1 archives carrying a v2 manifest or parts even with a recalculated archive checksum',async()=>{
  const f=await archive();f.bundle.version=1;await resign(f.bundle);const target=await fixture('target');await expect(restoreBundle(target.env,target.user,f.bundle)).rejects.toThrow(/Version 1/);
 });
 it.each(['missing','duplicate-ref','foreign-entry','tampered','forged-result','forged-summary','orphan','repeated-history','rewritten-history','deleted-history'] as const)('rejects %s evidence without mutating the fresh target',async kind=>{
  const f=await archive(),bundle=f.bundle,first=f.parts[0],id=first.id;
  if(kind==='missing'){bundle.collections.publicationParts=bundle.collections.publicationParts.filter(part=>part.id!==id);bundle.journal=bundle.journal.filter(row=>row.collection!=='publicationParts'||row.entity_id!==id);}
  if(kind==='duplicate-ref')replace(bundle,'publications',f.publication.id,value=>{value.parts[1]=value.parts[0];});
  if(kind==='foreign-entry')replace(bundle,'publicationParts',id,value=>{value.entryId='foreign';});
  if(kind==='tampered')replace(bundle,'publicationParts',id,value=>{value.scores[0].marks[0].symbol='9';});
  if(kind==='forged-result'){
   replace(bundle,'publicationParts',id,value=>{value.result.total+=1;});
   const digest=await publicationPartDigest(bundle.collections.publicationParts.find(part=>part.id===id));replace(bundle,'publications',f.publication.id,value=>{value.parts.find((part:any)=>part.id===id).hash=digest;});
  }
  if(kind==='forged-summary')replace(bundle,'publications',f.publication.id,value=>{value.results[0].total+=1;});
  if(kind==='orphan'){
   const extra={...first,id:'orphan-part'},row=bundle.journal.find(row=>row.collection==='publicationParts')!;bundle.collections.publicationParts.push(extra);bundle.journal.push({...row,seq:++bundle.revision,entity_id:extra.id,body:JSON.stringify(extra)});
  }
  if(['repeated-history','rewritten-history','deleted-history'].includes(kind)){
   const row=bundle.journal.find(row=>row.collection==='publicationParts'&&row.entity_id===id)!;
   bundle.journal.push({...row,seq:++bundle.revision,version:kind==='repeated-history'?1:2,deleted:kind==='deleted-history'?1:0});
   if(kind==='deleted-history')bundle.collections.publicationParts=bundle.collections.publicationParts.filter(part=>part.id!==id);
  }
  await resign(bundle);const target=await fixture('target'),before=await site(target.db);
  await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/publication|Publication/);expect(await site(target.db)).toEqual(before);
 });
 it('rejects a rehashed source record swap against the pre-activation journal snapshot',async()=>{
  const f=await archive(),part=f.parts[0];replace(f.bundle,'publicationParts',part.id,value=>{value.entry.name='Forged name';value.result.entry.name='Forged name';});
  const digest=await publicationPartDigest(f.bundle.collections.publicationParts.find(value=>value.id===part.id));replace(f.bundle,'publications',f.publication.id,value=>{value.parts.find((ref:any)=>ref.id===part.id).hash=digest;value.results.find((result:any)=>result.entryId===part.entryId).entry.name='Forged name';});
  await resign(f.bundle);const target=await fixture('target');await expect(restoreBundle(target.env,target.user,f.bundle)).rejects.toThrow(/captured source/);
 });
});
