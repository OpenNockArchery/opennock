import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {AudienceResults} from '../src/domain/audiences';
import {createSampleData} from '../src/domain/seed';
import type {Entry,Event,Grant,LaneVisit,Round,ScoreOperation,User} from '../src/domain/types';
import {readAudienceResponse,readAudienceResults,type AudienceResponse} from '../src/server/audiences';
import {commit,get,site,type Change,type Env} from '../src/server/db';
import {receive,receiveEdits} from '../src/server/operations';

const databases:DatabaseSync[]=[];
afterEach(()=>{
  vi.useRealTimers();
  for(const sql of databases.splice(0))sql.close();
});

const at='2026-11-21T10:00:00.000Z';
const options={sharedCache:null};
const snapshot=/^\s*WITH chosen\b/i;
const gate=/^\s*WITH audience_gate\b/i;
function edit(previous:ScoreOperation,symbol:string):ScoreOperation{
  return {...previous,id:previous.id+'-edit',predecessorId:previous.id,baseRevision:previous.baseRevision+1,
    marks:[{...previous.marks[0],symbol}]};
}
function numbers(response:AudienceResponse){
  expect(response.status).toBe(200);
  expect(response.body).not.toMatch(/private-|Sample Archer|@example\.test|"marks"|"checkIn"|"keeperId"|"actorId"|"entryId"|"receivedAt"|"lastOperationId"|"laneVisitId"|"evidenceId"/i);
  const result=JSON.parse(response.body!) as AudienceResults;
  expect(result).toMatchObject({audience:'spectator',identity:'numbers',mode:'live'});
  for(const row of result.rows){
    expect(row.identity).toBe('Archer '+row.archerNumber);
    expect(row.myEntry).toBe(false);
  }
  return result;
}

