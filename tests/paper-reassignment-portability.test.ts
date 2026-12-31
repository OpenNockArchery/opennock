import {describe,expect,it} from 'vitest';
import {encodeCardRaster} from '../src/domain/card-raster';
import type {PaperReassignment} from '../src/domain/paper-reassignment';
import {scoreRecordKey,type Evidence,type Grant,type ScoreOperation} from '../src/domain/types';
import {commit,hash,now,site,type Env} from '../src/server/db';
import {receive} from '../src/server/operations';
import {savePaperCheck} from '../src/server/paper-check';
import {savePaperReassignment} from '../src/server/paper-reassignment';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';
import {eventReviewFixture} from './event-review-fixture';

async function fixture(source=false){
 const f=await eventReviewFixture(),files=new Map<string,Uint8Array>();
 // Reuse the SQLite adapter and accounts, with a fresh site generation that
 // contains none of the review fixture's demonstration records.
 f.sql.exec('UPDATE site SET generation=2,initialized=1');
 if(!source)f.sql.prepare('UPDATE members SET active=0 WHERE user_id<>?').run(f.owner.id);
 const env:Env={...f.env,EVIDENCE:{
  get:async(key:string)=>{const bytes=files.get(key);return bytes?{size:bytes.length,arrayBuffer:async()=>bytes.slice().buffer}:null;},
  put:async(key:string,bytes:Uint8Array)=>{files.set(key,bytes.slice());},
  delete:async(key:string)=>{files.delete(key);},
 } as unknown as R2Bucket};
 return {...f,env,files,archive:()=>exportBundle(env,f.owner),restore:(bundle:Bundle)=>restoreBundle(env,f.owner,bundle)};
}

