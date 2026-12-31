import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {Hono} from 'hono';
import {scoreRecordKey,type User,type Person,type Event,type Entry,type Grant,type Round,type Group,type ScoreOperation,type ScoreEnd} from '../src/domain/types';
import type {EventAction} from '../src/domain/event-management';
import {saveEventConfiguration,saveEventRegistration,saveEventAuthority} from '../src/server/event-management';
import {readEventPreparation,readEventPreparationAccounts,saveEventPreparation,eventPreparationRoutes} from '../src/server/event-preparation';
import {saveRound,changeRound} from '../src/server/rounds';
import {assignmentInput,buildPreparationCommand,checkedPreparation,checkedPreparationReceipt} from '../src/client/event-operations';
import {commit,get,site,type Env,type Change} from '../src/server/db';
import {app,type AppEnv} from '../src/server/index';
import * as authentication from '../src/server/auth';
import {receive} from '../src/server/operations';
const databases:DatabaseSync[]=[];
afterEach(()=>databases.splice(0).forEach(db=>db.close()));
const command=(id:string,definition:unknown,expectedVersion=0)=>({id,definition,expectedVersion,expectedGeneration:1,commandId:crypto.randomUUID(),reason:'Explicitly reviewed event change.'});
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>)|undefined,afterRead:{match:(query:string)=>boolean;run:()=>Promise<void>}|undefined,failAt=-1,lose=false,truncated=false,unsuccessful=false;
 const queries:string[]=[];
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}async first(){queries.push(this.query);const value=sql.prepare(this.query).get(...this.values)??null;if(afterRead?.match(this.query)){const hook=afterRead;afterRead=undefined;await hook.run();}return value;}async all(){queries.push(this.query);const results=sql.prepare(this.query).all(...this.values);if(afterRead?.match(this.query)){const hook=afterRead;afterRead=undefined;await hook.run();}return {success:true,results};}}
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const hook=beforeBatch;beforeBatch=undefined;if(hook)await hook();sql.exec('BEGIN');let result;try{result=statements.map((s,index)=>{if(index===failAt){failAt=-1;throw Error('synthetic SQL failure with secret');}queries.push(s.query);return {success:true,meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}};});sql.exec('COMMIT');}catch(error){sql.exec('ROLLBACK');throw error;}if(lose){lose=false;throw Error('synthetic lost committed response');}if(truncated){truncated=false;return result.slice(0,-1);}if(unsuccessful){unsuccessful=false;return result.map((item,index)=>({...item,success:index!==1}));}return result;}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},manager:User={id:'north-manager',name:'North manager',email:'north@example.test',roles:['coach','scorer']},other:User={id:'south-manager',name:'South manager',email:'south@example.test',roles:['coach']},target:User={id:'target',name:'Club helper',email:'helper@example.test',roles:['participant']};
 for(const user of [owner,manager,other,target]){sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(user.id,user.name,user.email,1,0,0);sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));const sid='session-'+user.id;sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run(sid,new Date(Date.now()+3600_000).toISOString(),'token-'+user.id,0,0,user.id);Object.defineProperty(user,'sessionId',{value:sid});}
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-secret'.repeat(4)};
 const person:Person={id:'person-north',name:'Same Name',bowTypes:['Recurve'],fields:{medical:'PRIVATE-MEDICAL'},coachIds:[manager.id],guardianIds:[target.id]},foreign:Person={id:'person-south',name:'Same Name',bowTypes:['Compound'],fields:{address:'PRIVATE-ADDRESS'},coachIds:[other.id],guardianIds:[other.id]};
 const seed=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await seed([...([owner,manager,other,target].map(user=>({collection:'identities',id:user.id,before:null,body:user}))),...([person,foreign].map(body=>({collection:'people',id:body.id,before:null,body})))]);
 const preset={id:'rules',name:'Test round',version:1,ends:2,arrowsPerEnd:3,marks:[{symbol:'10',points:10,tieOrder:1},{symbol:'M',points:0,tieOrder:0}],distance:18,unit:'m',face:'40cm',recordPolicy:'double',openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true};
 await seed([{collection:'presets',id:'rules@1',before:null,body:preset}]);
 const configuration=(eventId='north',version=0,overrides:Record<string,unknown>={})=>({...command(eventId,{name:'Open Event',date:'2026-11-22',timezone:'America/Los_Angeles',presetId:'rules',presetVersion:1,recordPolicy:'double'},version),host:{kind:'independent',name:'Local Open Host'},registrationOpen:true,...overrides});
 const north=configuration(),south=configuration('south');await saveEventConfiguration(env,owner,north);await saveEventConfiguration(env,owner,south);
 const grant=(id:string,eventId:string,userId:string,actions:EventAction[]=['prepare','assign-tasks','rule','correct'],version=0,extra:Record<string,unknown>={})=>command(id,{eventId,userId,actions,revoked:false,expiresAt:null,...extra},version);
 const managerGrant=grant('north-access','north',manager.id);await saveEventAuthority(env,owner,managerGrant);await saveEventAuthority(env,owner,grant('south-access','south',other.id));
 const registration=(id='registration-north',personId=person.id,version=0,state='requested',overrides:Record<string,unknown>={})=>command(id,{eventId:'north',entryId:'entry-'+id,personId,bow:personId===foreign.id?'Compound':'Recurve',state,hostRef:{id:'north',version:1},representation:{kind:'external-club',declaredName:'Visiting Club'},representationSource:{kind:'declared'},setup:{name:personId===foreign.id?foreign.name:person.name,archerNumber:personId===foreign.id?'2':'1',division:'Open',distance:18,unit:'m',face:'40cm',shootingOrder:false},decisionReason:null,...overrides},version);
 return {sql,db,env,owner,manager,other,target,person,foreign,seed,north,south,managerGrant,configuration,grant,registration,queries,before:(hook:()=>Promise<void>)=>{beforeBatch=hook;},afterRead:(match:(query:string)=>boolean,run:()=>Promise<void>)=>{afterRead={match,run};},failAt:(index:number)=>{failAt=index;},lose:()=>{lose=true;},truncate:()=>{truncated=true;},unsuccessful:()=>{unsuccessful=true;},counts:()=>Object.fromEntries(['aggregates','journal','audit','mutations','event_authority_activations'].map(table=>[table,Number((sql.prepare('SELECT COUNT(*) AS n FROM '+table).get() as {n:number}).n)]))};
}


function addAccounts(f:Awaited<ReturnType<typeof fixture>>,count:number){for(let n=0;n<count;n++){const uid='extra-'+String(n).padStart(4,'0');f.sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(uid,'Other club helper '+n,uid+'@example.test',1,0,0);f.sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(uid,'["participant"]');}}
const operation=(kind:string,input:object,eventId='north')=>({commandId:crypto.randomUUID(),expectedGeneration:1,eventId,kind,input:{...input,reason:'Reviewed operational preparation.'}});
const roundSave=(id='round-two',expectedVersion=0)=>operation('round-save',{id,expectedVersion,name:'Round two',presetId:'rules',presetVersion:1,recordPolicy:'double'});
const stateCommand=(kind:string,roundId='north',expectedVersion=1)=>operation(kind,{roundId,expectedVersion});
const taskCommand=(userId='north-manager',keeperId=userId,extra:Record<string,unknown>={})=>operation('task-save',{id:'task-a',expectedVersion:0,roundId:'north',userId,keeperId,entryIds:['entry-registration-north'],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false,...extra});
async function prepared(){const f=await fixture();await saveEventRegistration(f.env,f.owner,f.registration(undefined,undefined,0,'accepted'));await f.seed([{collection:'lanes',id:'lane-1',before:null,body:{id:'lane-1',name:'Lane one',distance:18,unit:'m',face:'40cm'}},{collection:'lanes',id:'lane-2',before:null,body:{id:'lane-2',name:'Lane two',distance:20,unit:'m',face:'60cm'}}]);return f;}
async function withPaperKeeper(){
 const f=await prepared();
 await saveEventRegistration(f.env,f.owner,f.registration('second-archer',f.foreign.id,0,'accepted'));
 return {...f,keeper:f.foreign};
}