async function fixture(siteId='workspace-one',generation=1,policy:'single'|'double'='single'){
  const sql=new DatabaseSync(':memory:');databases.push(sql);
  const migrations=new URL('../migrations/',import.meta.url);
  for(const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort())
    sql.exec(readFileSync(new URL(file,migrations),'utf8'));
  const queries:string[]=[],plans:string[]=[];
  let beforeWrite:(()=>void)|undefined;
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
    bind(...values:SQLInputValue[]){
      if(values.length>100)throw Error('D1 parameter limit exceeded');
      return new Statement(this.query,values);
    }
    async first(column?:string){
      queries.push(this.query);
      const row=sql.prepare(this.query).get(...this.values);
      return (column?row?.[column]:row)??null;
    }
    execute(){
      queries.push(this.query);
      if(this.query.includes('AS heads')){
        const plan=sql.prepare('EXPLAIN QUERY PLAN '+this.query).all(...this.values);
        plans.push(...plan.map(row=>String(row.detail)));
      }
      const results=sql.prepare(this.query).all(...this.values);
      return {results,success:true,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n)}};
    }
    async all(){return this.execute();}
    async run(){return this.execute();}
  }
  const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
    if(statements.some(s=>s.query.includes('INSERT INTO mutations'))){
      const run=beforeWrite;beforeWrite=undefined;run?.();
    }
    sql.exec('BEGIN');
    try{const results=statements.map(s=>s.execute());sql.exec('COMMIT');return results;}
    catch(error){sql.exec('ROLLBACK');throw error;}
  }} as unknown as D1Database;
  // Reuse every event, entry and operation identifier across installations.
  // Only workspace and generation should distinguish the two private sources.
  const sample=createSampleData('private-field');
  const env:Env={DB:db,WORKSPACE_SITE_ID:siteId,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'private-test-secret'.repeat(3)};
  const user:User={id:'private-keeper',name:'Private-Keeper',email:'keeper@example.test',roles:['scorer']};
  const owner:User={id:'private-owner',name:'Private-Owner',email:'owner@example.test',roles:['admin']};
  sql.prepare('UPDATE site SET initialized=1,site_id=?,generation=?').run(siteId,generation);
  for(const actor of [owner,user])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(actor.id,JSON.stringify(actor.roles));
  const event:Event={...sample.events[0],status:'active',recordPolicy:policy,spectatorIdentity:'numbers',spectatorLive:true,
    publicToken:'private-spectator-link',venueToken:'private-venue-link',venueLive:true,venueIdentity:'names',
    audience:{spectatorSharing:true,venueSharing:true,participantPublished:false,
      spectatorPublished:false,venuePublished:false,pageSize:8,dwellSeconds:10,reducedMotion:false}};
  const preset={...sample.presets[0],name:'Two ends',ends:2,arrowsPerEnd:1,openingEnds:1,closingEnds:1,recordPolicy:policy};
  const round:Round={id:event.id,eventId:event.id,name:'Round one',ordinal:1,status:'open',sealedAt:at,
    presetId:preset.id,presetVersion:preset.version,policyDeclarations:[{id:event.id+':initial',kind:'initial',
      scope:'whole-round',policy,effectiveAt:at,actorId:owner.id}]};
  const entries:Entry[]=sample.entries.slice(0,3).map(entry=>({...entry,laneId:null,groupId:null,
    checkIn:{arrived:true,ready:true,arrowsBrought:3,notes:'private-health-note',actorId:owner.id,at}}));
  const visits:LaneVisit[]=entries.map(entry=>({id:'private-visit-'+entry.id,eventId:event.id,roundId:round.id,
    entryId:entry.id,firstEnd:1,lastEnd:null,laneId:null,groupId:null,face:'40 cm',unit:'m',distance:18,
    setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber},at,actorId:owner.id}));
  const grant:Grant={id:'private-grant',userId:user.id,keeperId:user.id,keeperName:user.name,eventId:event.id,roundId:round.id,
    policyDeclarationId:round.policyDeclarations[0].id,entryIds:entries.map(e=>e.id),slot:'A',mode:'digital',actions:['score'],
    revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
  const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
  await save([
    {collection:'events',id:event.id,before:null,body:event},
    {collection:'rounds',id:round.id,before:null,body:round},
    {collection:'presets',id:preset.id+'@'+preset.version,before:null,body:preset},
    {collection:'grants',id:grant.id,before:null,body:grant},
    ...entries.map(body=>({collection:'entries',id:body.id,before:null,body})),
    ...visits.map(body=>({collection:'laneVisits',id:body.id,before:null,body})),
    ...sample.people.slice(0,3).map(body=>({collection:'people',id:body.id,before:null,body})),
  ]);
  const seed=[['8','7'],['9','7'],['5','10']].map((ends,index)=>ends.map((symbol,i):ScoreOperation=>({
    id:'private-operation-'+index+'-'+i,siteId,generation,deviceId:'private-device',grantId:grant.id,eventId:event.id,
    roundId:round.id,policyDeclarationId:grant.policyDeclarationId,entryId:entries[index].id,keeperId:user.id,
    laneVisitId:visits[index].id,slot:'A',end:i+1,baseRevision:0,predecessorId:null,marks:[{id:'private-arrow',symbol}],
    orderKnown:false,outOfOrder:false,kind:'marks',source:'digital',clientAt:at,
  })));
  for(const op of seed.flat())expect((await receive(env,user,op)).status).toBe('received');

  const selector={token:event.publicToken};
  const read=(etag?:string)=>readAudienceResponse(env,selector,undefined,etag,options);
  const submit=(batch:ScoreOperation[])=>receiveEdits(env,user,batch);
  async function verify(response:AudienceResponse){
    const expected=await readAudienceResults(env,selector);
    expect(response.body).toBe(JSON.stringify(expected));
    // Check the full validator as well as the body using a fresh database handle.
    const cold={...env,DB:{prepare:db.prepare.bind(db),batch:db.batch.bind(db)} as D1Database};
    const fresh=await readAudienceResponse(cold,selector,undefined,undefined,options);
    expect(response).toMatchObject({status:200,etag:fresh.etag,accessTag:fresh.accessTag,body:fresh.body});
  }
  const edits=[edit(seed[0][0],'10'),edit(seed[1][0],'2')];
  queries.length=0;
  return {db,sql,env,queries,plans,selector,user,event,entries,seed,edits,save,submit,read,verify,
    beforeCommit:(run:()=>void)=>{beforeWrite=run;}};
}

