import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {compareEnds} from '../src/domain/scoring';
import {scoreRecordKey,type Entry,type Grant,type LaneVisit,type Round,type ScoreEnd,type ScoreOperation,type User} from '../src/domain/types';
import {commit,get,list,site,type Change,type Env} from '../src/server/db';
import {receive} from '../src/server/operations';
import {prepareOrderRecords} from '../src/server/shooting-order';
import type {OrderRecord} from '../src/domain/shooting-order';
import {validateScoreOrderHistory} from '../src/server/shooting-order-portability';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});
async function fixture(count=2,withVisits=true,withRound=true){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let hook:(()=>Promise<void>)|undefined,barrier:{remaining:number;wait:Promise<void>;release:()=>void}|undefined;
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit exceeded');return new Statement(this.query,values);}
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
  async all(){return {success:true,results:sql.prepare(this.query).all(...this.values)};}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
  // Hold writers after all reads/validation, immediately before the atomic marker.
  const gate=barrier;if(gate){if(--gate.remaining===0){barrier=undefined;gate.release();}await gate.wait;}
  const before=hook;hook=undefined;if(before)await before();
  sql.exec('BEGIN');try{const result=statements.map(statement=>({meta:{changes:Number(sql.prepare(statement.query).run(...statement.values).changes)}}));sql.exec('COMMIT');return result;}catch(error){sql.exec('ROLLBACK');throw error;}
 }} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@fixture.test',roles:['admin']};
 const actors:User[]=Array.from({length:count},(_,i)=>({id:'keeper-'+i,name:'Keeper '+i,email:`keeper-${i}@fixture.test`,roles:['scorer']}));
 for(const user of [owner,...actors])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 const sample=createSampleData('concurrent'),event={...sample.events[0],status:'active' as const,recordPolicy:'single' as const},preset={...sample.presets[0],ends:4,arrowsPerEnd:1};
 const entries:Entry[]=actors.map((_,i)=>({...sample.entries[0],id:'entry-'+i,archerId:'person-'+i,archerNumber:String(i+1),groupId:null,laneId:null,status:'accepted'}));
 const round:Round={id:event.id,eventId:event.id,name:'Prepared round',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',sealedAt:'2026-11-21T00:00:00.000Z',policyDeclarations:[{id:'policy',policy:'single',kind:'initial',actorId:owner.id,effectiveAt:'2026-11-21T00:00:00.000Z',scope:'whole-round'}]};
 const grants:Grant[]=actors.map((actor,i)=>({id:'grant-'+i,eventId:event.id,roundId:withRound?round.id:undefined,policyDeclarationId:withRound?'policy':undefined,userId:actor.id,keeperId:actor.id,keeperName:actor.name,entryIds:[entries[i].id],slot:'A',mode:'digital',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}));
 const visits:LaneVisit[]=entries.map((entry,i)=>({id:'visit-'+i,eventId:event.id,roundId:round.id,entryId:entry.id,groupId:null,laneId:null,firstEnd:1,lastEnd:null,sequence:1,distance:18,unit:'m',face:'40 cm',setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber},at:'2026-11-21T00:00:00.000Z',actorId:owner.id,kind:'visit'}));
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await save([{collection:'events',id:event.id,before:null,body:event},...(withRound?[{collection:'rounds',id:round.id,before:null,body:round}]:[]),{collection:'presets',id:`${preset.id}@${preset.version}`,before:null,body:preset},...entries.map(body=>({collection:'entries',id:body.id,before:null,body})),...grants.map(body=>({collection:'grants',id:body.id,before:null,body})),...(withVisits?visits.map(body=>({collection:'laneVisits',id:body.id,before:null,body})):[])]);
 const state=await site(db);
 const command=(index=0,patch:Partial<ScoreOperation>={}):ScoreOperation=>({id:crypto.randomUUID(),siteId:state.site_id,generation:1,deviceId:'device-'+index,eventId:event.id,roundId:withRound?round.id:undefined,policyDeclarationId:withRound?'policy':undefined,entryId:entries[index].id,grantId:grants[index].id,keeperId:actors[index].id,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:[{id:'arrow',symbol:'9'}],orderKnown:false,outOfOrder:false,source:'digital',kind:'marks',clientAt:'1900-01-01T00:00:00.000Z',...(withVisits?{laneVisitId:visits[index].id}:{}),...patch});
 const edit=async(collection:string,id:string,patch:Record<string,unknown>)=>{const before=await get<Record<string,unknown>>(db,1,collection,id);expect(before).not.toBeNull();await save([{collection,id,before,body:{...before!.body,...patch}}]);};
 const hold=(writers:number)=>{let release!:()=>void;const wait=new Promise<void>(resolve=>{release=resolve;});barrier={remaining:writers,wait,release};};
 const countRows=(table:string)=>Number(sql.prepare('SELECT COUNT(*) n FROM '+table).get()!.n);
 return {sql,db,env,owner,actors,entries,event,preset,round,grants,visits,command,save,edit,hold,countRows,beforeCommit:(action:()=>Promise<void>)=>{hook=action;}};
}

