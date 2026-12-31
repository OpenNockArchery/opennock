import {afterEach,describe,expect,it} from 'vitest';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {Hono} from 'hono';
import type {Grant,LaneVisit,ScoreEnd,ScoreOperation,User} from '../src/domain/types';
import {assignmentAt,scoreContext} from '../src/domain/assignments';
import {createSampleData} from '../src/domain/seed';
import {commit,get,hash,list,now,site,type Change,type Env} from '../src/server/db';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';
import {saveMovement} from '../src/server/movements';
import {receive} from '../src/server/operations';
import {aggregateKey} from '../src/server/validation';
import {workflowRoutes} from '../src/server/workflows';
import type {AppEnv} from '../src/server/index';

const databases:DatabaseSync[]=[];
async function fixture(name:string){
  const sql=new DatabaseSync(':memory:');databases.push(sql);
  for(const migration of ['0001_initial.sql','0002_operation_journal.sql','0016_quick_practice.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
    bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit exceeded');return new Statement(this.query,values);}
    async first(){return sql.prepare(this.query).get(...this.values)??null;}
    execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n)}};}
    async all(){return this.execute();}async run(){return this.execute();}
  }
  const db={prepare:(query:string)=>new Statement(query),batch:async(statements:Statement[])=>{sql.exec('BEGIN');try{const results=statements.map(statement=>statement.execute());sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
  const user:User={id:name+'-owner',name:'Synthetic owner',email:name+'@example.test',roles:['admin']};
  sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(user.id,user.name,user.email,0,0);
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));sql.exec('UPDATE site SET initialized=1 WHERE id=1');
  const objects=new Map<string,Uint8Array>(),r2={putCalls:0,async put(key:string,value:Uint8Array|ArrayBuffer){this.putCalls++;objects.set(key,new Uint8Array(value));},async get(key:string){const bytes=objects.get(key);return bytes?{arrayBuffer:async()=>bytes.slice().buffer}:null;},async delete(key:string){objects.delete(key);}};
  const env:Env={DB:db,EVIDENCE:r2 as unknown as R2Bucket,BETTER_AUTH_SECRET:'synthetic-local-test-secret'.repeat(3)};
  const save=async(changes:Change[])=>expect(await commit(db,await site(db),user,changes,{kind:'synthetic-fixture'})).toBe(true);
  await save([{collection:'identities',id:user.id,before:null,body:user}]);return {sql,db,user,env,r2,objects,save};
}
async function sourceArchive(){
  const f=await fixture('source'),state=await site(f.db),sample=createSampleData(state.site_id),event=sample.events[0],entry=sample.entries[0],paperEntry=sample.entries[1];event.status='active';
  await f.save(Object.entries(sample).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),before:null,body}))));
  const original:LaneVisit={id:'original-visit',eventId:event.id,roundId:event.id,entryId:entry.id,firstEnd:1,lastEnd:null,sequence:1,kind:'assignment',groupId:entry.groupId,laneId:entry.laneId,distance:entry.distance,unit:'m',face:entry.face!,setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber},actorId:f.user.id,at:now()};
  const legacy:LaneVisit={...original,id:'legacy-unknown',entryId:paperEntry.id,sequence:undefined,setup:undefined};
  const grant:Grant={id:'digital-grant',eventId:event.id,userId:f.user.id,keeperId:f.user.id,keeperName:f.user.name,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  await f.save([{collection:'grants',id:grant.id,before:null,body:grant},...[original,legacy].map(visit=>({collection:'laneVisits',id:visit.id,before:null,body:visit}))]);
  const change=await saveMovement(f.env,f.user,{id:'distance-change',eventId:event.id,roundId:event.id,kind:'entry-setup',entryId:entry.id,firstEnd:2,laneId:entry.laneId,reason:'Declared shorter-distance segment for this entry.',entries:[{entryId:entry.id,expectedVisitId:original.id,bow:entry.bow,division:'',distance:10,unit:'m',face:entry.face!}]});
  const first:ScoreOperation={id:'captured-before-move',siteId:state.site_id,generation:state.generation,deviceId:'test-device',grantId:grant.id,eventId:event.id,entryId:entry.id,keeperId:grant.keeperId,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:[{id:'a',symbol:'8'},{id:'b',symbol:'9'},{id:'c',symbol:'10'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:'1900-01-01T00:00:00.000Z',laneVisitId:original.id};
  expect(await receive(f.env,f.user,first)).toMatchObject({status:'received'});
  const stale={...first,id:'late-captured-original',end:2};expect(await receive(f.env,f.user,stale)).toMatchObject({status:'received',reason:expect.stringContaining('review')});
  const bytes=new Uint8Array([1,2,3]),evidence={id:'paper-evidence',name:'Synthetic paper.png',mimeType:'image/png',bytes:bytes.byteLength,hash:await hash(bytes.buffer),eventId:event.id,entryId:paperEntry.id,slot:'A',kind:'scorecard',pageCount:1,pages:[{page:1,status:'bound',entryId:paperEntry.id}],createdAt:now(),expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:f.user.id,objectKey:'original/paper'};
  const paperGrant:Grant={...grant,id:'paper-grant',mode:'paper',keeperId:'original-paper-keeper',entryIds:[paperEntry.id]};
  await f.r2.put(evidence.objectKey,bytes);await f.save([{collection:'evidence',id:evidence.id,before:null,body:evidence},{collection:'grants',id:paperGrant.id,before:null,body:paperGrant}]);
  expect(await receive(f.env,f.user,{...first,id:'unknown-paper',entryId:paperEntry.id,grantId:paperGrant.id,keeperId:paperGrant.keeperId,source:'paper',laneVisitId:undefined,evidenceId:evidence.id,evidencePage:1})).toMatchObject({status:'received'});
  return {...f,entry,paperEntry,original,legacy,change,first,stale,bundle:await exportBundle(f.env,f.user)};
}
async function resign(bundle:Bundle){const {checksum:ignored,...body}=bundle;bundle.checksum=await hash(JSON.stringify(body));}
function rewrite(bundle:Bundle,collection:string,id:string,mutate:(item:any)=>void){
  for(const row of bundle.journal.filter(row=>row.collection===collection&&row.entity_id===id)){const item=JSON.parse(row.body);mutate(item);row.body=JSON.stringify(item);}
  for(const item of bundle.collections[collection].filter(item=>item.id===id))mutate(item);
}
function append<T extends {id:string}>(bundle:Bundle,collection:string,item:T,version=1){
  const source=bundle.journal.at(-1)!;bundle.journal.push({...source,seq:++bundle.revision,collection,entity_id:item.id,version,body:JSON.stringify(item),deleted:0});
  const index=bundle.collections[collection].findIndex(record=>record.id===item.id);if(index<0)bundle.collections[collection].push(item);else bundle.collections[collection][index]=item;
}
afterEach(()=>{for(const db of databases.splice(0))db.close();});

describe('portable immutable assignment and movement history',()=>{
  it('round trips original captures, scheduled successors, context review, unknown paper and exact operation bytes',async()=>{
    const source=await sourceArchive(),target=await fixture('target'),before=await site(target.db);
    const result=await restoreBundle(target.env,target.user,source.bundle);expect(result.ok).toBe(true);expect((await site(target.db)).generation).toBe(before.generation+1);
    const again=await exportBundle(target.env,target.user);
    expect(again.collections.laneVisits).toEqual(source.bundle.collections.laneVisits);expect(again.collections.movements).toEqual(source.bundle.collections.movements);expect(again.collections.scores).toEqual(source.bundle.collections.scores);
    const retained=(bundle:Bundle)=>bundle.operations.map(({id,body,payload_hash,receipt,actor_id,status})=>({id,body,payload_hash,receipt,actor_id,status}));expect(retained(again)).toEqual(retained(source.bundle));
    for(const command of again.operations)expect(await hash(command.body)).toBe(command.payload_hash);
    expect(again.audit.filter(row=>row.kind==='round-movement').map(row=>[row.actor_id,row.before_json,row.after_json,row.reason])).toEqual(source.bundle.audit.filter(row=>row.kind==='round-movement').map(row=>[row.actor_id,row.before_json,row.after_json,row.reason]));
    const laneVisits=again.collections.laneVisits as LaneVisit[],scores=again.collections.scores as ScoreEnd[],late=scores.find(score=>score.lastOperationId===source.stale.id)!;
    expect(late).toMatchObject({laneVisitId:source.original.id,contextReview:{expectedVisitId:source.change.visits[0].id}});
    expect(scoreContext({laneVisits},late)).toMatchObject({status:'resolved',visit:{id:source.original.id},setup:{distance:18}});
    expect(assignmentAt({laneVisits},{...late,end:2})).toMatchObject({status:'resolved',visit:{id:source.change.visits[0].id},setup:{distance:10,division:''}});
    const paper=scores.find(score=>score.entryId===source.paperEntry.id)!;expect(paper.laneVisitId).toBeUndefined();expect(paper.contextReview).toBeUndefined();expect(scoreContext({laneVisits},paper).status).toBe('unknown');
    expect(laneVisits.find(visit=>visit.id===source.legacy.id)?.setup).toBeUndefined();expect(again.evidenceFiles).toEqual(source.bundle.evidenceFiles);
    expect(again.collections.grants.every(grant=>grant.revoked)).toBe(true);
  });
  it('rejects rewritten or deleted sequenced visits before target mutation',async()=>{
    const source=await sourceArchive();
    for(const mode of ['setup','bounds','delete']){
      const bundle=structuredClone(source.bundle),changed={...source.original,...(mode==='bounds'?{lastEnd:1}:{distance:30})};append(bundle,'laneVisits',changed,2);
      if(mode==='delete'){bundle.journal.at(-1)!.deleted=1;bundle.collections.laneVisits=bundle.collections.laneVisits.filter(visit=>visit.id!==source.original.id);}
      await resign(bundle);const target=await fixture(mode),before=await site(target.db);
      await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow('rewritten or deleted');expect(await site(target.db)).toEqual(before);expect(target.r2.putCalls).toBe(0);
    }
  });
  it('preserves correction command checksums for supplied and server-generated command identities',async()=>{
    const source=await sourceArchive(),app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',source.user);await next();});workflowRoutes(app);
    const before=source.bundle.collections.scores.find(score=>score.lastOperationId===source.stale.id) as ScoreEnd;
    for(const [index,operationId] of ['reviewed-context',undefined].entries()){
      const response=await app.request('/api/corrections',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({operationId,scoreId:before.id,expectedRevision:index+1,marks:before.marks,orderKnown:true,outOfOrder:false,reason:'Confirmed the actual shooting context from retained records.',laneVisitId:source.change.visits[0].id})},source.env);expect(response.status).toBe(200);
    }
    const bundle=await exportBundle(source.env,source.user),target=await fixture('corrected-target');expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    const again=await exportBundle(target.env,target.user),corrections=(bundle:Bundle)=>bundle.operations.filter(row=>JSON.parse(row.body).kind==='correction').map(({body,payload_hash,receipt})=>({body,payload_hash,receipt}));
    expect(corrections(again)).toHaveLength(2);expect(corrections(again)).toEqual(corrections(bundle));
    expect((await get<ScoreEnd>(target.db,2,'scores',before.id))!.body).toMatchObject({revision:3,laneVisitId:source.change.visits[0].id});
    expect((await get<ScoreEnd>(target.db,2,'scores',before.id))!.body.contextReview).toBeUndefined();
  });
  it('preserves empty legacy intervals without invalidating current assignments or a bridged new chain',async()=>{
    const source=await sourceArchive(),empty:LaneVisit={...source.legacy,id:'empty-legacy',firstEnd:1,lastEnd:0,supersededAt:now()},successor:LaneVisit={...source.legacy,id:'legacy-successor',firstEnd:2,lastEnd:null,sequence:1,previousVisitId:source.legacy.id,setup:{bow:source.paperEntry.bow,division:source.paperEntry.division,archerNumber:source.paperEntry.archerNumber}};
    await source.save([empty,successor].map(visit=>({collection:'laneVisits',id:visit.id,before:null,body:visit})));
    const bundle=await exportBundle(source.env,source.user),target=await fixture('empty-legacy-target');expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);
    const again=await exportBundle(target.env,target.user),laneVisits=again.collections.laneVisits as LaneVisit[],scope={eventId:source.paperEntry.eventId,entryId:source.paperEntry.id};
    expect(laneVisits).toEqual(bundle.collections.laneVisits);
    expect(assignmentAt({laneVisits},{...scope,end:1})).toMatchObject({status:'resolved',visit:{id:source.legacy.id}});
    expect(assignmentAt({laneVisits},{...scope,end:2})).toMatchObject({status:'resolved',visit:{id:successor.id}});
    expect(scoreContext({laneVisits},{...scope,end:1,laneVisitId:empty.id})).toMatchObject({status:'unknown',visit:{id:empty.id}});
    for(const mode of ['sequenced','malformed']){
      const invalid=structuredClone(bundle);rewrite(invalid,'laneVisits',empty.id,item=>{if(mode==='sequenced')item.sequence=1;else item.firstEnd=2;});await resign(invalid);
      const rejected=await fixture(mode+'-empty-target');await expect(restoreBundle(rejected.env,rejected.user,invalid)).rejects.toThrow('assignment range');expect(rejected.r2.putCalls).toBe(0);
    }
  });
  it('rejects forked or broken predecessor chains and overlapping independent roots',async()=>{
    const source=await sourceArchive();
    for(const mode of ['fork','broken','overlap']){
      const bundle=structuredClone(source.bundle),successor=source.change.visits[0];
      if(mode==='broken')rewrite(bundle,'laneVisits',successor.id,item=>{item.previousVisitId='missing-predecessor';});
      else append(bundle,'laneVisits',{...successor,id:mode+'-visit',movementId:undefined,...(mode==='overlap'?{sequence:1,previousVisitId:undefined}:{})});
      await resign(bundle);const target=await fixture(mode);
      await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/predecessor|chain/);expect(target.r2.putCalls).toBe(0);
    }
  });
  it('rejects unrelated captured or expected visits while retaining a deliberately unknown review',async()=>{
    const source=await sourceArchive(),late=source.bundle.collections.scores.find(score=>score.lastOperationId===source.stale.id);
    for(const mode of ['captured','expected','missing']){
      const bundle=structuredClone(source.bundle);rewrite(bundle,'scores',late.id,item=>{if(mode==='captured')item.laneVisitId=source.legacy.id;else item.contextReview.expectedVisitId=mode==='missing'?'missing-visit':source.legacy.id;});
      await resign(bundle);const target=await fixture(mode);
      await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/captured score visit|expected score visit/);expect(target.r2.putCalls).toBe(0);
    }
    const bundle=structuredClone(source.bundle);rewrite(bundle,'scores',late.id,item=>{item.contextReview.expectedVisitId=null;});await resign(bundle);const target=await fixture('unknown-review');
    expect((await restoreBundle(target.env,target.user,bundle)).ok).toBe(true);expect((await list<ScoreEnd>(target.db,2,'scores')).find(score=>score.id===late.id)?.contextReview?.expectedVisitId).toBeNull();
  });
  it('requires movement links in both directions and matching entry, end and actor metadata',async()=>{
    const source=await sourceArchive(),movementId=source.change.movement.id,visitId=source.change.visits[0].id;
    for(const mode of ['missing-visit','missing-reverse','unlisted-reverse','entry','end','actor','duplicate']){
      const bundle=structuredClone(source.bundle);
      if(mode==='missing-reverse')rewrite(bundle,'laneVisits',visitId,item=>{delete item.movementId;});
      else if(mode==='unlisted-reverse')rewrite(bundle,'movements',movementId,item=>{item.visitIds=[source.original.id];});
      else rewrite(bundle,'movements',movementId,item=>{if(mode==='missing-visit')item.visitIds=['absent'];if(mode==='entry')item.entryId=source.paperEntry.id;if(mode==='end')item.firstEnd=3;if(mode==='actor')item.actorId='different-actor';if(mode==='duplicate')item.visitIds.push(item.visitIds[0]);});
      await resign(bundle);const target=await fixture(mode);
      await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(/movement|Movement/);expect(target.r2.putCalls).toBe(0);
    }
  });
  it('rejects rewritten movements and altered original operation bytes even after bundle re-signing',async()=>{
    const source=await sourceArchive(),movement=structuredClone(source.bundle),operation=structuredClone(source.bundle);
    append(movement,'movements',{...source.change.movement,reason:'Replaced historical reason'},2);await resign(movement);
    const command=JSON.parse(operation.operations[0].body);command.laneVisitId='replacement';operation.operations[0].body=JSON.stringify(command);await resign(operation);
    for(const [name,bundle,message] of [['movement',movement,'Movement history was rewritten'],['operation',operation,'operation payload checksum']] as const){const target=await fixture(name);await expect(restoreBundle(target.env,target.user,bundle)).rejects.toThrow(message);expect(target.r2.putCalls).toBe(0);}
  });
});
