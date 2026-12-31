import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {PDFDocument} from 'pdf-lib';
import {afterEach,describe,expect,it} from 'vitest';
import type {AppEnv} from '../src/server/index';
import {workflowRoutes} from '../src/server/workflows';
import {evidenceRoutes} from '../src/server/evidence';
import {prepareRoundLaneVisits} from '../src/server/round-lanes';
import {changeRound,loadRound} from '../src/server/rounds';
import {receive} from '../src/server/operations';
import {commit,get,list,site,type Change,type Env} from '../src/server/db';
import {createSampleData} from '../src/domain/seed';
import {scoreRecordKey,type Evidence,type Event,type Grant,type LaneVisit,type Note,type Round,type ScoreEnd,type User} from '../src/domain/types';
import {validateScore} from '../src/domain/scoring';

const databases:DatabaseSync[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.close();});
async function fixture(){
  const sql=new DatabaseSync(':memory:');databases.push(sql);for(const migration of ['0001_initial.sql','0002_operation_journal.sql','0014_evidence_uploads.sql','0016_quick_practice.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
  let beforeBatch:(()=>Promise<void>)|undefined;
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
    bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit exceeded');return new Statement(this.query,values);}
    async first(){return sql.prepare(this.query).get(...this.values)??null;}
    async all(){return {success:true,results:sql.prepare(this.query).all(...this.values)};}
    async run(){const result=sql.prepare(this.query).run(...this.values);return {meta:{changes:Number(result.changes)}};}
  }
  const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
    // Inject domain races at the domain commit, after admission and reservation.
    if(statements.some(statement=>statement.query.startsWith('INSERT INTO mutations('))){const before=beforeBatch;beforeBatch=undefined;if(before)await before();}
    sql.exec('BEGIN');try{const results=statements.map(s=>({meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}}));sql.exec('COMMIT');return results;}catch(error){sql.exec('ROLLBACK');throw error;}
  }} as unknown as D1Database;
  const owner:User={id:'owner',name:'Synthetic owner',email:'owner@example.test',roles:['admin']},keeper:User={id:'keeper',name:'Synthetic keeper',email:'keeper@example.test',roles:['scorer']};
  for(const user of [owner,keeper])sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
  const sample=createSampleData('round-workflows'),event:Event={...sample.events[0],status:'active'};
  const entry=sample.entries[0],preset={...sample.presets[0],ends:1,arrowsPerEnd:1},otherPreset={...sample.presets[1],ends:2,arrowsPerEnd:1,marks:[{symbol:'Z',points:7,tieOrder:1},{symbol:'M',points:0,tieOrder:0}]};
  const round=(roundId:string,ordinal:number):Round=>({id:roundId,eventId:event.id,name:`Round ${ordinal}`,ordinal,presetId:ordinal===1?preset.id:otherPreset.id,presetVersion:1,status:'open',sealedAt:'2026-11-21T09:00:00.000Z',policyDeclarations:[{id:`${roundId}:policy`,policy:'single',kind:'initial',effectiveAt:'2026-11-21T09:00:00.000Z',actorId:owner.id,scope:'whole-round'}]});
  const first=round(event.id,1),second=round('second-round',2),objects=new Map<string,ArrayBuffer>();
  const env:Env={DB:db,BETTER_AUTH_SECRET:'synthetic-test-secret'.repeat(3),EVIDENCE:{async put(key:string,bytes:ArrayBuffer){objects.set(key,bytes);},async delete(key:string){objects.delete(key);},async get(key:string){const body=objects.get(key);return body?{body}:null;}} as unknown as R2Bucket};
  const save=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
  await save([{collection:'events',id:event.id,before:null,body:event},{collection:'entries',id:entry.id,before:null,body:entry},{collection:'people',id:entry.archerId,before:null,body:sample.people[0]},...([preset,otherPreset].map(p=>({collection:'presets',id:`${p.id}@${p.version}`,before:null,body:p}))),...([first,second].map(r=>({collection:'rounds',id:r.id,before:null,body:r})))]);
  const score=(r:Round,end=1,symbol=r.id===first.id?'9':'Z'):ScoreEnd=>{const ref={eventId:event.id,roundId:r.id,entryId:entry.id,keeperId:keeper.id,end};return {...ref,id:scoreRecordKey(ref),policyDeclarationId:r.policyDeclarations[0].id,keeperName:keeper.name,slot:'A',marks:[{id:`arrow-${r.id}-${end}`,symbol}],revision:1,lastOperationId:`op-${r.id}-${end}`,orderKnown:false,outOfOrder:false,source:'digital',actorId:keeper.id,clientAt:'2026-11-21T10:00:00.000Z',receivedAt:'2026-11-21T10:00:01.000Z'};};
  const visit=(r:Round):LaneVisit=>({id:'visit-'+r.id,eventId:event.id,roundId:r.id,entryId:entry.id,groupId:entry.groupId,laneId:null,firstEnd:1,lastEnd:null,distance:entry.distance,unit:'m',face:'80 cm',setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber},sequence:1,at:'2026-11-21T09:00:00.000Z',actorId:owner.id});
  const prepare=()=>save([first,second].map(r=>({collection:'laneVisits',id:visit(r).id,before:null,body:visit(r)})));
  const grant=(r:Round,actions:Grant['actions']=['score'],user=keeper):Grant=>({id:`grant-${r.id}-${actions?.join('-')}`,eventId:event.id,roundId:r.id,policyDeclarationId:r.policyDeclarations[0].id,userId:user.id,keeperId:keeper.id,keeperName:keeper.name,entryIds:[entry.id],slot:'A',actions,revoked:false,expiresAt:'2099-01-01T00:00:00.000Z'});
  const app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',c.req.header('X-Test-Actor')===keeper.id?keeper:owner);await next();});app.onError(error=>{if(error instanceof HTTPException)return error.getResponse();throw error;});workflowRoutes(app);evidenceRoutes(app);
  const post=(path:string,body:unknown,user=owner)=>app.request(path,{method:'POST',headers:{'Content-Type':'application/json','X-Test-Actor':user.id},body:JSON.stringify(body)},env);
  const document=await PDFDocument.create();document.addPage([200,200]);const pdf=await document.save();
  const upload=(r:Round,slot:'A'|'B'='A',user=owner)=>{const form=new FormData();form.set('file',new File([new Uint8Array(pdf)],'original.pdf',{type:'application/pdf'}));form.set('eventId',event.id);form.set('roundId',r.id);form.set('entryId',entry.id);form.set('slot',slot);return app.request('/api/evidence',{method:'POST',headers:{'X-Test-Actor':user.id},body:form},env);};
  return {sql,db,env,owner,keeper,event,entry,first,second,preset,otherPreset,app,post,save,score,visit,prepare,grant,upload,objects,beforeNextCommit:(action:()=>Promise<void>)=>{beforeBatch=action;}};
}

