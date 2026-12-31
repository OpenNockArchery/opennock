import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {Grant,ScoreOperation,User} from '../src/domain/types';
import {commit,hash,now,site,type Env} from '../src/server/db';
import {receive} from '../src/server/operations';
import {exportBundle,type Bundle} from '../src/server/portability';
import {verifySourceSequenceMap} from '../src/server/restore-sequence';
import {finishRestore,stageRestore,startRestore} from '../src/server/staged-restore';
import {aggregateKey} from '../src/server/validation';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});

async function installation(name:string){
  const sql=new DatabaseSync(':memory:');
  databases.push(sql);
  const migrations=new URL('../migrations/',import.meta.url);
  for(const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort())
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));

  class Statement {
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
    bind(...values:SQLInputValue[]){
      if(values.length>100)throw Error('D1 parameter limit exceeded');
      return new Statement(this.query,values);
    }
    async first(column?:string){
      const row=sql.prepare(this.query).get(...this.values);
      return (column?row?.[column]:row)??null;
    }
    execute(){
      const results=sql.prepare(this.query).all(...this.values);
      const changes=Number(sql.prepare('SELECT changes() n').get()!.n);
      return {success:true,results,meta:{changes}};
    }
    async run(){return this.execute();}
    async all(){return this.execute();}
  }
  // Simulate a concurrent change just before D1 executes the atomic activation,
  // or a transport failure just after it commits. Neither belongs to the batch.
  const hooks:{beforeActivation?:()=>void;afterActivation?:()=>void}={};
  const db={prepare:(query:string)=>new Statement(query),batch:async(statements:Statement[])=>{
    const activates=statements.some(s=>/UPDATE\s+site\s+SET\s+generation\b/i.test(s.query));
    if(activates)hooks.beforeActivation?.();
    sql.exec('BEGIN');
    let results;
    try{results=statements.map(s=>s.execute());sql.exec('COMMIT');}
    catch(error){sql.exec('ROLLBACK');throw error;}
    if(activates)hooks.afterActivation?.();
    return results;
  }} as unknown as D1Database;

  const user:User={id:name+'-owner',name:'Synthetic '+name,email:name+'@example.test',roles:['admin']};
  sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(user.id,user.name,user.email,0,0);
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)')
    .run(name+'-session',Date.now()+3600000,name+'-synthetic-token',0,0,user.id);
  Object.defineProperty(user,'sessionId',{value:name+'-session'});
  sql.exec('UPDATE site SET initialized=1 WHERE id=1');
  const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3)};
  await commit(db,await site(db),user,[{collection:'identities',id:user.id,before:null,body:user}],{kind:'owner-initialized'});
  const live=()=>Object.fromEntries(['site','mutations','aggregates','journal','audit','operations','event_input_versions']
    .map(table=>[table,sql.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()]));
  return {sql,db,user,env,live,hooks};
}