describe('live spectator standings after grouped digital scores',()=>{
  it('refreshes ranks, ties and the last receipt from successive atomic batches without rereading the field',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(new Date(at));
    const f=await fixture();
    let view=await f.read();
    expect(f.queries.filter(q=>snapshot.test(q))).toHaveLength(1);
    const first=numbers(view);
    expect(first.rows.map(r=>[r.archerNumber,r.total,r.rank])).toEqual([['2',16,1],['1',15,2],['3',15,2]]);
    const further=[edit(f.edits[0],'6'),edit(f.edits[1],'8')];
    const batches=[f.edits,further];
    const expected=[
      [['1',17,1,0,false],['3',15,2,2,false],['2',9,3,8,false]],
      [['2',15,1,0,true],['3',15,1,0,true],['1',13,3,2,false]],
    ];
    for(const [i,batch] of batches.entries()){
      vi.setSystemTime(new Date(Date.parse(at)+(i+1)*1000));
      const previous=view;
      f.queries.length=0;
      const receipts=await f.submit(batch);
      expect(receipts?.map(r=>[r.status,r.revision])).toEqual([['received',i+2],['received',i+2]]);
      view=await f.read(previous.etag);
      const result=numbers(view);
      expect(result.rows.map(r=>[r.archerNumber,r.total,r.rank,r.gap,r.tied])).toEqual(expected[i]);
      expect(result.rows.every(row=>row.lastRecordedEnd===2)).toBe(true);
      expect(result.lastReceivedAt).toBe(receipts!.map(r=>r.receivedAt).sort().at(-1));
      expect(result.lastReceivedAt).not.toBe(numbers(previous).lastReceivedAt);
      expect(result.revision).toBe(first.revision+4*(i+1));
      expect(result.accessVersion).toBe(first.accessVersion);
      expect(view.etag).not.toBe(previous.etag);
      expect(view.accessTag).toBe(previous.accessTag);
      expect(f.queries.some(q=>gate.test(q))).toBe(true);
      expect(f.queries.filter(q=>snapshot.test(q))).toHaveLength(0);
      await expect(f.read(view.etag)).resolves.toMatchObject({status:304,body:null,etag:view.etag});
      await f.verify(view);
    }
  });

  it('drops a now-hidden latest receipt after two commits with no intervening poll',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(new Date(at));
    const f=await fixture(),first=await f.read();
    const changed=f.seed[0].map(op=>edit(op,'10'));
    f.queries.length=0;
    vi.setSystemTime(new Date(Date.parse(at)+1000));
    expect((await f.submit(changed))?.map(r=>r.status)).toEqual(['received','received']);
    vi.setSystemTime(new Date(Date.parse(at)+2000));
    expect((await f.submit(changed.map(op=>edit(op,'?'))))?.map(r=>r.status)).toEqual(['received','received']);
    const latest=await f.read(first.etag),data=numbers(latest);
    expect(f.queries.filter(q=>snapshot.test(q))).toHaveLength(0);
    expect(data.revision).toBe(numbers(first).revision+8);
    expect(data.lastReceivedAt).toBe(at);
    expect(data.rows.find(row=>row.archerNumber==='1')).toMatchObject({total:null,rank:null,gap:null,lastRecordedEnd:null});
    expect(data.rows.find(row=>row.archerNumber==='3')).toMatchObject({rank:2,tied:false,gap:1});
    await f.verify(latest);
  });

  it('keeps the venue display with names separate from the spectator view with numbers',async()=>{
    const f=await fixture(),selector={token:f.event.venueToken};
    const venue=(etag?:string)=>readAudienceResponse(f.env,selector,undefined,etag,options);
    const first=await f.read(),screen=await venue();
    expect((await f.submit(f.edits))?.map(r=>r.status)).toEqual(['received','received']);
    const updated=await venue(screen.etag),spectators=await f.read(first.etag);
    expect(updated.body).toContain('Sample Archer 1');
    expect(updated.body).toBe(JSON.stringify(await readAudienceResults(f.env,selector)));
    expect(numbers(spectators).rows[0]).toMatchObject({identity:'Archer 1',total:17});
    expect(spectators.etag).not.toBe(updated.etag);
    expect(spectators.accessTag).not.toBe(updated.accessTag);
    await f.verify(spectators);
  });

  it('updates venue arrows with each grouped edit and leaves them out for spectators and when turned off',async()=>{
    const f=await fixture(),selector={token:f.event.venueToken};
    const set=async(venueArrows:boolean)=>{
      const before=(await get<Event>(f.db,1,'events',f.event.id))!;
      await f.save([{collection:'events',id:f.event.id,before,body:{...before.body,audience:{...before.body.audience!,venueArrows}}}]);
    };
    const venue=(etag?:string)=>readAudienceResponse(f.env,selector,undefined,etag,options);
    const shown=(response:AudienceResponse)=>(JSON.parse(response.body!) as AudienceResults).rows.map(row=>[row.archerNumber,row.lastArrows]).sort();
    await set(true);
    const first=await venue();await f.read();
    expect(shown(first)).toEqual([['1',{end:2,symbols:['7']}],['2',{end:2,symbols:['7']}],['3',{end:2,symbols:['10']}]]);
    const batch=[edit(f.seed[0][1],'9'),edit(f.seed[1][0],'2')];
    f.queries.length=0;
    expect((await f.submit(batch))?.map(r=>r.status)).toEqual(['received','received']);
    const updated=await venue(first.etag),spectators=await f.read();
    // Both came from the grouped edit, without another full read.
    expect(f.queries.filter(q=>snapshot.test(q))).toHaveLength(0);
    expect(shown(updated)).toEqual([['1',{end:2,symbols:['9']}],['2',{end:2,symbols:['7']}],['3',{end:2,symbols:['10']}]]);
    expect(updated.body).toBe(JSON.stringify(await readAudienceResults(f.env,selector)));
    expect(spectators.body).not.toMatch(/lastArrows|symbols/);
    await f.verify(spectators);
    await set(false);
    expect((await venue(updated.etag)).body).not.toMatch(/lastArrows|symbols/);
    expect((await f.submit(batch.map(op=>edit(op,'5'))))?.map(r=>r.status)).toEqual(['received','received']);
    expect((await venue()).body).not.toMatch(/lastArrows|symbols/);
  });

  it('checks link access even for an unchanged validator and a recently updated projection',async()=>{
    const f=await fixture(),first=await f.read();
    expect((await f.submit(f.edits))?.map(r=>r.status)).toEqual(['received','received']);
    const latest=await f.read(first.etag);
    await f.verify(latest);
    const before=(await get<Event>(f.db,1,'events',f.event.id))!;
    await f.save([{collection:'events',id:f.event.id,before,body:{...before.body,
      audience:{...before.body.audience,spectatorSharing:false}}}]);
    await expect(f.read(latest.etag)).rejects.toMatchObject({status:404});
    await expect(f.read()).rejects.toMatchObject({status:404});
  });

  it('does not skip a roster change between a warm read and a successful score batch',async()=>{
    const f=await fixture(),first=await f.read();
    const before=(await get<Entry>(f.db,1,'entries',f.entries[2].id))!;
    await f.save([{collection:'entries',id:before.id,before,body:{...before.body,status:'withdrawn'}}]);
    expect((await f.submit(f.edits))?.map(r=>r.status)).toEqual(['received','received']);
    const updated=await f.read(first.etag);
    expect(numbers(updated).rows.find(row=>row.archerNumber==='3')).toMatchObject({participationStatus:'withdrawn',rank:null});
    await f.verify(updated);
  });

  it('does not advance from a stale command or a failed authorization check at commit',async()=>{
    const f=await fixture(),first=await f.read();
    expect((await f.submit(f.edits))?.map(r=>r.status)).toEqual(['received','received']);
    const latest=await f.read(first.etag);
    const stale={...f.edits[0],id:'private-stale',marks:[{id:'private-arrow',symbol:'1'}]};
    await expect(f.submit([stale,edit(f.edits[1],'7')])).resolves.toBeUndefined();
    await expect(f.read(latest.etag)).resolves.toMatchObject({status:304,body:null});
    const conflict=await receive(f.env,f.user,stale);
    expect(conflict.status).toBe('conflict');
    const afterConflict=await f.read(latest.etag);
    await f.verify(afterConflict);
    f.beforeCommit(()=>f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.user.id));
    const rejected=await f.submit([edit(f.seed[1][1],'2'),edit(f.seed[2][1],'1')]);
    expect(rejected?.map(r=>r.status)).toEqual(['blocked','blocked']);
    await expect(f.read(afterConflict.etag)).resolves.toMatchObject({status:304,body:null});
    expect((await f.read()).body).toBe(afterConflict.body);
  });

  it('reads the affected entries by index without a scan of the event for every archer',async()=>{
    const f=await fixture();
    await f.read();
    expect((await f.submit(f.edits))?.map(r=>r.status)).toEqual(['received','received']);
    expect(f.plans.some(step=>/SEARCH s USING INDEX .*generation=\? AND entry_id=\?/.test(step))).toBe(true);
    expect(f.plans.some(step=>step.startsWith('SCAN s ')||/SEARCH s .*event_id=\?/.test(step))).toBe(false);
  });

  it('keeps the previous results, journal, audit and operation IDs on a failed final insert',async()=>{
    const f=await fixture(),view=await f.read();
    const counts=()=>['mutations','journal','audit','operations','aggregates'].map(name=>
      f.sql.prepare('SELECT count(*) AS n FROM '+name).get()!.n);
    const before=counts();
    f.sql.exec("CREATE TRIGGER interrupt BEFORE INSERT ON operations BEGIN SELECT RAISE(ABORT,'Interrupted upload'); END");
    await expect(f.submit(f.edits)).rejects.toThrow('Interrupted upload');
    expect(counts()).toEqual(before);
    expect((await f.read(view.etag)).status).toBe(304);
    await f.verify(view);
    f.sql.exec('DROP TRIGGER interrupt');
    expect((await f.submit(f.edits))?.map(r=>r.status)).toEqual(['received','received']);
    await f.verify(await f.read(view.etag));
  });

  it.each(['expired','oversized'])('rebuilds exactly when the small public view is %s',async(reason)=>{
    vi.useFakeTimers({toFake:['Date']});
    vi.setSystemTime(new Date(at));
    const f=await fixture();
    if(reason==='oversized'){
      // A sibling end can have a larger record than either edited head.
      const padded=f.sql.prepare(`UPDATE aggregates SET body=json_set(body,'$.notes',?)
        WHERE collection='scores' AND entry_id=? AND json_extract(body,'$.end')=2`)
        .run('private-'.repeat(1100),f.entries[0].id);
      expect(padded.changes).toBe(1);
    }
    const view=await f.read();
    if(reason==='expired')vi.setSystemTime(Date.now()+121_000);
    f.queries.length=0;
    expect((await f.submit(f.edits))?.map(r=>r.status)).toEqual(['received','received']);
    const updated=await f.read(view.etag);
    expect(f.queries.filter(q=>snapshot.test(q))).toHaveLength(1);
    expect(numbers(updated).rows[0].total).toBe(17);
    await f.verify(updated);
  });

  it('keeps round links compatible with existing opaque keys',async()=>{
    const f=await fixture(),view=numbers(await f.read()),encoder=new TextEncoder();
    const key=await crypto.subtle.importKey('raw',encoder.encode(f.env.BETTER_AUTH_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
    const input=JSON.stringify(['workspace-one',1,f.event.id,'round',f.event.id]);
    const digest=await crypto.subtle.sign('HMAC',key,encoder.encode(input));
    expect(view.round?.key).toBe(Buffer.from(digest).toString('hex'));
  });

  it('keeps identical link, event and operation IDs separate by workspace and generation',async()=>{
    const a=await fixture(),b=await fixture('workspace-two'),c=await fixture('workspace-one',2);
    const before=await Promise.all([a.read(),b.read(),c.read()]);
    expect(new Set(before.map(view=>view.etag)).size).toBe(3);
    for(const [i,f] of [a,b,c].entries()){
      const batch=[edit(f.seed[0][0],String(i+1)),edit(f.seed[1][0],String(i+3))];
      expect((await f.submit(batch))?.map(r=>r.status)).toEqual(['received','received']);
    }
    for(const [i,f] of [a,b,c].entries()){
      const next=await f.read(before[i].etag);
      expect(numbers(next).rows.find(row=>row.archerNumber==='1')?.total).toBe(8+i);
      await f.verify(next);
    }
    await expect(readAudienceResponse({...a.env,WORKSPACE_SITE_ID:b.env.WORKSPACE_SITE_ID},a.selector,undefined,undefined,options))
      .rejects.toMatchObject({status:503});
  });

  it('withholds unpaired double-keeper totals, ranks and receipt times even after a grouped edit',async()=>{
    const f=await fixture('workspace-blind',1,'double'),first=await f.read();
    expect((await f.submit(f.edits))?.map(r=>r.status)).toEqual(['received','received']);
    const updated=await f.read(first.etag);
    expect(updated.etag).not.toBe(first.etag);
    for(const view of [first,updated]){
      const result=numbers(view);
      expect(result.lastReceivedAt).toBeNull();
      expect(result.rows).toHaveLength(3);
      for(const row of result.rows)expect(row).toMatchObject({status:'awaiting',rank:null,total:null,gap:null,
        lastRecordedEnd:null,lastEndStatus:null,completeEnds:0});
    }
    await f.verify(updated);
    await expect(readAudienceResponse(f.env,f.selector,f.user,updated.etag,options)).rejects.toMatchObject({status:403});
  });
});