describe('round-aware workflows and original evidence',()=>{
  it('accepts and clears a written-total ruling through legacy /api/corrections',async()=>{
    const f=await fixture(),uploaded=await f.upload(f.first);expect(uploaded.status).toBe(200);const {evidence}=await uploaded.json() as {evidence:Evidence};
    const reviewed=await f.post('/api/evidence/'+evidence.id,{_version:1,entryId:f.entry.id,slot:'A',pages:[{page:1,status:'bound',entryId:f.entry.id}]});expect(reviewed.status).toBe(200);
    const score={...f.score(f.first),source:'paper' as const,writtenTotal:8,evidenceId:evidence.id,evidencePage:1,laneVisitId:f.visit(f.first).id};
    const correctionGrant=f.grant(f.first,['correct'],f.owner);await f.prepare();await f.save([{collection:'scores',id:score.id,before:null,body:score},{collection:'grants',id:correctionGrant.id,before:null,body:correctionGrant}]);
    const base={scoreId:score.id,expectedRevision:1,marks:score.marks,orderKnown:score.orderKnown,outOfOrder:score.outOfOrder,laneVisitId:score.laneVisitId,reason:'Verified the handwritten total against the complete source marks.'};
    expect((await f.post('/api/corrections',{...base,operationId:'unauthorized-paper-total',writtenTotalAction:'accept-calculated'},f.keeper)).status).toBe(403);
    const accepted=await f.post('/api/corrections',{...base,operationId:'accept-paper-total',writtenTotalAction:'accept-calculated'},f.owner);expect(accepted.status).toBe(200);
    const afterAccept=(await get<ScoreEnd>(f.db,1,'scores',score.id))!.body;expect(afterAccept.writtenTotal).toBe(8);expect(afterAccept.writtenTotalRuling).toMatchObject({actorId:f.owner.id,reason:base.reason,scoreId:score.id,scoreRevision:2,writtenTotal:8,evidenceId:evidence.id,evidencePage:1});expect(validateScore(afterAccept,f.preset)).toMatchObject({valid:true,complete:true});
    const cleared=await f.post('/api/corrections',{...base,expectedRevision:2,operationId:'clear-paper-total',writtenTotalAction:'clear-ruling'},f.owner);expect(cleared.status).toBe(200);
    const afterClear=(await get<ScoreEnd>(f.db,1,'scores',score.id))!.body;expect(afterClear.writtenTotal).toBe(8);expect(afterClear.writtenTotalRuling).toBeUndefined();expect(validateScore(afterClear,f.preset).valid).toBe(false);
  });
  it('publishes each pinned round independently and correction reopens only its own publication',async()=>{
    const f=await fixture(),scores=[f.score(f.first),f.score(f.second),f.score(f.second,2)].map(score=>({...score,laneVisitId:'visit-'+score.roundId}));await f.prepare();
    await f.save(scores.map(score=>({collection:'scores',id:score.id,before:null,body:score})));
    const first=await f.post('/api/publish',{eventId:f.event.id});expect(first.status).toBe(200);
    expect((await get<Event>(f.db,1,'events',f.event.id))!.body.status).toBe('review');
    const firstPublished=(await get<Round>(f.db,1,'rounds',f.first.id))!.body;
    expect(firstPublished.publication).toBeDefined();expect((await get<Round>(f.db,1,'rounds',f.second.id))!.body.publication).toBeUndefined();
    const second=await f.post('/api/publish',{eventId:f.event.id,roundId:f.second.id});expect(second.status).toBe(200);
    expect((await get<Event>(f.db,1,'events',f.event.id))!.body.status).toBe('published');
    const publications=await list<{roundId:string;results:{total:number}[];preset:{id:string};policyDeclarations:unknown[]}>(f.db,1,'publications');
    expect(publications.find(p=>p.roundId===f.first.id)?.results[0].total).toBe(9);expect(publications.find(p=>p.roundId===f.second.id)?.results[0].total).toBe(14);
    expect(publications.find(p=>p.roundId===f.second.id)?.preset.id).toBe(f.otherPreset.id);expect(publications.every(p=>p.policyDeclarations.length===1)).toBe(true);
    const command={operationId:'correction-second',scoreId:scores[1].id,expectedRevision:1,marks:[{id:scores[1].marks[0].id,symbol:'Z'}],orderKnown:true,outOfOrder:false,reason:'Confirm recorded shooting order'};
    expect((await f.post('/api/corrections',command)).status).toBe(200);
    expect((await get<Round>(f.db,1,'rounds',f.first.id))!.body).toEqual(firstPublished);
    expect((await get<Round>(f.db,1,'rounds',f.second.id))!.body).toMatchObject({status:'open'});expect((await get<Round>(f.db,1,'rounds',f.second.id))!.body.publication).toBeUndefined();
    expect((await get<Event>(f.db,1,'events',f.event.id))!.body).toMatchObject({status:'review'});expect((await get<Event>(f.db,1,'events',f.event.id))!.body.publication).toBeUndefined();
    expect((await f.post('/api/corrections',command)).status).toBe(200);expect((await get<ScoreEnd>(f.db,1,'scores',scores[1].id))!.body.revision).toBe(2);
    expect(await list(f.db,1,'publications')).toHaveLength(2);
  });
  it('invalidates a closed event publication on authorized correction without restoring scoring authority',async()=>{
    const f=await fixture();await f.prepare();const scores=[f.score(f.first),f.score(f.second),f.score(f.second,2)].map(score=>({...score,laneVisitId:'visit-'+score.roundId})),capture={...f.grant(f.second),revoked:true},correction=f.grant(f.second,['correct']);
    await f.save([...scores.map(score=>({collection:'scores',id:score.id,before:null,body:score})),...[capture,correction].map(grant=>({collection:'grants',id:grant.id,before:null,body:grant}))]);
    expect((await f.post('/api/publish',{eventId:f.event.id})).status).toBe(200);
    expect((await f.post('/api/publish',{eventId:f.event.id,roundId:f.second.id})).status).toBe(200);
    const publishedEvent=await get<Event>(f.db,1,'events',f.event.id),publishedFirst=await get<Round>(f.db,1,'rounds',f.first.id),publishedSecond=await get<Round>(f.db,1,'rounds',f.second.id),publications=await list(f.db,1,'publications'),grants=await list<Grant>(f.db,1,'grants');
    expect(publishedEvent!.body.publication).toBeDefined();
    await f.save([{collection:'events',id:f.event.id,before:publishedEvent,body:{...publishedEvent!.body,status:'closed'}}]);
    const command={operationId:'closed-event-correction',scoreId:scores[1].id,expectedRevision:1,marks:[{id:scores[1].marks[0].id,symbol:'M'}],orderKnown:false,outOfOrder:false,reason:'Correct the retained original card after the event closed.'};
    const response=await f.post('/api/corrections',command,f.keeper);expect(response.status).toBe(200);
    const revisedEvent=await get<Event>(f.db,1,'events',f.event.id),revisedRound=await get<Round>(f.db,1,'rounds',f.second.id),revisedScore=await get<ScoreEnd>(f.db,1,'scores',scores[1].id);
    expect(revisedEvent!.body.status).toBe('review');expect(revisedEvent!.body.publication).toBeUndefined();
    expect(revisedRound!.body).toMatchObject({status:'open',policyDeclarations:publishedSecond!.body.policyDeclarations,sealedAt:publishedSecond!.body.sealedAt});expect(revisedRound!.body.publication).toBeUndefined();
    expect(await get<Round>(f.db,1,'rounds',f.first.id)).toEqual(publishedFirst);
    expect(await list(f.db,1,'publications')).toEqual(publications);expect(await list<Grant>(f.db,1,'grants')).toEqual(grants);
    expect(revisedScore!.body).toMatchObject({revision:2,lastOperationId:command.operationId,keeperId:scores[1].keeperId,policyDeclarationId:scores[1].policyDeclarationId,roundId:f.second.id,marks:command.marks,actorId:f.keeper.id});
    const audits=f.sql.prepare("SELECT * FROM audit WHERE kind='score-correction'").all();expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({actor_id:f.keeper.id,entry_id:f.entry.id,reason:command.reason});
    expect(JSON.parse(String(audits[0].before_json))).toEqual(scores[1]);expect(JSON.parse(String(audits[0].after_json))).toEqual(revisedScore!.body);
    const mutationRows=f.sql.prepare('SELECT collection,entity_id,body FROM journal WHERE mutation_id=?').all(audits[0].mutation_id as string);
    expect(mutationRows.filter(row=>row.collection!=='_commits').map(row=>[row.collection,row.entity_id])).toEqual([['scores',scores[1].id],['rounds',f.second.id],['events',f.event.id]]);
    const state=await site(f.db),ordinary={id:'capture-after-formal-correction',siteId:state.site_id,generation:1,deviceId:'test-device',grantId:correction.id,eventId:f.event.id,entryId:f.entry.id,keeperId:correction.keeperId,slot:'A',roundId:f.second.id,policyDeclarationId:correction.policyDeclarationId,end:1,baseRevision:2,predecessorId:command.operationId,marks:command.marks,orderKnown:false,outOfOrder:false,kind:'marks',source:'digital',clientAt:'2026-11-21T12:00:00.000Z'};
    expect(await receive(f.env,f.keeper,ordinary)).toMatchObject({status:'rejected',reason:expect.stringContaining('does not authorize scoring')});
    expect(await receive(f.env,f.keeper,{...ordinary,id:'revoked-capture-after-formal-correction',grantId:capture.id})).toMatchObject({status:'rejected',reason:expect.stringContaining('expired or was revoked')});
    expect(await get<ScoreEnd>(f.db,1,'scores',scores[1].id)).toEqual(revisedScore);expect(await list<Grant>(f.db,1,'grants')).toEqual(grants);
    expect((await f.post('/api/corrections',command,f.keeper)).status).toBe(200);expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='score-correction'").get()!.n).toBe(1);
  });

  it('retains stale-context work for explicit official review, preserves original history, and blocks unknown publication',async()=>{
    const f=await fixture();await f.prepare();const old=f.visit(f.first),next:LaneVisit={...old,id:'later-visit',sequence:2,previousVisitId:old.id,laneId:'later-lane'};
    const score:ScoreEnd={...f.score(f.first),laneVisitId:old.id,contextReview:{expectedVisitId:next.id,reason:'Received after a recorded movement'}};
    await f.save([{collection:'laneVisits',id:next.id,before:null,body:next},{collection:'scores',id:score.id,before:null,body:score}]);
    const command={operationId:'review-context',scoreId:score.id,expectedRevision:score.revision,marks:score.marks,orderKnown:score.orderKnown,outOfOrder:score.outOfOrder,reason:'Original card confirms the original setup.'};
    expect((await f.post('/api/publish',{eventId:f.event.id})).status).toBe(409);
    expect((await f.post('/api/corrections',command)).status).toBe(409);
    expect((await f.post('/api/corrections',{...command,laneVisitId:'visit-'+f.second.id})).status).toBe(400);
    const health=await f.app.request('/api/health',{},f.env);expect((await health.json() as {alerts:{code:string}[]}).alerts.some(a=>a.code==='CONTEXT_REVIEW')).toBe(true);
    const correction={...command,laneVisitId:old.id};expect((await f.post('/api/corrections',correction)).status).toBe(200);
    const revised=(await get<ScoreEnd>(f.db,1,'scores',score.id))!.body;expect(revised).toMatchObject({laneVisitId:old.id,marks:score.marks,revision:2});expect(revised.contextReview).toBeUndefined();
    expect((await f.post('/api/corrections',correction)).status).toBe(200);expect((await f.post('/api/corrections',{...correction,laneVisitId:next.id})).status).toBe(409);
    const audit=f.sql.prepare("SELECT before_json,after_json FROM audit WHERE kind='score-correction'").get()!;expect(JSON.parse(String(audit.before_json))).toEqual(score);expect(JSON.parse(String(audit.after_json))).toEqual(revised);
    expect((await f.post('/api/publish',{eventId:f.event.id})).status).toBe(200);
    expect((await f.post('/api/corrections',{...command,operationId:'unknown-context',expectedRevision:2,laneVisitId:null,reason:'Later review cannot establish historical context.'})).status).toBe(200);
    const unknown=(await get<ScoreEnd>(f.db,1,'scores',score.id))!.body;expect(unknown.laneVisitId).toBeUndefined();expect(unknown.contextReview).toBeUndefined();expect(unknown.marks).toEqual(score.marks);
    expect((await f.post('/api/publish',{eventId:f.event.id})).status).toBe(409);
  });

  it('replays a simultaneous exact correction once and rejects duplicated arrow identities',async()=>{
    const f=await fixture(),score=f.score(f.second);await f.save([{collection:'scores',id:score.id,before:null,body:score}]);
    const command={operationId:'simultaneous-correction',scoreId:score.id,expectedRevision:1,marks:score.marks,orderKnown:true,outOfOrder:false,reason:'Confirm source order once.'};
    let simultaneous:Response|undefined;f.beforeNextCommit(async()=>{simultaneous=await f.post('/api/corrections',command);});
    const retried=await f.post('/api/corrections',command);expect(simultaneous?.status).toBe(200);expect(retried.status).toBe(200);
    expect(await retried.json()).toEqual(await simultaneous!.json());expect((await get<ScoreEnd>(f.db,1,'scores',score.id))!.body.revision).toBe(2);
    expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='score-correction'").get()!.n).toBe(1);
    const duplicateMarks=[{id:'same-arrow',symbol:'Z'},{id:'same-arrow',symbol:'Z'}];
    const preset=await get(f.db,1,'presets',f.otherPreset.id+'@1');await f.save([{collection:'presets',id:f.otherPreset.id+'@1',before:preset,body:{...f.otherPreset,arrowsPerEnd:2}}]);
    expect((await f.post('/api/corrections',{...command,operationId:'duplicate-arrows',expectedRevision:2,marks:duplicateMarks})).status).toBe(400);
    expect((await get<ScoreEnd>(f.db,1,'scores',score.id))!.body.revision).toBe(2);
  });
  it('validates note end bounds against its own round and refuses round moves',async()=>{
    const f=await fixture(),input={commandId:crypto.randomUUID(),eventId:f.event.id,entryId:f.entry.id,end:2,text:'Second-round note'};
    expect((await f.post('/api/notes',input)).status).toBe(400);
    const created=await f.post('/api/notes',{...input,roundId:f.second.id});expect(created.status).toBe(200);const {note}=await created.json() as {note:Note};
    expect(note.roundId).toBe(f.second.id);
    expect((await f.post('/api/notes',{...input,commandId:crypto.randomUUID(),id:note.id,end:1,roundId:f.first.id})).status).toBe(403);
    expect({...((await get<Note>(f.db,1,'notes',note.id))!.body),_version:1}).toEqual(note);
    expect((await f.post('/api/notes',{...input,roundId:'missing'})).status).toBe(404);
  });
  it('does not let another round correction grant authorize the score or survive revocation during commit',async()=>{
    const f=await fixture(),score=f.score(f.second),wrong=f.grant(f.first,['correct']);await f.save([{collection:'scores',id:score.id,before:null,body:score},{collection:'grants',id:wrong.id,before:null,body:wrong}]);
    const command={scoreId:score.id,expectedRevision:1,marks:score.marks,orderKnown:true,outOfOrder:false,reason:'Document order'};
    expect((await f.post('/api/corrections',command,f.keeper)).status).toBe(403);
    const right=f.grant(f.second,['correct']);await f.save([{collection:'grants',id:right.id,before:null,body:right}]);
    f.beforeNextCommit(async()=>{const before=await get<Grant>(f.db,1,'grants',right.id);await f.save([{collection:'grants',id:right.id,before,body:{...right,revoked:true}}]);});
    expect((await f.post('/api/corrections',command,f.keeper)).status).toBe(409);expect((await get<ScoreEnd>(f.db,1,'scores',score.id))!.body).toEqual(score);
  });
  it('keeps audit blinded after a double-to-single ruling, even if the round is manually closed',async()=>{
    const f=await fixture(),assignment=f.grant(f.second,['score'],f.owner),before=await get<Round>(f.db,1,'rounds',f.second.id),double:Round={...before!.body,policyDeclarations:before!.body.policyDeclarations.map(d=>({...d,policy:'double'}))};
    await f.save([{collection:'rounds',id:double.id,before,body:double},{collection:'grants',id:assignment.id,before:null,body:assignment}]);
    await changeRound(f.env,f.owner,double.id,'policy',{expectedVersion:2,policy:'single',reason:'Recorded whole-round ruling'});await changeRound(f.env,f.owner,double.id,'close',{expectedVersion:3});
    expect((await f.app.request('/api/audit',{headers:{'X-Test-Actor':f.owner.id}},f.env)).status).toBe(403);
    const grant=await get<Grant>(f.db,1,'grants',assignment.id);await f.save([{collection:'grants',id:assignment.id,before:grant,body:{...assignment,revoked:true}}]);
    expect((await f.app.request('/api/audit',{},f.env)).status).toBe(200);
  });
  it('keeps originals in their round, prevents duplicate independent copies and rejects stale upload authority',async()=>{
    const f=await fixture();const firstUpload=await f.upload(f.first);expect(firstUpload.status).toBe(200);const {evidence:first}=await firstUpload.json() as {evidence:Evidence};
    const review=(e:Evidence)=>({_version:1,entryId:f.entry.id,slot:e.slot,pages:[{page:1,status:'bound',entryId:f.entry.id}]});
    expect((await f.post('/api/evidence/'+first.id,review(first))).status).toBe(200);
    const secondUpload=await f.upload(f.second,'B');expect(secondUpload.status).toBe(200);const {evidence:second}=await secondUpload.json() as {evidence:Evidence};expect(second.roundId).toBe(f.second.id);
    expect((await f.post('/api/evidence/'+second.id,review(second))).status).toBe(200);
    expect((await f.post('/api/evidence/'+first.id,{...review(first),roundId:f.second.id})).status).toBe(400);
    const duplicateUpload=await f.upload(f.first,'B');const {evidence:duplicate}=await duplicateUpload.json() as {evidence:Evidence};expect((await f.post('/api/evidence/'+duplicate.id,review(duplicate))).status).toBe(400);
    const grant=f.grant(f.first);await f.save([{collection:'grants',id:grant.id,before:null,body:grant}]);
    expect((await f.upload(f.second,'A',f.keeper)).status).toBe(403);
    const objects=f.objects.size,evidenceCount=(await list(f.db,1,'evidence')).length;
    f.beforeNextCommit(async()=>{const before=await get<Grant>(f.db,1,'grants',grant.id);await f.save([{collection:'grants',id:grant.id,before,body:{...grant,revoked:true}}]);});
    expect((await f.upload(f.first,'A',f.keeper)).status).toBe(409);expect(f.objects.size).toBe(objects+1);expect(await list(f.db,1,'evidence')).toHaveLength(evidenceCount);
    const pending=f.sql.prepare("SELECT object_key,status,receipt FROM evidence_uploads WHERE status='pending'").get() as {object_key:string;status:string;receipt:string|null};
    expect(pending).toMatchObject({status:'pending',receipt:null});expect(f.objects.has(pending.object_key)).toBe(true);
  });
});