async function archive(extraCommits=0){
  const {db,user,env,sql}=await installation('source'),state=await site(db),sample=createSampleData(state.site_id);
  await commit(db,state,user,Object.entries(sample).flatMap(([collection,items])=>items.map(body=>
    ({collection,id:aggregateKey(collection,body),before:null,body}))),{kind:'sample-created'});
  const eventId=sample.events[0].id,entryId=sample.entries[0].id;
  const grant:Grant={id:'source-grant',userId:user.id,keeperId:user.id,keeperName:user.name,eventId,
    entryIds:[entryId],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  await commit(db,await site(db),user,[{collection:'grants',id:grant.id,before:null,body:grant}]);
  const first:ScoreOperation={id:'score-one',siteId:state.site_id,generation:state.generation,deviceId:'test-device',
    grantId:grant.id,eventId,entryId,keeperId:user.id,slot:'A',end:1,baseRevision:0,predecessorId:null,
    marks:[{id:'m1',symbol:'9'},{id:'m2',symbol:'9'},{id:'m3',symbol:'10'}],orderKnown:true,outOfOrder:false,
    kind:'marks',source:'digital',clientAt:now()};
  const edit={...first,id:'score-two',baseRevision:1,predecessorId:first.id,
    marks:first.marks.map((m,i)=>({...m,symbol:i===0?'8':m.symbol}))};
  for(const operation of [first,edit])expect((await receive(env,user,operation)).status).toBe('received');
  if(extraCommits){
    // Exercise the history limit without thousands of individual score commands.
    // Use nonconsecutive sequence numbers so the compact source map must preserve gaps.
    sql.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO mutations(id,generation,actor_id,at) SELECT 'synthetic-'||i,?,?,? FROM n`)
      .run(extraCommits,state.generation,user.id,now());
    sql.exec(`INSERT INTO journal(seq,mutation_id,generation,collection,entity_id,version,body,deleted,at)
      SELECT (SELECT revision FROM site)+2*row_number() OVER (ORDER BY rowid),id,generation,
        '_commits',id,1,'{"kind":"synthetic"}',0,at FROM mutations WHERE id LIKE 'synthetic-%';
      UPDATE site SET revision=(SELECT max(seq) FROM journal);`);
  }
  return exportBundle(env,user);
}

async function prepare(bundle:Bundle){
  const target=await installation('destination'),{db,user,env,sql}=target;
  const {site_id:siteId,generation,revision}=await site(db);
  const {journal,audit,operations,checksum,...metadata}=bundle;
  type Page={kind:'journal'|'audit'|'operations';rows:unknown[]};
  const parts:Page[][]=[[{kind:'journal',rows:journal.slice(0,3)}]];
  for(let i=3;i<journal.length;i+=800)parts.push([{kind:'journal',rows:journal.slice(i,i+800)}]);
  parts.at(-1)!.push({kind:'audit',rows:audit},{kind:'operations',rows:operations});
  const request={siteId,generation,revision,checksum};
  const start=async()=>{
    const {id,next}=await startRestore(env,user,request);
    expect(next).toBe(0);
    expect(id).toMatch(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i);
    const stage=(index:number,pages=parts[index])=>stageRestore(env,user,{id,index,pages});
    const upload=async()=>{
      for(const index of parts.keys())await expect(stage(index)).resolves.toMatchObject({id,next:index+1});
    };
    const final={id,checksum,parts:parts.length,metadata};
    const finish=(overrides:Partial<typeof final>={})=>finishRestore(env,user,{...final,...overrides});
    return {id,stage,upload,finish};
  };
  const pageCount=()=>Number(sql.prepare('SELECT count(*) n FROM restore_pages').get()!.n);
  return {...target,pageCount,start,request,parts,metadata};
}

describe('staged site restore',()=>{
  it('accepts contiguous pages once and keeps all domain tables untouched until activation',async()=>{
    const bundle=await archive(),target=await prepare(bundle),before=target.live();
    const {id,stage,finish}=await target.start();
    await expect(stage(1)).rejects.toThrow();
    expect(target.pageCount()).toBe(0);
    for(let retry=0;retry<2;retry++)await expect(stage(0)).resolves.toMatchObject({id,next:1});
    await expect(stage(0,[{kind:'journal',rows:bundle.journal.slice(0,2)}])).rejects.toThrow();
    expect(target.pageCount()).toBe(1);
    await expect(finish()).rejects.toThrow();
    await expect(stage(1)).resolves.toMatchObject({id,next:2});
    expect(target.pageCount()).toBe(4);
    expect(target.live()).toEqual(before);
    await expect(finish()).resolves.toMatchObject({ok:true,report:{generation:target.request.generation+1}});
  });

  it('rejects stale snapshots and an occupied destination before taking an upload',async()=>{
    const {env,user,request,sql,live}=await prepare(await archive());
    for(const stale of [{siteId:'other-site'},{generation:request.generation+1},{revision:request.revision+1}])
      await expect(startRestore(env,user,{...request,...stale})).rejects.toThrow();
    sql.exec(`INSERT INTO members(user_id,roles) VALUES('another-member','["scorer"]')`);
    const before=live();
    await expect(startRestore(env,user,request)).rejects.toThrow();
    expect(sql.prepare('SELECT count(*) n FROM restore_jobs').get()!.n).toBe(0);
    expect(live()).toEqual(before);
  });

  it('rejects oversized parts before advancing the upload cursor',async()=>{
    const bundle=await archive(),target=await prepare(bundle);
    const {stage}=await target.start();
    const row=bundle.journal[0],page={kind:'journal' as const,rows:[row]};
    await expect(stage(0,[page,page,page,page])).rejects.toThrow();
    await expect(stage(0,[{...page,rows:Array.from({length:801},(_,i)=>({...row,seq:i+1}))}])).rejects.toThrow();
    const largeBody=JSON.stringify({name:'é'.repeat(760_000)});
    await expect(stage(0,[{...page,rows:[{...row,body:largeBody}]}])).rejects.toThrow();
    expect(target.pageCount()).toBe(0);
    await expect(stage(0)).resolves.toMatchObject({next:1});
  });

  it('resumes a partial upload and checks history order within and across parts',async()=>{
    const bundle=await archive(),target=await prepare(bundle),{env,user,request}=target;
    const {id,stage}=await target.start();
    const [rest,audit,operations]=target.parts[1],journal=target.parts[0][0];
    await expect(stage(0,[audit,journal])).rejects.toThrow();
    await expect(stage(0,[journal,rest,audit])).resolves.toMatchObject({next:1});
    await expect(startRestore(env,user,request)).resolves.toEqual({id,next:1});
    await expect(stage(1,[journal])).rejects.toThrow();
    await expect(stage(1,[operations])).resolves.toMatchObject({next:2});
    expect(target.pageCount()).toBe(4);
  });

  it('rechecks the owner role and session for start, upload and activation',async()=>{
    const {env,user,request,sql,live,start,pageCount}=await prepare(await archive());
    const before=live();
    sql.exec('UPDATE members SET active=0');
    await expect(startRestore(env,user,request)).rejects.toThrow();
    sql.exec('UPDATE members SET active=1');
    const {stage,upload,finish}=await start();
    sql.exec('UPDATE "session" SET expiresAt=1');
    await expect(stage(0)).rejects.toThrow();
    expect(pageCount()).toBe(0);
    sql.prepare('UPDATE "session" SET expiresAt=?').run(Date.now()+3600000);
    await upload();
    sql.exec(`UPDATE members SET roles='["scorer"]'`);
    await expect(finish()).rejects.toThrow();
    expect(live()).toEqual(before);
  });

  it('expires unfinished uploads, clears their pages on restart and refuses the stale job id',async()=>{
    const target=await prepare(await archive()),before=target.live();
    const first=await target.start();
    await first.upload();
    target.sql.prepare('UPDATE restore_jobs SET expires_at=? WHERE id=?').run('2000-01-01T00:00:00.000Z',first.id);
    await expect(first.finish()).rejects.toThrow();
    const next=await target.start();
    expect(next.id).not.toBe(first.id);
    expect(target.pageCount()).toBe(0);
    await expect(first.stage(0)).rejects.toThrow();
    expect(target.live()).toEqual(before);
    await expect(next.stage(0)).resolves.toMatchObject({next:1});
  });

  it.each([
    ['session expiry','UPDATE "session" SET expiresAt=1'],
    ['another member',`INSERT INTO members(user_id,roles) VALUES('new-member','["scorer"]')`],
    ['upload expiry',`UPDATE restore_jobs SET expires_at='2000-01-01T00:00:00.000Z'`],
    ['missing history','DELETE FROM restore_pages WHERE slot=2'],
  ])('guards against %s between validation and the activation transaction',async(_,change)=>{
    const target=await prepare(await archive()),before=target.live();
    const {upload,finish}=await target.start();
    await upload();
    let fired=false;
    target.hooks.beforeActivation=()=>{fired=true;target.sql.exec(change);};
    await expect(finish()).rejects.toThrow();
    expect(fired).toBe(true);
    expect(target.live()).toEqual(before);
  });

  it('validates both the job checksum and the bytes reconstructed from the pages and metadata',async()=>{
    const target=await prepare(await archive()),before=target.live();
    const {upload,finish}=await target.start();
    await upload();
    await expect(finish({checksum:'0'.repeat(64)})).rejects.toThrow();
    await expect(finish({metadata:{...target.metadata,createdAt:'2000-01-01T00:00:00.000Z'}})).rejects.toThrow(/checksum/i);
    expect(target.live()).toEqual(before);
  });

  it('rejects invalid score provenance even with a matching archive checksum',async()=>{
    const bundle=await archive();
    bundle.operations[1].payload_hash='0'.repeat(64);
    const {checksum:_,...body}=bundle;
    bundle.checksum=await hash(JSON.stringify(body));
    const target=await prepare(bundle),before=target.live();
    const {upload,finish}=await target.start();
    await upload();
    await expect(finish()).rejects.toThrow(/operation payload checksum/i);
    expect(target.live()).toEqual(before);
  });

  it('rolls back all imported history when the last generation update fails',async()=>{
    const target=await prepare(await archive()),before=target.live();
    const {upload,finish}=await target.start();
    await upload();
    target.sql.exec(`CREATE TRIGGER fail_activation BEFORE UPDATE OF generation ON site
      WHEN NEW.generation<>OLD.generation BEGIN SELECT RAISE(ABORT,'synthetic late failure'); END;`);
    await expect(finish()).rejects.toThrow(/synthetic late failure/);
    expect(target.live()).toEqual(before);
    target.sql.exec('DROP TRIGGER fail_activation');
    await expect(finish()).resolves.toMatchObject({ok:true});
  });

  it('rolls back a short history copy even when SQLite silently skips a row',async()=>{
    const target=await prepare(await archive()),before=target.live();
    const {upload,finish}=await target.start();
    await upload();
    target.sql.exec(`CREATE TRIGGER skip_operation BEFORE INSERT ON operations
      WHEN NEW.id='score-two' BEGIN SELECT RAISE(IGNORE); END;`);
    await expect(finish()).rejects.toThrow();
    expect(target.live()).toEqual(before);
    expect(target.pageCount()).toBe(4);
    expect(target.sql.prepare('SELECT receipt FROM restore_jobs').get()!.receipt).toBeNull();
  });

  it('restores over 10,000 changes and re-exports a verifiable compact map of the source sequence',async()=>{
    const bundle=await archive(10_001),target=await prepare(bundle);
    const {upload,finish}=await target.start();
    await upload();
    await expect(finish()).resolves.toMatchObject({ok:true,report:{sourceRevision:bundle.revision}});
    const restored=await exportBundle(target.env,target.user);
    expect(restored.journal.length).toBeGreaterThan(bundle.journal.length);
    const marker=restored.journal.at(-1)!,body=JSON.parse(marker.body);
    expect(body.sourceSequenceMap.format).toBe('journal-order-v1');
    expect(body.sourceSequenceMap.deltas.slice(-3)).toEqual([2,2,2]);
    expect(marker.body.length).toBeLessThan(100_000);
    await verifySourceSequenceMap(restored.journal,restored.journal.length-1,body);
    expect(target.pageCount()).toBe(0);
  });

  it('recovers a lost commit reply, replays finish exactly and preserves history without importing access',async()=>{
    const bundle=await archive(),target=await prepare(bundle),{env,user,sql,db}=target;
    const {upload,finish}=await target.start();
    await upload();
    let activations=0;
    target.hooks.afterActivation=()=>{activations++;throw Error('lost activation response');};
    const result=await finish(),committed=target.live();
    expect(result).toMatchObject({ok:true,report:{generation:target.request.generation+1,sourceRevision:bundle.revision}});
    expect(result.report.records).toBeGreaterThan(0);
    await expect(finish()).resolves.toEqual(result);
    await expect(finish({checksum:'f'.repeat(64)})).rejects.toThrow();
    await expect(finish({parts:1})).rejects.toThrow();
    await expect(finish({metadata:{...target.metadata,revision:bundle.revision-1}})).rejects.toThrow();
    expect(activations).toBe(1);
    expect(target.live()).toEqual(committed);
    expect((await site(db)).site_id).toBe(target.request.siteId);
    expect(sql.prepare('SELECT user_id FROM members').all()).toEqual([{user_id:user.id}]);
    const restored=await exportBundle(env,user);
    expect(restored.collections.identities.map(i=>i.id)).toEqual(expect.arrayContaining([user.id,'source-owner']));
    expect(restored.collections.grants[0].revoked).toBe(true);
    expect(restored.collections.events[0].publicToken).not.toBe(bundle.collections.events[0].publicToken);
    expect(restored.collections.scores).toEqual(bundle.collections.scores);
    const marker=restored.journal.at(-1)!;
    expect(marker.collection).toBe('_commits');
    expect(JSON.parse(marker.body)).toMatchObject({kind:'site-restored',sourceSiteId:bundle.siteId,
      sourceGeneration:bundle.generation,sourceRevision:bundle.revision,checksum:bundle.checksum,actorId:user.id});
    expect(marker.body.length).toBeLessThan(1_000_000);
    const prefix=marker.mutation_id+':';
    for(const [i,{seq,mutation_id,...row}] of bundle.journal.entries())
      expect(restored.journal[i]).toMatchObject({...row,mutation_id:prefix+mutation_id});
    expect(restored.operations).toEqual(bundle.operations.map(row=>({...row,mutation_id:prefix+row.mutation_id})));
    expect(restored.audit).toEqual(bundle.audit.map(row=>({...row,id:prefix+row.id,mutation_id:prefix+row.mutation_id})));
    sql.exec('UPDATE "session" SET expiresAt=1');
    await expect(finish()).rejects.toThrow();
  });
});
