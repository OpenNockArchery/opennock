import {describe,expect,it} from 'vitest';
import {encodeCardRaster} from '../src/domain/card-raster';
import {scoreRecordKey,type Evidence,type Grant,type ScoreOperation} from '../src/domain/types';
import type {ScoreDecision} from '../src/domain/submission-review';
import {get,hash,now} from '../src/server/db';
import {receive} from '../src/server/operations';
import {savePaperCheck} from '../src/server/paper-check';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';
import {readSubmissions,submissionOutcomes} from '../src/server/submission-review';
import {eventReviewFixture} from './event-review-fixture';
import {submissionFixture} from './submission-review-fixture';

async function target(){
 const f=await eventReviewFixture(),files=new Map<string,Uint8Array>();
 f.sql.exec('UPDATE site SET generation=2,initialized=1');f.sql.prepare('UPDATE members SET active=0 WHERE user_id<>?').run(f.owner.id);
 const env={...f.env,EVIDENCE:{get:async(key:string)=>{const bytes=files.get(key);return bytes?{size:bytes.length,arrayBuffer:async()=>bytes.slice().buffer}:null;},
  put:async(key:string,bytes:Uint8Array)=>{files.set(key,bytes.slice());},delete:async(key:string)=>{files.delete(key);}} as unknown as R2Bucket};
 return {...f,env};
}
/** One end accepted over a current score, one accepted new, one dismissed and one waiting. */
async function archive(){
 const f=await submissionFixture('single',true),online=f.op(['9']);await f.send(online);
 const edit=f.op(['9','8'],online),last=f.op(['9','8','7'],edit),fresh=f.op(['X','10','9'],null,{end:2}),wrong=f.op(['M'],null,{end:3}),waiting=f.op(['5'],null,{end:4});
 await f.revoke();await f.send(edit,last,fresh,wrong,waiting);
 const items=(await f.list(f.owner)).items,seen=f.heads(items.find(item=>item.id===last.id)!.current);
 await f.decide(f.choose(last.id,'accepted',seen),f.owner);await f.decide(f.choose(fresh.id,'accepted'),f.owner);await f.decide(f.choose(wrong.id,'dismissed'),f.owner);
 return {f,edit,last,fresh,wrong,waiting,bundle:await exportBundle(f.env,f.owner)};
}
/** Rebuild every convenience copy and checksum, so only the decision check can object. */
async function tamper(bundle:Bundle,change:(copy:Bundle)=>void){
 const copy=structuredClone(bundle);change(copy);
 for(const name of Object.keys(copy.collections)){
  const heads=new Map<string,Bundle['journal'][number]>();for(const row of copy.journal)if(row.collection===name){heads.delete(row.entity_id);heads.set(row.entity_id,row);}
  const original=bundle.collections[name].map((item:{id:string})=>item.id),rows=[...heads.values()].filter(row=>!row.deleted).map(row=>JSON.parse(row.body));
  copy.collections[name]=rows.sort((a,b)=>original.indexOf(a.id)-original.indexOf(b.id));
 }
 for(const op of copy.operations){const body=JSON.parse(op.body);op.payload_hash=await hash(body.kind==='correction'?op.payload_hash:op.body);}
 const {checksum,...body}=copy;copy.checksum=await hash(JSON.stringify(body));return copy;
}
const message='A score review decision does not match the submitted edits, score history or audit.';

