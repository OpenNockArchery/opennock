import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {afterEach,describe,expect,it} from 'vitest';
import type {AppEnv} from '../src/server/index';
import {evidenceRoutes} from '../src/server/evidence';
import {canReviewEvidence,canSeeEvidence,filterBootstrap,rawBootstrap} from '../src/server/access';
import {receive} from '../src/server/operations';
import {commit,get,site,type Change,type Env} from '../src/server/db';
import {createSampleData} from '../src/domain/seed';
import {scoreRecordKey,type Evidence,type Grant,type Round,type ScoreEnd,type User} from '../src/domain/types';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});
async function fixture(){
  const sql=new DatabaseSync(':memory:');databases.push(sql);for(const migration of ['0001_initial.sql','0002_operation_journal.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  let failCardRead=false;
  let beforeBatch:(()=>Promise<void>)|undefined,beforeRead:(()=>Promise<void>)|undefined;
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
    bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
    async first(){return sql.prepare(this.query).get(...this.values)??null;}
    async all(){
      if(failCardRead&&this.query.includes("p.collection='paperCaptures'"))return {success:false,results:[]};
      return {success:true,results:sql.prepare(this.query).all(...this.values)};
    }
  }
  const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const before=beforeBatch;beforeBatch=undefined;if(before)await before();sql.exec('BEGIN');try{const results=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
  const owner:User={id:'owner',name:'Synthetic owner',email:'owner@example.test',roles:['admin']},keeper:User={id:'keeper',name:'Synthetic keeper',email:'keeper@example.test',roles:['scorer']},coach:User={id:'coach',name:'Synthetic coach',email:'coach@example.test',roles:['coach']};
  const scribe:User={id:'transcriber',name:'Independent scribe',email:'scribe@example.test',roles:['scorer']};
  for(const user of [owner,keeper,coach,scribe])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  const sample=createSampleData('evidence-integrity'),event={...sample.events[0],status:'active' as const,publicToken:'private-spectator-token',venueToken:'private-venue-token',audienceCommand:{id:'private-command',actorId:'owner',requestHash:'private-hash'}},entry=sample.entries[0],other=sample.entries[1],preset={...sample.presets[0],ends:1,arrowsPerEnd:1};
  const round:Round={id:event.id,eventId:event.id,name:'Synthetic round',ordinal:1,presetId:preset.id,presetVersion:1,status:'open',sealedAt:'2026-11-21T09:00:00.000Z',policyDeclarations:[{id:'policy',policy:'double',kind:'initial',effectiveAt:'2026-11-21T09:00:00.000Z',actorId:owner.id,scope:'whole-round'}]};
  const grant:Grant={id:'grant',eventId:event.id,roundId:round.id,policyDeclarationId:'policy',userId:keeper.id,keeperId:keeper.id,keeperName:keeper.name,entryIds:[entry.id],slot:'A',actions:['score'],revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'};
  const bytes=new TextEncoder().encode('synthetic original bytes'),env:Env={DB:db,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3),EVIDENCE:{async get(){const action=beforeRead;beforeRead=undefined;if(action)await action();return {body:bytes};}} as unknown as R2Bucket};
  const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
  await save([{collection:'events',id:event.id,before:null,body:event},{collection:'rounds',id:round.id,before:null,body:round},{collection:'presets',id:preset.id+'@1',before:null,body:preset},{collection:'grants',id:grant.id,before:null,body:grant},...[entry,other].map(entry=>({collection:'entries',id:entry.id,before:null,body:entry})),...sample.people.slice(0,2).map((person,index)=>({collection:'people',id:person.id,before:null,body:{...person,coachIds:index===0?[coach.id]:[]}}))]);
  const evidence=(patch:Partial<Evidence>={}):Evidence&{objectKey:string}=>({id:'original',name:'original.pdf',mimeType:'application/pdf',bytes:bytes.length,hash:'canonical-pdf-sha256',eventId:event.id,roundId:round.id,entryId:entry.id,slot:'A',kind:'scorecard',pageCount:1,pages:[{page:1,status:'bound',entryId:entry.id}],createdAt:'2026-11-21T09:00:00.000Z',expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:keeper.id,objectKey:'private/original',...patch});
  const store=async(e:Evidence)=>save([{collection:'evidence',id:e.id,before:await get(db,1,'evidence',e.id),body:e}]);
  const score=(e:Evidence):ScoreEnd=>{const ref={eventId:event.id,roundId:round.id,entryId:entry.id,keeperId:keeper.id,end:1};return {...ref,id:scoreRecordKey(ref),policyDeclarationId:'policy',keeperName:keeper.name,slot:'A',marks:[{id:'arrow',symbol:'9'}],revision:1,lastOperationId:'original-score',orderKnown:false,outOfOrder:false,source:'paper',evidenceId:e.id,evidencePage:1,actorId:keeper.id,clientAt:'2026-11-21T10:00:00.000Z',receivedAt:'2026-11-21T10:00:01.000Z'};};
  const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',[owner,keeper,coach].find(u=>u.id===c.req.header('X-Test-Actor'))??owner);await next();});app.onError(error=>{if(error instanceof HTTPException)return error.getResponse();throw error;});evidenceRoutes(app);
  const post=(id:string,body:unknown,user=owner)=>app.request('/api/evidence/'+id,{method:'POST',headers:{'Content-Type':'application/json','X-Test-Actor':user.id},body:JSON.stringify(body)},env);
  const original=(id:string,user=owner)=>app.request('/api/evidence/'+id+'/file',{headers:{'X-Test-Actor':user.id}},env);
  const data=()=>rawBootstrap(db,{generation:1} as Awaited<ReturnType<typeof site>>,owner);
  const command=async(e:Evidence)=>({id:crypto.randomUUID(),siteId:(await site(db)).site_id,generation:1,deviceId:'synthetic-device',grantId:'grant-b',eventId:event.id,roundId:round.id,policyDeclarationId:'policy',entryId:entry.id,keeperId:'independent-b',slot:'B',end:1,baseRevision:0,predecessorId:null,marks:[{id:'arrow-b',symbol:'9'}],orderKnown:false,outOfOrder:false,kind:'marks',source:'paper',evidenceId:e.id,evidencePage:1,clientAt:'2026-11-21T11:00:00.000Z'});
  const grantB=()=>save([{collection:'grants',id:'grant-b',before:null,body:{...grant,id:'grant-b',userId:scribe.id,keeperId:'independent-b',keeperName:'Independent keeper',slot:'B',mode:'paper'}}]);
  return {sql,db,env,owner,keeper,coach,scribe,event,entry,other,grant,round,evidence,store,score,save,post,original,data,command,grantB,bytes,failCardLookup:()=>{failCardRead=true;},beforeNextCommit:(action:()=>Promise<void>)=>{beforeBatch=action;},beforeNextOriginalRead:(action:()=>Promise<void>)=>{beforeRead=action;}};
}

describe('original evidence integrity and private review',()=>{
  it('allows an assigned single-page original and scoped coach read, without giving coaches review authority',async()=>{
    const f=await fixture(),e=f.evidence();await f.store(e);
    for(const user of [f.keeper,f.coach,f.owner]){const response=await f.original(e.id,user);expect(response.status).toBe(200);expect(new Uint8Array(await response.arrayBuffer())).toEqual(f.bytes);expect(response.headers.get('Cache-Control')).toBe('private, no-store');}
    expect((await f.post(e.id,{_version:1,pages:[{page:1,status:'excluded',note:'cannot mutate'}]},f.coach)).status).toBe(403);
    expect((await get<Evidence>(f.db,1,'evidence',e.id))!.body).toEqual(e);
    const person=await get<{coachIds:string[]}>(f.db,1,'people',f.entry.archerId);await f.save([{collection:'people',id:f.entry.archerId,before:person,body:{...person!.body,coachIds:[]}}]);
    expect((await f.original(e.id,f.coach)).status).toBe(404);
  });

  it('withholds cross-entry batches completely and strips unbound page metadata from own review projections',async()=>{
    const f=await fixture(),cross=f.evidence({pageCount:2,pages:[{page:1,status:'bound',entryId:f.entry.id},{page:2,status:'bound',entryId:f.other.id,note:'another private card'}]});await f.store(cross);
    for(const user of [f.keeper,f.coach]){expect((await f.original(cross.id,user)).status).toBe(404);expect(filterBootstrap(await f.data(),user).evidence).toEqual([]);expect(canReviewEvidence(user,cross,await f.data())).toBe(false);}
    expect((await f.original(cross.id)).status).toBe(200);
    // A separate file used only by this keeper may still be reviewed. Mixing
    // the two fixtures would amount to relabelling the shared original.
    const mixed=f.evidence({id:'own',hash:'own-pdf',pageCount:2,pages:[{page:1,status:'bound',entryId:f.entry.id},{page:2,status:'excluded',entryId:f.entry.id,note:'retained private review note'}]});await f.store(mixed);
    expect((await f.original(mixed.id,f.keeper)).status).toBe(404);expect((await f.original(mixed.id,f.coach)).status).toBe(404);
    const projected=filterBootstrap(await f.data(),f.keeper);expect(projected.evidence[0].pages).toEqual([{page:1,status:'bound',entryId:f.entry.id},{page:2,status:'excluded'}]);
    expect(projected.events[0].publicToken).toBeUndefined();expect(projected.events[0].venueToken).toBeUndefined();expect(projected.events[0].audienceCommand).toBeUndefined();expect(JSON.stringify(projected.evidence)).not.toContain('objectKey');
    expect(filterBootstrap(await f.data(),f.coach).evidence).toEqual([]);
    expect(filterBootstrap(await f.data(),f.owner).evidence.find(e=>e.id===mixed.id)!.pages[1].note).toBe('retained private review note');
    const reviewed=await f.post(mixed.id,{_version:1,pages:projected.evidence[0].pages},f.keeper);expect(reviewed.status).toBe(200);expect(JSON.stringify(await reviewed.json())).not.toContain('retained private review note');
    expect((await get<Evidence>(f.db,1,'evidence',mixed.id))!.body.pages[1]).toEqual(mixed.pages[1]);
    const pending=f.evidence({id:'pending',hash:'new-pdf',pages:[{page:1,status:'pending'}],jobStatus:'review'});await f.store(pending);
    expect(canReviewEvidence(f.keeper,pending,await f.data())).toBe(true);expect(canSeeEvidence(f.keeper,pending,await f.data())).toBe(false);
    expect((await f.post(pending.id,{_version:1,pages:[{page:1,status:'bound',entryId:f.entry.id}]},f.keeper)).status).toBe(200);
    expect((await f.original(pending.id,f.keeper)).status).toBe(200);
  });

  it('keeps a combined original restricted after a review narrows its page bindings, even under a new file ID',async()=>{
    const f=await fixture(),batch=f.evidence({pageCount:2,pages:[{page:1,status:'bound',entryId:f.entry.id},{page:2,status:'bound',entryId:f.other.id}]});
    await f.store(batch);
    const pages=batch.pages.map(p=>({...p,entryId:f.entry.id}));
    expect((await f.post(batch.id,{_version:1,pages})).status).toBe(200);
    const alias={...batch,id:'same-file',pages};
    await f.store(alias);
    for(const user of [f.keeper,f.coach]){
      expect(filterBootstrap(await f.data(),user).evidence).toEqual([]);
      for(const e of [batch,alias]){
        expect((await f.original(e.id,user)).status).toBe(404);
        expect((await f.post(e.id,{_version:1,pages},user)).status).toBe(403);
      }
    }
    expect((await f.original(batch.id,f.owner)).status).toBe(200);
  });

  it('does not release an original if its authorization changes while private bytes are being fetched',async()=>{
    const f=await fixture(),e=f.evidence();await f.store(e);
    f.beforeNextOriginalRead(async()=>{const grant=await get<Grant>(f.db,1,'grants',f.grant.id);await f.save([{collection:'grants',id:f.grant.id,before:grant,body:{...grant!.body,revoked:true}}]);});
    const response=await f.original(e.id,f.keeper);expect(response.status).toBe(409);expect(await response.text()).not.toContain(new TextDecoder().decode(f.bytes));
    expect((await f.original(e.id,f.keeper)).status).toBe(404);
  });

  it('requires a current expected review version and refuses authority revoked during the commit',async()=>{
    const f=await fixture(),e=f.evidence();await f.store(e);
    expect((await f.post(e.id,{keep:true})).status).toBe(400);expect((await f.post(e.id,{_version:0,keep:true})).status).toBe(400);
    expect((await f.post(e.id,{_version:1,keep:true})).status).toBe(200);
    expect((await f.post(e.id,{_version:1,hold:true})).status).toBe(409);
    expect((await get<Evidence>(f.db,1,'evidence',e.id))!.body).toMatchObject({hold:false,keep:true});
    f.beforeNextCommit(async()=>{const grant=await get<Grant>(f.db,1,'grants',f.grant.id);await f.save([{collection:'grants',id:f.grant.id,before:grant,body:{...grant!.body,revoked:true}}]);});
    expect((await f.post(e.id,{_version:2,pages:[{page:1,status:'bound',entryId:f.entry.id,note:'raced'}]},f.keeper)).status).toBe(409);
    expect((await get<Evidence>(f.db,1,'evidence',e.id))!.version).toBe(2);
  });

  it('never lets combined admin and keeper roles release or review the partner original',async()=>{
    const f=await fixture(),e=f.evidence({slot:'B'});await f.store(e);const grant=await get<Grant>(f.db,1,'grants',f.grant.id);await f.save([{collection:'grants',id:f.grant.id,before:grant,body:{...grant!.body,userId:f.owner.id}}]);
    expect((await f.original(e.id)).status).toBe(404);expect((await f.post(e.id,{_version:1,keep:true})).status).toBe(403);expect(filterBootstrap(await f.data(),f.owner).evidence).toEqual([]);
  });

  it('locks referenced associations through retained history while allowing attributable review notes and retention',async()=>{
    const f=await fixture(),e=f.evidence();await f.store(e);const score=f.score(e);await f.save([{collection:'scores',id:score.id,before:null,body:score}]);
    const head=await get(f.db,1,'scores',score.id);await f.save([{collection:'scores',id:score.id,before:head,body:{...score,evidenceId:'later-source',evidencePage:2},deleted:true}]);
    for(const patch of [{slot:'B'},{entryId:f.other.id},{pages:[{page:1,status:'excluded'}]},{pages:[{page:1,status:'bound',entryId:f.other.id}]}])expect((await f.post(e.id,{_version:1,...patch})).status).toBe(409);
    expect((await get<Evidence>(f.db,1,'evidence',e.id))!.body).toEqual(e);
    expect((await f.post(e.id,{_version:1,hold:true,pages:[{page:1,status:'bound',entryId:f.entry.id,note:'Original checked; association retained.'}]})).status).toBe(200);
    expect((await get<Evidence>(f.db,1,'evidence',e.id))!.body).toMatchObject({slot:'A',entryId:f.entry.id,hold:true,pages:[{page:1,status:'bound',entryId:f.entry.id,note:'Original checked; association retained.'}]});
  });

  it('does not separate a page that already anchors an individual paper score or let a scoring admin approve a split',async()=>{
    const f=await fixture(),source=f.evidence(),score=f.score(source);
    await f.store(source);
    for(const [x,entry] of [f.entry,f.other].entries())await f.store(f.evidence({
      id:'copy-'+x,hash:'copy-'+x,mimeType:'image/png',entryId:entry.id,pages:[{page:1,status:'bound',entryId:entry.id}],
      extract:{originalId:source.id,originalHash:source.hash,originalVersion:1,page:1,rotation:0,sourceWidth:2,sourceHeight:1,x,y:0,width:1,height:1}
    }));
    await f.save([{collection:'scores',id:score.id,before:null,body:score}]);
    const split={_version:1,entryId:null,pages:[{page:1,status:'split',areas:{count:2,copyIds:['copy-0','copy-1']}}]};
    const blocked=await f.post(source.id,split);
    expect(blocked.status).toBe(409);expect(await blocked.text()).toContain('Scores already use this page');
    await f.save([{collection:'grants',id:f.grant.id,before:await get(f.db,1,'grants',f.grant.id),body:{...f.grant,userId:f.owner.id}}]);
    expect((await f.post(source.id,split)).status).toBe(403);
    expect((await get(f.db,1,'evidence',source.id))!.body).toEqual(source);
  });

  it('rejects same-ID historical slot reuse at score receipt even if a prior unsafe rebind already exists',async()=>{
    const f=await fixture(),e=f.evidence();await f.store(e);const score=f.score(e);await f.save([{collection:'scores',id:score.id,before:null,body:score}]);
    const head=await get(f.db,1,'scores',score.id);await f.save([{collection:'scores',id:score.id,before:head,body:{...score,evidenceId:'corrected-source'},deleted:true}]);
    const rebound={...e,slot:'B' as const};await f.store(rebound);await f.grantB();
    expect(await receive(f.env,f.scribe,await f.command(rebound))).toMatchObject({status:'rejected',reason:expect.stringContaining('same original paper page')});
    expect(f.sql.prepare("SELECT count(*) AS n FROM aggregates WHERE collection='scores' AND deleted=0").get()!.n).toBe(0);
  });

  it('matches canonical hash and page across aliases and retained deleted sources for review and score receipt',async()=>{
    const f=await fixture(),e=f.evidence();await f.store(e);const score=f.score(e);await f.save([{collection:'scores',id:score.id,before:null,body:score}]);
    const old=await get(f.db,1,'evidence',e.id),head=await get(f.db,1,'scores',score.id);await f.save([{collection:'evidence',id:e.id,before:old,body:{...e,hash:'later-rewritten-hash',pages:[{page:1,status:'excluded'}]},deleted:true},{collection:'scores',id:score.id,before:head,body:{...score,evidenceId:'later-source'},deleted:true}]);
    const alias=f.evidence({id:'alias',slot:'B',pages:[{page:1,status:'pending'}],jobStatus:'review'});await f.store(alias);
    expect((await f.post(alias.id,{_version:1,pages:[{page:1,status:'bound',entryId:f.entry.id}]})).status).toBe(400);
    const bound={...alias,pages:[{page:1,status:'bound' as const,entryId:f.entry.id}]};await f.store(bound);await f.grantB();
    expect(await receive(f.env,f.scribe,await f.command(bound))).toMatchObject({status:'rejected',reason:expect.stringContaining('same original paper page')});
    const differentPage={...bound,pageCount:2,pages:[{page:1,status:'excluded' as const},{page:2,status:'bound' as const,entryId:f.entry.id}]};await f.store(differentPage);
    expect(await receive(f.env,f.scribe,{...await f.command(differentPage),evidencePage:2})).toMatchObject({status:'received'});
  });
});

async function linkedPageFixture(){
  const f=await fixture(),sessionId=crypto.randomUUID();
  Object.assign(f.owner,{sessionId});
  f.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(f.owner.id,f.owner.name,f.owner.email,1,1);
  f.sql.prepare('INSERT INTO "session"(id,userId,token,createdAt,updatedAt,expiresAt) VALUES(?,?,?,?,?,?)')
    .run(sessionId,f.owner.id,crypto.randomUUID(),1,1,Date.now()+3600_000);
  const primary=f.evidence({id:'retained',hash:'file1'}),copy=f.evidence({id:'rescan',hash:'file2',pages:[{page:1,status:'pending'}],jobStatus:'review'});
  await f.store(primary);await f.store(copy);
  const link={page:1,status:'duplicate' as const,entryId:f.entry.id,linkedPage:{evidenceId:primary.id,page:1,version:1}};
  return {...f,sessionId,primary,copy,link,review:()=>f.post(copy.id,{_version:1,pages:[link]})};
}

describe('page reviews keep the exact original and record',()=>{
  it('keeps a reference through later notes, hides it from the keeper and protects the page in use',async()=>{
    const f=await linkedPageFixture();
    expect((await f.post(f.copy.id,{_version:1,pages:[f.link]},f.keeper)).status).toBe(403);
    expect((await f.review()).status).toBe(200);
    const current=await f.data();
    expect(current.evidence.find(file=>file.id===f.copy.id)?.pages).toEqual([f.link]);
    expect(JSON.stringify(filterBootstrap(current,f.keeper).evidence)).not.toContain('linkedPage');
    expect((await f.post(f.primary.id,{_version:1,pages:[{page:1,status:'excluded'}]})).status).toBe(409);
    expect((await f.post(f.primary.id,{_version:1,pages:[{...f.primary.pages[0],note:'Flat scan'}]})).status).toBe(200);
    expect((await f.post(f.copy.id,{_version:2,pages:[{...f.link,note:'Same sheet'}]})).status).toBe(200);
    expect((await get<Evidence>(f.db,1,'evidence',f.copy.id))!.body.pages[0].linkedPage).toEqual(f.link.linkedPage);
  });
  it('rejects a missing, future, stale, chained, self, wrong entry or wrong record reference',async()=>{
    const f=await linkedPageFixture();
    const pair={...f.link,linkedPage:{...f.link.linkedPage,evidenceId:f.copy.id,version:2}};
    for(const page of [{...f.link,linkedPage:undefined},pair,{...f.link,entryId:f.other.id},
      ...[{version:2},{evidenceId:'missing'},{page:2}].map(p=>({...f.link,linkedPage:{...f.link.linkedPage,...p}}))]){
      expect((await f.post(f.copy.id,{_version:1,pages:[page]})).status).toBe(409);
    }
    expect((await f.post(f.copy.id,{_version:1,slot:'B',pages:[f.link]})).status).toBe(409);
    await f.store({...f.primary,hold:true});
    expect((await f.review()).status).toBe(409);
    expect((await f.post(f.copy.id,{_version:1,pages:[{...f.link,linkedPage:{...f.link.linkedPage,version:2}}]})).status).toBe(200);
    const another={...f.copy,id:'second-copy',hash:'file3'};await f.store(another);
    expect((await f.post(another.id,{_version:1,pages:[pair]})).status).toBe(409);
    expect((await f.post(f.primary.id,{_version:2,pages:[pair]})).status).toBe(409);
  });
  it('keeps the prior decision when the card lookup fails even if the query returns no rows',async()=>{
    const f=await linkedPageFixture();f.failCardLookup();
    expect((await f.review()).status).toBe(409);
    expect((await get<Evidence>(f.db,1,'evidence',f.copy.id))!.body.pages).toEqual(f.copy.pages);
  });
  it('requires the organizer session to remain valid until the write commits',async()=>{
    const f=await linkedPageFixture();
    f.beforeNextCommit(async()=>{f.sql.prepare('DELETE FROM "session" WHERE id=?').run(f.sessionId);});
    expect((await f.review()).status).toBe(409);
    expect((await get<Evidence>(f.db,1,'evidence',f.copy.id))!.body.pages).toEqual(f.copy.pages);
  });
  it('cannot transcribe or count a skipped page as a fresh keeper record',async()=>{
    const f=await linkedPageFixture();await f.grantB();
    await f.store({...f.primary,slot:'B'});
    for(const status of ['duplicate','replaced','excluded'] as const){
      const file={...f.copy,slot:'B' as const,id:'skipped-'+status,hash:'skipped-'+status};await f.store(file);
      const page=status==='excluded'?{page:1,status}:{...f.link,status,linkedPage:{...f.link.linkedPage,version:2}};
      expect((await f.post(file.id,{_version:1,pages:[page]})).status).toBe(200);
      expect(await receive(f.env,f.scribe,await f.command(file))).toMatchObject({status:'rejected'});
    }
    expect((await f.data()).scores).toHaveLength(0);
  });
});

describe('same page in a second upload',()=>{
  it('prevents assigning a second copy even if the file id, name and keeper change',async()=>{
    const f=await linkedPageFixture();
    expect((await f.review()).status).toBe(200);
    for(const slot of ['A','B'] as const){
      const other={...f.copy,slot,name:'Renamed.pdf',id:'again-'+slot};
      await f.store(other);
      expect((await f.post(other.id,{_version:1,pages:f.primary.pages})).status).toBe(409);
      const page={...f.link,linkedPage:{evidenceId:f.primary.id,page:1,version:1}};
      expect((await f.post(other.id,{_version:1,slot:'A',pages:[page]})).status).toBe(200);
    }
  });
  it('permits choosing one of two byte-identical uploads as the original',async()=>{
    const f=await linkedPageFixture();
    const same={...f.copy,id:'same-file',hash:f.primary.hash};
    await f.store(same);
    expect((await f.post(same.id,{_version:1,pages:[{...f.link,status:'replaced'}]})).status).toBe(409);
    expect((await f.post(same.id,{_version:1,pages:[f.link]})).status).toBe(200);
    expect((await f.post(f.primary.id,{_version:1,hold:true})).status).toBe(200);
  });
  it('refuses a review that would leave another upload or crop of a skipped page in use',async()=>{
    for(const crop of [false,true]){
      const f=await linkedPageFixture();
      const other={...f.primary,id:'bound-again',hash:crop?'cropped':f.copy.hash};
      if(crop)Object.assign(other,{extract:{originalId:'earlier-upload',originalHash:f.copy.hash,page:1}});
      await f.store(other);
      expect((await f.review()).status).toBe(409);
      expect((await get<Evidence>(f.db,1,'evidence',f.copy.id))!.version).toBe(1);
    }
  });
});
