import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {Grant,OperationReceipt,ScoreOperation,User} from '../src/domain/types';
import * as authentication from '../src/server/auth';
import {hash,type Env} from '../src/server/db';
import {app} from '../src/server/index';
import {receive} from '../src/server/operations';
import {operation} from '../src/server/validation';

const databases:DatabaseSync[]=[];
afterEach(()=>{
 vi.restoreAllMocks();
 for(const database of databases.splice(0))database.close();
});

function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql','0012_publication_reviews.sql','0017_archer_profiles.sql','0019_account_score_heads.sql']){
  sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 }
 const calls:string[]=[],results:unknown[]=[],paperChecks:string[][]=[];
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){
   if(values.length>100)throw Error('D1 bind limit exceeded.');
   if(this.query.includes("s.entry_id=requested.value")&&this.query.includes("s.collection='scores'")){
    const plan=sql.prepare('EXPLAIN QUERY PLAN '+this.query).all(...values);
    paperChecks.push(plan.map(row=>String(row.detail)));
   }
   return new Statement(this.query,values);
  }
  async first(){
   calls.push(this.query);
   return sql.prepare(this.query).get(...this.values)??null;
  }
  async all(){
   calls.push(this.query);
   const rows=sql.prepare(this.query).all(...this.values);
   results.push(rows);
   return {success:true,results:rows};
  }
 }
 const writesPerBatch:number[]=[];
 let before:(()=>void|Promise<void>)|undefined,after:(()=>void)|undefined;
 const db={
  prepare:(query:string)=>new Statement(query),
  async batch(statements:Statement[]){
   const mutation=statements.some(s=>s.query.includes('INSERT INTO mutations'));
   if(mutation){
    const prior=before;before=undefined;await prior?.();
    writesPerBatch.push(statements.length);
   }
   sql.exec('BEGIN');
   try{
    const writes=statements.map(s=>({success:true,meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));
    sql.exec('COMMIT');
    if(mutation){const later=after;after=undefined;later?.();}
    return writes;
   }catch(error){if(sql.isTransaction)sql.exec('ROLLBACK');throw error;}
  },
 } as unknown as D1Database;
 const env:Env={DB:db,APP_ORIGIN:'https://club.test',BETTER_AUTH_SECRET:crypto.randomUUID(),EVIDENCE:{} as R2Bucket};
 const actor:User={id:'keeper',name:'Keeper',email:'keeper@club.test',roles:['scorer']};
 vi.spyOn(authentication,'currentUser').mockResolvedValue(actor);
 const sample=createSampleData('replay');
 const event={...sample.events[0],status:'active',recordPolicy:'single'};
 const preset=sample.presets[0],entry={...sample.entries[0],laneId:null,groupId:null};
 const grant:Grant={id:'grant',eventId:event.id,userId:actor.id,keeperId:actor.id,keeperName:actor.name,
  entryIds:[entry.id],slot:'A',mode:'digital',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
 sql.exec("UPDATE site SET site_id='local',initialized=1");
 sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(actor.id,JSON.stringify(actor.roles));
 const seed=sql.prepare('INSERT INTO aggregates(generation,collection,id,version,body) VALUES(1,?,?,1,?)');
 seed.run('events',event.id,JSON.stringify(event));
 seed.run('presets',preset.id+'@'+preset.version,JSON.stringify(preset));
 seed.run('entries',entry.id,JSON.stringify(entry));
 seed.run('grants',grant.id,JSON.stringify(grant));

 const command=(id:string):ScoreOperation=>({id,siteId:'local',generation:1,deviceId:'device',eventId:event.id,
  grantId:grant.id,entryId:entry.id,keeperId:actor.id,slot:'A',end:1,baseRevision:0,predecessorId:null,
  marks:[{id:'arrow',symbol:'8'}],source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,clientAt:'2026-11-01T14:00:00.000Z'});
 async function remember(op:ScoreOperation,receipt:OperationReceipt,userId=actor.id){
  const body=JSON.stringify(operation.parse(op));
  sql.prepare('INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at) VALUES(?,?,?,?,?,?,?,?,?)')
   .run(op.generation,op.id,await hash(body),body,JSON.stringify(receipt),receipt.status,op.entryId,userId,op.clientAt);
 }
 const post=(operations:unknown[])=>{
  calls.length=0;results.length=0;
  return app.request('/api/operations',{method:'POST',headers:{Origin:env.APP_ORIGIN!,'Content-Type':'application/json'},
   body:JSON.stringify({operations})},env);
 };
 async function submit(operations:unknown[]){
  const response=await post(operations);
  expect(response.status).toBe(200);
  return (await response.json() as {receipts:OperationReceipt[]}).receipts;
 }
 const serial=async(inputs:unknown[])=>{
  const receipts=[];
  for(const input of inputs)receipts.push(await receive(env,actor,input));
  return receipts;
 };
 function onlyReplay(){
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain('INSERT INTO rate_limits');
  expect(calls[1]).toContain('FROM site');
  expect(calls[1]).toContain('operations');
 }
 return {sql,calls,results,paperChecks,command,remember,post,submit,serial,onlyReplay,writesPerBatch,actor,event,entry,
  beforeCommit:(run:()=>void|Promise<void>)=>{before=run;},afterCommit:(run:()=>void)=>{after=run;}};

}

describe('score batch replays',()=>{
 it('reads each fresh assignment by key and rechecks it on a later upload',async()=>{
  const f=fixture(),first=f.command('first'),second={...f.command('second'),end:2};
  const revoke=f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.revoked',json('true')),version=version+1 WHERE generation=1 AND collection='grants' AND id=?");
  const receipts=await f.submit([first,second]);
  expect(receipts.map(receipt=>receipt.status)).toEqual(['received','received']);
  const reads=f.calls.filter(query=>query.includes("collection='grants'")&&query.includes('UNION ALL'));
  expect(reads).toHaveLength(2);
  const plan=f.sql.prepare('EXPLAIN QUERY PLAN '+reads[0]).all(1,first.grantId,1,first.entryId,1,first.eventId,1,first.eventId);
  expect(plan.filter(row=>String(row.detail).includes('SEARCH aggregates')).length).toBe(4);
  expect(plan.some(row=>String(row.detail).includes('SCAN aggregates'))).toBe(false);
  revoke.run(first.grantId);
  const changed=await f.submit([first,{...second,id:'after-revocation',end:3}]);
  expect(changed.map(receipt=>receipt.status)).toEqual(['duplicate','rejected']);
 });
 it('writes new work serially, then replays received, conflicting and rejected receipts without changing records',async()=>{
  const f=fixture(),a=f.command('first'),conflict=f.command('competing'),rejected={...f.command('outside'),entryId:'unassigned'};
  const initial=await f.submit([a,a,conflict,rejected]);
  expect(initial.map(r=>r.status)).toEqual(['received','duplicate','conflict','rejected']);
  expect(f.results[0]).toEqual([]);
  const changes=f.sql.prepare(`SELECT revision,(SELECT count(*) FROM operations) AS operations,
   (SELECT count(*) FROM journal) AS journal,(SELECT count(*) FROM audit) AS audit FROM site`);
  const before=changes.get();
  const batch=[rejected,conflict,a,conflict,a];
  const expected=await f.serial(batch);
  const replay=await f.submit(batch);
  f.onlyReplay();
  expect(replay).toEqual(expected);
  expect(replay).toEqual([initial[3],initial[2],initial[1],initial[2],initial[1]]);
  expect(changes.get()).toEqual(before);
 });
 it('processes a mixed batch from the beginning and saves each new operation only once',async()=>{
  const f=fixture(),first=f.command('first'),next={...f.command('next'),end:2};
  const [saved]=await f.submit([first]);
  expect(saved.status).toBe('received');
  const batch=[first,next,next,first];
  const receipts=await f.submit(batch);
  expect(f.results[0]).toEqual([]);
  expect(receipts.map(r=>r.status)).toEqual(['duplicate','received','duplicate','duplicate']);
  expect(receipts[2]).toEqual({...receipts[1],status:'duplicate'});
  const replay=await f.submit(batch);
  f.onlyReplay();
  expect(replay).toEqual([receipts[0],receipts[2],receipts[2],receipts[0]]);
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM journal WHERE collection='scores'").get()?.n).toBe(2);
 });
 it('returns 100 normalized operations in request order with a single receipt read',async()=>{
  const f=fixture(),inputs=[];
  for(let n=100;n>0;n--){
   const op=f.command('card-'+n);
   await f.remember(op,{operationId:op.id,status:'received',revision:n});
   inputs.push({...Object.fromEntries(Object.entries(op).reverse()),extra:'ignored'});
  }
  const receipts=await f.submit(inputs);
  f.onlyReplay();
  expect(receipts).toEqual(inputs.map((_,i)=>({operationId:'card-'+(100-i),status:'duplicate',revision:100-i})));
  expect(f.sql.prepare('SELECT count FROM rate_limits').get()?.count).toBe(100);
 });
 it('checks each hash and actor before disclosing a saved outcome, including repeated IDs',async()=>{
  const f=fixture(),a=f.command('own'),b=f.command('other');
  await f.remember(a,{operationId:a.id,status:'received',revision:9});
  await f.remember(b,{operationId:b.id,status:'conflict',conflictingRevision:48,reason:'private-reason'},'different-keeper');
  const inputs=[a,{...a,end:2},b,{...b,end:3},a];
  const expected=await f.serial(inputs);
  const receipts=await f.submit(inputs);
  f.onlyReplay();
  expect(receipts).toEqual(expected);
  expect(receipts.map(r=>r.status)).toEqual(['duplicate','rejected','rejected','rejected','duplicate']);
  expect(receipts[2]).toEqual(receipts[3]);
  expect(receipts[2].reason).toContain('cannot access');
  expect(receipts[1].reason).toContain('different content');
  expect(JSON.stringify([f.results,receipts])).not.toContain('private-reason');
 });
 it('falls back for incomplete batches, malformed inputs and wrong sites or generations',async()=>{
  const f=fixture(),a=f.command('known');
  await f.remember(a,{operationId:a.id,status:'received',revision:1});
  await f.remember({...a,generation:2},{operationId:a.id,status:'conflict',conflictingRevision:9});
  for(const items of [
   [a,{...f.command('new'),grantId:'unknown'}],[a,null],[a,{...a,marks:'8'}],[a,{...a,generation:2}],
   [{...a,generation:2},{...a,generation:2}],[{...a,siteId:'other'},{...a,siteId:'other'}],
  ]){
   const expected=await f.serial(items);
   const actual=await f.submit(items);
   expect(actual).toEqual(expected);
   expect(f.calls.some(sql=>sql.includes('FROM site s LEFT JOIN operations o'))).toBe(true);
   expect(actual.every(r=>r.status!=='conflict')).toBe(true);
  }
  f.sql.exec('UPDATE site SET generation=2');
  const current={...a,generation:2};
  const restored=await f.submit([current,current]);
  f.onlyReplay();
  expect(restored.map(r=>r.conflictingRevision)).toEqual([9,9]);
  expect((await f.submit([a,a])).map(r=>r.status)).toEqual(['rejected','rejected']);
 });
 it('bounds the read in bytes including multiple copies of the same receipt',async()=>{
  const f=fixture(),a=f.command('large');
  const receipt:OperationReceipt={operationId:a.id,status:'rejected',reason:'λ'.repeat(70_000)};
  await f.remember(a,receipt);
  const result=await f.submit([a,a]);
  expect(f.results).toEqual([[]]);
  expect(result).toEqual([receipt,receipt]);
 });
 it('charges every replay before querying it, and leaves empty and single requests on their original paths',async()=>{
  const f=fixture(),a=f.command('saved');
  vi.spyOn(Date,'now').mockReturnValue(180_000);
  await f.remember(a,{operationId:a.id,status:'received'});
  expect(await f.submit([])).toEqual([]);
  expect(f.calls).toHaveLength(1);
  expect(await f.submit([a])).toEqual([{operationId:a.id,status:'duplicate'}]);
  expect(f.calls).toHaveLength(2);
  expect(f.calls[1]).toContain('FROM site s LEFT JOIN operations o');
  expect((await f.post(Array(101).fill(a))).status).toBe(400);
  expect(f.calls).toHaveLength(0);
  f.sql.exec('UPDATE rate_limits SET count=599');
  expect((await f.post([a,a])).status).toBe(429);
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toContain('INSERT INTO rate_limits');
  expect(f.sql.prepare('SELECT count FROM rate_limits').get()?.count).toBe(599);
 });
});

async function editedEnds(count=2,twoEntries=false){
 const f=fixture();
 const second={...f.entry,id:'other-entry',archerId:'other-person'};
 if(twoEntries){
  f.sql.prepare("INSERT INTO aggregates(generation,collection,id,version,body) VALUES(1,'entries',?,1,?)")
    .run(second.id,JSON.stringify(second));
  f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.entryIds[#]',?) WHERE collection='grants'").run(second.id);
  f.sql.exec("UPDATE aggregates SET body=json_set(body,'$.ends',20) WHERE collection='presets'");
 }
 const seed=Array.from({length:count},(_,i)=>{
  const other=twoEntries&&i>=count/2;
  return {...f.command('seed-'+i),entryId:other?second.id:f.entry.id,end:(other?i-count/2:i)+1};
 });
 const received=await f.submit(seed);
 expect(received.map(r=>r.status)).toEqual(seed.map(()=>'received'));
 const edits=seed.map((op,i)=>({...op,id:'edit-'+i,marks:[{id:'arrow',symbol:'9'}],predecessorId:op.id,baseRevision:1}));
 f.writesPerBatch.length=0;
 return {...f,edits,second};
}

describe('receiving independent digital score edits',()=>{
 it('retains a separate ordered journal, actor, audit, version, operation and retry receipt per end in one transaction',async()=>{
  const f=await editedEnds(3);
  const edits=f.edits.reverse();
  const revision=()=>Number(f.sql.prepare('SELECT revision FROM site').get()?.revision);
  const before=revision(),published=()=>Number(f.sql.prepare('SELECT version FROM event_input_versions').get()?.version),version=published();
  const result=await f.submit(edits);
  expect(result.map(r=>[r.operationId,r.status,r.revision])).toEqual(edits.map(op=>[op.id,'received',2]));
  expect(f.writesPerBatch).toEqual([6]);
  expect(revision()).toBe(before+6);
  expect(published()).toBe(version+3);
  const journal=f.sql.prepare(`SELECT j.seq,j.entity_id,j.body,j.collection,j.version,j.mutation_id,a.before_json,a.after_json,a.kind,
    o.id,o.body payload,o.receipt,o.actor_id,o.payload_hash FROM journal j
    JOIN operations o ON o.mutation_id=j.mutation_id JOIN audit a ON a.mutation_id=j.mutation_id
    JOIN mutations m ON m.id=j.mutation_id WHERE j.seq>? ORDER BY j.seq`).all(before);
  expect(journal).toHaveLength(6);
  expect(new Set(journal.map(row=>row.mutation_id)).size).toBe(3);
  for(const [i,op] of edits.entries()){
   const row=journal[i*2],marker=journal[i*2+1],payload=JSON.stringify(operation.parse(op));
   expect(row).toMatchObject({id:op.id,actor_id:f.actor.id,version:2,collection:'scores',kind:'score-marks',payload,payload_hash:await hash(payload)});
   expect(marker).toMatchObject({collection:'_commits',mutation_id:row.mutation_id,entity_id:row.mutation_id});
   expect(row.after_json).toBe(row.body);
   expect(JSON.parse(String(row.before_json)).lastOperationId).toBe(op.predecessorId);
   expect(JSON.parse(String(row.body))).toMatchObject({lastOperationId:op.id,marks:op.marks,end:op.end,actorId:f.actor.id});
   expect(JSON.parse(String(row.receipt))).toEqual(result[i]);
  }
  expect(await f.submit(edits)).toEqual(result.map(r=>({...r,status:'duplicate'})));
  f.onlyReplay();
  expect(await f.submit([edits[1]])).toEqual([{...result[1],status:'duplicate'}]);
  expect(revision()).toBe(before+6);
 });
 it.each(['grants','entries','events','rounds','presets','scores','session','role','profile','visits','generation'] as const)(
  'writes nothing if %s changes while preparing the edits',async subject=>{
   const f=await editedEnds();
   f.sql.exec(`INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES('keeper','K','keeper@club.test',0,0);
    INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES('session',4102444800000,'test',0,0,'keeper');`);
   Object.assign(f.actor,{sessionId:'session'});
   f.beforeCommit(()=>{
    if(subject==='session')f.sql.exec('UPDATE "session" SET expiresAt=1');
    else if(subject==='role')f.sql.exec('UPDATE members SET active=0');
    else if(subject==='profile')f.sql.prepare("INSERT INTO archer_profiles(generation,user_id,code,person_id) VALUES(1,'keeper','G4KT',?)").run(f.entry.archerId);
    else if(subject==='generation')f.sql.exec('UPDATE site SET generation=2');
    else if(subject==='visits')f.sql.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,body)
       VALUES(1,'laneVisits','new',1,?,?,?)`).run(f.event.id,f.entry.id,JSON.stringify({eventId:f.event.id,entryId:f.entry.id}));
    else f.sql.prepare(`UPDATE aggregates SET version=version+1,body=CASE collection
      WHEN 'rounds' THEN json_set(body,'$.status','closed') WHEN 'grants' THEN json_set(body,'$.revoked',json('true')) ELSE body END
      WHERE rowid=(SELECT rowid FROM aggregates WHERE collection=? LIMIT 1)`).run(subject);
   });
   const result=await f.submit(f.edits);
   expect(result.map(r=>[r.status,r.retry])).toEqual([['blocked','concurrent-change'],['blocked','concurrent-change']]);
   expect(f.writesPerBatch).toEqual([6]);
   expect(f.sql.prepare("SELECT count(*) n FROM operations").get()?.n).toBe(2);
   expect(f.sql.prepare("SELECT count(*) n FROM journal WHERE collection='scores'").get()?.n).toBe(2);
   expect(f.sql.prepare("SELECT count(*) n FROM audit").get()?.n).toBe(2);
   if(['grants','rounds','profile','generation'].includes(subject)){
    expect((await f.submit(f.edits)).map(r=>r.status)).toEqual(['rejected','rejected']);
   }
 });
 it.each(['profile','visits','unchanged'] as const)('guards the second archer in a 40-edit upload with %s',async change=>{
  const f=await editedEnds(40,true);
  f.beforeCommit(()=>{
   if(change==='profile')f.sql.prepare("INSERT INTO archer_profiles(generation,user_id,code,person_id) VALUES(1,'keeper','G4KT',?)").run(f.second.archerId);
   if(change==='visits')f.sql.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,body)
    VALUES(1,'laneVisits','next',1,?,?,?)`).run(f.event.id,f.second.id,JSON.stringify({id:'next',eventId:f.event.id,entryId:f.second.id}));
  });
  const saved=change==='unchanged',result=await f.submit(f.edits);
  expect(result.map(r=>r.status)).toEqual(Array(40).fill(saved?'received':'blocked'));
  expect(f.writesPerBatch).toEqual([6]);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM operations").get()?.n).toBe(saved?80:40);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM aggregates WHERE collection='scores' AND version=2").get()?.n).toBe(saved?40:0);
  if(saved){
   expect((await f.submit(f.edits)).map(r=>r.status)).toEqual(Array(40).fill('duplicate'));
   f.onlyReplay();
  }
 });
 it('reconciles partial and full concurrent delivery by exact ID',async()=>{
  const f=await editedEnds(2,true);
  f.beforeCommit(async()=>{expect((await f.serial([f.edits[0]]))[0].status).toBe('received');});
  expect((await f.submit(f.edits)).map(r=>r.status)).toEqual(['blocked','blocked']);
  expect((await f.submit(f.edits)).map(r=>r.status)).toEqual(['duplicate','received']);
  const next=f.edits.map(op=>({...op,id:'next-'+op.id,baseRevision:2,predecessorId:op.id}));
  f.beforeCommit(async()=>{expect((await f.serial(next)).map(r=>r.status)).toEqual(['received','received']);});
  expect((await f.submit(next)).map(r=>r.status)).toEqual(['duplicate','duplicate']);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM operations").get()?.n).toBe(6);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM journal WHERE collection='scores'").get()?.n).toBe(6);
 });
 it('rolls back every edit on an insert failure, and replays after losing a successful response',async()=>{
  const f=await editedEnds();
  f.sql.exec(`CREATE TRIGGER refuse_last BEFORE INSERT ON operations WHEN NEW.id='edit-1'
    BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  expect((await f.post(f.edits)).ok).toBe(false);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM audit').get()?.n).toBe(2);
  expect(f.sql.prepare("SELECT count(*) n FROM aggregates WHERE collection='scores' AND version=2").get()?.n).toBe(0);
  f.sql.exec('DROP TRIGGER refuse_last');
  f.afterCommit(()=>{throw Error('lost transport');});
  expect((await f.post(f.edits)).ok).toBe(false);
  expect((await f.submit(f.edits)).map(r=>r.status)).toEqual(['duplicate','duplicate']);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM operations").get()?.n).toBe(4);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM journal WHERE collection='scores'").get()?.n).toBe(4);
 });
 it('preserves an existing shooting order on every edit and rejects an altered declaration',async()=>{
  const f=await editedEnds();
  const ref={recordId:'keeper-round',declarationId:crypto.randomUUID()};
  f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.orderDeclaration',json(?)) WHERE collection='scores'").run(JSON.stringify(ref));
  const edits=f.edits.map(op=>({...op,orderDeclaration:ref}));
  expect((await f.submit(edits)).map(r=>r.status)).toEqual(['received','received']);
  expect(f.writesPerBatch).toEqual([6]);
  const next=edits.map(op=>({...op,id:'new-'+op.id,predecessorId:op.id,baseRevision:2}));
  next[1].orderDeclaration={...ref,declarationId:crypto.randomUUID()};
  expect((await f.submit(next)).map(r=>r.status)).toEqual(['received','rejected']);
  const records=f.sql.prepare("SELECT body FROM aggregates WHERE collection='scores'").all();
  for(const row of records)expect(JSON.parse(String(row.body)).orderDeclaration).toEqual(ref);
 });
 it('retains serial rejection, conflict and dependency semantics in mixed requests',async()=>{
  const f=await editedEnds(),[a,b]=f.edits;
  const bad={...b,id:'bad',marks:[{id:'arrow',symbol:'500'}]};
  expect((await f.submit([a,bad])).map(r=>r.status)).toEqual(['received','rejected']);
  expect((await f.submit([{...a,id:'stale'},b])).map(r=>r.status)).toEqual(['conflict','received']);
  const c={...b,id:'third',baseRevision:2,predecessorId:b.id};
  expect((await f.submit([c,c,{...c,id:'fourth',baseRevision:3,predecessorId:c.id}])).map(r=>r.status)).toEqual(['received','duplicate','received']);
  expect(f.writesPerBatch).not.toContain(6);
 });
});

async function preparedCards(){
 const f=await editedEnds(2,true);
 const entries=[f.entry,f.second];
 const refs=entries.map(entry=>{
  const declarationId=crypto.randomUUID(),recordId='order-'+entry.id;
  const body={eventId:f.event.id,roundId:f.event.id,entryId:entry.id,keeperId:f.actor.id,source:'digital',slot:'A',
   id:recordId,revision:2,history:[
    {id:declarationId,revision:1,kind:'initial',firstEnd:1,enabled:false,actorId:f.actor.id,at:'2026-10-28T11:00:00.000Z'},
    {id:crypto.randomUUID(),revision:2,kind:'change',firstEnd:2,enabled:true,actorId:f.actor.id,at:'2026-11-02T12:00:00.000Z'}]};
  f.sql.prepare("INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body) VALUES(1,'orderRecords',?,2,?,?,?,?)")
    .run(recordId,f.event.id,entry.id,f.actor.id,JSON.stringify(body));
  return {recordId,declarationId};
 });
 // Interleave the two cards. The original order declaration was effective
 // at capture, even though the keeper has since changed their preference.
 const ops:ScoreOperation[]=[];
 for(let end=2;end<=14;end++)for(let arrow=0;arrow<3;arrow++)for(const [i,entry] of entries.entries()){
  const id=`arrow-${i}-${end}-${arrow}`,prior=arrow?ops.at(-2):undefined;
  ops.push({...f.command(id),roundId:f.event.id,end,entryId:entry.id,orderDeclaration:refs[i],
   baseRevision:arrow,predecessorId:prior?.id??null,marks:[...(prior?.marks??[]),{id,symbol:String(8+arrow)}]});
 }
 return {...f,refs,ops};
}

describe('offline digital arrow chains',()=>{
 it('keeps every ordered revision and audit across uploads, including an end split after 40 arrows',async()=>{
  const f=await preparedCards();
  f.sql.exec('PRAGMA reverse_unordered_selects=ON');
  const [first,rest]=[f.ops.slice(0,40),f.ops.slice(40)];
  const receipt=await f.submit(first);
  expect(receipt.map(r=>[r.operationId,r.status,r.revision])).toEqual(first.map(op=>[op.id,'received',op.baseRevision+1]));
  expect(await f.submit(first.slice(8,23))).toEqual(receipt.slice(8,23).map(r=>({...r,status:'duplicate'})));
  const received=await f.submit(rest);
  expect(received.map(r=>r.status)).toEqual(rest.map(()=>'received'));
  expect(f.writesPerBatch).toEqual([6,6]);
  const rows=f.sql.prepare(`SELECT j.seq,j.version,j.body,j.mutation_id,o.id,o.payload_hash,o.body AS payload,a.before_json,a.after_json,
    c.collection AS commit_collection,c.mutation_id AS commit_mutation
    FROM journal j JOIN operations o USING(mutation_id) JOIN audit a USING(mutation_id)
    JOIN journal c ON c.seq=j.seq+1 WHERE j.collection='scores' AND o.id LIKE 'arrow-%' ORDER BY j.seq`).all();
  expect(rows).toHaveLength(f.ops.length);
  const previous=new Map<string,unknown>();
  for(const [i,row] of rows.entries()){
   const op=f.ops[i],score=JSON.parse(String(row.body));
   expect(row.commit_collection).toBe('_commits');expect(row.commit_mutation).toBe(row.mutation_id);
   expect(row.id).toBe(op.id);expect(row.version).toBe(op.baseRevision+1);
   expect(row.payload_hash).toBe(await hash(String(row.payload)));
   expect(JSON.parse(String(row.payload))).toEqual(op);
   expect(row.after_json).toBe(row.body);
   expect(row.before_json).toBe(op.predecessorId?previous.get(op.predecessorId):null);
   expect(score).toMatchObject({orderDeclaration:op.orderDeclaration,marks:op.marks,entryId:op.entryId,
     keeperId:f.actor.id,actorId:f.actor.id,lastOperationId:op.id,revision:op.baseRevision+1});
   previous.set(op.id,row.body);
  }
  const heads=f.sql.prepare("SELECT body FROM aggregates WHERE collection='scores' AND version=3").all();
  expect(heads).toHaveLength(26);
  for(const row of heads){
   const score=JSON.parse(String(row.body));expect(score.marks).toHaveLength(3);
   expect(row.body).toBe(previous.get(score.lastOperationId));
  }
  expect((await f.submit(f.ops)).map(r=>r.status)).toEqual(f.ops.map(()=>'duplicate'));
  f.onlyReplay();
 });
 it('looks up paper transfers by entry at both validation and commit',async()=>{
  const f=await preparedCards();
  expect((await f.submit(f.ops.slice(0,40))).every(r=>r.status==='received')).toBe(true);
  expect(f.paperChecks).toHaveLength(2);
  for(const plan of f.paperChecks)expect(plan).toContainEqual(expect.stringMatching(/SEARCH s USING INDEX aggregate_account_score_heads .*entry_id=\?/));
 });
 it('increments the database version independently of the number of arrow edits',async()=>{
  const f=await preparedCards(),a=f.edits[0];
  f.sql.exec("UPDATE aggregates SET version=7 WHERE collection='scores'");
  const next={...a,id:'next',predecessorId:a.id,baseRevision:2};
  expect((await f.submit([a,next])).map(r=>r.revision)).toEqual([2,3]);
  expect(f.writesPerBatch).toEqual([6]);
  const head=f.sql.prepare("SELECT version,body FROM aggregates WHERE collection='scores' AND entry_id=?").get(a.entryId)!;
  expect(head.version).toBe(9);expect(JSON.parse(String(head.body)).revision).toBe(3);
 });
 it.each(['declaration','paper','retirement','assignment'] as const)('commits no links when a second entry changes during capture (%s)',async change=>{
  const f=await preparedCards(),ops=f.ops.slice(0,6);
  f.beforeCommit(()=>{
   if(change==='declaration')f.sql.prepare("UPDATE aggregates SET deleted=1 WHERE collection='orderRecords' AND id=?").run(f.refs[1].recordId);
   if(change==='assignment')f.sql.prepare("UPDATE aggregates SET version=version+1 WHERE collection='entries' AND id=?").run(f.second.id);
   if(change==='paper'||change==='retirement'){
    const key=change==='paper'?'transferred-card':f.second.id+':keeper:2';
    f.sql.prepare("INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted) VALUES(1,'scores',?,4,?,?,?,?,?)")
       .run(key,f.event.id,f.second.id,change==='paper'?'keeper-2':'keeper',JSON.stringify({eventId:f.event.id,entryId:f.second.id,source:'paper',slot:'A',end:2}),Number(change==='retirement'));
   }
  });
  expect((await f.submit(ops)).map(r=>r.retry)).toEqual(ops.map(()=>'concurrent-change'));
  expect(f.writesPerBatch).toEqual([6]);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM operations').get()?.n).toBe(2);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM audit').get()?.n).toBe(2);
  if(change==='declaration')expect((await f.submit(ops.slice(0,2))).map(r=>r.retry??r.status)).toEqual(['received','declaration-pending']);
 });
 it('returns serial outcomes for out-of-order delivery, changed order references and competing edits',async()=>{
  const f=await preparedCards(),[a,b,c,d,e]=f.ops;
  const wrong={...d,orderDeclaration:a.orderDeclaration};
  expect((await f.submit([c,a,b,wrong,e])).map(r=>r.retry??r.status)).toEqual(['predecessor-pending','received','received','rejected','predecessor-pending']);
  const conflict={...c,id:'competing',marks:[{id:'other',symbol:'7'}]};
  expect((await f.submit([c,conflict])).map(r=>r.status)).toEqual(['received','conflict']);
  expect(f.writesPerBatch).not.toContain(6);
 });
 it.each([true,false])('protects a first arrow received during validation (same command %s)',async same=>{
  const f=await preparedCards(),ops=f.ops.slice(0,6);
  const earlier=same?ops[0]:{...ops[0],id:'other-device',deviceId:'other',marks:[{id:'different-arrow',symbol:'X'}]};
  f.beforeCommit(async()=>{
   expect((await f.serial([earlier]))[0].status).toBe('received');
  });
  expect((await f.submit(ops)).map(r=>r.retry)).toEqual(ops.map(()=>'concurrent-change'));
  const retry=await f.submit(ops);
  expect(retry[0].status).toBe(same?'duplicate':'conflict');
  const rows=f.sql.prepare("SELECT body FROM aggregates WHERE collection='scores' AND json_extract(body,'$.end')=2").all();
  const heads=rows.map(row=>JSON.parse(String(row.body)));
  expect(heads).toHaveLength(2);
  expect(heads.find(row=>row.entryId===f.second.id).marks).toEqual(ops[5].marks);
  const first=heads.find(row=>row.entryId===f.entry.id);
  expect(first.marks).toEqual(same?ops[4].marks:earlier.marks);
  expect(first.lastOperationId).toBe(same?ops[4].id:earlier.id);
  expect(Boolean(first.conflict)).toBe(!same);
 });
 it('recovers an interrupted upload with the original arrow IDs and no partial writes',async()=>{
  const f=await preparedCards(),ops=f.ops.slice(0,6);
  f.sql.exec(`CREATE TRIGGER reject_link BEFORE INSERT ON operations WHEN NEW.id='arrow-1-2-2'
    BEGIN SELECT RAISE(ABORT,'simulated failure'); END`);
  expect((await f.post(ops)).ok).toBe(false);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM aggregates WHERE collection='scores'").get()?.n).toBe(2);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM operations').get()?.n).toBe(2);
  f.sql.exec('DROP TRIGGER reject_link');
  f.afterCommit(()=>{throw Error('lost acknowledgement');});
  expect((await f.post(ops)).ok).toBe(false);
  expect((await f.submit(ops)).map(r=>r.status)).toEqual(ops.map(()=>'duplicate'));
  expect(f.sql.prepare('SELECT COUNT(*) n FROM operations').get()?.n).toBe(8);
 });
});