describe('exporting score decisions',()=>{
 it('restores decisions, evidence and what is still waiting, twice',async()=>{
  const {f,last,fresh,wrong,waiting,edit,bundle}=await archive();
  expect(bundle.collections.scoreDecisions).toHaveLength(3);
  const next=await target();await restoreBundle(next.env,next.owner,bundle);
  expect((await get<ScoreDecision>(next.db,3,'scoreDecisions',last.id))!.body).toMatchObject({outcome:'accepted',operationIds:[edit.id,last.id],actorId:f.owner.id});
  const view=await readSubmissions(next.env,next.owner,'north',{});
  expect(view.items.map(item=>item.id)).toEqual([waiting.id]);
  expect(view.items[0]).toMatchObject({keeper:f.other.name,acceptIssue:null});
  const outcomes=await submissionOutcomes(next.env,next.other,{operationIds:[fresh.id,wrong.id,waiting.id]});
  expect(outcomes.outcomes.map(row=>row.outcome).sort()).toEqual(['accepted','dismissed']);
  const again=await exportBundle(next.env,next.owner);
  expect(again.collections.scoreDecisions).toEqual(bundle.collections.scoreDecisions);expect(again.collections.scores).toEqual(bundle.collections.scores);
  const third=await target();await restoreBundle(third.env,third.owner,again);
  expect((await readSubmissions(third.env,third.owner,'north',{})).total).toBe(1);
 });

 it('still restores exports made before decisions existed',async()=>{
  const f=await submissionFixture('single',true);await f.send(f.op(['9']));
  const bundle=await exportBundle(f.env,f.owner),{checksum,...body}=structuredClone(bundle);delete body.collections.scoreDecisions;
  const next=await target();await restoreBundle(next.env,next.owner,{...body,checksum:await hash(JSON.stringify(body))});
  expect((await exportBundle(next.env,next.owner)).collections.scoreDecisions).toEqual([]);
 });

 it('rejects rewritten decisions without restoring anything',async()=>{
  const {f,last,fresh,wrong,waiting,bundle}=await archive();
  const decision=(copy:Bundle,id:string,edit:(value:any)=>void)=>{for(const row of copy.journal)if(row.collection==='scoreDecisions'&&row.entity_id===id){const value=JSON.parse(row.body);edit(value);row.body=JSON.stringify(value);}};
  const mutation=(copy:Bundle,id:string)=>copy.journal.find(row=>row.collection==='scoreDecisions'&&row.entity_id===id)!.mutation_id;
  const cases:[string,(copy:Bundle)=>void][]=[
   ['another official',copy=>decision(copy,wrong.id,value=>{value.actorId=f.other.id;})],
   ['another reason',copy=>decision(copy,wrong.id,value=>{value.reason='Something else.';})],
   ['another scorer',copy=>decision(copy,last.id,value=>{value.submittedBy=f.owner.id;})],
   ['a dropped edit',copy=>decision(copy,last.id,value=>{value.operationIds=[last.id];value.operationIds.unshift(waiting.id);})],
   ['a different compared version',copy=>decision(copy,last.id,value=>{value.current[0].version++;})],
   ['an edit decided twice',copy=>decision(copy,wrong.id,value=>{value.operationIds=[fresh.id,wrong.id];})],
   ['a removed decision',copy=>{copy.journal=copy.journal.filter(row=>!(row.collection==='scoreDecisions'&&row.entity_id===wrong.id));}],
   ['a removed audit',copy=>{const id=mutation(copy,wrong.id);copy.audit=copy.audit.filter(row=>row.mutation_id!==id);}],
   ['changed arrows',copy=>{const id=mutation(copy,fresh.id),change=(value:any)=>{value.marks[0].symbol='M';return value;};
    for(const row of copy.journal)if(row.mutation_id===id&&row.collection==='scores')row.body=JSON.stringify(change(JSON.parse(row.body)));
    for(const row of copy.audit)if(row.mutation_id===id)row.after_json=JSON.stringify(change(JSON.parse(row.after_json!)));
    for(const row of copy.operations)if(row.mutation_id===id)row.body=JSON.stringify(change(JSON.parse(row.body)));}],
   ['the official as author',copy=>{const id=mutation(copy,fresh.id),change=(value:any)=>{value.actorId=f.owner.id;return value;};
    for(const row of copy.journal)if(row.mutation_id===id&&row.collection==='scores')row.body=JSON.stringify(change(JSON.parse(row.body)));
    for(const row of copy.audit)if(row.mutation_id===id)row.after_json=JSON.stringify(change(JSON.parse(row.after_json!)));}],
   ['a received original',copy=>{copy.operations.find(row=>row.id===wrong.id)!.status='received';}]
  ];
  const next=await target(),before=next.counts();
  expect(await tamper(bundle,()=>{})).toEqual(bundle);
  for(const [name,change] of cases)await expect(restoreBundle(next.env,next.owner,await tamper(bundle,change)),name).rejects.toMatchObject({status:400,message});
  expect(next.counts()).toEqual(before);
 });

 it('requires every link between the edits, and that each arrived before its decision',async()=>{
  const {f,last,wrong}=await archive(),after=f.op(['4'],null,{end:5});expect((await f.send(after))[0].status).toBe('rejected');
  const bundle=await exportBundle(f.env,f.owner),next=await target(),before=next.counts();
  const body=(copy:Bundle,id:string,change:(value:any)=>void)=>{const row=copy.operations.find(item=>item.id===id)!,value=JSON.parse(row.body);change(value);row.body=JSON.stringify(value);};
  const cases:[string,(copy:Bundle)=>void][]=[
   ['a different predecessor',copy=>body(copy,last.id,value=>{value.predecessorId=wrong.id;})],
   ['no predecessor',copy=>body(copy,last.id,value=>{value.predecessorId=null;})],
   ['a skipped revision',copy=>body(copy,last.id,value=>{value.baseRevision++;})],
   // Trade places with an edit that arrived once every decision was made.
   ['an edit that arrived after its decision',copy=>{const [a,b]=[wrong.id,after.id].map(id=>copy.operations.find(row=>row.id===id)!);[a.mutation_id,b.mutation_id]=[b.mutation_id,a.mutation_id];}]
  ];
  for(const [name,change] of cases)await expect(restoreBundle(next.env,next.owner,await tamper(bundle,change)),name).rejects.toMatchObject({status:400,message});
  expect(next.counts()).toEqual(before);
 });

 it('accepts a late paper edit, clears its old check and survives a restore',async()=>{
  const f=await submissionFixture('double',true),bytes=encodeCardRaster(new Uint8ClampedArray([5,60,90,255]),1,1);
  const card:Evidence&{objectKey:string}={id:'card',objectKey:'test/card',kind:'scorecard',name:'Card.png',mimeType:'image/png',hash:await hash(bytes.buffer as ArrayBuffer),bytes:bytes.length,eventId:'north',roundId:'late',entryId:'entry',slot:'B',
   pageCount:1,pages:[{page:1,status:'bound',entryId:'entry'}],createdAt:now(),actorId:f.owner.id,hold:false,keep:true,expiresAt:null,jobStatus:'complete'};
  f.files.set('test/card',bytes);
  const paper:Grant={...f.grant,id:'paper',userId:f.manager.id,keeperId:'paper-keeper',keeperName:'Card keeper',slot:'B',mode:'paper',entryIds:['entry']};
  await f.seed([{collection:'evidence',id:card.id,before:null,body:card},{collection:'grants',id:paper.id,before:null,body:paper}]);
  const digital=f.op(['9','8','7'],null,{orderKnown:false}),source:Partial<ScoreOperation>={grantId:'paper',keeperId:'paper-keeper',slot:'B',source:'paper',evidenceId:'card',evidencePage:1,orderKnown:false};
  const first=f.op(['9','8','7'],null,source);
  expect((await f.send(digital))[0].status).toBe('received');expect((await receive(f.env,f.manager,first)).status).toBe('received');
  await savePaperCheck(f.env,f.owner,{id:crypto.randomUUID(),paperId:scoreRecordKey(first),paperRevision:1,otherId:scoreRecordKey(digital),otherRevision:1,evidenceVersion:1});
  const late=f.op(['9','8','6'],{id:first.id,baseRevision:1},source),other=f.op(['5','5','5'],null,{...source,end:2});
  await f.edit<Grant>('grants','paper',grant=>({...grant,revoked:true}));
  for(const op of [late,other])expect((await receive(f.env,f.manager,op)).status).toBe('rejected');
  const items=(await f.list(f.owner)).items;
  expect(items[0]).toMatchObject({keeper:'Card keeper',enteredBy:f.manager.name,source:'paper',acceptIssue:null});
  for(const item of items)await f.decide(f.choose(item.id,'accepted',f.heads(item.current)),f.owner);
  expect((await f.score(late))!.body).toMatchObject({revision:3,actorId:f.manager.id,keeperId:'paper-keeper',evidenceId:'card',evidencePage:1,marks:late.marks});
  expect((await f.score(late))!.body.paperCheck).toBeUndefined();
  const next=await target();await restoreBundle(next.env,next.owner,await exportBundle(f.env,f.owner));
  expect((await exportBundle(next.env,next.owner)).collections.scoreDecisions).toHaveLength(2);
 });
});
