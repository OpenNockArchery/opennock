import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {serializeSignedCookie} from 'better-call';
import {app} from '../src/server/index';
import {auth} from '../src/server/auth';
import {resolveWorkspaceEnv,workspaceFetch,type WorkspaceManifest} from '../src/server/workspaces';
import {commit,hash,site,type Change,type Env} from '../src/server/db';
import {createSampleData} from '../src/domain/seed';
import {defaultAnalysisMetrics} from '../src/domain/analysis';
import {compareEnds,receivedComparison} from '../src/domain/scoring';
import type {ComparisonViewDefinition,ComparisonViewResult} from '../src/domain/cohorts';
import {aggregateKey} from '../src/server/validation';
import {scoreRecordKey,type Bootstrap,type Grant,type LaneVisit,type Round,type ScoreOperation,type User} from '../src/domain/types';
import type {AudienceResults} from '../src/domain/audiences';
import type {Bundle} from '../src/server/portability';

const databases:DatabaseSync[]=[];
beforeEach(()=>vi.spyOn(console,'info').mockImplementation(()=>{}));
afterEach(()=>{vi.restoreAllMocks();for(const db of databases.splice(0))db.close();});
async function fixture(label:string,populated=true,roles:User['roles']=['admin']){
 const sql=new DatabaseSync(':memory:');databases.push(sql);let queries=0;
 for(const file of ['0001_initial.sql','0002_operation_journal.sql','0003_auth_admission.sql','0010_club_scope_indexes.sql','0011_event_management.sql','0016_quick_practice.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 const admission={batches:0,failBatch:0};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}
  async first(column?:string){queries++;const result=sql.prepare(this.query).get(...this.values);return column?result?.[column]??null:result??null;}
  execute(){queries++;const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};}
  async all(){return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async exec(query:string){queries++;sql.exec(query);return {count:1,duration:0};},async batch(statements:Statement[]){
  const fail=statements.some(statement=>statement.query.includes('auth_admission'))&&++admission.batches===admission.failBatch;
  sql.exec('BEGIN');try{const result=statements.map((statement,index)=>{
   // Fail after the real pruning statement, so HTTP failure tests also verify
   // that the admission transaction rolls back rather than partially committing.
   if(fail&&index===1)sql.exec("INSERT INTO auth_admission(key,count,expires_at) VALUES('synthetic-admission-failure',0,0)");
   return statement.execute();
  });sql.exec('COMMIT');return result;}catch(error){sql.exec('ROLLBACK');throw error;}
 }} as unknown as D1Database;
 const objects=new Map<string,Uint8Array>(),r2={getCalls:0,putCalls:0,async put(key:string,value:Uint8Array|ArrayBuffer){this.putCalls++;objects.set(key,new Uint8Array(value));},async get(key:string){this.getCalls++;const bytes=objects.get(key);return bytes?{size:bytes.length,body:bytes.slice(),arrayBuffer:async()=>bytes.slice().buffer}:null;},async delete(key:string){objects.delete(key);}};
 const origin=`https://${label.toLowerCase()}.workspace.test`,siteId=`workspace-${label}`,secret=`synthetic-workspace-${label}-isolated-secret`.repeat(2),user:User={id:'overlapping-account',name:`${label} owner`,email:'same-adult@example.test',roles};
 const env:Env={DB:db,EVIDENCE:r2 as unknown as R2Bucket,BETTER_AUTH_SECRET:secret,APP_ORIGIN:origin,APP_ENV:'local'};
 sql.prepare('UPDATE site SET site_id=?,initialized=1').run(siteId);
 sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(user.id,user.name,user.email,Date.now(),Date.now());
 sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 sql.prepare('INSERT INTO "session"(id,token,userId,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run('overlapping-session','overlapping-session-token',user.id,Date.now()+86_400_000,Date.now(),Date.now());
 const cookie=(await serializeSignedCookie('__Secure-better-auth.session_token','overlapping-session-token',secret,{httpOnly:true,secure:true,path:'/'})).split(';')[0];
 const save=async(changes:Change[])=>expect(await commit(db,await site(db),user,changes,{kind:'synthetic-workspace-fixture'})).toBe(true);
 await save([{collection:'identities',id:user.id,before:null,body:user}]);
 const sample=createSampleData('overlapping'),event=sample.events[0],entry=sample.entries[0];
 event.name=`${label} event`;event.status='active';event.spectatorLive=true;event.spectatorIdentity='names';event.publicToken=`public-capability-${label}`;
 for(const person of sample.people){person.name=`${label} private person ${person.id.split(':').at(-1)}`;person.fields={private:`${label} private profile`};}
 for(const value of sample.entries)value.name=sample.people.find(person=>person.id===value.archerId)!.name;
 const grant:Grant={id:'overlapping-grant',eventId:event.id,userId:user.id,keeperId:user.id,keeperName:user.name,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
 const round:Round={id:event.id,eventId:event.id,name:'Prepared round',ordinal:1,presetId:event.presetId,presetVersion:1,status:'open',sealedAt:new Date().toISOString(),policyDeclarations:[{id:event.id+':initial',policy:'single',kind:'initial',scope:'whole-round',actorId:user.id,effectiveAt:new Date().toISOString()}]};
 const bytes=new TextEncoder().encode(`${label} retained original`),evidence={id:'overlapping-evidence',name:`${label} original.png`,mimeType:'image/png',bytes:bytes.length,hash:await hash(bytes.buffer),eventId:event.id,entryId:entry.id,slot:'A',kind:'scorecard',pageCount:1,pages:[{page:1,status:'bound',entryId:entry.id}],createdAt:new Date().toISOString(),expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:user.id,objectKey:`${siteId}/1/original`};
 if(populated){
  await save(Object.entries(sample).flatMap(([collection,items])=>items.map(body=>({collection,id:aggregateKey(collection,body),before:null,body}))));
  await save([{collection:'rounds',id:round.id,before:null,body:round},{collection:'grants',id:grant.id,before:null,body:grant},{collection:'evidence',id:evidence.id,before:null,body:evidence}]);await r2.put(evidence.objectKey,bytes);
 }
 const operation:ScoreOperation={id:'overlapping-operation',siteId,generation:1,deviceId:'overlapping-device',grantId:grant.id,eventId:event.id,entryId:entry.id,keeperId:user.id,slot:'A',end:1,baseRevision:0,predecessorId:null,marks:[{id:'mark',symbol:label==='A'?'8':'9'}],orderKnown:true,outOfOrder:false,kind:'marks',source:'digital',clientAt:new Date().toISOString()};
 return {sql,db,r2,env,origin,siteId,secret,user,cookie,event,entry,evidence,bytes,operation,admission,save,sample,queries:()=>queries};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
function directory(a:Fixture,b:Fixture){
 const manifest:WorkspaceManifest={version:1,workspaces:[{origin:a.origin,siteId:a.siteId,dbBinding:'A_DB',evidenceBinding:'A_EVIDENCE',authSecretBinding:'A_SECRET'},{origin:b.origin,siteId:b.siteId,dbBinding:'B_DB',evidenceBinding:'B_EVIDENCE',authSecretBinding:'B_SECRET'}]};
 const env={...a.env,WORKSPACE_MANIFEST:JSON.stringify(manifest),A_DB:a.db,A_EVIDENCE:a.env.EVIDENCE,A_SECRET:a.secret,B_DB:b.db,B_EVIDENCE:b.env.EVIDENCE,B_SECRET:b.secret};
 return {env,manifest};
}
const fetch=workspaceFetch(app.fetch);
async function request(env:Env,workspace:Fixture,path:string,{anonymous=false,cookie=workspace.cookie,headers={},body}: {anonymous?:boolean;cookie?:string;headers?:Record<string,string>;body?:unknown}={}){
 const pending:Promise<unknown>[]=[];
 const context={waitUntil:(promise:Promise<unknown>)=>pending.push(promise),passThroughOnException(){},props:{}} as unknown as ExecutionContext;
 const response=await fetch(new Request(workspace.origin+path,{method:body===undefined?'GET':'POST',headers:{...(!anonymous?{Cookie:cookie,'X-OpenNock-User':workspace.user.id,'X-OpenNock-Site':workspace.siteId}:{}),...(body!==undefined?{Origin:workspace.origin,'Content-Type':'application/json'}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})}),env,context);
 await Promise.all(pending);return response;
}

async function extraAccount(f:Fixture,user:User){
 const {sql}=f,token=user.id+'-token';
 sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(user.id,user.name,user.email,Date.now(),Date.now());
 sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 sql.prepare('INSERT INTO "session"(id,token,userId,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(user.id+'-session',token,user.id,Date.now()+86_400_000,Date.now(),Date.now());
 const cookie=(await serializeSignedCookie('__Secure-better-auth.session_token',token,f.secret,{httpOnly:true,secure:true,path:'/'})).split(';')[0];
 await f.save([{collection:'identities',id:user.id,before:null,body:user}]);
 return {cookie,headers:{'X-OpenNock-User':user.id}};
}

// Slot A has the same key in both workspaces. Slot B can be scored by a
// coach or transcribed by an administrator for a separate paper keeper.
async function keeperWorkspace(label:'A'|'B',paperKeeper?:User){
 const coach=label==='A'&&!paperKeeper,scoring=coach||!!paperKeeper;
 const f=await fixture(label,false,coach?['coach','scorer']:['admin']);
 const {event,entry,user,sample,save}=f,at=new Date().toISOString();
 const other:User={id:'other-keeper',name:label+' first keeper',email:'other@example.test',roles:['scorer']};
 const digital=await extraAccount(f,other);
 const policy=scoring?'double':'single';
 event.recordPolicy=policy;
 const preset={...sample.presets[0],recordPolicy:event.recordPolicy,ends:2,openingEnds:1,closingEnds:1};
 const scope={eventId:event.id,roundId:event.id},ref={...scope,entryId:entry.id};
 const person={...sample.people[0],coachIds:coach?[user.id]:[]};
 const round:Round={id:event.id,eventId:event.id,name:'Indoor round',ordinal:1,status:'open',sealedAt:at,
  presetId:preset.id,presetVersion:preset.version,policyDeclarations:[{id:'policy',kind:'initial',policy,scope:'whole-round',actorId:user.id,effectiveAt:at}]};
 const visit:LaneVisit={...ref,id:'visit',kind:'assignment',sequence:1,firstEnd:1,lastEnd:null,laneId:entry.laneId,groupId:entry.groupId,
  setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber},distance:entry.distance,unit:preset.unit,face:preset.face,actorId:user.id,at};
 const evidence={...f.evidence,actorId:other.id};
 const activity={...scope,id:'practice',occurredOn:event.date,environment:'practice',sequence:1,actorId:user.id,at,reason:'Practice',requestHash:'a'.repeat(64)};
 const rows={people:person,events:event,entries:entry,presets:preset,rounds:round,lanes:sample.lanes[0],
  groups:{...sample.groups[0],entryIds:[entry.id]},laneVisits:visit,evidence,activityDeclarations:activity};
 await save(Object.entries(rows).map(([collection,body])=>({collection,id:aggregateKey(collection,body),before:null,body})));
 await f.r2.put(evidence.objectKey,f.bytes);
 const assignment=(keeper:User,slot:'A'|'B'):Grant=>({...scope,id:'task-'+slot,policyDeclarationId:'policy',userId:keeper.id,
  keeperId:keeper.id,keeperName:keeper.name,slot,mode:'digital',actions:['score'],entryIds:[entry.id],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false});
 const first=assignment(other,'A'),second=assignment(paperKeeper??user,'B');
 const paperId='original-b';
 if(paperKeeper){
  second.userId=user.id;second.mode='paper';
  const bytes=new TextEncoder().encode(label+' second original');
  const body={...f.evidence,id:paperId,name:label+' paper B.png',slot:'B',bytes:bytes.length,
   hash:await hash(bytes.buffer),objectKey:f.siteId+'/1/original-b'};
  await save([{collection:'evidence',id:body.id,before:null,body}]);
  await f.r2.put(body.objectKey,bytes);
 }
 const assign=()=>save((scoring?[first,second]:[first]).map(body=>({collection:'grants',id:body.id,before:null,body})));
 async function score(env:Env,slot:'A'|'B',end:number,values:string[],previous?:ScoreOperation){
  const task=slot==='A'?first:second;
  const operation:ScoreOperation={...f.operation,...ref,id:slot+'-end-'+end+'-'+values.length,slot,end,grantId:task.id,
   policyDeclarationId:task.policyDeclarationId,keeperId:task.keeperId,laneVisitId:visit.id,orderKnown:false,
   ...(task.mode==='paper'?{source:'paper',evidenceId:paperId,evidencePage:1}:{}),
   marks:values.map((symbol,index)=>({id:slot+'-arrow-'+end+'-'+index,symbol})),
   baseRevision:previous?previous.baseRevision+1:0,predecessorId:previous?.id??null};
  const response=await request(env,f,'/api/operations',{body:{operations:[operation]},...(slot==='A'?digital:{})});
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({receipts:[{operationId:operation.id,status:'received'}]});
  return operation;
 }
 return {...f,assign,score,other,ref,preset,person,paperId,digital};
}

describe('operation-weighted scoring admission through the workspace HTTP boundary',()=>{
 it('admits only one concurrent whole batch when one hundred units remain',async()=>{
  const at=Math.floor(Date.now()/60_000)*60_000+5_000;vi.spyOn(Date,'now').mockReturnValue(at);
  const a=await fixture('A');a.sql.prepare('INSERT INTO rate_limits(key,window,count) VALUES(?,?,500)').run('score-operations:'+a.user.id,Math.floor(at/60_000));
  const responses=await Promise.all([null,{}].map(item=>request(a.env,a,'/api/operations',{body:{operations:Array(100).fill(item)}})));
  expect(responses.map(response=>response.status).sort()).toEqual([200,429]);
  for(const response of responses){const body=await response.json() as any;if(response.status===200){expect(body.receipts).toHaveLength(100);expect(body.receipts.every((row:any)=>row.status==='rejected')).toBe(true);}else expect(body.receipts).toBeUndefined();}
  expect(a.sql.prepare('SELECT count FROM rate_limits WHERE key=?').get('score-operations:'+a.user.id)!.count).toBe(600);
  expect(a.sql.prepare('SELECT COUNT(*) n FROM operations').get()!.n).toBe(0);
 });
 it('charges every attempted operation, denies before score work, and resumes exact retries after cooldown',async()=>{
  let at=Math.floor(Date.now()/60_000)*60_000+5_000;vi.spyOn(Date,'now').mockImplementation(()=>at);
  const a=await fixture('A'),b=await fixture('B'),{env}=directory(a,b);
  const count=()=>a.sql.prepare('SELECT count FROM rate_limits WHERE key=?').get('score-operations:'+a.user.id)?.count;
  const batch={operations:Array.from({length:100},()=>a.operation)};
  for(let attempt=0;attempt<6;attempt++){
   const response=await request(env,a,'/api/operations',{body:batch});expect(response.status).toBe(200);
   const {receipts}=await response.json() as {receipts:{status:string}[]};expect(receipts).toHaveLength(100);
   expect(receipts[0].status).toBe(attempt===0?'received':'duplicate');expect(receipts.slice(1).every(row=>row.status==='duplicate')).toBe(true);
   expect(count()).toBe((attempt+1)*100);
  }
  const successor={...a.operation,id:'next-operation',baseRevision:1,predecessorId:a.operation.id,marks:[{id:'next-mark',symbol:'10'}]};
  const retryBody={operations:[a.operation,successor]};
  const before=a.sql.prepare('SELECT * FROM operations ORDER BY id').all(),revision=await site(a.db),metrics=a.sql.prepare('SELECT COUNT(*) n FROM metrics').get()!.n;
  const denied=await request(env,a,'/api/operations',{body:retryBody});expect(denied.status).toBe(429);
  expect(denied.headers.get('Retry-After')).toBe('55');expect(denied.headers.get('X-OpenNock-Backpressure')).toBe('score-operations');expect(denied.headers.get('Cache-Control')).toBe('no-store');
  const failure=await denied.json() as Record<string,unknown>;expect(failure.receipts).toBeUndefined();expect(failure.requestId).toEqual(expect.any(String));
  expect(count()).toBe(600);expect(a.sql.prepare('SELECT * FROM operations ORDER BY id').all()).toEqual(before);expect(await site(a.db)).toEqual(revision);expect(a.sql.prepare('SELECT COUNT(*) n FROM metrics').get()!.n).toBe(metrics);
  // Same account, operation identifiers and server process, separate workspace database.
  const other=await request(env,b,'/api/operations',{body:{operations:[b.operation]}});expect(other.status).toBe(200);expect((await other.json() as any).receipts[0].status).toBe('received');
  at+=55_000;
  const resumed=await request(env,a,'/api/operations',{body:retryBody});expect(resumed.status).toBe(200);
  expect((await resumed.json() as any).receipts.map((row:any)=>row.status)).toEqual(['duplicate','received']);expect(count()).toBe(2);
  const replay=await request(env,a,'/api/operations',{body:retryBody});expect((await replay.json() as any).receipts.map((row:any)=>row.status)).toEqual(['duplicate','duplicate']);
  expect(a.sql.prepare('SELECT COUNT(*) n FROM operations').get()!.n).toBe(2);
  const received=a.sql.prepare('SELECT body FROM aggregates WHERE collection=\'scores\' AND deleted=0').get()!;expect(JSON.parse(String(received.body))).toMatchObject({revision:2,lastOperationId:successor.id,actorId:a.user.id,keeperId:a.user.id,marks:successor.marks});
 });
 it('keeps rejected batch shapes and unauthenticated calls outside admission while charging invalid items and empty requests',async()=>{
  const a=await fixture('A');const rows=()=>a.sql.prepare('SELECT key,count FROM rate_limits').all();
  expect((await request(a.env,a,'/api/operations',{anonymous:true,body:{operations:[a.operation]}})).status).toBe(401);expect(rows()).toEqual([]);
  for(const operations of [null,{},Array(101).fill(null)])expect((await request(a.env,a,'/api/operations',{body:{operations}})).status).toBe(400);
  expect(rows()).toEqual([]);
  const invalid=await request(a.env,a,'/api/operations',{body:{operations:[null,{}]}});expect(invalid.status).toBe(200);expect((await invalid.json() as any).receipts.map((row:any)=>row.status)).toEqual(['rejected','rejected']);
  const empty=await request(a.env,a,'/api/operations',{body:{operations:[]}});expect(empty.status).toBe(200);expect((await empty.json() as any).receipts).toEqual([]);
  expect(rows()).toEqual([{key:'score-operations:'+a.user.id,count:3}]);expect(a.sql.prepare('SELECT COUNT(*) n FROM operations').get()!.n).toBe(0);
 });
 it('fails closed on admission storage failure without leaking details or issuing a receipt',async()=>{
  const a=await fixture('A');a.sql.exec('DROP TABLE rate_limits');const before=await site(a.db);
  const response=await request(a.env,a,'/api/operations',{body:{operations:[a.operation]}});
  expect(response.status).toBe(503);expect(response.headers.get('Retry-After')).toBe('2');expect(response.headers.get('X-OpenNock-Backpressure')).toBe('score-admission-unavailable');
  const body=await response.text();for(const value of ['rate_limits','SQLITE',a.secret,a.user.email,a.operation.id])expect(body).not.toContain(value);
  expect(JSON.parse(body).receipts).toBeUndefined();expect(a.sql.prepare('SELECT COUNT(*) n FROM operations').get()!.n).toBe(0);expect(await site(a.db)).toEqual(before);
  expect(vi.mocked(console.info).mock.calls.map(args=>JSON.parse(String(args[0]))).some(row=>row.backpressure==='score-admission-unavailable'&&row.status===503)).toBe(true);
 });
});

describe('trusted workspace origin and binding boundary',()=>{
 it('keeps a coach blind to the independent record despite admin access to the same IDs elsewhere',async()=>{
  const a=await keeperWorkspace('A'),b=await keeperWorkspace('B'),{env}=directory(a,b);
  const progress='/api/coaching/progress?goalId=goal',comparison='/api/coaching/comparison?viewId=view';
  const file='/api/evidence/'+a.evidence.id+'/file',publicPath='/api/public/'+a.event.publicToken;
  const firstId=scoreRecordKey({...a.ref,keeperId:a.other.id,end:1});
  const history='/api/paper-review?scoreId='+encodeURIComponent(firstId);
  async function read<T>(workspace:Fixture,path:string):Promise<T>{
   const response=await request(env,workspace,path);
   expect(response.status,path).toBe(200);
   return await response.json() as T;
  }
  const bootstrap=(workspace:Fixture)=>read<Bootstrap>(workspace,'/api/bootstrap');
  const analytics=async(workspace:Fixture)=>(await read<{comparison:ComparisonViewResult}>(workspace,comparison)).comparison;
  const note=(workspace:typeof a,end:number|null)=>({...workspace.ref,id:'note-'+end,commandId:'add-note-'+end,expectedVersion:0,end,text:workspace.siteId+' private note '+end});
  for(const workspace of [a,b]){
   const {person,preset,entry,ref}=workspace;
   const setup={presetId:preset.id,presetVersion:preset.version,bow:entry.bow,distance:entry.distance,unit:preset.unit,face:preset.face};
   const definition:ComparisonViewDefinition={population:{kind:'archers',archerIds:[person.id]},selection:{kind:'explicit',rounds:[ref]},
    setup,metrics:defaultAnalysisMetrics(preset),from:'2026-11-01',to:'2026-11-30',doubleOnly:false,includeProvisional:true,
    display:{tab:'rounds',sort:'date-desc',columns:['total','coverage','notes']}};
   // These were accessible before the coach accepted the scoring assignment.
   for(const end of [1,2,null])expect((await request(env,workspace,'/api/notes',{body:note(workspace,end)})).status).toBe(200);
   const goal={id:'goal',commandId:'add-goal',expectedVersion:0,archerId:person.id,type:'score',target:40,
    startsOn:definition.from,due:definition.to,text:workspace.siteId+' private goal',criteria:{...setup,doubleOnly:false,environments:['practice']}};
   expect((await request(env,workspace,'/api/goals',{body:goal})).status).toBe(200);
   const view={id:'view',commandId:'add-view',expectedVersion:0,name:'My comparison',definition};
   expect((await request(env,workspace,'/api/coaching/views',{body:view})).status).toBe(200);
   const before=await bootstrap(workspace);
   expect(before.goals.map(row=>row.id)).toEqual(['goal']);
   expect(before.notes).toHaveLength(3);
   expect(before.evidence.map(row=>row.id)).toEqual([workspace.evidence.id]);
   await workspace.assign();
  }
  expect(a.user.email).toBe(b.user.email);
  expect(a.user.id).toBe(b.user.id);
  await b.score(env,'A',1,['10','10','10']);
  await b.score(env,'A',2,['10','10','9']);
  const admin=await bootstrap(b);
  expect(admin.user.roles).toEqual(['admin']);
  expect(admin.scores.find(s=>s.id===firstId)?.marks.map(m=>m.symbol)).toEqual(['10','10','10']);
  expect((await analytics(b)).comparison.practice).toMatchObject({rounds:1,arrows:6,meanScore:59});
  expect(await read(b,progress)).toMatchObject({progress:{value:59,qualifying:1}});
  expect(await read(b,history)).toMatchObject({rows:[{symbols:['10','10','10']}]});
  expect(new Uint8Array(await (await request(env,b,file)).arrayBuffer())).toEqual(b.bytes);
  const bundle=await read<Bundle>(b,'/api/export');
  expect(bundle.siteId).toBe(b.siteId);
  expect(bundle.evidenceFiles[0].base64).toBe(Buffer.from(b.bytes).toString('base64'));
  expect(JSON.stringify(bundle)).not.toContain('A private');

  async function privateFiles(){
   const calls=a.r2.getCalls;
   for(const [path,status] of [[file,404],[history,404],['/api/audit',403],['/api/export',403]] as const){
    const response=await request(env,a,path);
    expect(response.status,path).toBe(status);
    const body=await response.text();
    expect(body).not.toContain(a.other.name);
    expect(body).not.toContain(a.evidence.name);
    expect(body).not.toContain(firstId);
   }
   expect(a.r2.getCalls).toBe(calls);
  }
  async function restrictedRound(){
   const current=await bootstrap(a);
   expect(current.user.roles).toEqual(['coach','scorer']);
   expect(current.people[0].coachIds).toEqual([a.user.id]);
   expect(current.coachingRestrictions).toMatchObject([a.ref]);
   expect(current.goals).toEqual([]);
   expect(current.evidence).toEqual([]);
   expect(JSON.stringify(current)).not.toContain(b.siteId);
   expect((await request(env,a,progress)).status).toBe(403);
   const view=await analytics(a);
   expect(view.status).toBe('ready');
   expect(view.excluded).toMatchObject([{...a.ref,reason:expect.stringContaining('both scorers')}]);
   expect(view.included).toEqual([]);
   expect(view.active).toEqual([]);
   expect(view.coverage.practice).toMatchObject({archers:0,rounds:0});
   expect(view.comparison.practice).toMatchObject({rounds:0,arrows:0,meanScore:null,arrowMean:null});
   expect(view.archers[0].hasEligibleRounds).toBe(false);
   expect(JSON.stringify(view)).not.toContain(firstId);
   await privateFiles();
   return current;
  }
  // A known partner ID must behave just like an absent record. A cached
  // spectator response cannot stand in for an authorized private comparison.
  expect((await restrictedRound()).scores).toEqual([]);
  await a.score(env,'A',1,['9','8','7']);
  const pendingOther=await a.score(env,'A',2,['8','7']);
  const blind=await restrictedRound();
  expect(blind.scores).toEqual([]);
  expect(blind.notes).toEqual([]);
  expect(JSON.stringify(blind)).not.toContain(a.other.id);
  const publicResult=await request(env,a,publicPath,{anonymous:true});
  expect(publicResult.status).toBe(200);
  expect((await publicResult.json() as AudienceResults).rows).toMatchObject([{total:null,rank:null,gap:null,completeEnds:0}]);
  const headers={'If-None-Match':publicResult.headers.get('ETag')!};
  expect((await request(env,a,publicPath,{headers})).status).toBe(403);
  expect((await request(env,a,'/api/events/'+a.event.id+'/results')).status).toBe(403);
  expect((await request(env,a,'/api/notes',{body:note(a,1)})).status).toBe(403);
  expect((await request(env,a,file,{cookie:b.cookie})).status).toBe(401);
  expect((await request(env,b,'/api/export',{cookie:a.cookie})).status).toBe(401);
  const partial=await a.score(env,'B',1,['9','8']);
  const unfinished=await restrictedRound();
  expect(unfinished.scores).toMatchObject([{slot:'B',end:1,revision:1}]);
  expect(unfinished.notes).toEqual([]);
  await a.score(env,'B',1,['9','8','7'],partial);
  const paired=await restrictedRound();
  expect(paired.scores).toHaveLength(2);
  expect(paired.scores.every(row=>row.end===1)).toBe(true);
  expect(paired.scores.find(row=>row.id===firstId)?.marks.map(m=>m.symbol)).toEqual(['9','8','7']);
  expect(compareEnds(paired.scores[0],paired.scores[1],a.preset).status).toBe('agreed');
  expect(paired.notes.map(row=>row.end)).toEqual([1]);

  // Reverse the order of completion. Finishing my entire card must not
  // release a partial partner end or let it influence practice averages.
  await a.score(env,'B',2,['8','7','6']);
  const mineOnly=await restrictedRound();
  expect(mineOnly.scores.filter(s=>s.end===2)).toMatchObject([{slot:'B',marks:[{symbol:'8'},{symbol:'7'},{symbol:'6'}]}]);
  expect(mineOnly.notes.map(row=>row.end)).toEqual([1]);
  await a.score(env,'A',2,['8','7','6'],pendingOther);
  const complete=await bootstrap(a);
  expect(complete.scores).toHaveLength(4);
  expect(complete.coachingRestrictions).toEqual([]);
  expect(complete.notes).toHaveLength(3);
  expect(complete.goals.map(g=>g.id)).toEqual(['goal']);
  expect(await read(a,progress)).toMatchObject({progress:{value:45,qualifying:1}});
  expect((await analytics(a)).comparison.practice).toMatchObject({rounds:1,arrows:6,meanScore:45});
  expect(complete.evidence).toEqual([]);
  await privateFiles();
  expect((await analytics(b)).comparison.practice.meanScore).toBe(59);
  expect((await bootstrap(b)).scores).toEqual(admin.scores);
 });
 it('keeps a paper keeper and a separate transcriber blind without turning the keeper name into access',async()=>{
  const keeper:User={id:'paper-keeper',name:'Paper keeper',email:'paper@example.test',roles:['admin']};
  const unassigned:User={...keeper,roles:['scorer']};
  const a=await keeperWorkspace('A',keeper),b=await keeperWorkspace('B',unassigned),{env}=directory(a,b);
  const original=await extraAccount(a,keeper),guest=await extraAccount(b,unassigned);
  const scribe={cookie:a.cookie,headers:{'X-OpenNock-User':a.user.id}};
  const readers=[scribe,original];
  const digitalId=scoreRecordKey({...a.ref,keeperId:a.other.id,end:1});
  const paperId=scoreRecordKey({...a.ref,keeperId:keeper.id,end:1});
  const history=(id:string)=>'/api/paper-review?scoreId='+encodeURIComponent(id);
  const file=(id:string)=>'/api/evidence/'+id+'/file';
  const audit='/api/audit?entryId='+encodeURIComponent(a.entry.id);
  async function snapshot(workspace:Fixture,who:typeof scribe){
   const response=await request(env,workspace,'/api/bootstrap',who);
   expect(response.status).toBe(200);
   return await response.json() as Bootstrap;
  }
  async function protectedRoutes(who:typeof scribe){
   const calls=a.r2.getCalls;
   for(const path of ['/api/export','/api/audit',audit,'/api/events/'+a.event.id+'/results','/api/public/'+a.event.publicToken]){
    expect((await request(env,a,path,who)).status,path).toBe(403);
   }
   for(const path of [file(a.evidence.id),history(digitalId)])expect((await request(env,a,path,who)).status,path).toBe(404);
   expect(a.r2.getCalls).toBe(calls);
   const health=await request(env,a,'/api/health',who);
   expect(health.status).toBe(200);
   expect(await health.json()).toEqual({status:'limited',database:'ok',build:'local'});
  }
  async function unassignedKeeper(){
   const view=await snapshot(b,guest);
   expect(view.user.id).toBe(keeper.id);
   expect(view).toMatchObject({events:[],entries:[],grants:[],scores:[],people:[],evidence:[]});
   const calls=b.r2.getCalls;
   for(const path of [file(b.paperId),file(b.evidence.id),history(paperId),history(digitalId)]){
    expect((await request(env,b,path,guest)).status,path).toBe(404);
   }
   expect(b.r2.getCalls).toBe(calls);
   for(const path of ['/api/audit',audit,'/api/export'])expect((await request(env,b,path,guest)).status,path).toBe(403);
  }
  // Both administrators can read audit and export before the paper task.
  for(const who of readers)for(const path of ['/api/export','/api/audit',audit,file(a.evidence.id)]){
   expect((await request(env,a,path,who)).status,path).toBe(200);
  }
  await a.assign();await b.assign();
  await a.score(env,'A',1,['9','8','7']);
  await b.score(env,'A',1,['10','10','9']);
  for(const who of readers){
   const view=await snapshot(a,who);
   expect(view.grants.find(g=>g.slot==='B')).toMatchObject({userId:a.user.id,keeperId:keeper.id,mode:'paper'});
   expect(view.scores).toEqual([]);
   expect(view.coachingRestrictions).toMatchObject([a.ref]);
   expect(view.evidence.map(e=>e.id)).toEqual([a.paperId]);
   expect(JSON.stringify(view)).not.toContain(digitalId);
   await protectedRoutes(who);
  }
  await unassignedKeeper();
  const partial=await a.score(env,'B',1,['9','8']);
  for(const who of readers){
   const view=await snapshot(a,who);
   expect(view.scores).toMatchObject([{id:paperId,keeperId:keeper.id,actorId:a.user.id,revision:1,source:'paper'}]);
   expect(JSON.stringify(view)).not.toContain(digitalId);
  }
  const partner=await snapshot(a,a.digital);
  expect(partner.scores.map(row=>row.id)).toEqual([digitalId]);
  expect((await request(env,a,file(a.paperId),a.digital)).status).toBe(404);
  const enteredA=await a.score(env,'B',1,['9','8','7'],partial);
  const enteredB=await b.score(env,'B',1,['10','10','9']);
  // Even an administrator named on the paper cannot use the transcriber's
  // assignment to enter the next end or retrieve the previous receipt.
  for(const [workspace,who,entered] of [[a,original,enteredA],[b,guest,enteredB]] as const){
   const next={...entered,id:'unassigned-next',end:2,baseRevision:0,predecessorId:null};
   const response=await request(env,workspace,'/api/operations',{...who,body:{operations:[entered,next]}});
   expect(response.status).toBe(200);
   expect(await response.json()).toMatchObject({receipts:[
    {operationId:entered.id,status:'rejected'},{operationId:next.id,status:'rejected'}
   ]});
  }
  const secondSite=await snapshot(b,{cookie:b.cookie,headers:{'X-OpenNock-User':b.user.id}});
  expect(secondSite.scores.find(row=>row.id===paperId)?.marks.map(mark=>mark.symbol)).toEqual(['10','10','9']);
  for(const who of [...readers,a.digital]){
   const view=await snapshot(a,who);
   expect(view.scores).toHaveLength(2);
   const paper=view.scores.find(row=>row.id===paperId),digital=view.scores.find(row=>row.id===digitalId);
   expect(paper).toMatchObject({actorId:a.user.id,keeperId:keeper.id,revision:2,source:'paper'});
   expect(digital?.marks.map(mark=>mark.symbol)).toEqual(['9','8','7']);
   expect(compareEnds(paper,digital,a.preset).status).toBe('agreed');
   expect(receivedComparison(paper,digital,a.preset,'double').status).toBe('awaiting');
   expect(view.coachingRestrictions).toMatchObject([a.ref]); // End 2 is still empty.
  }
  for(const who of readers)await protectedRoutes(who);
  expect((await request(env,a,file(a.paperId),a.digital)).status).toBe(404);
  await unassignedKeeper();
 });
 it('fails closed on malformed, missing, ambiguous or mismatched bindings without exposing configuration',async()=>{
  const a=await fixture('A'),b=await fixture('B'),{env,manifest}=directory(a,b),handler=vi.fn(async()=>new Response('unexpected')),wrapped=workspaceFetch(handler);
  const variants=[{...env,WORKSPACE_MANIFEST:''},{...env,WORKSPACE_MANIFEST:'{'},{...env,WORKSPACE_MANIFEST:JSON.stringify({...manifest,version:2})},{...env,A_DB:undefined},{...env,B_EVIDENCE:undefined},{...env,B_SECRET:'short'},{...env,B_SECRET:a.secret},{...env,B_DB:a.db},{...env,B_EVIDENCE:a.env.EVIDENCE},...['origin','siteId'].map(key=>({...env,WORKSPACE_MANIFEST:JSON.stringify({...manifest,workspaces:[manifest.workspaces[0],{...manifest.workspaces[1],[key]:manifest.workspaces[0][key as 'origin'|'siteId']}]})})),{...env,WORKSPACE_MANIFEST:JSON.stringify({...manifest,workspaces:[{...manifest.workspaces[0],origin:a.origin+'/'}]})}];
  const before=a.queries()+b.queries();
  for(const value of variants){const response=await wrapped(new Request(a.origin+'/api/ready'),value);expect(response.status).toBe(503);expect(response.headers.get('Cache-Control')).toBe('no-store');const text=await response.text();expect(text).not.toContain(a.secret);expect(text).not.toContain('A_DB');}
  expect(handler).not.toHaveBeenCalled();expect(a.queries()+b.queries()).toBe(before);
  const wrongSite={...env,WORKSPACE_MANIFEST:JSON.stringify({...manifest,workspaces:[{...manifest.workspaces[0],siteId:'not-the-bound-site'},manifest.workspaces[1]]})};
  expect((await wrapped(new Request(a.origin+'/api/ready'),wrongSite)).status).toBe(503);expect(handler).not.toHaveBeenCalled();expect(a.r2.getCalls+b.r2.getCalls).toBe(0);
 });
 it('rejects unknown origins and forged selectors, and routes static assets without database reads',async()=>{
  const a=await fixture('A'),b=await fixture('B'),{env}=directory(a,b),before=a.queries()+b.queries(),assets=vi.fn(async()=>new Response('public static shell',{headers:{'Content-Type':'text/html','Cache-Control':'public, max-age=0, must-revalidate',ETag:'"shell-hash"'}}));
  const selected=await resolveWorkspaceEnv(new Request(a.origin+'/icon.svg',{headers:{'X-Workspace':b.siteId,'X-Forwarded-Host':new URL(b.origin).host,Forwarded:`host=${new URL(b.origin).host}`}}),env);
  expect(selected.DB).toBe(a.db);expect(selected.EVIDENCE).toBe(a.env.EVIDENCE);expect(selected.APP_ORIGIN).toBe(a.origin);expect(selected.BETTER_AUTH_SECRET).toBe(a.secret);
  const shell=await fetch(new Request(a.origin+'/icon.svg'),{...env,ASSETS:{fetch:assets} as unknown as Fetcher});
  expect(shell.status).toBe(200);expect(await shell.text()).toBe('public static shell');
  expect(shell.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
  expect(shell.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  expect(shell.headers.get('Referrer-Policy')).toBe('no-referrer');
  expect(shell.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(shell.headers.get('X-Frame-Options')).toBe('DENY');
  expect(shell.headers.get('ETag')).toBe('"shell-hash"');
  expect(shell.headers.get('Cache-Control')).toBe('public, max-age=0, must-revalidate, no-transform');
  const unknown=await fetch(new Request('https://unknown.workspace.test/api/ready',{headers:{'X-Workspace':a.siteId,'X-Forwarded-Host':new URL(a.origin).host}}),env);expect(unknown.status).toBe(404);const body=await unknown.json() as {requestId:string};expect(unknown.headers.get('X-Request-ID')).toBe(body.requestId);expect(console.info).toHaveBeenLastCalledWith(JSON.stringify({event:'workspace_request_denied',status:404,requestId:body.requestId,reason:'unknown-origin'}));
  expect((await fetch(new Request('https://unknown.workspace.test/icon.svg'),{...env,ASSETS:{fetch:assets} as unknown as Fetcher})).status).toBe(404);expect(assets).toHaveBeenCalledTimes(1);expect(a.queries()+b.queries()).toBe(before);
 });
 it('supports the configured standalone origin only and requires an explicit hosted auth origin',async()=>{
  const a=await fixture('A');expect((await request(a.env,a,'/api/ready')).status).toBe(200);
  expect((await fetch(new Request('https://another.workspace.test/api/ready'),a.env)).status).toBe(404);
  expect((await fetch(new Request(a.origin+'/api/ready'),{...a.env,APP_ENV:'production',APP_ORIGIN:undefined})).status).toBe(503);
  expect(()=>auth({...a.env,APP_ENV:'production',APP_ORIGIN:undefined},new Request(a.origin))).toThrow('origin is not configured');
  expect((await resolveWorkspaceEnv(new Request('http://localhost:5173/icon.svg'),{...a.env,APP_ORIGIN:undefined})).APP_ORIGIN).toBe('http://localhost:5173');
 });
 it('checks real workspace sessions, expected site and mutation Origin despite colliding account IDs',async()=>{
  const a=await fixture('A'),b=await fixture('B'),{env}=directory(a,b);
  const first=await request(env,a,'/api/bootstrap');expect(first.status).toBe(200);const firstBody=await first.json() as Bootstrap;expect(firstBody.siteId).toBe(a.siteId);expect(firstBody.people[0].name).toContain('A private');
  const second=await request(env,b,'/api/bootstrap');expect(second.status).toBe(200);expect((await second.json() as Bootstrap).people[0].name).toContain('B private');
  expect((await request(env,b,'/api/bootstrap',{cookie:a.cookie})).status).toBe(401);
  expect((await request(env,b,'/api/bootstrap',{headers:{'X-OpenNock-Site':a.siteId}})).status).toBe(409);
  expect((await request(env,b,'/api/changes',{headers:{'X-OpenNock-Site':a.siteId}})).status).toBe(409);
  expect((await request(env,b,'/api/bootstrap',{headers:{'X-OpenNock-User':'another-account'}})).status).toBe(401);
  const before=await site(b.db);expect((await request(env,b,'/api/operations',{body:{operations:[b.operation]},headers:{Origin:a.origin}})).status).toBe(403);expect(await site(b.db)).toEqual(before);
 });
 it('keeps score identities, original evidence and complete exports in their original workspace',async()=>{
  const a=await fixture('A'),b=await fixture('B'),{env}=directory(a,b),post=(workspace:Fixture,operation:ScoreOperation)=>request(env,workspace,'/api/operations',{body:{operations:[operation]}});
  expect(await (await post(a,a.operation)).json()).toMatchObject({receipts:[{operationId:a.operation.id,status:'received'}]});
  const before=await site(b.db);expect(await (await post(b,a.operation)).json()).toMatchObject({receipts:[{status:'rejected'}]});expect(await site(b.db)).toEqual(before);expect(b.sql.prepare('SELECT count(*) n FROM operations').get()!.n).toBe(0);
  expect(await (await post(b,b.operation)).json()).toMatchObject({receipts:[{operationId:b.operation.id,status:'received'}]});expect(await (await post(a,a.operation)).json()).toMatchObject({receipts:[{status:'duplicate'}]});
  for(const workspace of [a,b]){const file=await request(env,workspace,'/api/evidence/overlapping-evidence/file');expect(file.status).toBe(200);expect(new Uint8Array(await file.arrayBuffer())).toEqual(workspace.bytes);const response=await request(env,workspace,'/api/export');expect(response.status).toBe(200);const bundle=await response.json() as Bundle;expect(bundle.siteId).toBe(workspace.siteId);expect(bundle.operations).toHaveLength(1);expect(bundle.operations[0].body).toBe(JSON.stringify(workspace.operation));expect(bundle.evidenceFiles[0].base64).toBe(Buffer.from(workspace.bytes).toString('base64'));expect(JSON.stringify(bundle)).not.toContain(workspace===a?'B private':'A private');expect(bundle).not.toHaveProperty('account');expect(JSON.stringify(bundle)).not.toContain(workspace.secret);}
 });
 it('cannot reuse a capability or conditional audience projection across workspaces with overlapping domain IDs',async()=>{
  const a=await fixture('A'),b=await fixture('B'),{env}=directory(a,b),first=await request(env,a,`/api/public/${a.event.publicToken}`,{anonymous:true});expect(first.status).toBe(200);const etag=first.headers.get('ETag')!;
  expect((await first.json() as AudienceResults).rows[0].identity).toContain('A private');
  const foreign=await request(env,b,`/api/public/${a.event.publicToken}`,{anonymous:true,headers:{'If-None-Match':etag,'X-Workspace':a.siteId}});expect(foreign.status).toBe(404);
  const next=await request(env,b,`/api/public/${b.event.publicToken}`,{anonymous:true,headers:{'If-None-Match':etag}});expect(next.status).toBe(200);expect(next.headers.get('ETag')).not.toBe(etag);expect((await next.json() as AudienceResults).rows[0].identity).toContain('B private');
  const unchanged=await request(env,b,`/api/public/${b.event.publicToken}`,{anonymous:true,headers:{'If-None-Match':next.headers.get('ETag')!}});expect(unchanged.status).toBe(304);expect(await unchanged.text()).toBe('');
  // Identity is verified by the audience's fresh query, including cache hits
  // and conditional requests; the router does not need a duplicate D1 read.
  b.sql.prepare('UPDATE site SET site_id=?').run('unexpected-rebound-site');
  const rebound=await request(env,b,`/api/public/${b.event.publicToken}`,{anonymous:true,headers:{'If-None-Match':next.headers.get('ETag')!}});
  expect(rebound.status).toBe(503);expect(await rebound.text()).not.toContain('B private');
 });
 it('restores one workspace into a fresh replacement while another continues receiving scores',async()=>{
  const a=await fixture('A'),b=await fixture('B'),target=await fixture('Replacement',false),original=directory(a,b);
  expect((await request(original.env,a,'/api/operations',{body:{operations:[a.operation]}})).status).toBe(200);
  const bundle=await (await request(original.env,a,'/api/export')).json() as Bundle,targetBefore=await site(target.db),bBefore=await site(b.db);
  target.origin=a.origin;const replacement=directory(target,b);
  const [restored,received]=await Promise.all([request(replacement.env,target,'/api/restore',{body:{bundle}}),request(replacement.env,b,'/api/operations',{body:{operations:[b.operation]}})]);
  expect(restored.status).toBe(200);expect(await received.json()).toMatchObject({receipts:[{status:'received'}]});
  const targetAfter=await site(target.db);expect(targetAfter.site_id).toBe(targetBefore.site_id);expect(targetAfter.generation).toBe(targetBefore.generation+1);expect((await site(b.db)).revision).toBeGreaterThan(bBefore.revision);
  const bExport=await (await request(replacement.env,b,'/api/export')).json() as Bundle;expect(bExport.siteId).toBe(b.siteId);expect(bExport.operations[0].body).toBe(JSON.stringify(b.operation));expect(bExport.evidenceFiles[0].base64).toBe(Buffer.from(b.bytes).toString('base64'));
  const targetExport=await (await request(replacement.env,target,'/api/export')).json() as Bundle;expect(targetExport.operations.map(row=>row.body)).toEqual(bundle.operations.map(row=>row.body));expect(targetExport.evidenceFiles).toEqual(bundle.evidenceFiles);expect(targetExport.collections.grants.every(grant=>grant.revoked)).toBe(true);
  expect((await request(replacement.env,a,'/api/bootstrap')).status).toBe(409);expect((await request(replacement.env,target,'/api/bootstrap',{cookie:a.cookie})).status).toBe(401);
 });
});

const authInstant=1_800_000_000_000;
// This reaches admission and then fails validation before password hashing. The
// fixture deliberately has no credential account or real password to authenticate.
const invalidPassword='x'.repeat(129);
const admissionRows=(workspace:Fixture)=>workspace.sql.prepare('SELECT key,count,expires_at FROM auth_admission ORDER BY key').all();
function authenticationState(workspace:Fixture){
 return Object.fromEntries(['user','account','session','members','verification','twoFactor','invites','site','aggregates','operations','mutations','journal','audit','rate_limits'].map(table=>[table,workspace.sql.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
}
function attempt(env:Env,workspace:Fixture,path='/api/auth/sign-in/email',headers:Record<string,string>={},body:Record<string,unknown>={email:workspace.user.email,password:invalidPassword}){
 return request(env,workspace,path,{anonymous:true,headers,body});
}

describe('authentication admission through the real workspace HTTP boundary',()=>{
 it('admits 50 distinct keepers on one venue network, bounds the shared source at 100 attempts and isolates the other workspace',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);
  const a=await fixture('A',false),b=await fixture('B',false),{env:local}=directory(a,b),env={...local,APP_ENV:'production'},headers={'CF-Connecting-IP':'198.51.100.42'};
  const emails=Array.from({length:50},(_,index)=>`keeper-${index}@example.test`);
  for(const [index,email] of emails.entries()){
   a.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run(`keeper-${index}`,`Synthetic keeper ${index}`,email,authInstant,authInstant);
   a.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(`keeper-${index}`,JSON.stringify(['scorer']));
  }
  const beforeA=authenticationState(a),beforeB=authenticationState(b);
  // Every keeper reaches credential validation twice, through both entry points.
  // No real credential hashes or successful sign-ins are needed to prove admission.
  for(let index=0;index<100;index++){
   const path=index<50?'/api/auth/sign-in/email':'/api/login';
   expect((await attempt({...env},a,path,headers,{email:emails[index%50],password:invalidPassword})).status).toBe(index<50?400:401);
   if(index===49){expect(admissionRows(a)).toHaveLength(101);expect(admissionRows(a).filter(row=>row.count===50)).toHaveLength(1);}
  }
  const full=admissionRows(a);expect(full).toHaveLength(101);expect(full.filter(row=>row.count===100)).toHaveLength(1);expect(full.filter(row=>row.count===2)).toHaveLength(100);
  const denied=await attempt({...env},a,'/api/login',headers,{email:emails[0],password:invalidPassword});
  expect(denied.status).toBe(429);expect(denied.headers.get('Retry-After')).toBe('10');expect(denied.headers.get('X-Retry-After')).toBe('10');
  expect(admissionRows(a)).toEqual(full);expect(admissionRows(b)).toEqual([]);
  expect((await attempt({...env},b,'/api/auth/sign-in/email',headers)).status).toBe(400);
  expect(admissionRows(b)).toHaveLength(3);expect(admissionRows(b).every(row=>row.count===1)).toBe(true);
  expect(admissionRows(b).map(row=>row.key)).not.toEqual(full.map(row=>row.key));
  expect(authenticationState(a)).toEqual(beforeA);expect(authenticationState(b)).toEqual(beforeB);
  expect(admissionRows(a).every(row=>/^[a-f0-9]{64}$/.test(String(row.key)))).toBe(true);
  expect(JSON.stringify(admissionRows(a))).not.toContain(a.user.email);expect(JSON.stringify(admissionRows(a))).not.toContain(headers['CF-Connecting-IP']);
 });

 it('keeps the same-database budget across environment recreation and intentionally derives new expiring buckets on secret rotation',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),env={...a.env,APP_ENV:'production'},headers={'CF-Connecting-IP':'198.51.100.42'};
  for(let index=0;index<3;index++)expect((await attempt({...env},a,undefined,headers)).status).toBe(400);
  expect((await attempt({...env},a,undefined,headers)).status).toBe(429);
  const full=admissionRows(a);expect(full.map(row=>row.count).sort()).toEqual([3,3,4]);
  const rotated={...env,BETTER_AUTH_SECRET:'synthetic-rotated-workspace-secret'.repeat(3)};
  expect((await attempt(rotated,a,undefined,headers)).status).toBe(400);
  const rows=admissionRows(a);expect(rows).toHaveLength(6);
  for(const old of full)expect(rows).toContainEqual(old);
  expect(rows.filter(row=>row.count===1)).toHaveLength(3);
  expect(rows.every(row=>Number(row.expires_at)>authInstant&&Number(row.expires_at)<=authInstant+300_000)).toBe(true);
 });

 it('ignores all caller-asserted IP headers locally, including Cloudflare headers',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false);
  for(let index=0;index<101;index++){
   const headers={'CF-Connecting-IP':`198.51.100.${index+1}`,'X-Forwarded-For':`203.0.113.${index+1}`,'X-Real-IP':`192.0.2.${index+1}`,Forwarded:`for=192.0.2.${index+1}`};
   const response=await request(a.env,a,`/api/auth/unknown-${index}`,{anonymous:true,headers});
   expect(response.status).toBe(index<100?404:429);
   if(index===100)expect(response.headers.get('Retry-After')).toBe('10');
  }
  expect(admissionRows(a)).toEqual([{key:expect.stringMatching(/^[a-f0-9]{64}$/),count:100,expires_at:authInstant+10_000}]);
 });

 it('uses only the configured Cloudflare ingress address in hosted mode and rejects a foreign Origin before admission',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),env={...a.env,APP_ENV:'production'};
  expect((await attempt(env,a,undefined,{Origin:'https://foreign.workspace.test','CF-Connecting-IP':'198.51.100.42'})).status).toBe(403);expect(admissionRows(a)).toEqual([]);
  for(let index=0;index<101;index++){
   const headers={'CF-Connecting-IP':'198.51.100.42','X-Forwarded-For':`203.0.113.${index+1}`,'X-Real-IP':`192.0.2.${index+1}`,Forwarded:`for=192.0.2.${index+1}`};
   const response=await request(env,a,`/api/auth/unknown-${index}`,{anonymous:true,headers});expect(response.status).toBe(index<100?404:429);
  }
  const full=admissionRows(a);expect(full).toHaveLength(1);expect(full[0].count).toBe(100);
  expect((await request(env,a,'/api/auth/unknown-new-source',{anonymous:true,headers:{'CF-Connecting-IP':'198.51.100.43'}})).status).toBe(404);
  expect(admissionRows(a).map(row=>row.count).sort()).toEqual([1,100]);
 });

 it('keeps absent and malformed trusted addresses in a bounded shared fallback rather than accepting spoofed alternatives',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),env={...a.env,APP_ENV:'production'};
  const invalid=[undefined,'not-an-ip','999.999.999.999','300.1.2.3'];
  for(let index=0;index<101;index++){
   const value=invalid[index%invalid.length];
   const headers:Record<string,string>={'X-Forwarded-For':`198.51.100.${index+1}`,'X-Real-IP':`203.0.113.${index+1}`};if(value)headers['CF-Connecting-IP']=value;
   const response=await request(env,a,`/api/auth/unknown-${index}`,{anonymous:true,headers});expect(response.status).toBe(index<100?404:429);
   if(index===100)expect(response.headers.get('Retry-After')).toBe('10');
  }
  // Better Auth uses localhost as its fallback in this test runtime. The
  // assertion is shared bounded behavior, not proof of deployed proxy ingress.
  expect(admissionRows(a)).toEqual([{key:expect.stringMatching(/^[a-f0-9]{64}$/),count:100,expires_at:authInstant+10_000}]);
 });

 it('normalizes equivalent IPv6 forms and addresses in one /64 without trusting a forged forwarded address',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),env={...a.env,APP_ENV:'production'};
  const addresses=['2001:db8:abcd:42::1','2001:0db8:abcd:0042:0000:0000:0000:0001','2001:db8:abcd:42::ff','2001:db8:abcd:42:feed::beef'];
  for(let index=0;index<101;index++){
   const headers={'CF-Connecting-IP':addresses[index%addresses.length],'X-Forwarded-For':`198.51.100.${index+1}`};
   const response=await request(env,a,`/api/auth/unknown-${index}`,{anonymous:true,headers});expect(response.status).toBe(index<100?404:429);
   if(index===100)expect(response.headers.get('Retry-After')).toBe('10');
  }
  expect(admissionRows(a)).toHaveLength(1);expect(admissionRows(a)[0].count).toBe(100);
  expect((await request(env,a,'/api/auth/unknown-next-subnet',{anonymous:true,headers:{'CF-Connecting-IP':'2001:db8:abcd:43::1'}})).status).toBe(404);
  expect(admissionRows(a).map(row=>row.count).sort()).toEqual([1,100]);
 });

 it('limits one normalized account to three attempts across rotating IPs, aliases and an existing username without blocking workspace B',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),b=await fixture('B',false),{env:local}=directory(a,b),env={...local,APP_ENV:'production'};
  a.sql.prepare('UPDATE "user" SET username=? WHERE id=?').run('synthetic_owner',a.user.id);
  const before=authenticationState(a),paths=['/api/login','/api/auth/sign-in/email','/api/auth/sign-in/username','/api/login'];
  for(const [index,path] of paths.entries()){
   const body=path.endsWith('/username')?{username:'SYNTHETIC_OWNER',password:invalidPassword}:{email:path==='/api/login'?` ${a.user.email.toUpperCase()} `:a.user.email.toUpperCase(),password:invalidPassword};
   const response=await attempt(env,a,path,{'CF-Connecting-IP':`198.51.100.${index+1}`},body);
   expect(response.status).toBe(index===3?429:path==='/api/login'?401:400);
   if(index===3){expect(response.headers.get('Retry-After')).toBe('10');expect(response.headers.get('X-Retry-After')).toBe('10');}
  }
  const rows=admissionRows(a);expect(rows).toHaveLength(6);expect(rows.filter(row=>row.count===3)).toHaveLength(2);expect(rows.filter(row=>row.count===1)).toHaveLength(4);
  expect(rows.filter(row=>row.count===3).map(row=>row.expires_at).sort()).toEqual([authInstant+10_000,authInstant+300_000]);
  expect((await attempt(env,b,undefined,{'CF-Connecting-IP':'198.51.100.4'})).status).toBe(400);expect(admissionRows(b)).toHaveLength(3);
  expect(authenticationState(a)).toEqual(before);
 });

 it('retains the shared 15-attempt account budget after successive short windows, without extending it on denials',async()=>{
  let time=authInstant;vi.spyOn(Date,'now').mockImplementation(()=>time);const a=await fixture('A',false),env={...a.env,APP_ENV:'production'};
  a.sql.prepare('UPDATE "user" SET username=? WHERE id=?').run('synthetic_owner',a.user.id);
  const before=authenticationState(a);
  for(let index=0;index<15;index++){
   time=authInstant+Math.floor(index/3)*11_000;
   const kind=index%3,path=kind===0?'/api/login':kind===1?'/api/auth/sign-in/email':'/api/auth/sign-in/username';
   const body=kind===2?{username:'SYNTHETIC_OWNER',password:invalidPassword}:{email:kind===0?` ${a.user.email.toUpperCase()} `:a.user.email.toUpperCase(),password:invalidPassword};
   const response=await attempt(env,a,path,{'CF-Connecting-IP':`198.51.100.${index+1}`},body);expect(response.status).toBe(kind===0?401:400);
  }
  const full=admissionRows(a),account=full.filter(row=>row.count===15);expect(full).toHaveLength(5);expect(account).toHaveLength(1);expect(account[0].expires_at).toBe(time+300_000);
  // Let the short window expire so the next rejection demonstrably comes from
  // the long account window, rather than an exhausted source or short budget.
  time+=11_000;
  for(const [index,path] of ['/api/login','/api/auth/sign-in/email','/api/auth/sign-in/username'].entries()){
   const body=path.endsWith('/username')?{username:'synthetic_owner',password:invalidPassword}:{email:a.user.email,password:invalidPassword};
   const response=await attempt(env,a,path,{'CF-Connecting-IP':`203.0.113.${index+1}`},body);
   expect(response.status).toBe(429);expect(response.headers.get('Retry-After')).toBe('289');expect(response.headers.get('X-Retry-After')).toBe('289');
  }
  expect(admissionRows(a).filter(row=>row.count===15)).toEqual(account);expect(authenticationState(a)).toEqual(before);
 });

 it('does not spend sign-in admission for session discovery or ordinary authenticated workspace refreshes',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),env={...a.env,APP_ENV:'production'};
  for(let index=0;index<20;index++){
   const response=await request(env,a,'/api/session',{anonymous:index%2===0});expect(response.status).toBe(200);
   expect(await response.json()).toMatchObject({initialized:true,user:index%2===0?null:{id:a.user.id}});
  }
  expect((await request(env,a,'/api/bootstrap')).status).toBe(200);expect((await request(env,a,'/api/changes')).status).toBe(200);
  expect(admissionRows(a)).toEqual([]);expect(a.admission.batches).toBe(0);
 });

 it('consolidates arbitrary unknown auth paths into one bounded bucket without spending the known sign-in allowance',async()=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),env={...a.env,APP_ENV:'production'},headers={'CF-Connecting-IP':'198.51.100.42'},before=authenticationState(a);
  for(let index=0;index<100;index++){
   expect((await request(env,a,`/api/auth/not-a-route-${index}`,{anonymous:true,headers})).status).toBe(404);
  }
  const full=admissionRows(a);expect(full).toEqual([{key:expect.stringMatching(/^[a-f0-9]{64}$/),count:100,expires_at:authInstant+10_000}]);
  const denied=await request(env,a,'/api/auth/another-unknown-path',{anonymous:true,headers});
  expect(denied.status).toBe(429);expect(denied.headers.get('Retry-After')).toBe('10');expect(admissionRows(a)).toEqual(full);
  expect((await attempt(env,a,undefined,headers)).status).toBe(400);
  expect(admissionRows(a).map(row=>row.count).sort((left,right)=>Number(left)-Number(right))).toEqual([1,1,1,100]);
  expect(authenticationState(a)).toEqual(before);
 });

 it.each(['/api/login','/api/auth/sign-in/email'])('rejects oversized %s bodies before admission, without trusting a small Content-Length',async path=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),before=authenticationState(a);
  const response=await attempt(a.env,a,path,{'Content-Length':'1'},{email:a.user.email,password:invalidPassword,padding:'x'.repeat(16_384)});
  expect(response.status).toBe(413);expect(await response.json()).toMatchObject({error:'Request is too large.'});
  expect(admissionRows(a)).toEqual([]);expect(a.admission.batches).toBe(0);expect(authenticationState(a)).toEqual(before);
 });

 it.each([
  {path:'/api/login',failedBatch:1},{path:'/api/auth/sign-in/email',failedBatch:1},
  {path:'/api/login',failedBatch:2},{path:'/api/auth/sign-in/email',failedBatch:2},
  {path:'/api/login',failedBatch:3},{path:'/api/auth/sign-in/email',failedBatch:3},
 ])('returns a sanitized retryable failure for $path admission transaction $failedBatch without changing authentication records',async({path,failedBatch})=>{
  vi.spyOn(Date,'now').mockReturnValue(authInstant);const a=await fixture('A',false),env={...a.env,APP_ENV:'production'},before=authenticationState(a);
  a.sql.prepare('INSERT INTO auth_admission(key,count,expires_at) VALUES(?,1,?)').run('synthetic-expired',authInstant-1);
  const countersBefore=admissionRows(a);a.admission.failBatch=failedBatch;
  const response=await attempt(env,a,path,{'CF-Connecting-IP':'198.51.100.42'});
  expect(response.status).toBe(503);expect(response.headers.get('Retry-After')).toBe('2');expect(response.headers.get('Set-Cookie')).toBeNull();
  const body=await response.text();expect(body).toContain('Sign-in is temporarily unavailable.');
  for(const privateValue of [a.user.email,a.secret,'CHECK constraint','auth_admission','synthetic-admission-failure'])expect(body).not.toContain(privateValue);
  expect(authenticationState(a)).toEqual(before);expect(a.admission.batches).toBe(failedBatch);
  if(failedBatch===1)expect(admissionRows(a)).toEqual(countersBefore);
  else expect(admissionRows(a)).toEqual(Array.from({length:failedBatch-1},()=>({key:expect.stringMatching(/^[a-f0-9]{64}$/),count:1,expires_at:authInstant+10_000})));
 });
});