describe('prepared round lane snapshots',()=>{
  it('inherits group lanes, uses pinned unassigned defaults, and preserves prior and other-round visits',async()=>{
    const f=await fixture(),direct={...f.entry,id:'direct',groupId:null,laneId:'direct-lane',unit:undefined,face:undefined},unassigned={...f.entry,id:'unassigned',groupId:'empty-group',laneId:'direct-lane',unit:undefined,face:undefined},already={...f.entry,id:'already',groupId:null,laneId:null};
    const firstVisit:LaneVisit={id:'legacy-visit',eventId:f.event.id,entryId:f.entry.id,groupId:f.entry.groupId,laneId:'old-lane',firstEnd:1,lastEnd:null,distance:99,unit:'m',face:'Original context',at:'2026-11-20T10:00:00Z',actorId:'earlier-actor',kind:'assignment'};
    const existing:LaneVisit={...firstVisit,id:'existing-round-visit',roundId:f.second.id,entryId:already.id,lastEnd:2,distance:12};
    const beforePreset=await get(f.db,1,'presets',f.otherPreset.id+'@1');
    await f.save([{collection:'presets',id:f.otherPreset.id+'@1',before:beforePreset,body:{...f.otherPreset,distance:30,unit:'yd',face:'60 cm'}},...([direct,unassigned,already].map(entry=>({collection:'entries',id:entry.id,before:null,body:entry}))),{collection:'groups',id:f.entry.groupId!,before:null,body:{id:f.entry.groupId,eventId:f.event.id,name:'Inherited group',laneId:'group-lane',entryIds:[f.entry.id]}},{collection:'groups',id:'empty-group',before:null,body:{id:'empty-group',eventId:f.event.id,name:'Unassigned group',laneId:null,entryIds:[unassigned.id]}},{collection:'lanes',id:'group-lane',before:null,body:{id:'group-lane',name:'Group lane',distance:25,unit:'yd',face:'122 cm'}},{collection:'lanes',id:'direct-lane',before:null,body:{id:'direct-lane',name:'Direct lane',distance:18,unit:'m',face:'40 cm'}},...([firstVisit,existing].map(visit=>({collection:'laneVisits',id:visit.id,before:null,body:visit})))]);
    const state=await site(f.db),context=(await loadRound(f.db,state,{eventId:f.event.id,roundId:f.second.id}))!,entries=[f.entry.id,direct.id,unassigned.id,already.id,f.entry.id];
    const changes=await prepareRoundLaneVisits(f.db,state,context,entries,f.owner);expect(changes).toHaveLength(3);
    const byEntry=new Map(changes.map(change=>{const visit=change.body as LaneVisit;return [visit.entryId,visit];}));
    expect(byEntry.get(f.entry.id)).toMatchObject({roundId:f.second.id,groupId:f.entry.groupId,laneId:'group-lane',distance:f.entry.distance,unit:f.entry.unit,face:f.entry.face,firstEnd:1,lastEnd:null,kind:'assignment',actorId:f.owner.id});
    expect(byEntry.get(direct.id)).toMatchObject({groupId:null,laneId:'direct-lane',distance:direct.distance,unit:'yd',face:'60 cm'});
    expect(byEntry.get(unassigned.id)).toMatchObject({groupId:'empty-group',laneId:null,distance:unassigned.distance,unit:'yd',face:'60 cm'});
    expect(await commit(f.db,state,f.owner,changes,undefined,[],undefined,state.revision)).toBe(true);
    expect((await get<LaneVisit>(f.db,1,'laneVisits',firstVisit.id))!.body).toEqual(firstVisit);expect((await get<LaneVisit>(f.db,1,'laneVisits',existing.id))!.body).toEqual(existing);
    const current=await site(f.db);expect(await prepareRoundLaneVisits(f.db,current,context,entries,f.owner)).toEqual([]);
    expect(await prepareRoundLaneVisits(f.db,current,(await loadRound(f.db,current,{eventId:f.event.id}))!,[f.entry.id],f.owner)).toEqual([]);
  });
  it('has no standalone writes and a stale preparation is rejected by the caller revision guard',async()=>{
    const f=await fixture(),entry={...f.entry,groupId:null,laneId:null},before=await get(f.db,1,'entries',f.entry.id);await f.save([{collection:'entries',id:entry.id,before,body:entry}]);
    const state=await site(f.db),context=(await loadRound(f.db,state,{eventId:f.event.id,roundId:f.second.id}))!;
    const changes=await prepareRoundLaneVisits(f.db,state,context,[entry.id],f.owner);expect(changes).toHaveLength(1);expect(await list(f.db,1,'laneVisits')).toEqual([]);
    const current=await get(f.db,1,'entries',entry.id);await f.save([{collection:'entries',id:entry.id,before:current,body:{...entry,distance:70}}]);
    expect(await commit(f.db,state,f.owner,changes,undefined,[],undefined,state.revision)).toBe(false);expect(await list(f.db,1,'laneVisits')).toEqual([]);
    await expect(prepareRoundLaneVisits(f.db,await site(f.db),context,['missing-entry'],f.owner)).rejects.toMatchObject({status:409});
  });
});
