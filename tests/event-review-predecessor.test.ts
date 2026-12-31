import {afterEach,describe,expect,it} from 'vitest';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {createSampleData} from '../src/domain/seed';
import {scoreRecordKey,type Grant,type LaneVisit,type ScoreEnd,type ScoreOperation,type User} from '../src/domain/types';
import type {EventAuthority} from '../src/domain/event-management';
import type {CorrectionInput} from '../src/domain/event-review';
import {commit,get,hash,now,site,type Env} from '../src/server/db';
import {aggregateKey} from '../src/server/validation';
import {receive} from '../src/server/operations';
import {saveEventReview} from '../src/server/event-review';
import type {EventCommand} from '../src/server/event-command';
import {exportBundle,restoreBundle,type Bundle} from '../src/server/portability';

const databases:DatabaseSync[]=[];
afterEach(()=>databases.splice(0).forEach(db=>db.close()));
async function fixture(name:string){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let failOperation=false,lose=false;
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() AS n').get()!.n)}};}
  async all(){return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
  sql.exec('BEGIN');let result;
  try{result=statements.map(statement=>{if(failOperation&&statement.query.startsWith('INSERT INTO operations')){failOperation=false;throw Error('Synthetic operation write failure');}return statement.execute();});sql.exec('COMMIT');}
  catch(error){sql.exec('ROLLBACK');throw error;}
  if(lose){lose=false;throw Error('Synthetic lost committed response');}return result;
 }} as unknown as D1Database;
 const account=async(id:string,roles:User['roles'])=>{
  const user:User={id,name:'Synthetic '+id,email:id+'@example.test',roles};
  sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(id,user.name,user.email,1,0,0);
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(id,JSON.stringify(roles));
  sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run(id+'-session',new Date(Date.now()+3600_000).toISOString(),id+'-test-token',0,0,id);
  Object.defineProperty(user,'sessionId',{value:id+'-session'});
  expect(await commit(db,await site(db),user,[{collection:'identities',id,before:null,body:user}])).toBe(true);return user;
 };
 sql.exec('UPDATE site SET initialized=1 WHERE id=1');
 const owner=await account(name+'-owner',['admin']),env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
 const counts=()=>Object.fromEntries(['aggregates','mutations','journal','audit','operations'].map(table=>[table,Number(sql.prepare('SELECT COUNT(*) AS n FROM '+table).get()!.n)]));
 return {sql,db,env,owner,account,counts,failOperation:()=>{failOperation=true;},lose:()=>{lose=true;}};
}
async function scoredFixture(){
 const f=await fixture('source'),keeper=await f.account('keeper',['scorer']),official=await f.account('official',['participant']),state=await site(f.db),sample=createSampleData(state.site_id);
 expect(await commit(f.db,state,f.owner,Object.entries(sample).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),before:null,body}))))).toBe(true);
 const event=sample.events[0],entry=sample.entries[0],at=now(),definition={eventId:event.id,userId:official.id,actions:['correct'] as const,revoked:false,expiresAt:null,issuedSiteId:state.site_id,issuedGeneration:state.generation};
 const authority:EventAuthority={id:'official-correction-authority',...definition,actions:[...definition.actions],revision:1,history:[{id:crypto.randomUUID(),version:1,at,actorId:f.owner.id,actorName:f.owner.name,reason:'Explicit event correction duty',commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),definition:{...definition,actions:[...definition.actions]}}]};
 const visit:LaneVisit={id:'captured-visit',eventId:event.id,roundId:event.id,entryId:entry.id,groupId:entry.groupId,laneId:entry.laneId,firstEnd:1,lastEnd:null,distance:entry.distance,unit:'m',face:entry.face!,at,actorId:f.owner.id,kind:'visit',setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber}};
 const grant:Grant={id:'original-keeper-grant',userId:keeper.id,keeperId:keeper.id,keeperName:keeper.name,eventId:event.id,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
 expect(await commit(f.db,await site(f.db),f.owner,[{collection:'eventAuthorities',id:authority.id,before:null,body:authority},{collection:'laneVisits',id:visit.id,before:null,body:visit},{collection:'grants',id:grant.id,before:null,body:grant}])).toBe(true);
 f.sql.prepare('INSERT INTO event_authority_activations VALUES(?,?,?)').run(state.generation,authority.id,1);
 const first:ScoreOperation={id:crypto.randomUUID(),siteId:state.site_id,generation:state.generation,deviceId:'original-keeper-device',grantId:grant.id,eventId:event.id,entryId:entry.id,keeperId:keeper.id,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:[{id:'arrow1',symbol:'9'},{id:'arrow2',symbol:'9'},{id:'arrow3',symbol:'10'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:at,laneVisitId:visit.id};
 expect(await receive(f.env,keeper,first)).toMatchObject({status:'received',revision:1});
 const scoreId=scoreRecordKey(first),command:EventCommand<CorrectionInput>={commandId:crypto.randomUUID(),eventId:event.id,expectedGeneration:state.generation,kind:'correction',input:{scoreId,expectedVersion:1,marks:first.marks.map((mark,index)=>({...mark,symbol:index===0?'8':mark.symbol})),orderKnown:true,outOfOrder:false,laneVisitId:visit.id,reason:'Corrected the first arrow after reviewing the original record.'}};
 return {...f,keeper,official,event,entry,visit,grant,first,scoreId,command,authority};
}
async function resign(bundle:Bundle){const {checksum,...body}=bundle;bundle.checksum=await hash(JSON.stringify(body));}

describe('event correction scoring predecessor receipts',()=>{
 it('atomically retains the correction receipt and accepts the original keeper’s next edit',async()=>{
  const f=await scoredFixture(),receipt=await saveEventReview(f.env,f.official,f.event.id,f.command);
  const row=f.sql.prepare('SELECT * FROM operations WHERE generation=1 AND id=?').get(f.command.commandId)!;
  const payload=JSON.parse(String(row.body)),{kind,...submitted}=payload;
  expect(kind).toBe('correction');expect(row.payload_hash).toBe(await hash(JSON.stringify({...submitted,operationId:row.id})));
  expect(submitted).toEqual({operationId:f.command.commandId,scoreId:f.scoreId,expectedRevision:1,marks:f.command.input.marks,orderKnown:true,outOfOrder:false,reason:f.command.input.reason,laneVisitId:f.visit.id});
  expect(JSON.parse(String(row.receipt))).toMatchObject({operationId:f.command.commandId,status:'received',revision:2});
  expect(row.actor_id).toBe(f.official.id);
  const sameMutation=f.sql.prepare('SELECT collection,entity_id FROM journal WHERE mutation_id=? ORDER BY seq').all(row.mutation_id!);
  expect(sameMutation).toEqual(expect.arrayContaining([expect.objectContaining({collection:'scores',entity_id:f.scoreId}),expect.objectContaining({collection:'_commits',entity_id:f.command.commandId})]));
  expect(receipt.revision).toBe(Number(f.sql.prepare('SELECT MAX(seq) AS n FROM journal WHERE mutation_id=?').get(row.mutation_id!)!.n));
  expect((await get<ScoreEnd>(f.db,1,'scores',f.scoreId))!.body).toMatchObject({revision:2,keeperId:f.keeper.id,keeperName:f.keeper.name,actorId:f.official.id,lastOperationId:f.command.commandId,source:'digital',laneVisitId:f.visit.id});
  const next={...f.first,id:crypto.randomUUID(),baseRevision:2,predecessorId:f.command.commandId,marks:f.first.marks.map(mark=>({...mark,symbol:'10'}))};
  expect(await receive(f.env,f.keeper,next)).toMatchObject({status:'received',revision:3});
  const counts=f.counts();expect(await saveEventReview(f.env,f.official,f.event.id,f.command)).toEqual(receipt);expect(f.counts()).toEqual(counts);
  expect((await get<ScoreEnd>(f.db,1,'scores',f.scoreId))!.body).toMatchObject({revision:3,lastOperationId:next.id,actorId:f.keeper.id});
 });
 it('rolls back scores, command receipt and audit when the predecessor receipt fails, then retries once',async()=>{
  const f=await scoredFixture(),before=f.counts(),score=await get(f.db,1,'scores',f.scoreId);f.failOperation();
  await expect(saveEventReview(f.env,f.official,f.event.id,f.command)).rejects.toMatchObject({status:503});
  expect(f.counts()).toEqual(before);expect(await get(f.db,1,'scores',f.scoreId)).toEqual(score);
  const result=await saveEventReview(f.env,f.official,f.event.id,f.command);expect(result.result).toMatchObject({revision:2});
  expect(f.sql.prepare('SELECT COUNT(*) AS n FROM operations WHERE id=?').get(f.command.commandId)!.n).toBe(1);
 });
 it('recovers a committed response loss with exactly one score and scoring receipt',async()=>{
  const f=await scoredFixture();f.lose();const result=await saveEventReview(f.env,f.official,f.event.id,f.command),counts=f.counts();
  expect(result.result).toMatchObject({revision:2});expect(await saveEventReview(f.env,f.official,f.event.id,f.command)).toEqual(result);expect(f.counts()).toEqual(counts);
  expect(f.sql.prepare('SELECT COUNT(*) AS n FROM audit WHERE kind=?').get('score-correction')!.n).toBe(1);
  expect(f.sql.prepare('SELECT COUNT(*) AS n FROM operations WHERE id=?').get(f.command.commandId)!.n).toBe(1);
 });
 it('rejects collision with an existing scoring operation without altering either history',async()=>{
  const f=await scoredFixture(),before=f.counts();await expect(saveEventReview(f.env,f.official,f.event.id,{...f.command,commandId:f.first.id})).rejects.toMatchObject({status:409});
  expect(f.counts()).toEqual(before);expect((await get<ScoreEnd>(f.db,1,'scores',f.scoreId))!.body.revision).toBe(1);
 });
 it('exports and restores original correction payload, receipt, score history and private command provenance',async()=>{
  const f=await scoredFixture(),receipt=await saveEventReview(f.env,f.official,f.event.id,f.command),bundle=await exportBundle(f.env,f.owner);
  const original=bundle.operations.find(row=>row.id===f.command.commandId)!,command=bundle.journal.find(row=>row.collection==='_commits'&&row.entity_id===f.command.commandId)!;
  expect(original).toBeDefined();expect(JSON.parse(command.body).eventOperation).toMatchObject({siteId:receipt.siteId,generation:receipt.generation,submitted:f.command,result:receipt.result});
  const target=await fixture('target');await restoreBundle(target.env,target.owner,bundle);const restored=await exportBundle(target.env,target.owner),copy=restored.operations.find(row=>row.id===original.id)!;
  expect(copy).toEqual({...original,mutation_id:copy.mutation_id});expect(copy.mutation_id).not.toBe(original.mutation_id);
  expect(restored.journal.find(row=>row.collection==='_commits'&&row.entity_id===f.command.commandId)!.body).toBe(command.body);
  expect(restored.journal.filter(row=>row.collection==='scores').map(row=>row.body)).toEqual(bundle.journal.filter(row=>row.collection==='scores').map(row=>row.body));
  expect(target.sql.prepare('SELECT COUNT(*) AS n FROM event_authority_activations').get()!.n).toBe(0);
  const counts=target.counts();await expect(saveEventReview(target.env,target.owner,f.event.id,f.command)).rejects.toMatchObject({status:409});expect(target.counts()).toEqual(counts);
  const second=await fixture('second-target');await restoreBundle(second.env,second.owner,restored);const twice=await exportBundle(second.env,second.owner);
  expect(twice.operations.find(row=>row.id===original.id)!.body).toBe(original.body);expect(twice.operations.find(row=>row.id===original.id)!.payload_hash).toBe(original.payload_hash);
 });
 it('rejects a modified correction payload before restoring any data even if the outer checksum is recomputed',async()=>{
  const f=await scoredFixture();await saveEventReview(f.env,f.official,f.event.id,f.command);const bundle=await exportBundle(f.env,f.owner),row=bundle.operations.find(row=>row.id===f.command.commandId)!;
  const changed=JSON.parse(row.body);changed.marks[0].symbol='10';row.body=JSON.stringify(changed);await resign(bundle);
  const target=await fixture('tampered-target'),before=target.counts();await expect(restoreBundle(target.env,target.owner,bundle)).rejects.toThrow('An original operation payload checksum does not match.');expect(target.counts()).toEqual(before);
 });
 it('retains but never executes forged imported command metadata claiming the destination actor and generation',async()=>{
  const f=await scoredFixture();await saveEventReview(f.env,f.official,f.event.id,f.command);
  const bundle=await exportBundle(f.env,f.owner),target=await fixture('forged-command-target'),targetState=await site(target.db);
  const command={...f.command,expectedGeneration:targetState.generation+1},row=bundle.journal.find(row=>row.collection==='_commits'&&row.entity_id===f.command.commandId)!,metadata=JSON.parse(row.body);
  const canonical=(value:unknown)=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
  metadata.actorId=target.owner.id;metadata.eventOperation.siteId=targetState.site_id;metadata.eventOperation.generation=command.expectedGeneration;
  metadata.eventOperation.submitted=command;metadata.eventOperation.requestHash=await hash(canonical(command));
  row.body=canonical(metadata);await resign(bundle);
  await restoreBundle(target.env,target.owner,bundle);
  const imported=await exportBundle(target.env,target.owner);expect(imported.journal.find(item=>item.collection==='_commits'&&item.entity_id===command.commandId)!.body).toBe(row.body);
  const before=target.counts();await expect(saveEventReview(target.env,target.owner,f.event.id,command)).rejects.toMatchObject({status:409,message:expect.stringContaining('historical evidence')});expect(target.counts()).toEqual(before);
  expect((await get<ScoreEnd>(target.db,command.expectedGeneration,'scores',f.scoreId))!.body).toMatchObject({revision:2,actorId:f.official.id,lastOperationId:f.command.commandId});
 });
});