async function selfScoringFixture(){
 const f=await fixture(1),actor=f.actors[0],entry=f.entries[0];
 f.sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,1,1)').run(actor.id,actor.name,actor.email);
 f.sql.prepare('INSERT INTO archer_profiles(generation,user_id,person_id,code) VALUES(1,?,?,?)').run(actor.id,entry.archerId,'CAE734');
 await f.save([{collection:'people',id:entry.archerId,before:null,body:{id:entry.archerId,name:actor.name,guardianIds:[actor.id],coachIds:[],bowTypes:[],fields:{}}}]);
 await f.edit('events',f.event.id,{allowSelfScoring:true});
 return {...f,actor,entry};
}

describe('temporary self-scoring',()=>{
 it('rejects old ordinary grants to a linked archer, including scores captured before the link',async()=>{
  const f=await selfScoringFixture();
  expect(await receive(f.env,f.actor,f.command())).toMatchObject({status:'rejected'});
  expect(await list(f.db,1,'scores')).toHaveLength(0);
 });
 it.each(['policy','link','profile','membership'] as const)('rechecks the %s in the score transaction and preserves prior authorship',async cause=>{
  const f=await selfScoringFixture();
  await f.edit('grants',f.grants[0].id,{selfScoring:true});
  const first=f.command(),later=f.command(0,{end:2});
  expect(await receive(f.env,f.actor,first)).toMatchObject({status:'received',revision:1});
  f.beforeCommit(async()=>{
   if(cause==='link')await f.edit('people',f.entry.archerId,{guardianIds:[]});
   if(cause==='policy')await f.edit('events',f.event.id,{allowSelfScoring:false});
   if(cause==='profile')f.sql.prepare('DELETE FROM archer_profiles WHERE user_id=?').run(f.actor.id);
   if(cause==='membership')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.actor.id);
  });
  expect(await receive(f.env,f.actor,later)).toMatchObject({status:'blocked',retry:'concurrent-change'});
  if(cause!=='membership')expect(await receive(f.env,f.actor,later)).toMatchObject({status:'rejected'});
  expect(await list(f.db,1,'scores')).toHaveLength(1);
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(first)))?.body).toMatchObject({revision:1,keeperId:f.actor.id,actorId:f.actor.id,lastOperationId:first.id});
  expect(await receive(f.env,f.actor,first)).toMatchObject({status:'duplicate'});
 });
});