async function archive(){
 const f=await fixture(true),{env,owner,manager,other,db,entry:from,round}=f,state=await site(db);
 const event={...f.event,status:'active' as const},to={...from,id:'second',name:'Another archer',archerId:'second-person',archerNumber:'2'};
 const preset={...f.preset,ends:2},visit={...f.visit,id:'other-visit',entryId:to.id,lastEnd:1,setup:{...f.visit.setup!,archerNumber:'2'}};
 const paper:Grant={id:'paper',userId:manager.id,keeperId:'paper-keeper',keeperName:'Original keeper',entryIds:[from.id],
  slot:'B',mode:'paper',eventId:event.id,roundId:round.id,policyDeclarationId:'initial',revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
 const digital:Grant={...paper,id:'digital',userId:other.id,keeperId:other.id,keeperName:other.name,slot:'A',mode:'digital'};
 const seed=<T extends {id:string}>(collection:string,body:T,id=body.id)=>({collection,id,body,before:null});
 await f.seed([seed('presets',preset,'rules@1'),seed('events',event),seed('rounds',round),seed('laneVisits',visit),
  seed('entries',from),seed('entries',to),seed('grants',paper),seed('grants',digital),
  ...[from,to].map(e=>seed('people',{id:e.archerId,name:e.name,bowTypes:[e.bow],coachIds:[],guardianIds:[],fields:{}})),
 ]);
 async function file(id:string,shade:number){
  const bytes=encodeCardRaster(new Uint8ClampedArray([shade,60,90,255]),1,1),objectKey='test/'+id;
  const card:Evidence&{objectKey:string}={id,objectKey,kind:'scorecard',name:'Card.png',mimeType:'image/png',hash:await hash(bytes.buffer),
   bytes:bytes.length,eventId:event.id,roundId:round.id,entryId:from.id,slot:'B',pageCount:1,pages:[{page:1,status:'bound',entryId:from.id}],
   createdAt:now(),actorId:manager.id,hold:false,keep:true,expiresAt:null,jobStatus:'complete'};
  f.files.set(objectKey,bytes);
  await f.seed([seed('evidence',card)]);
  return card;
 }
 const original=await file('original',55);
 const command=(grant:Grant,end:number):ScoreOperation=>({
  id:crypto.randomUUID(),siteId:state.site_id,generation:state.generation,deviceId:'synthetic',grantId:grant.id,
  eventId:event.id,roundId:round.id,entryId:from.id,policyDeclarationId:'initial',keeperId:grant.keeperId,slot:grant.slot,end,
  orderKnown:false,outOfOrder:false,kind:'marks',source:grant.mode!,baseRevision:0,predecessorId:null,clientAt:now(),
  marks:[{id:'arrow-'+end,symbol:end===1?'10':'?'}],...(grant===paper?{evidenceId:original.id,evidencePage:1}:{}),
 });
 const digitalEnd=command(digital,1),one=command(paper,1),two=command(paper,2);
 for(const op of [one,two,digitalEnd])expect(await receive(env,op===digitalEnd?other:manager,op)).toMatchObject({status:'received'});
 await savePaperCheck(env,owner,{id:crypto.randomUUID(),paperId:scoreRecordKey(one),paperRevision:1,
  otherId:scoreRecordKey(digitalEnd),otherRevision:1,evidenceVersion:1});
 const paused={...original,pauseSharing:{actorId:owner.id,at:now(),originalVersion:1,reason:'wrong-archer' as const}};
 expect(await commit(db,await site(db),owner,[{collection:'evidence',id:original.id,body:paused,
  before:{collection:'evidence',id:original.id,body:original,generation:state.generation,version:1,deleted:0}}],
  {kind:'paper-sharing-paused',entryId:from.id,before:original,after:paused,reason:'wrong-archer'})).toBe(true);
 const request:PaperReassignment={id:crypto.randomUUID(),siteId:state.site_id,generation:state.generation,actorId:owner.id,
  fromEntryId:from.id,toEntryId:to.id,evidenceId:original.id,evidenceVersion:2,reason:'The names were switched.',
  scores:[{id:scoreRecordKey(one),revision:2,laneVisitId:visit.id},{id:scoreRecordKey(two),revision:1,laneVisitId:null}]};
 expect(await savePaperReassignment(env,owner,request)).toMatchObject({id:request.id,ends:[1,2]});
 const bundle=await f.archive();
 async function recapture(moveAgain=false){
  const scan=await file('correct-card',70);
  for(const [index,op] of [one,two].entries()){
   const replacement:ScoreOperation={...op,id:crypto.randomUUID(),evidenceId:scan.id,predecessorId:request.id,
    baseRevision:request.scores[index].revision+1,marks:[{id:'new-arrow-'+index,symbol:'8'}],...(index&&!moveAgain?{sortedImport:true}:{})};
   expect(await receive(env,manager,replacement)).toMatchObject({status:'received',revision:replacement.baseRevision+1});
  }
  if(moveAgain){
   const third={...from,id:'third',archerId:'third-person',archerNumber:'3',name:'Third archer'};
   await f.seed([seed('entries',third),seed('people',{id:third.archerId,name:third.name,bowTypes:[third.bow],coachIds:[],guardianIds:[],fields:{}})]);
   await savePaperReassignment(env,owner,{...request,id:crypto.randomUUID(),evidenceId:scan.id,evidenceVersion:1,toEntryId:third.id,
    scores:request.scores.map(ref=>({...ref,revision:ref.revision+2,laneVisitId:null}))});
  }
  return f.archive();
 }
 return {bundle,request,from,to,visit,recapture};
}

async function rejectArchive(source:Bundle,label:string,alter:(bundle:Bundle)=>void){
 const target=await fixture(),before=target.counts(),copy=structuredClone(source);
 alter(copy);
 // Recalculate the projection, operation hashes and checksum. The restored
 // history must stand on its own even when the envelope looks consistent.
 for(const op of copy.operations)op.payload_hash=await hash(op.body);
 for(const name of ['scores','evidence','grants']){
  const heads=new Map(copy.journal.filter(r=>r.collection===name).map(r=>[r.entity_id,r]));
  copy.collections[name]=[...heads.values()].filter(r=>!r.deleted).map(r=>JSON.parse(r.body));
 }
 const {checksum,...body}=copy;
 copy.checksum=await hash(JSON.stringify(body));
 await expect(target.restore(copy),label).rejects.toThrow(/scorecard reassignment/);
 expect(target.counts()).toEqual(before);
 expect(target.files.size).toBe(0);
}

describe('restoring a paper card assigned to the wrong archer',()=>{
 it('retains the original check in history, the pause and two target setups through two restores',async()=>{
  const {bundle,from,to,visit}=await archive();
  let source=bundle;
  for(let hop=0;hop<2;hop++){
   const target=await fixture();
   expect(await target.restore(source)).toMatchObject({ok:true});
   const restored=await target.archive();
   expect(restored.collections.scores).toHaveLength(3);
   expect(restored.collections.scores.filter(s=>s.entryId===from.id)).toMatchObject([{source:'digital'}]);
   const moved=restored.collections.scores.filter(s=>s.entryId===to.id);
   expect(moved).toMatchObject([{end:1,laneVisitId:visit.id,marks:[{symbol:'10'}]},{end:2,marks:[{symbol:'?'}]}]);
   expect(moved[1].laneVisitId).toBeUndefined();
   expect(moved.every(s=>s.keeperId==='paper-keeper'&&!s.paperCheck)).toBe(true);
   expect(restored.audit.some(a=>a.kind==='paper-check')).toBe(true);
   expect(restored.collections.evidence[0]).toMatchObject({entryId:to.id,pauseSharing:{reason:'wrong-archer'}});
   source=restored;
  }
 });
 it('accepts only a new transcription or sorted import with the retired predecessor',async()=>{
  const {recapture,from}=await archive(),bundle=await recapture(),target=await fixture();
  expect(await target.restore(bundle)).toMatchObject({ok:true});
  const next=await target.archive();
  expect(next.collections.scores.filter(s=>s.entryId===from.id&&s.source==='paper')).toMatchObject([
   {end:1,evidenceId:'correct-card',revision:4},{end:2,evidenceId:'correct-card',revision:3,sortedImport:true}
  ]);
  for(const change of [{predecessorId:null},{baseRevision:0},{evidenceId:'original'},{sortedImport:undefined}]){
   await rejectArchive(bundle,JSON.stringify(Object.keys(change)),copy=>{
    const operation=copy.operations.find(o=>JSON.parse(o.body).sortedImport)!;
    operation.body=JSON.stringify({...JSON.parse(operation.body),...change});
   });
  }
 });
 it('checks a later move of a fresh card against the new transcription alone',async()=>{
  const {recapture,to}=await archive(),bundle=await recapture(true),target=await fixture();
  expect(await target.restore(bundle)).toMatchObject({ok:true});
  const next=await target.archive();
  expect(next.collections.scores.filter(s=>s.entryId===to.id)).toMatchObject([{evidenceId:'original'},{evidenceId:'original'}]);
  expect(next.collections.scores.filter(s=>s.entryId==='third')).toMatchObject([{evidenceId:'correct-card'},{evidenceId:'correct-card'}]);
 });
 it('rejects partial, rewritten or unrecorded moves before importing any data',async()=>{
  const {bundle,to}=await archive(),mutation=bundle.audit.find(a=>a.kind==='paper-reassignment')!.mutation_id;
  const writes=(copy:Bundle)=>copy.journal.filter(r=>r.mutation_id===mutation);
  const edit=(row:Bundle['journal'][number],patch:object)=>{row.body=JSON.stringify({...JSON.parse(row.body),...patch});};
  await rejectArchive(bundle,'retired marks',copy=>edit(writes(copy)[0],{marks:[{id:'old',symbol:'10'}]}));
  await rejectArchive(bundle,'active prior record',copy=>{writes(copy)[0].deleted=0;});
  await rejectArchive(bundle,'paused scan',copy=>edit(writes(copy)[2],{pauseSharing:undefined}));
  await rejectArchive(bundle,'changed arrow',copy=>edit(writes(copy)[3],{marks:[{id:'arrow-1',symbol:'9'}]}));
  await rejectArchive(bundle,'changed actor',copy=>edit(writes(copy)[3],{actorId:'different'}));
  await rejectArchive(bundle,'different visit',copy=>edit(writes(copy)[3],{laneVisitId:undefined}));
  await rejectArchive(bundle,'partial receipt',copy=>{
   const op=copy.operations.find(o=>o.mutation_id===mutation)!;
   op.receipt=JSON.stringify({...JSON.parse(op.receipt),ends:[1]});
  });
  await rejectArchive(bundle,'different reason',copy=>{copy.audit.find(a=>a.mutation_id===mutation)!.reason='Unrecorded reason';});
  await rejectArchive(bundle,'competing keeper retained after revocation',copy=>{
   const grant=copy.journal.find(r=>r.collection==='grants'&&r.entity_id==='digital')!;
   edit(grant,{entryIds:[to.id],keeperId:'paper-keeper',revoked:true});
  });
  await rejectArchive(bundle,'later duplicate in the reserved slot',copy=>{
   const row=writes(copy)[3],score={...JSON.parse(row.body),keeperId:'another-keeper'};
   score.id=scoreRecordKey(score);
   copy.journal.push({...row,entity_id:score.id,body:JSON.stringify(score),mutation_id:'other',seq:++copy.revision});
  });
  await rejectArchive(bundle,'missing decision and marker',copy=>{
   copy.audit=copy.audit.filter(a=>a.mutation_id!==mutation);
   copy.operations=copy.operations.filter(o=>o.mutation_id!==mutation);
   copy.journal=copy.journal.filter(r=>r.mutation_id!==mutation||r.collection!=='_commits');
  });
 });
});