async function enableSelfScoring(f:Awaited<ReturnType<typeof prepared>>){
 const config=f.configuration('north',1);
 await saveEventConfiguration(f.env,f.owner,{...config,definition:{...(config.definition as object),allowSelfScoring:true}});
}
function profile(f:Awaited<ReturnType<typeof prepared>>,account=f.target.id,person=f.person.id,generation=1){
 f.sql.prepare('INSERT INTO archer_profiles (generation,user_id,person_id,code) VALUES(?,?,?,?)').run(generation,account,person,'H3J8MR');
}

describe.each(['admin','organizer'] as const)('%s temporary scoring assignments',writer=>{
 afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});
 async function setup(){
  const f=await prepared(),entryId='entry-registration-north',state=await site(f.db);
  const draft:Grant={id:'temporary',userId:f.target.id,keeperId:f.target.id,keeperName:f.target.name,eventId:'north',roundId:'north',
   entryIds:[entryId],slot:'A',mode:'digital',actions:['score'],expiresAt:new Date(Date.now()+60_000).toISOString(),revoked:false};
  const currentUser=vi.spyOn(authentication,'currentUser');vi.spyOn(console,'info').mockImplementation(()=>{});
  const other=writer==='admin'?'organizer':'admin',reason='Scoring shift changed.';
  async function save(item:Grant,version=0,path:'admin'|'organizer'=writer,actor=path==='admin'?f.owner:f.manager){
   const {eventId,keeperName,policyDeclarationId,...input}=item;
   const url=path==='admin'?'/api/admin/grants':'/api/event-management/north/operations/preparation';
   const payload=path==='admin'?{item:{...item,_version:version},reason}:{
    kind:'task-save',commandId:crypto.randomUUID(),eventId,expectedGeneration:1,input:{...input,expectedVersion:version,reason}
   };
   currentUser.mockResolvedValueOnce(actor);
   return app.request(url,{method:'POST',headers:{Origin:'https://app.test','Content-Type':'application/json'},body:JSON.stringify(payload)},{...f.env,APP_ORIGIN:'https://app.test'});
  }
  async function saved(item:Grant,version=0,path:'admin'|'organizer'=writer){
   const response=await save(item,version,path);expect(response.status,await response.clone().text()).toBe(200);
   return (await get<Grant>(f.db,1,'grants',item.id))!.body;
  }
  function command(grant:Grant):ScoreOperation{
   const visit=f.sql.prepare("SELECT id FROM aggregates WHERE collection='laneVisits' AND entry_id=?").get(entryId)!;
   return {id:crypto.randomUUID(),grantId:grant.id,siteId:state.site_id,generation:1,deviceId:'range-device',
    eventId:grant.eventId,roundId:grant.roundId,policyDeclarationId:grant.policyDeclarationId,entryId,slot:grant.slot,keeperId:grant.keeperId,
    end:1,kind:'marks',source:'digital',clientAt:'2100-01-01T00:00:00.000Z',laneVisitId:String(visit.id),baseRevision:0,predecessorId:null,
    marks:[{id:'arrow-1',symbol:'10'}],orderKnown:false,outOfOrder:false};
  }
  return {...f,draft,otherPath:other,save,saved,command,reason} as const;
 }
 it('requires the explicit event policy and the archer’s own linked account for one digital entry',async()=>{
  const f=await setup(),self:Grant={...f.draft,selfScoring:true};
  expect((await f.save(self)).status).toBe(409);
  await enableSelfScoring(f);
  // A guardian can be an unrelated helper. The guardian list alone never
  // establishes that this is the archer's personal account.
  expect((await f.save(self)).status).toBe(403);
  const unlinkedPaper={...f.draft,mode:'paper' as const,keeperId:f.person.id};
  expect((await f.save(unlinkedPaper)).status).toBe(400);
  profile(f);
  const second='second-bow';
  await f.seed([{collection:'entries',id:second,before:null,body:{...(await get<Entry>(f.db,1,'entries',f.draft.entryIds[0]))!.body,id:second,bow:'Compound'}}]);
  const before=f.counts();
  for(const patch of [
   {selfScoring:undefined},{mode:'paper'},{actions:['score','correct']},{actions:['check-in']},
   {entryIds:[...self.entryIds,second]},{keeperId:f.other.id}
  ] satisfies Partial<Grant>[]){
   expect((await f.save({...self,...patch})).status).toBe(400);
  }
  for(const paper of [
   {...unlinkedPaper,userId:f.manager.id},
   {...unlinkedPaper,userId:f.manager.id,keeperId:f.target.id},
   {...unlinkedPaper,keeperId:f.other.id}
  ])expect((await f.save(paper)).status).toBe(400);
  expect(f.counts()).toEqual(before);
  const grant=await f.saved(self);
  const view=await readEventPreparation(f.env,f.manager,'north');
  expect(view.allowSelfScoring).toBe(true);
  expect(view.entries.every(entry=>entry.selfScorerId===f.target.id)).toBe(true);
  expect(view.grants[0]).toMatchObject({selfScoring:true,entryIds:self.entryIds,userId:f.target.id,keeperId:f.target.id});
  expect((await f.save({...grant,selfScoring:undefined},1,f.otherPath)).status).toBe(409);
  expect((await f.save({...grant,entryIds:[second]},1,f.otherPath)).status).toBe(409);
  const paper=await f.saved({...f.draft,id:'independent',slot:'B',mode:'paper',userId:f.manager.id,keeperId:f.other.id});
  expect(paper.selfScoring).toBeUndefined();
  expect((await f.save({...paper,selfScoring:true},1)).status).toBe(409);
  expect(await f.saved({...grant,revoked:true},1,f.otherPath)).toEqual({...grant,revoked:true});
 });
 it.each(['paper','digital'] as const)('rejects opposite keeper aliases with %s assigned first',async first=>{
  const f=await setup();
  await saveEventRegistration(f.env,f.owner,f.registration('second',f.foreign.id,0,'accepted'));
  profile(f,f.other.id,f.foreign.id);
  const digital:Grant={...f.draft,id:'one',userId:f.other.id,keeperId:f.other.id};
  const paper:Grant={...f.draft,id:'two',slot:'B',mode:'paper',keeperId:f.foreign.id};
  const [prior,next]=first==='digital'?[digital,paper]:[paper,digital];
  const original=await f.saved(prior,0,f.otherPath);
  expect(original.keeperId).toBe(prior.keeperId);
  expect((await f.save(next)).status).toBe(400);
  await f.saved({...original,revoked:true},1,f.otherPath);
  expect((await f.save(next)).status).toBe(400);
  expect(await get(f.db,1,'grants',next.id)).toBeNull();
 });
 it.each(['profile','guardian','policy','entry','membership'] as const)('denies a self-scoring grant if the %s changes during issuance',async boundary=>{
  const f=await setup();await enableSelfScoring(f);profile(f);
  const before=f.counts();
  f.before(async()=>{
   if(boundary==='profile')f.sql.exec("UPDATE archer_profiles SET generation=2");
   if(boundary==='guardian')f.sql.exec("UPDATE aggregates SET body=json_set(body,'$.guardianIds',json('[]')) WHERE collection='people'");
   if(boundary==='policy')f.sql.exec("UPDATE aggregates SET body=json_set(body,'$.allowSelfScoring',json('false')) WHERE collection='events'");
   if(boundary==='entry')f.sql.exec("UPDATE aggregates SET body=json_set(body,'$.status','withdrawn') WHERE collection='entries'");
   if(boundary==='membership')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.target.id);
  });
  expect((await f.save({...f.draft,selfScoring:true})).status).toBe(409);
  expect(f.counts()).toEqual(before);expect(await get(f.db,1,'grants',f.draft.id)).toBeNull();
 });
 it('checks for a new profile link at commit before allowing ordinary digital scoring',async()=>{
  const f=await setup();
  f.before(async()=>{profile(f);});
  expect((await f.save(f.draft)).status).toBe(409);
  expect(await get(f.db,1,'grants',f.draft.id)).toBeNull();
 });
 it.each(['revoked','expired'] as const)('ends an %s assignment without losing a receipt or accepting an old offline edit',async ending=>{
  const f=await setup(),grant=await f.saved(f.draft),original=f.command(grant);
  expect(await receive(f.env,f.target,original)).toMatchObject({status:'received',revision:1});
  const queued={...original,id:crypto.randomUUID(),baseRevision:1,predecessorId:original.id,clientAt:'1900-01-01T00:00:00.000Z',
   marks:[...original.marks,{id:'arrow-2',symbol:'M'}]};
  if(ending==='expired'){
   vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.parse(grant.expiresAt));
  }else{
   expect(await f.saved({...grant,revoked:true},1)).toEqual({...grant,revoked:true});
  }
  const version=ending==='expired'?1:2,renewal={...grant,expiresAt:new Date(Date.now()+3600_000).toISOString()};
  const counts=f.counts();
  for(const path of [writer,f.otherPath] as const){
   const response=await f.save(renewal,version,path);
   expect(response.status).toBe(409);expect(await response.json()).toMatchObject({error:'This assignment ended. Create a new one.'});
  }
  expect(f.counts()).toEqual(counts);
  const replacement=await f.saved({...renewal,id:'new-shift'},0,f.otherPath);
  expect(await receive(f.env,f.target,original)).toMatchObject({status:'duplicate',revision:1});
  const refusal=await receive(f.env,f.target,queued);
  expect(refusal).toMatchObject({status:'rejected',operationId:queued.id,reason:expect.stringMatching(/expired or was revoked/)});
  expect(await receive(f.env,f.target,queued)).toEqual(refusal);
  const retained=f.sql.prepare("SELECT actor_id,after_json FROM audit WHERE kind='score-quarantined'").all();
  expect(retained).toHaveLength(1);expect(retained[0].actor_id).toBe(f.target.id);expect(JSON.parse(String(retained[0].after_json))).toEqual(queued);
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(original)))!.body).toMatchObject({lastOperationId:original.id,revision:1,marks:original.marks});
  expect(await receive(f.env,f.target,{...queued,id:crypto.randomUUID(),grantId:replacement.id})).toMatchObject({status:'received',revision:2});
 });
 it('keeps an offline score valid across active edits and revocation of a different assignment',async()=>{
  const f=await setup(),grant=await f.saved(f.draft),pending=f.command(grant);
  await f.saved({...grant,expiresAt:new Date(Date.now()+1800_000).toISOString(),actions:['score','check-in']},1,f.otherPath);
  const separate=await f.saved({...grant,id:'another-task',actions:['assign-lane']});
  await f.saved({...separate,revoked:true},1);
  expect(await receive(f.env,f.target,pending)).toMatchObject({status:'received',revision:1});
  expect((await get<ScoreEnd>(f.db,1,'scores',scoreRecordKey(pending)))!.body.lastOperationId).toBe(pending.id);
 });
 it('can revoke an inactive user and audits the exact assignment even if other fields were edited',async()=>{
  const f=await setup(),grant=await f.saved(f.draft,0,f.otherPath);
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.target.id);
  const revoked=await f.saved({...grant,revoked:true,expiresAt:new Date(0).toISOString(),actions:['check-in']},1);
  expect(revoked).toEqual({...grant,revoked:true});
  const row=f.sql.prepare("SELECT * FROM audit WHERE kind=? AND json_extract(after_json,'$.revoked')=1").get(writer==='admin'?'grants-saved':'event-task-saved')!;
  expect(row.actor_id).toBe(writer==='admin'?f.owner.id:f.manager.id);expect(row.reason).toBe(f.reason);
  expect(JSON.parse(String(row.before_json))).toEqual(grant);expect(JSON.parse(String(row.after_json))).toEqual(revoked);
 });
 it.each(['entry','action'] as const)('allows active edits but never revives a removed %s on the same ID',async removed=>{
  const f=await setup(),second='second-entry';
  await f.seed([{collection:'entries',id:second,before:null,body:{...(await get<Entry>(f.db,1,'entries',f.draft.entryIds[0]))!.body,id:second,archerNumber:'2'}}]);
  const grant=await f.saved(f.draft),pending=f.command(grant);
  const extended=await f.saved({...grant,entryIds:[...grant.entryIds,second],expiresAt:new Date(Date.now()+1800_000).toISOString()},1);
  const reduced=await f.saved({...extended,...(removed==='entry'?{entryIds:[second]}:{actions:['check-in' as const]})},2,f.otherPath);
  const counts=f.counts();
  expect((await f.save(extended,3)).status).toBe(409);
  expect((await f.save({...grant,id:'other-slot',slot:'B'})).status).toBe(400);
  expect(f.counts()).toEqual(counts);
  expect((await get<Grant>(f.db,1,'grants',grant.id))!.body).toEqual(reduced);
  expect(await receive(f.env,f.target,pending)).toMatchObject({status:'rejected'});
  expect(await get(f.db,1,'scores',scoreRecordKey(pending))).toBeNull();
  await f.saved({...grant,id:'fresh-access'});
 });
 // Only administrators save this way. An organizer's save carries a command ID, tested with the other event commands.
 if(writer==='admin')it('gives a repeated save its original receipt once, and none for other values or accounts',async()=>{
  const f=await setup(),item={...f.draft,roundId:undefined,keeperName:'Old name'};
  const receipt=async(item:Grant,version:number)=>{const response=await f.save(item,version);expect(response.status,await response.clone().text()).toBe(200);return response.json();};
  const created=await receipt(item,0),grant=(await get<Grant>(f.db,1,'grants',item.id))!.body,later={...grant,actions:['score','check-in'] as Grant['actions'],expiresAt:new Date(Date.now()+1800_000).toISOString()};
  const edited=await receipt(later,1),removed=await receipt({...later,revoked:true},2),before=f.counts();
  expect(await receipt(item,0)).toEqual(created);expect(await receipt(later,1)).toEqual(edited);expect(await receipt({...later,revoked:true},2)).toEqual(removed);
  for(const [other,version] of [[{...item,userId:f.manager.id,keeperId:f.manager.id},0],[{...item,slot:'B'},0],[{...later,actions:['score']},1],[later,2]] as [Grant,number][])expect((await f.save(other,version)).status).toBe(409);
  f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('["admin"]',f.other.id);
  expect((await f.save(item,0,'admin',{...f.other,roles:['admin']})).status).toBe(409);expect((await f.save(item,0,'admin',f.manager)).status).toBe(403);
  expect(f.counts()).toEqual(before);
 });
 if(writer==='admin')it('never answers a repeated save with an assignment for another round',async()=>{
  const f=await setup(),send=async(item:Grant)=>f.save(item);
  await saveEventPreparation(f.env,f.manager,'north',roundSave());await saveEventPreparation(f.env,f.manager,'north',stateCommand('round-open','round-two',1));
  const second={...f.draft,roundId:'round-two'};expect((await send(second)).status).toBe(200);expect((await send(second)).status).toBe(200);
  for(const roundId of [undefined,'north'])expect((await send({...second,roundId})).status).toBe(409);
  const helper={...f.draft,id:'helper',actions:['check-in'] as Grant['actions'],roundId:'north'};expect((await send(helper)).status).toBe(200);expect((await send({...helper,roundId:undefined})).status).toBe(409);
 });
 if(writer==='admin')it('does not move an archer who was assigned somewhere else after they were picked',async()=>{
  const f=await setup(),entryId='entry-registration-north',entry=async()=>(await get<Entry>(f.db,1,'entries',entryId))!.body;
  const send=(path:string,body:object)=>{vi.mocked(authentication.currentUser).mockResolvedValueOnce(f.owner);return app.request('/api/'+path,{method:'POST',headers:{Origin:'https://app.test','Content-Type':'application/json'},body:JSON.stringify(body)},{...f.env,APP_ORIGIN:'https://app.test'});};
  const group=(id:string,groupId:string|null,laneId:string|null)=>send('admin/groups',{item:{id,eventId:'north',name:'Group '+id,laneId:null,entryIds:[entryId]},expectedAssignments:[{entryId,groupId,laneId}]});
  expect((await send('starting-lane',{entryId,expectedVersion:(await get<Entry>(f.db,1,'entries',entryId))!.version,laneId:'lane-1',reason:'Assign starting lane.'})).status).toBe(200);
  expect((await group('1',null,null)).status).toBe(409);expect(await entry()).toMatchObject({groupId:null,laneId:'lane-1'});
  expect((await group('1',null,'lane-1')).status).toBe(200);const before=f.counts();
  for(const [groupId,laneId] of [[null,null],[null,'lane-1'],['3',null]] as const){const refused=await group('2',groupId,laneId);expect(refused.status).toBe(409);expect(await refused.text()).toContain('was assigned somewhere else');}
  expect((await entry()).groupId).toBe('1');expect(f.counts()).toEqual(before);
  expect((await group('2','1',null)).status).toBe(200);expect((await entry()).groupId).toBe('2');
  // The same save again is a retry, although the archer is in this group by now.
  expect((await group('2','1',null)).status).toBe(200);
 });
 if(writer==='admin')it('gives a repeated group save its original receipt once',async()=>{
  const f=await setup(),group={id:'group-retry',eventId:'north',name:'Group 7',laneId:null,entryIds:[]};
  const save=(item:object)=>{vi.mocked(authentication.currentUser).mockResolvedValueOnce(f.owner);return app.request('/api/admin/groups',{method:'POST',headers:{Origin:'https://app.test','Content-Type':'application/json'},body:JSON.stringify({item})},{...f.env,APP_ORIGIN:'https://app.test'});};
  const first=await save(group);expect(first.status,await first.clone().text()).toBe(200);const created=await first.json(),before=f.counts();
  const again=await save(group);expect(again.status).toBe(200);expect(await again.json()).toEqual(created);
  expect((await save({...group,name:'Group 8'})).status).toBe(409);expect(f.counts()).toEqual(before);
 });
 it('rejects backdated or revoked creation, unauthorized operators and concurrent loss of membership',async()=>{
  const f=await setup(),before=f.counts();
  expect((await f.save({...f.draft,expiresAt:new Date(0).toISOString()})).status).toBe(400);
  expect((await f.save({...f.draft,revoked:true})).status).toBe(400);
  expect((await f.save(f.draft,0,writer,writer==='admin'?f.manager:f.other)).status).toBe(403);
  f.before(async()=>{f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.target.id);});
  expect((await f.save(f.draft)).status).toBe(409);
  expect(f.counts()).toEqual(before);
 });
});
describe('self-scoring visibility, account links and event policy',()=>{
 afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});
 async function adminFixture(){
  const f=await prepared();
  vi.spyOn(console,'info').mockImplementation(()=>{});vi.spyOn(authentication,'currentUser').mockResolvedValue(f.owner);
  const write=(collection:'people'|'events',item:Event|Person,version=0)=>app.request('/api/admin/'+collection,{
    method:'POST',headers:{Origin:'https://app.test','Content-Type':'application/json'},
    body:JSON.stringify({item:{...item,_version:version}})
  },{...f.env,APP_ORIGIN:'https://app.test'});
  return {...f,write};
 }
 it('only shows the linked account to task assigners on accepted entries after the event opts in',async()=>{
  const f=await withPaperKeeper();profile(f);
  const read=()=>readEventPreparation(f.env,f.manager,'north');
  const disabled=await read();expect(disabled.allowSelfScoring).toBe(false);
  expect(disabled.entries.every(entry=>!('selfScorerId' in entry))).toBe(true);
  await enableSelfScoring(f);
  const linked=await read();expect(linked.allowSelfScoring).toBe(true);
  expect(linked.entries.filter(entry=>entry.selfScorerId).map(entry=>[entry.id,entry.selfScorerId])).toEqual([['entry-registration-north',f.target.id]]);
  expect(JSON.stringify(linked)).not.toMatch(/@example|guardianIds|PRIVATE|H3J8MR/);
  const entry=(await get<Entry>(f.db,1,'entries','entry-registration-north'))!;
  await f.seed([{collection:'entries',id:entry.id,before:entry,body:{...entry.body,status:'withdrawn'}}]);
  expect((await read()).entries.every(row=>!('selfScorerId' in row))).toBe(true);
  const withdrawn=await get<Entry>(f.db,1,'entries',entry.id);
  await f.seed([{collection:'entries',id:entry.id,before:withdrawn,body:entry.body}]);
  await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['prepare'],1));
  const prepareOnly=await read();
  expect(prepareOnly.entries).toHaveLength(2);expect(prepareOnly.entries.every(row=>!('selfScorerId' in row))).toBe(true);
 });
 it.each(['wrong-generation','unlinked','inactive','unverified'] as const)('excludes a %s profile from eligibility and issuance',async kind=>{
  const f=await prepared();await enableSelfScoring(f);profile(f,f.target.id,f.person.id,kind==='wrong-generation'?2:1);
  const env={...f.env,APP_ORIGIN:'https://north.example.test',WORKSPACE_SITE_ID:(await site(f.db)).site_id,HOSTED_ISSUER:'https://identity.example.test',HOSTED_CLIENT_ID:'synthetic',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:'north',HOSTED_WORKSPACE_NAME:'North'};
  if(kind==='unlinked')f.sql.exec("UPDATE aggregates SET body=json_set(body,'$.guardianIds',json('[]')) WHERE collection='people'");
  if(kind==='inactive')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.target.id);
  if(kind==='unverified')f.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run(f.target.id);
  expect((await readEventPreparation(env,f.manager,'north')).entries[0]).not.toHaveProperty('selfScorerId');
  await expect(saveEventPreparation(env,f.manager,'north',taskCommand(f.target.id,f.target.id,{selfScoring:true}))).rejects.toMatchObject({status:403});
  if(kind==='unlinked')await expect(saveEventPreparation(env,f.manager,'north',taskCommand(f.target.id))).rejects.toMatchObject({status:400});
  expect(await get(f.db,1,'grants','task-a')).toBeNull();
 });
 it.each(['revocation','expiry'] as const)('keeps the policy and account link until %s without reviving a replayed task',async end=>{
  const f=await adminFixture();await enableSelfScoring(f);profile(f);
  const expiresAt=new Date(Date.now()+60_000).toISOString(),input=taskCommand(f.target.id,f.target.id,{selfScoring:true,expiresAt});
  const receipt=await saveEventPreparation(f.env,f.manager,'north',input);
  expect(receipt.result).toMatchObject({grant:{selfScoring:true,revoked:false,version:1}});
  const event=(await get<Event>(f.db,1,'events','north'))!,off={...event.body,allowSelfScoring:false};
  const config=f.configuration('north',2),disable={...config,definition:{...(config.definition as object),allowSelfScoring:false}};
  const unlink={...f.person,guardianIds:[]};
  const blocked=await f.write('events',off,event.version);expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({error:expect.stringMatching(/Remove active self-scoring assignments/)});
  await expect(saveEventConfiguration(f.env,f.owner,disable)).rejects.toMatchObject({status:409,message:expect.stringMatching(/Remove active self-scoring assignments/)});
  expect((await f.write('people',unlink,1)).status).toBe(409);
  if(end==='revocation'){
   const saved=await saveEventPreparation(f.env,f.manager,'north',{...input,commandId:crypto.randomUUID(),input:{...input.input,revoked:true,expectedVersion:1}});
   expect(saved.result).toMatchObject({grant:{selfScoring:true,revoked:true,version:2}});
  }else{
   vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.parse(expiresAt));
  }
  expect(await saveEventPreparation(f.env,f.manager,'north',input)).toEqual(receipt);
  const denied=await f.write('events',off,event.version);expect(denied.status).toBe(409);
  expect(await denied.json()).toMatchObject({error:expect.stringMatching(/Event details/)});
  expect((await f.write('people',unlink,1)).status).toBe(200);
  await saveEventConfiguration(f.env,f.owner,disable);
  expect((await get<Event>(f.db,1,'events','north'))!.body.allowSelfScoring).toBe(false);
 });
 it('allows standalone events to set the policy while preserving closed and published events',async()=>{
  const f=await adminFixture(),event=(await get<Event>(f.db,1,'events','north'))!;
  expect((await f.write('events',{...event.body,allowSelfScoring:false},event.version)).status).toBe(200);
  const standalone={...event.body,id:'standalone',allowSelfScoring:true};
  expect((await f.write('events',standalone)).status).toBe(200);
  const created=(await get<Event>(f.db,1,'events',standalone.id))!;expect(created.body.allowSelfScoring).toBe(true);
  expect((await f.write('events',{...created.body,allowSelfScoring:false},created.version)).status).toBe(200);
  for(const status of ['closed','published'] as const){
   const before=(await get<Event>(f.db,1,'events',standalone.id))!,locked={...before.body,status};
   await f.seed([{collection:'events',id:before.id,before,body:locked}]);
   expect((await f.write('events',{...locked,allowSelfScoring:true},before.version+1)).status).toBe(409);
   expect((await get<Event>(f.db,1,'events',standalone.id))!.body.allowSelfScoring).toBe(false);
  }
 });
});
describe('scoped event preparation commands',()=>{
 it('reads bounded operational context without private profiles, score marks or permission expansion',async()=>{
  const f=await prepared();await f.seed([{collection:'scores',id:'private-score',before:null,body:{id:'private-score',eventId:'north',entryId:'entry-registration-north',marks:[{symbol:'PRIVATE-SCORE'}],writtenTotal:9876}}]);
  const result=await readEventPreparation(f.env,f.manager,'north');expect(result.entries).toHaveLength(1);expect(result.entries[0]).toMatchObject({canAssign:false});expect(result.accounts).toHaveLength(4);expect(result.keepers.some(row=>row.id===f.person.id)).toBe(true);
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE|medical|guardianIds|coachIds|email|@example|marks|writtenTotal|publicToken|venueToken|policyDeclarations|checkIn/);
  await expect(readEventPreparation(f.env,f.other,'north')).rejects.toMatchObject({status:403});
  await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['rule'],1));const only=await readEventPreparation(f.env,f.manager,'north');expect(only.entries).toEqual([]);expect(only.accounts).toEqual([]);expect(only.grants).toEqual([]);expect(only.rounds).toHaveLength(1);
 });
 it('creates, opens, closes and reasonedly reopens rounds through explicit scoped authority',async()=>{
  const f=await prepared(),input=roundSave();const receipt=await saveEventPreparation(f.env,f.manager,'north',input);expect(receipt.submitted).toEqual(input);expect(receipt.result).toMatchObject({round:{id:'round-two',status:'draft',version:1,ordinal:2}});
  await saveEventPreparation(f.env,f.manager,'north',stateCommand('round-open','round-two'));await saveEventPreparation(f.env,f.manager,'north',stateCommand('round-close','round-two',2));await saveEventPreparation(f.env,f.manager,'north',stateCommand('round-open','round-two',3));
  expect((await get<Round>(f.db,1,'rounds','round-two'))!.body.status).toBe('open');expect(await saveEventPreparation(f.env,f.manager,'north',input)).toEqual(receipt);
  await expect(saveEventPreparation(f.env,f.manager,'north',roundSave('round-two',4))).rejects.toMatchObject({status:409});
 });
 it('requires rule for sealed policy and reopen, while prepare alone can open and close a draft round',async()=>{
  const f=await prepared();await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['prepare'],1));
  const open=stateCommand('round-open');const first=await saveEventPreparation(f.env,f.manager,'north',open);await saveEventPreparation(f.env,f.manager,'north',stateCommand('round-close','north',2));
  await expect(saveEventPreparation(f.env,f.manager,'north',stateCommand('round-open','north',3))).rejects.toMatchObject({status:403});
  await expect(saveEventPreparation(f.env,f.manager,'north',operation('round-policy',{roundId:'north',expectedVersion:3,policy:'single'}))).rejects.toMatchObject({status:403});
  expect(await saveEventPreparation(f.env,f.manager,'north',open)).toEqual(first);
 });
 it('changes an unsealed policy under prepare but preserves every prior declaration after a ruling',async()=>{
  const f=await prepared();await saveEventPreparation(f.env,f.manager,'north',operation('round-policy',{roundId:'north',expectedVersion:1,policy:'single'}));await saveEventPreparation(f.env,f.manager,'north',stateCommand('round-open','north',2));
  const old=(await get<Round>(f.db,1,'rounds','north'))!.body;await saveEventPreparation(f.env,f.manager,'north',operation('round-policy',{roundId:'north',expectedVersion:3,policy:'double'}));const next=(await get<Round>(f.db,1,'rounds','north'))!.body;
  expect(next.policyDeclarations.slice(0,2)).toEqual(old.policyDeclarations);expect(next.policyDeclarations.at(-1)).toMatchObject({kind:'ruling',policy:'double',actorId:f.manager.id});
 });
 it('pins task policy, exact physical context and independent keeper identity without exposing partner scores',async()=>{
  const f=await prepared(),input=taskCommand();const receipt=await saveEventPreparation(f.env,f.manager,'north',input);expect(receipt.result).toMatchObject({grant:{keeperId:f.manager.id,keeperName:f.manager.name,version:1,roundId:'north'}});
  expect((await get<Round>(f.db,1,'rounds','north'))!.body).toMatchObject({status:'open'});const visits=f.sql.prepare("SELECT body FROM aggregates WHERE collection='laneVisits'").all();expect(visits).toHaveLength(1);expect(JSON.parse(String(visits[0].body))).toMatchObject({entryId:'entry-registration-north',firstEnd:1,distance:18,setup:{bow:'Recurve',division:'Open'}});
  await expect(saveEventPreparation(f.env,f.manager,'north',taskCommand(f.manager.id,f.manager.id,{id:'task-b',slot:'B'}))).rejects.toMatchObject({status:400});
  await saveEventPreparation(f.env,f.manager,'north',taskCommand(f.target.id,f.target.id,{id:'task-b',slot:'B'}));expect(await saveEventPreparation(f.env,f.manager,'north',input)).toEqual(receipt);
 });
 it.each(['digital','paper'] as const)('rejects a digital keeper transcribing the other task with %s assigned first',async first=>{
  const f=await withPaperKeeper(),digital=taskCommand(),paper=taskCommand(f.manager.id,f.keeper.id,{id:'paper-b',slot:'B',mode:'paper'});
  const [prior,candidate]=first==='digital'?[digital,paper]:[paper,digital];
  await saveEventPreparation(f.env,f.manager,'north',prior);
  const before=f.counts();
  await expect(saveEventPreparation(f.env,f.manager,'north',candidate)).rejects.toMatchObject({status:400,message:'A keeper cannot enter the other record.'});
  expect(f.counts()).toEqual(before);
  // A former transcription task must not reserve the other slot as its original keeper.
  await saveEventPreparation(f.env,f.manager,'north',{...prior,commandId:crypto.randomUUID(),input:{...prior.input,expectedVersion:1,revoked:true}});
  await expect(saveEventPreparation(f.env,f.manager,'north',candidate)).resolves.toMatchObject({result:{grant:{revoked:false}}});
 });
 it('allows a third-party scribe on both paper originals but not a keeper on the other card',async()=>{
  const f=await withPaperKeeper();
  await saveEventPreparation(f.env,f.manager,'north',taskCommand(f.target.id,f.manager.id,{mode:'paper'}));
  const slotB={id:'paper-b',slot:'B',mode:'paper'};
  await expect(saveEventPreparation(f.env,f.manager,'north',taskCommand(f.manager.id,f.keeper.id,slotB))).rejects.toMatchObject({status:400,message:'A keeper cannot enter the other record.'});
  await expect(saveEventPreparation(f.env,f.manager,'north',taskCommand(f.target.id,f.keeper.id,slotB))).resolves.toMatchObject({result:{grant:{keeperId:f.keeper.id,userId:f.target.id}}});
 });
 it('permits a correction task but prevents later expansion into an overlapping scoring task',async()=>{
  const f=await withPaperKeeper();await saveEventPreparation(f.env,f.manager,'north',taskCommand());
  const correction=taskCommand(f.manager.id,f.keeper.id,{id:'paper-b',slot:'B',mode:'paper',actions:['correct']});
  await saveEventPreparation(f.env,f.manager,'north',correction);
  const before=f.counts();
  await expect(saveEventPreparation(f.env,f.manager,'north',{...correction,commandId:crypto.randomUUID(),
   input:{...correction.input,actions:['score','correct'],expectedVersion:1}})).rejects.toMatchObject({status:400,message:'A keeper cannot enter the other record.'});
  expect(f.counts()).toEqual(before);
 });
 it('retains independent keeper exclusion after revocation and permits revoked inactive identity to remain historical',async()=>{
  const f=await prepared(),first=taskCommand();await saveEventPreparation(f.env,f.manager,'north',first);
  await saveEventPreparation(f.env,f.manager,'north',{...first,commandId:crypto.randomUUID(),input:{...first.input,expectedVersion:1,revoked:true}});
  await expect(saveEventPreparation(f.env,f.manager,'north',taskCommand(f.manager.id,f.manager.id,{id:'other-slot',slot:'B'}))).rejects.toMatchObject({status:400});
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.manager.id);await expect(saveEventPreparation(f.env,f.owner,'north',{...first,commandId:crypto.randomUUID(),input:{...first.input,expectedVersion:2,revoked:true}})).resolves.toMatchObject({result:{grant:{keeperName:f.manager.name,revoked:true}}});
 });
 it('requires correct in addition to assign-tasks for correction delegation and does not rewrite task identity',async()=>{
  const f=await prepared();await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['assign-tasks'],1));
  await expect(saveEventPreparation(f.env,f.manager,'north',taskCommand(f.manager.id,f.manager.id,{actions:['correct']}))).rejects.toMatchObject({status:403});
  const input=taskCommand();await saveEventPreparation(f.env,f.manager,'north',input);await expect(saveEventPreparation(f.env,f.manager,'north',{...input,commandId:crypto.randomUUID(),input:{...input.input,expectedVersion:1,userId:f.target.id}})).rejects.toMatchObject({status:403});
 });
 it('rejects foreign entry, round and guessed foreign profile keeper scope before any mutation',async()=>{
  const f=await prepared();for(const input of [taskCommand(f.manager.id,f.manager.id,{entryIds:['foreign-entry']}),taskCommand(f.manager.id,f.manager.id,{roundId:'south'}),taskCommand(f.manager.id,f.foreign.id,{mode:'paper'})])await expect(saveEventPreparation(f.env,f.manager,'north',input)).rejects.toMatchObject({status:403});
  await expect(saveEventPreparation(f.env,f.manager,'north',stateCommand('round-open','south'))).rejects.toMatchObject({status:403});expect(await get(f.db,1,'grants','task-a')).toBeNull();
 });
 it('allows a local invited account without inventing verified email, but denies it in hosted mode',async()=>{
  const f=await prepared();f.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run(f.target.id);await saveEventPreparation(f.env,f.manager,'north',taskCommand(f.target.id));
  const hosted={...f.env,APP_ORIGIN:'https://north.example.test',WORKSPACE_SITE_ID:(await site(f.db)).site_id,HOSTED_ISSUER:'https://identity.example.test',HOSTED_CLIENT_ID:'synthetic',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:'north',HOSTED_WORKSPACE_NAME:'North'};
  await expect(saveEventPreparation(hosted,f.manager,'north',taskCommand(f.target.id,f.target.id,{id:'hosted-task'}))).rejects.toMatchObject({status:403});
 });
 it('synchronizes group membership and appends starting lane successors while requiring explicit exits',async()=>{
  const f=await prepared(),group=operation('group-save',{id:'group-1',expectedVersion:0,name:'First group',laneId:'lane-1',entryIds:['entry-registration-north']});
  await saveEventPreparation(f.env,f.manager,'north',group);expect((await get<Entry>(f.db,1,'entries','entry-registration-north'))!.body).toMatchObject({groupId:'group-1',laneId:null});
  await expect(saveEventPreparation(f.env,f.manager,'north',operation('group-save',{id:'group-1',expectedVersion:1,name:'First group',laneId:'lane-1',entryIds:[]}))).rejects.toMatchObject({status:409});
  await saveEventPreparation(f.env,f.manager,'north',operation('entry-starting-assignment',{entryId:'entry-registration-north',expectedVersion:2,groupId:null,laneId:'lane-2'}));expect((await get<Group>(f.db,1,'groups','group-1'))!.body.entryIds).toEqual([]);
  const visits=f.sql.prepare("SELECT body FROM aggregates WHERE collection='laneVisits' ORDER BY rowid").all().map(row=>JSON.parse(String(row.body)));expect(visits).toHaveLength(2);expect(visits[1]).toMatchObject({sequence:2,previousVisitId:visits[0].id,laneId:'lane-2'});
 });
 it('asks again before moving an archer who was grouped after they were picked',async()=>{
  const f=await prepared(),entryId='entry-registration-north',save=(id:string,groupId:string|null)=>saveEventPreparation(f.env,f.manager,'north',operation('group-save',{id,expectedVersion:0,name:'Group '+id,laneId:null,entryIds:[entryId],expectedAssignments:[{entryId,groupId,laneId:null}]}));
  await save('1',null);const before=f.counts();await expect(save('2',null)).rejects.toMatchObject({status:409,message:expect.stringContaining('was assigned somewhere else')});expect(f.counts()).toEqual(before);
  await save('2','1');expect((await get<Entry>(f.db,1,'entries',entryId))!.body.groupId).toBe('2');
 });
 it('never rewrites starting setup after revoked capture access, score history, or effective movement',async()=>{
  const f=await prepared(),first=taskCommand();await saveEventPreparation(f.env,f.manager,'north',first);await saveEventPreparation(f.env,f.manager,'north',{...first,commandId:crypto.randomUUID(),input:{...first.input,expectedVersion:1,revoked:true}});
  await expect(saveEventPreparation(f.env,f.manager,'north',operation('entry-starting-assignment',{entryId:'entry-registration-north',expectedVersion:1,groupId:null,laneId:'lane-1'}))).rejects.toMatchObject({status:409});
  await expect(saveEventPreparation(f.env,f.manager,'north',operation('group-save',{id:'group-1',expectedVersion:0,name:'Group',laneId:'lane-1',entryIds:['entry-registration-north']}))).rejects.toMatchObject({status:409});
 });
 it('rechecks target membership and caller session inside the command transaction',async()=>{
  const f=await prepared();f.before(async()=>{f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.target.id);});await expect(saveEventPreparation(f.env,f.manager,'north',taskCommand(f.target.id))).rejects.toMatchObject({status:409});expect(await get(f.db,1,'grants','task-a')).toBeNull();
  f.before(async()=>{f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').run('2000-01-01T00:00:00.000Z','session-'+f.manager.id);});await expect(saveEventPreparation(f.env,f.manager,'north',roundSave())).rejects.toMatchObject({status:403});expect(await get(f.db,1,'rounds','round-two')).toBeNull();
 });
 it.each(['activation','generation','authority'] as const)('rolls back a concurrent %s change and does not falsely acknowledge',async kind=>{
  const f=await prepared();f.before(async()=>{if(kind==='activation')f.sql.exec('DELETE FROM event_authority_activations');if(kind==='generation')f.sql.exec('UPDATE site SET generation=2');if(kind==='authority')await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['register'],1));});
  await expect(saveEventPreparation(f.env,f.manager,'north',roundSave())).rejects.toMatchObject({status:403});expect(await get(f.db,1,'rounds','round-two')).toBeNull();
 });
 it('recovers lost and concurrent responses with exact original outcomes, then requires current authority on retry',async()=>{
  const f=await prepared(),input=roundSave();f.lose();const receipt=await saveEventPreparation(f.env,f.manager,'north',input),before=f.counts();expect(await saveEventPreparation(f.env,f.manager,'north',input)).toEqual(receipt);expect(f.counts()).toEqual(before);
  const next=roundSave('round-three');f.before(async()=>{await saveEventPreparation(f.env,f.manager,'north',next);});await expect(saveEventPreparation(f.env,f.manager,'north',next)).resolves.toMatchObject({result:{round:{version:1}}});
  await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['register'],1));await expect(saveEventPreparation(f.env,f.manager,'north',input)).rejects.toMatchObject({status:403});
 });
 it.each(Array.from({length:7},(_,index)=>index))('rolls back every round command statement fault at %i',async index=>{
  const f=await prepared(),before=f.counts();f.failAt(index);await expect(saveEventPreparation(f.env,f.manager,'north',roundSave())).rejects.toMatchObject({status:503});expect(f.counts()).toEqual(before);
 });
 it('keeps legacy admin round APIs compatible without granting scoped users broad admin authority',async()=>{
  const f=await prepared();await expect(saveRound(f.env,f.manager,{id:'legacy',eventId:'north',name:'Legacy',presetId:'rules',presetVersion:1,recordPolicy:'double'})).rejects.toMatchObject({status:403});
  await saveRound(f.env,f.owner,{id:'legacy',eventId:'north',name:'Legacy',presetId:'rules',presetVersion:1,recordPolicy:'double'});await changeRound(f.env,f.owner,'legacy','open',{expectedVersion:1});expect((await get<Round>(f.db,1,'rounds','legacy'))!.body.status).toBe('open');
 });
 it('registers strict scoped routes and rejects forged command fields or generations',async()=>{
  const f=await prepared(),app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',f.manager);await next();});eventPreparationRoutes(app);
  expect((await app.request('http://localhost/api/event-management/north/operations/preparation',{},f.env)).status).toBe(200);
  expect((await app.request('http://localhost/api/event-management/north/operations/preparation?unknown=1',{},f.env)).status).toBe(400);
  for(const value of [{...roundSave(),expectedGeneration:2},{...roundSave(),input:{...roundSave().input,admin:true}}])await expect(saveEventPreparation(f.env,f.manager,'north',value)).rejects.toBeInstanceOf(Error);
 });
 it('does not use an individual starting command to change a group with another prepared member',async()=>{
  const f=await prepared();await f.seed([{collection:'entries',id:'second-entry',before:null,body:{...(await get<Entry>(f.db,1,'entries','entry-registration-north'))!.body,id:'second-entry',archerNumber:'2'}},{collection:'groups',id:'prepared-group',before:null,body:{id:'prepared-group',eventId:'north',name:'Prepared',laneId:'lane-1',entryIds:['entry-registration-north']}}]);
  const entry=await get<Entry>(f.db,1,'entries','entry-registration-north');await f.seed([{collection:'entries',id:entry!.id,before:entry,body:{...entry!.body,groupId:'prepared-group'}}]);await saveEventPreparation(f.env,f.manager,'north',taskCommand());
  await expect(saveEventPreparation(f.env,f.manager,'north',operation('entry-starting-assignment',{entryId:'second-entry',expectedVersion:1,groupId:'prepared-group',laneId:null}))).rejects.toMatchObject({status:409});expect((await get<Group>(f.db,1,'groups','prepared-group'))!.body.entryIds).toEqual(['entry-registration-north']);
 });
 it('rechecks a separate paper keeper account at commit and retains no partially pinned task',async()=>{
  const f=await prepared();f.before(async()=>{f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.target.id);});await expect(saveEventPreparation(f.env,f.manager,'north',taskCommand(f.manager.id,f.target.id,{mode:'paper'}))).rejects.toMatchObject({status:409});expect(await get(f.db,1,'grants','task-a')).toBeNull();expect((await get<Round>(f.db,1,'rounds','north'))!.body.status).toBe('draft');
 });
 it('keeps original non-correction receipt retryable after a later grant adds correction capability',async()=>{
  const f=await prepared(),input=taskCommand(),first=await saveEventPreparation(f.env,f.manager,'north',input);await saveEventPreparation(f.env,f.manager,'north',{...input,commandId:crypto.randomUUID(),input:{...input.input,expectedVersion:1,actions:['score','correct']}});
  await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['assign-tasks'],1));expect(await saveEventPreparation(f.env,f.manager,'north',input)).toEqual(first);
 });
 it('rejects stale or changed command reuse and an original scoped command after another actor claims its ID',async()=>{
  const f=await prepared(),input=roundSave();await saveEventPreparation(f.env,f.manager,'north',input);
  await expect(saveEventPreparation(f.env,f.manager,'north',{...input,input:{...input.input,name:'Changed'}})).rejects.toMatchObject({status:409});await expect(saveEventPreparation(f.env,f.owner,'north',input)).rejects.toMatchObject({status:403});
  await expect(saveEventPreparation(f.env,f.manager,'north',{...input,commandId:crypto.randomUUID()})).rejects.toMatchObject({status:409});
 });
 it('denies a stale operational read when authority narrows while its bounded rows are loading',async()=>{
  const f=await prepared();f.afterRead(query=>query==='SELECT * FROM site WHERE id=1',async()=>{await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['rule'],1));});
  await expect(readEventPreparation(f.env,f.manager,'north')).rejects.toMatchObject({status:409});
 });
 it('can reopen a closed event through rule while retaining original round receipts after later rulings',async()=>{
  const f=await prepared();await saveEventPreparation(f.env,f.manager,'north',stateCommand('round-open'));await saveEventPreparation(f.env,f.manager,'north',stateCommand('round-close','north',2));
  const event=await get<Event>(f.db,1,'events','north');await f.seed([{collection:'events',id:event!.id,before:event,body:{...event!.body,status:'closed'}}]);await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['rule'],1));
  const command=stateCommand('round-open','north',3),first=await saveEventPreparation(f.env,f.manager,'north',command);expect((await get<Event>(f.db,1,'events','north'))!.body.status).toBe('review');
  await saveEventPreparation(f.env,f.manager,'north',operation('round-policy',{roundId:'north',expectedVersion:4,policy:'single'}));expect(await saveEventPreparation(f.env,f.manager,'north',command)).toEqual(first);
 });
 it('pages more than 200 accounts without unrelated clubs disabling preparation or granting their event access',async()=>{
  const f=await prepared();addAccounts(f,237);const first=await readEventPreparation(f.env,f.manager,'north');expect(first.accounts).toHaveLength(50);expect(first.accountsNext).toBe(first.accounts.at(-1)!.id);const all=[...first.accounts];let cursor=first.accountsNext;
  while(cursor){const page=await readEventPreparationAccounts(f.env,f.manager,'north',{after:cursor});expect(page.after).toBe(cursor);expect(page.accounts.length).toBeLessThanOrEqual(50);expect(page.accounts.every(row=>Object.keys(row).sort().join(',')==='id,name')).toBe(true);all.push(...page.accounts);cursor=page.accountsNext;}
  expect(all).toHaveLength(241);expect(new Set(all.map(row=>row.id)).size).toBe(241);expect(all.map(row=>row.id)).toEqual([...all.map(row=>row.id)].sort());expect(JSON.stringify(all)).not.toMatch(/@example|email|roles|PRIVATE/);
  await expect(readEventPreparationAccounts(f.env,f.manager,'south')).rejects.toMatchObject({status:403});expect(f.manager.roles).toEqual(['coach','scorer']);
 });
 it('keeps keyset pages usable when another event changes between requests',async()=>{
  const f=await prepared();addAccounts(f,120);const first=await readEventPreparation(f.env,f.manager,'north');const event=await get<Event>(f.db,1,'events','south');await f.seed([{collection:'events',id:event!.id,before:event,body:{...event!.body,name:'Other club changed'}}]);
  const next=await readEventPreparationAccounts(f.env,f.manager,'north',{after:first.accountsNext!});expect(next.revision).toBeGreaterThan(first.revision);expect(next.accounts[0].id>first.accountsNext!).toBe(true);expect(next.accounts).toHaveLength(50);
 });
 it('lets an organizer choose and assign an active account that has no prior event task or organizer role',async()=>{
  const f=await prepared();addAccounts(f,210);const first=await readEventPreparation(f.env,f.manager,'north');let cursor=first.accountsNext;const all=[...first.accounts];while(cursor){const page=await readEventPreparationAccounts(f.env,f.manager,'north',{after:cursor});all.push(...page.accounts);cursor=page.accountsNext;}
  expect(all).toContainEqual({id:'extra-0209',name:'Other club helper 209'});expect((await get(f.db,1,'grants','task-a'))).toBeNull();
  const saved=await saveEventPreparation(f.env,f.manager,'north',taskCommand('extra-0209'));expect(saved.result).toMatchObject({grant:{userId:'extra-0209',keeperId:'extra-0209',keeperName:'Other club helper 209'}});expect(f.manager.roles).toEqual(['coach','scorer']);
 });
 it('keeps account pages separate from prepare-only and ruling authority before reading account names',async()=>{
  const f=await prepared();await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['prepare'],1));f.queries.length=0;
  await expect(readEventPreparationAccounts(f.env,f.manager,'north')).rejects.toMatchObject({status:403});expect(f.queries.some(query=>query.includes('SELECT u.id,u.name'))).toBe(false);const view=await readEventPreparation(f.env,f.manager,'north');expect(view.accounts).toEqual([]);expect(view.accountsNext).toBeNull();
 });
 it.each(['session','authority','watermark'] as const)('rejects a stale account page after a concurrent %s change during its query',async change=>{
  const f=await prepared();addAccounts(f,60);f.afterRead(query=>query.includes('SELECT u.id,u.name'),async()=>{if(change==='session')f.sql.prepare('DELETE FROM "session" WHERE id=?').run('session-'+f.manager.id);else if(change==='authority')await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['prepare'],1));else{const event=await get<Event>(f.db,1,'events','south');await f.seed([{collection:'events',id:event!.id,before:event,body:{...event!.body,name:'Changed during read'}}]);}});
  await expect(readEventPreparationAccounts(f.env,f.manager,'north',{after:'extra-0001'})).rejects.toMatchObject({status:change==='session'?403:409});
 });
 it('checks hosted verification and active membership on every account page',async()=>{
  const f=await prepared();addAccounts(f,60);f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run('extra-0002');f.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run('extra-0003');const local=await readEventPreparationAccounts(f.env,f.manager,'north',{after:'extra-0001'});expect(local.accounts.some(row=>row.id==='extra-0002')).toBe(false);expect(local.accounts.some(row=>row.id==='extra-0003')).toBe(true);
  const env={...f.env,APP_ORIGIN:'https://north.example.test',WORKSPACE_SITE_ID:(await site(f.db)).site_id,HOSTED_ISSUER:'https://identity.example.test',HOSTED_CLIENT_ID:'synthetic',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:'north',HOSTED_WORKSPACE_NAME:'North'};const hosted=await readEventPreparationAccounts(env,f.manager,'north',{after:'extra-0001'});expect(hosted.accounts.some(row=>row.id==='extra-0003')).toBe(false);
 });
 it('retains inactive task and missing keeper identities without listing them as active account choices',async()=>{
  const f=await withPaperKeeper();await saveEventPreparation(f.env,f.manager,'north',taskCommand(f.target.id,f.keeper.id,{mode:'paper'}));f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.target.id);f.sql.prepare("UPDATE aggregates SET deleted=1 WHERE generation=1 AND collection='people' AND id=?").run(f.keeper.id);
  const view=await readEventPreparation(f.env,f.manager,'north');expect(view.accounts.some(row=>row.id===f.target.id)).toBe(false);expect(view.keepers.some(row=>row.id===f.keeper.id)).toBe(false);expect(view.grants[0]).toMatchObject({userId:f.target.id,keeperId:f.keeper.id,keeperName:f.keeper.name});
  const before=taskCommand(f.target.id,f.keeper.id,{mode:'paper',expectedVersion:1,revoked:true});await expect(saveEventPreparation(f.env,f.manager,'north',before)).resolves.toMatchObject({result:{grant:{revoked:true,keeperId:f.keeper.id,keeperName:f.keeper.name}}});
 });
 it('strictly validates account cursors and exposes only the bounded account route',async()=>{
  const f=await prepared(),app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',f.manager);await next();});eventPreparationRoutes(app);
  const route='http://localhost/api/event-management/north/operations/preparation/accounts';expect((await app.request(route+'?after=north-manager',{},f.env)).status).toBe(200);for(const query of ['?after=','?after=%00','?after='+('a'.repeat(201)),'?unknown=1'])expect((await app.request(route+query,{},f.env)).status).toBe(400);
 });

 it('retains an omitted legacy grant policy through a later single-record ruling',async()=>{
  const f=await prepared(),event={...(await get<Event>(f.db,1,'events','north'))!.body,id:'legacy-event',status:'active' as const},entry={...(await get<Entry>(f.db,1,'entries','entry-registration-north'))!.body,id:'legacy-entry',eventId:'legacy-event'};
  const grant:Grant={id:'legacy-grant',eventId:'legacy-event',userId:f.target.id,keeperId:f.target.id,keeperName:f.target.name,entryIds:[entry.id],slot:'B',expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false,mode:'digital',actions:['score']};
  await f.seed([{collection:'events',id:event.id,before:null,body:event},{collection:'entries',id:entry.id,before:null,body:entry},{collection:'grants',id:grant.id,before:null,body:grant}]);
  await saveEventPreparation(f.env,f.owner,event.id,operation('round-policy',{roundId:event.id,expectedVersion:0,policy:'single'},event.id));
  await saveEventPreparation(f.env,f.owner,event.id,operation('task-save',{id:grant.id,roundId:event.id,expectedVersion:1,userId:grant.userId,keeperId:grant.keeperId,entryIds:grant.entryIds,slot:grant.slot,mode:'digital',actions:['score'],expiresAt:grant.expiresAt,revoked:false},event.id));
  const retained=(await get<Grant>(f.db,1,'grants',grant.id))!.body;expect(retained).not.toHaveProperty('policyDeclarationId');expect((await get<Round>(f.db,1,'rounds',event.id))!.body.policyDeclarations[0]).toMatchObject({id:event.id+':initial',policy:'double'});
 });

 it('rejects unrelated accounts before reconstructing private legacy round or command history',async()=>{
  const f=await prepared();f.queries.length=0;await expect(saveEventPreparation(f.env,f.other,'north',operation('round-policy',{roundId:'north',expectedVersion:1,policy:'single'}))).rejects.toMatchObject({status:403});expect(f.queries.some(query=>query.includes("FROM journal"))).toBe(false);
 });

 it('verifies removal of a scoring assignment with implicit defaults without rewriting its history',async()=>{
  const f=await prepared(),state=await site(f.db),scope={siteId:state.site_id,generation:state.generation};
  const grant:Grant={id:'implicit',eventId:'north',userId:f.target.id,keeperId:f.target.id,keeperName:f.target.name,
   entryIds:['entry-registration-north'],slot:'A',expiresAt:new Date(Date.now()+3600_000).toISOString(),revoked:false};
  await f.seed([{collection:'grants',id:grant.id,before:null,body:grant}]);
  const current=checkedPreparation(await readEventPreparation(f.env,f.manager,'north'),scope,'north');
  const original=current.grants.find(row=>row.id===grant.id)!;
  const command=buildPreparationCommand({commandId:crypto.randomUUID(),id:grant.id,expectedVersion:original.version,
   kind:'task-save',reason:'Remove assignment.',input:{...assignmentInput(original,grant.id,current),revoked:true}},scope,'north');
  const receipt=await saveEventPreparation(f.env,f.manager,'north',command);
  const verified=checkedPreparationReceipt(receipt,scope,command);
  expect(verified.result).toEqual({grant:{...grant,roundId:'north',mode:'digital',actions:['score'],revoked:true,version:2}});
  expect((await get<Grant>(f.db,1,'grants',grant.id))?.body).toEqual({...grant,revoked:true});
  const row=f.sql.prepare("SELECT before_json,after_json FROM audit WHERE kind='event-task-saved'").get()!;
  expect(JSON.parse(String(row.before_json))).toEqual(grant);expect(JSON.parse(String(row.after_json))).toEqual({...grant,revoked:true});
  const retry=await saveEventPreparation(f.env,f.manager,'north',command);
  expect(checkedPreparationReceipt(retry,scope,command)).toEqual(verified);
 });
 it('treats an omitted legacy task mode as immutable digital identity',async()=>{
  const f=await prepared(),input=taskCommand();await saveEventPreparation(f.env,f.manager,'north',input);const before=await get<Grant>(f.db,1,'grants','task-a'),{mode,...legacy}=before!.body;await f.seed([{collection:'grants',id:before!.id,before,body:legacy}]);
  await expect(saveEventPreparation(f.env,f.manager,'north',{...input,commandId:crypto.randomUUID(),input:{...input.input,expectedVersion:2,mode:'paper'}})).rejects.toMatchObject({status:400});expect((await get<Grant>(f.db,1,'grants','task-a'))!.body).not.toHaveProperty('mode');
 });

});