describe('record-scoped digital score concurrency',()=>{
 it('blocks a pending declaration, then retains its exact original reference through edits and later settings',async()=>{
  const f=await fixture(1);
  const pending=f.command(0,{orderDeclaration:{recordId:'pending-record',declarationId:crypto.randomUUID()}});
  expect(await receive(f.env,f.actors[0],pending)).toMatchObject({status:'blocked',retry:'declaration-pending'});
  expect(f.countRows('operations')).toBe(0);
  const changes=await prepareOrderRecords(f.db,await site(f.db),f.grants[0],f.owner);
  expect(changes).toHaveLength(1);
  await f.save(changes);
  const record=changes[0].body as OrderRecord,ref={recordId:record.id,declarationId:record.history[0].id};
  const first={...pending,orderDeclaration:ref};
  expect(await receive(f.env,f.actors[0],first)).toMatchObject({status:'received',revision:1});
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(first)))!.body.orderDeclaration).toEqual(ref);
  const edit=f.command(0,{id:'retained-edit',baseRevision:1,predecessorId:first.id,orderDeclaration:{declarationId:ref.declarationId,recordId:ref.recordId},marks:[{id:'arrow',symbol:'10'}]});
  expect(await receive(f.env,f.actors[0],edit)).toMatchObject({status:'received',revision:2});
  const changed=f.command(0,{id:'wrong-ref',baseRevision:2,predecessorId:edit.id,orderDeclaration:{recordId:record.id,declarationId:crypto.randomUUID()}});
  expect(await receive(f.env,f.actors[0],changed)).toMatchObject({status:'rejected'});
  const changedKnown=f.command(0,{id:'wrong-known',baseRevision:2,predecessorId:edit.id,orderDeclaration:ref,orderKnown:true});
  expect(await receive(f.env,f.actors[0],changedKnown)).toMatchObject({status:'rejected'});
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(first)))!.body).toMatchObject({revision:2,orderKnown:false,orderDeclaration:ref});
 });
 it('accepts a retained declaration even after a newer declaration supersedes it',async()=>{
  const f=await fixture(1),changes=await prepareOrderRecords(f.db,await site(f.db),f.grants[0],f.owner);
  await f.save(changes);
  const record=changes[0].body as OrderRecord,older={recordId:record.id,declarationId:record.history[0].id};
  const changeId=crypto.randomUUID(),next:OrderRecord={...record,revision:2,history:[...record.history,{id:changeId,revision:2,firstEnd:2,enabled:true,actorId:f.actors[0].id,at:new Date().toISOString(),kind:'change',commandId:changeId}]};
  await f.save([{collection:'orderRecords',id:record.id,before:await get(f.db,1,'orderRecords',record.id),body:next}]);
  const offline=f.command(0,{end:2,orderDeclaration:older,orderKnown:false});
  expect(await receive(f.env,f.actors[0],offline)).toMatchObject({status:'received'});
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(offline)))!.body.orderDeclaration).toEqual(older);
  const future=f.command(0,{end:3,orderDeclaration:{recordId:record.id,declarationId:next.history[1].id},orderKnown:false});
  expect(await receive(f.env,f.actors[0],future)).toMatchObject({status:'rejected'});
 });
 it('does not commit a score if its captured declaration vanishes before the atomic guard',async()=>{
  const f=await fixture(1),changes=await prepareOrderRecords(f.db,await site(f.db),f.grants[0],f.owner);
  await f.save(changes);
  const record=changes[0].body as OrderRecord,op=f.command(0,{orderDeclaration:{recordId:record.id,declarationId:record.history[0].id}});
  f.beforeCommit(async()=>{f.sql.prepare("UPDATE aggregates SET deleted=1 WHERE collection='orderRecords' AND id=?").run(record.id);});
  expect(await receive(f.env,f.actors[0],op)).toMatchObject({status:'blocked',retry:'concurrent-change'});
  expect(f.countRows('operations')).toBe(0);
  expect(await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(op))).toBeNull();
 });
 it('rejects forged score references on restore and allows a reasoned known-order correction',async()=>{
  const f=await fixture(1),changes=await prepareOrderRecords(f.db,await site(f.db),f.grants[0],f.owner);
  await f.save(changes);
  const record=changes[0].body as OrderRecord,op=f.command(0,{orderDeclaration:{recordId:record.id,declarationId:record.history[0].id}});
  expect(await receive(f.env,f.actors[0],op)).toMatchObject({status:'received'});
  type Row={seq:number;mutation_id:string;collection:string;entity_id:string;version:number;body:string;deleted:number;at:string};
  const rows=f.sql.prepare('SELECT seq,mutation_id,collection,entity_id,version,body,deleted,at FROM journal ORDER BY seq').all() as unknown as Row[];
  const operations=f.sql.prepare('SELECT id,mutation_id,body,status FROM operations').all() as unknown as {id:string;mutation_id:string;body:string;status:string}[];
  const scoreRow=rows.find(row=>row.collection==='scores')!,score=JSON.parse(scoreRow.body) as ScoreEnd;
  expect(()=>validateScoreOrderHistory(rows,[],operations)).not.toThrow();
  const forged={...score,orderDeclaration:{recordId:record.id,declarationId:crypto.randomUUID()}};
  expect(()=>validateScoreOrderHistory(rows.map(row=>row===scoreRow?{...row,body:JSON.stringify(forged)}:row),[],operations)).toThrow();
  expect(()=>validateScoreOrderHistory(rows,[],operations.map(item=>({...item,body:JSON.stringify({...op,orderDeclaration:undefined})})))).toThrow();
  const corrected={...score,revision:2,lastOperationId:'reviewed-correction',orderKnown:true};
  const correctionRow={...scoreRow,seq:rows.at(-1)!.seq+1,mutation_id:'reviewed-correction',version:2,body:JSON.stringify(corrected)};
  const audit={mutation_id:'reviewed-correction',kind:'score-correction',entry_id:score.entryId,before_json:JSON.stringify(score),after_json:JSON.stringify(corrected),reason:'Reviewed the original shooting order.'};
  const correctedOperation={id:'reviewed-correction',mutation_id:'reviewed-correction',body:JSON.stringify({kind:'correction',reason:audit.reason}),status:'received'};
  expect(()=>validateScoreOrderHistory([...rows,correctionRow],[audit],[...operations,correctedOperation])).not.toThrow();
  expect(()=>validateScoreOrderHistory([...rows,correctionRow],[{...audit,reason:null}],[...operations,correctedOperation])).toThrow();
 });
 it('receives fifty prepared independent writers on their first attempt at one shared site revision',async()=>{
  const f=await fixture(50),commands=f.actors.map((_,i)=>f.command(i));f.hold(50);
  const receipts=await Promise.all(commands.map((op,i)=>receive(f.env,f.actors[i],op)));
  expect(receipts.map(receipt=>receipt.status)).toEqual(Array(50).fill('received'));
  const scores=await list<ScoreEnd>(f.db,1,'scores');expect(scores).toHaveLength(50);expect(new Set(scores.map(score=>score.actorId)).size).toBe(50);expect(f.countRows('operations')).toBe(50);expect(f.countRows('audit')).toBe(50);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM journal WHERE collection='scores'").get()!.n).toBe(50);
  for(const op of commands)expect(scores.find(score=>score.id===scoreRecordKey(op))).toMatchObject({lastOperationId:op.id,revision:1,marks:op.marks,keeperId:op.keeperId,actorId:op.keeperId,laneVisitId:op.laneVisitId});
 });
 it('receives different ends of one entry without unrelated revision retries',async()=>{
  const f=await fixture(),commands=[f.command(),f.command(0,{end:2})];f.hold(2);
  expect((await Promise.all(commands.map(op=>receive(f.env,f.actors[0],op)))).map(receipt=>receipt.status)).toEqual(['received','received']);expect(await list(f.db,1,'scores')).toHaveLength(2);
 });
 it('keeps same-record alternatives, then returns their original conflict and duplicate receipts',async()=>{
  const f=await fixture(),commands=[f.command(),f.command(0,{marks:[{id:'arrow',symbol:'8'}]})];f.hold(2);
  const receipts=await Promise.all(commands.map(op=>receive(f.env,f.actors[0],op))),winner=receipts.findIndex(receipt=>receipt.status==='received'),loser=1-winner;
  expect(receipts.map(receipt=>receipt.status).sort()).toEqual(['blocked','received']);
  expect(await receive(f.env,f.actors[0],commands[loser])).toMatchObject({status:'conflict'});
  const before=[f.countRows('operations'),f.countRows('audit'),f.countRows('journal')];
  expect(await receive(f.env,f.actors[0],commands[loser])).toMatchObject({status:'conflict'});expect(await receive(f.env,f.actors[0],commands[winner])).toMatchObject({status:'duplicate',revision:1});
  expect([f.countRows('operations'),f.countRows('audit'),f.countRows('journal')]).toEqual(before);expect(before.slice(0,2)).toEqual([2,2]);
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(commands[0])))!.body).toMatchObject({lastOperationId:commands[winner].id,marks:commands[winner].marks,revision:1,conflict:true});
 });
 it('commits an identical concurrent command once and rejects changed bodies or actors',async()=>{
  const f=await fixture(),op=f.command();f.hold(2);
  expect((await Promise.all([receive(f.env,f.actors[0],op),receive(f.env,f.actors[0],op)])).map(receipt=>receipt.status).sort()).toEqual(['duplicate','received']);
  expect(await receive(f.env,f.actors[0],{...op,marks:[{id:'arrow',symbol:'8'}]})).toMatchObject({status:'rejected'});expect(await receive(f.env,f.actors[1],op)).toMatchObject({status:'rejected'});
  expect(f.countRows('operations')).toBe(1);expect(f.countRows('audit')).toBe(1);expect(await list(f.db,1,'scores')).toHaveLength(1);
 });
 it('applies a stable-ID deletion as an audited exact-head score mutation',async()=>{
  const f=await fixture(),first=f.command();expect(await receive(f.env,f.actors[0],first)).toMatchObject({status:'received',revision:1});
  const deletion=f.command(0,{id:'delete-one',kind:'delete',baseRevision:1,predecessorId:first.id,marks:[]});
  expect(await receive(f.env,f.actors[0],deletion)).toMatchObject({status:'received',revision:2});
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(first)))!.body).toMatchObject({marks:[],revision:2,lastOperationId:'delete-one'});
  expect(f.countRows('operations')).toBe(2);expect(f.countRows('audit')).toBe(2);expect(f.sql.prepare('SELECT kind FROM audit WHERE kind=?').get('score-delete')).toBeTruthy();
  expect(await receive(f.env,f.actors[0],deletion)).toMatchObject({status:'duplicate',revision:2});expect(f.countRows('audit')).toBe(2);
 });
 it('sequences only existing stable IDs while preserving flags and written total',async()=>{
  const f=await fixture();await f.edit('presets',`${f.preset.id}@${f.preset.version}`,{arrowsPerEnd:2});
  const first=f.command(0,{marks:[{id:'a',symbol:'9'},{id:'b',symbol:'8'}],orderKnown:true,writtenTotal:17});
  expect(await receive(f.env,f.actors[0],first)).toMatchObject({status:'received',revision:1});
  const sequence=f.command(0,{id:'sequence-one',kind:'sequence',baseRevision:1,predecessorId:first.id,marks:[{id:'b',symbol:'8'},{id:'a',symbol:'9'}],orderKnown:true,writtenTotal:17});
  expect(await receive(f.env,f.actors[0],sequence)).toMatchObject({status:'received',revision:2});
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(first)))!.body).toMatchObject({marks:sequence.marks,orderKnown:true,outOfOrder:false,writtenTotal:17,revision:2});
  expect(f.sql.prepare('SELECT kind FROM audit WHERE kind=?').get('score-sequence')).toBeTruthy();
 });
 it('retains a stale delete as a conflict before validating it against the new head',async()=>{
  const f=await fixture(),first=f.command();expect(await receive(f.env,f.actors[0],first)).toMatchObject({status:'received'});
  const current=f.command(0,{id:'head-two',baseRevision:1,predecessorId:first.id,marks:[{id:'arrow',symbol:'8'}]});expect(await receive(f.env,f.actors[0],current)).toMatchObject({status:'received',revision:2});
  const stale=f.command(0,{id:'stale-delete',kind:'delete',baseRevision:1,predecessorId:first.id,marks:[]});
  expect(await receive(f.env,f.actors[0],stale)).toMatchObject({status:'conflict'});
  expect(await receive(f.env,f.actors[0],stale)).toMatchObject({status:'conflict'});
  const stored=f.sql.prepare('SELECT body,status FROM operations WHERE id=?').get('stale-delete') as {body:string;status:string};
  expect(JSON.parse(stored.body)).toMatchObject({kind:'delete',marks:[]});expect(stored.status).toBe('conflict');
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(first)))!.body).toMatchObject({marks:[{id:'arrow',symbol:'8'}],revision:2,conflict:true});
 });
 it('rejects symbol edits in a delete and does not mutate the received head',async()=>{
  const f=await fixture(2);await f.edit('presets',`${f.preset.id}@${f.preset.version}`,{arrowsPerEnd:2});
  const first=f.command(0,{marks:[{id:'a',symbol:'9'},{id:'b',symbol:'8'}]});expect(await receive(f.env,f.actors[0],first)).toMatchObject({status:'received'});
  const deletion=f.command(0,{id:'bad-delete',kind:'delete',baseRevision:1,predecessorId:first.id,marks:[{id:'a',symbol:'10'}]});
  expect(await receive(f.env,f.actors[0],deletion)).toMatchObject({status:'rejected'});
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(first)))!.body).toMatchObject({marks:first.marks,revision:1,lastOperationId:first.id});
 });
 it('keeps independent score agreement through reorder, then withholds agreement after deletion',async()=>{
  const f=await fixture();await f.edit('presets',`${f.preset.id}@${f.preset.version}`,{arrowsPerEnd:2});
  await f.edit('rounds',f.round.id,{policyDeclarations:f.round.policyDeclarations.map(item=>({...item,policy:'double' as const}))});
  await f.edit('grants',f.grants[1].id,{entryIds:[f.entries[0].id],slot:'B'});
  const a=f.command(0,{marks:[{id:'a-9',symbol:'9'},{id:'a-8',symbol:'8'}],orderKnown:true}),b=f.command(1,{entryId:f.entries[0].id,slot:'B',laneVisitId:f.visits[0].id,marks:[{id:'b-9',symbol:'9'},{id:'b-8',symbol:'8'}],orderKnown:true});
  expect(await receive(f.env,f.actors[0],a)).toMatchObject({status:'received',revision:1});expect(await receive(f.env,f.actors[1],b)).toMatchObject({status:'received',revision:1});
  const aKey=scoreRecordKey(a),bKey=scoreRecordKey(b),partner=(await get<ScoreEnd>(f.db,1,'scores',bKey))!.body,comparisonPreset={...f.preset,arrowsPerEnd:2};
  const firstComparison=compareEnds((await get<ScoreEnd>(f.db,1,'scores',aKey))!.body,partner,comparisonPreset);
  expect(firstComparison).toMatchObject({status:'agreed',scoreAgrees:true,orderAgrees:true});
  const sequence=f.command(0,{id:'keeper-a-sequence',kind:'sequence',baseRevision:1,predecessorId:a.id,marks:[{id:'a-8',symbol:'8'},{id:'a-9',symbol:'9'}],orderKnown:true});
  expect(await receive(f.env,f.actors[0],sequence)).toMatchObject({status:'received',revision:2});
  const reordered=(await get<ScoreEnd>(f.db,1,'scores',aKey))!.body;
  expect(compareEnds(reordered,(await get<ScoreEnd>(f.db,1,'scores',bKey))!.body,comparisonPreset)).toMatchObject({status:'agreed',scoreAgrees:true,orderAgrees:false});
  expect((await get<ScoreEnd>(f.db,1,'scores',bKey))!.body).toEqual(partner);
  const deletion=f.command(0,{id:'keeper-a-delete',kind:'delete',baseRevision:2,predecessorId:sequence.id,marks:[{id:'a-8',symbol:'8'}],orderKnown:true});
  expect(await receive(f.env,f.actors[0],deletion)).toMatchObject({status:'received',revision:3});
  const partial=(await get<ScoreEnd>(f.db,1,'scores',aKey))!.body;
  expect(partial.marks).toEqual([{id:'a-8',symbol:'8'}]);expect(partial.revision).toBe(3);
  expect(compareEnds(partial,(await get<ScoreEnd>(f.db,1,'scores',bKey))!.body,comparisonPreset)).toMatchObject({status:'awaiting',scoreAgrees:null,orderAgrees:null});
  expect((await get<ScoreEnd>(f.db,1,'scores',bKey))!.body).toEqual(partner);
  expect(f.sql.prepare('SELECT COUNT(*) AS n FROM journal WHERE collection=? AND entity_id=?').get('scores',aKey)).toEqual({n:3});
  await f.edit('rounds',f.round.id,{status:'closed'});
  const afterClose=f.command(0,{id:'closed-sequence',kind:'sequence',baseRevision:3,predecessorId:deletion.id,marks:partial.marks,orderKnown:true});
  expect(await receive(f.env,f.actors[0],afterClose)).toMatchObject({status:'rejected'});
  expect((await get<ScoreEnd>(f.db,1,'scores',aKey))!.body).toEqual(partial);
 });
 it.each(['successor','fork','empty','replacement','edited'] as const)('blocks a %s lane-history race atomically',async kind=>{
  const f=await fixture(2,kind!=='empty'),op=f.command(0,{end:2});
  f.beforeCommit(async()=>{
   if(kind==='edited'){await f.edit('laneVisits',f.visits[0].id,{face:'60 cm'});return;}
   const next:LaneVisit={...f.visits[0],id:'new-visit',...(kind==='successor'?{firstEnd:2,sequence:2,previousVisitId:f.visits[0].id}:{})};
   const removed=kind==='replacement'?[{collection:'laneVisits',id:f.visits[0].id,before:await get(f.db,1,'laneVisits',f.visits[0].id),body:f.visits[0],deleted:true}]:[];
   await f.save([...removed,{collection:'laneVisits',id:next.id,before:null,body:next}]);
  });
  expect(await receive(f.env,f.actors[0],op)).toMatchObject({status:'blocked'});expect(await list(f.db,1,'scores')).toEqual([]);expect(f.countRows('operations')).toBe(0);
 });
 it.each(['entry','round','event'] as const)('ignores an inserted visit in an unrelated %s scope',async boundary=>{
  const f=await fixture(),op=f.command();
  f.beforeCommit(async()=>{const next:LaneVisit={...f.visits[boundary==='entry'?1:0],id:'unrelated',...(boundary==='round'?{roundId:'another-round'}:{}),...(boundary==='event'?{eventId:'another-event'}:{})};await f.save([{collection:'laneVisits',id:next.id,before:null,body:next}]);});
  expect(await receive(f.env,f.actors[0],op)).toMatchObject({status:'received'});
 });
 it.each(['grant','entry','event','round','policy','preset','member','roles','session','generation'] as const)('still blocks a changed %s at the atomic commit',async boundary=>{
  const f=await fixture(),op=f.command(),actor=f.actors[0] as User&{sessionId?:string};
  if(boundary==='session'){
   actor.sessionId='session';f.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(actor.id,actor.name,actor.email,0,0);
   f.sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run('session',4070908800000,'synthetic',0,0,actor.id);
  }
  f.beforeCommit(async()=>{
   if(boundary==='grant')await f.edit('grants',f.grants[0].id,{revoked:true});
   else if(boundary==='entry')await f.edit('entries',f.entries[0].id,{status:'withdrawn'});
   else if(boundary==='event')await f.edit('events',f.event.id,{status:'closed'});
   else if(boundary==='round')await f.edit('rounds',f.round.id,{status:'closed'});
   else if(boundary==='policy')await f.edit('rounds',f.round.id,{policyDeclarations:[...f.round.policyDeclarations,{...f.round.policyDeclarations[0],id:'ruling',kind:'ruling',policy:'double',reason:'Changed rule'}]});
   else if(boundary==='preset')await f.edit('presets',`${f.preset.id}@${f.preset.version}`,{arrowsPerEnd:2});
   else if(boundary==='member')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(actor.id);
   else if(boundary==='roles')f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('["participant"]',actor.id);
   else if(boundary==='session')f.sql.prepare('DELETE FROM "session" WHERE id=?').run(actor.sessionId!);
   else f.sql.prepare('UPDATE site SET generation=2 WHERE id=1').run();
  });
  expect(await receive(f.env,actor,op)).toMatchObject({status:'blocked'});expect(f.countRows('operations')).toBe(0);expect(await list(f.db,1,'scores')).toEqual([]);
 });
 it.each(['unsealed','absent'] as const)('still serializes an %s round before allowing disjoint subsequent records',async kind=>{
  const f=await fixture(2,true,kind!=='absent');if(kind==='unsealed')await f.edit('rounds',f.round.id,{sealedAt:undefined});const commands=[f.command(),f.command(1)];f.hold(2);
  const receipts=await Promise.all(commands.map((op,i)=>receive(f.env,f.actors[i],op)));
  expect(receipts.map(receipt=>receipt.status).sort()).toEqual(['blocked','received']);const blocked=receipts.findIndex(receipt=>receipt.status==='blocked');
  expect(await receive(f.env,f.actors[blocked],commands[blocked])).toMatchObject({status:'received'});expect((await get<Round>(f.db,1,'rounds',f.round.id))!.body.sealedAt).toBeTruthy();expect(await list(f.db,1,'scores')).toHaveLength(2);
 });
 it('quarantines a conflicting transcription without changing either record, while the digital keeper and a separate scribe can score',async()=>{
  const f=await fixture(3),[digital,partner,scribe]=f.actors,entryId=f.entries[0].id;
  await f.edit('rounds',f.round.id,{policyDeclarations:[{...f.round.policyDeclarations[0],policy:'double'}]});
  const paper:Grant={...f.grants[0],id:'old-transcription',slot:'B',keeperId:partner.id,keeperName:partner.name,mode:'paper'};
  const independent:Grant={...paper,id:'independent',userId:scribe.id};
  await f.save([{collection:'grants',id:paper.id,before:null,body:paper},{collection:'grants',id:independent.id,before:null,body:independent},
   {collection:'evidence',id:'paper',before:null,body:{id:'paper',kind:'scorecard',eventId:f.event.id,roundId:f.round.id,slot:'B',hash:'other-paper',pages:[{page:1,status:'bound',entryId}]}}]);
  const transcribe=(grant:Grant)=>f.command(0,{source:'paper',grantId:grant.id,keeperId:grant.keeperId,slot:'B',evidenceId:'paper',evidencePage:1});
  const denied=transcribe(paper),result=await receive(f.env,digital,denied);
  expect(result).toMatchObject({status:'rejected',reason:expect.stringContaining('other record')});
  expect(await receive(f.env,digital,denied)).toEqual(result);
  expect(await list(f.db,1,'scores')).toEqual([]);
  expect(await receive(f.env,digital,f.command())).toMatchObject({status:'received'});
  expect(await receive(f.env,scribe,transcribe(independent))).toMatchObject({status:'received'});
  expect(await receive(f.env,digital,transcribe(paper))).toMatchObject({status:'rejected'});
  const scores=await list<ScoreEnd>(f.db,1,'scores');expect(scores).toHaveLength(2);
  expect(scores.find(score=>score.slot==='B')).toMatchObject({actorId:scribe.id,keeperId:partner.id,revision:1});
  expect(scores.some(score=>score.conflict)).toBe(false);
 });
 it('retains the wider guard for paper reads and stale-record conflicts',async()=>{
  const paper=await fixture();await paper.edit('grants',paper.grants[0].id,{mode:'paper'});
  await paper.save([{collection:'evidence',id:'paper',before:null,body:{id:'paper',kind:'scorecard',eventId:paper.event.id,roundId:paper.round.id,slot:'A',hash:'canonical-paper',pages:[{page:1,status:'bound',entryId:paper.entries[0].id}]}}]);
  paper.beforeCommit(async()=>{expect(await receive(paper.env,paper.actors[1],paper.command(1))).toMatchObject({status:'received'});});
  expect(await receive(paper.env,paper.actors[0],paper.command(0,{source:'paper',evidenceId:'paper',evidencePage:1}))).toMatchObject({status:'blocked'});
  const conflict=await fixture(),first=conflict.command();expect(await receive(conflict.env,conflict.actors[0],first)).toMatchObject({status:'received'});
  const stale=conflict.command();conflict.beforeCommit(async()=>{expect(await receive(conflict.env,conflict.actors[1],conflict.command(1))).toMatchObject({status:'received'});});
  expect(await receive(conflict.env,conflict.actors[0],stale)).toMatchObject({status:'blocked'});expect(await receive(conflict.env,conflict.actors[0],stale)).toMatchObject({status:'conflict'});
 });
});
