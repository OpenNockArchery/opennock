import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {Hono} from 'hono';
import type {User,Person,Event,Entry} from '../src/domain/types';
import type {EventHost,EventAuthority,EventRegistration} from '../src/domain/event-management';
import {eventManagementRoutes,hasEventAccess,listManagedEvents,readManagedEvent,readEventManagementHistory,readEventRelationship,saveEventConfiguration,saveEventRegistration,saveEventAuthority} from '../src/server/event-management';
import {commit,get,hash,site,type Env,type Change} from '../src/server/db';
import type {AppEnv} from '../src/server/index';
import {saveClub} from '../src/server/clubs';
const databases:DatabaseSync[]=[];
afterEach(()=>databases.splice(0).forEach(db=>db.close()));
const command=(id:string,definition:unknown,expectedVersion=0)=>({id,definition,expectedVersion,expectedGeneration:1,commandId:crypto.randomUUID(),reason:'Explicitly reviewed event change.'});
function addAccount(sql:DatabaseSync,user:User){
 sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(user.id,user.name,user.email,1,0,0);
 sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));
 const sid='session-'+user.id;
 sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)')
  .run(sid,new Date(Date.now()+3600_000).toISOString(),'token-'+user.id,0,0,user.id);
 Object.defineProperty(user,'sessionId',{value:sid});
}
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>)|undefined,afterRead:{match:(query:string)=>boolean;run:()=>Promise<void>}|undefined,failAt=-1,lose=false,truncated=false,unsuccessful=false;
 const queries:string[]=[];
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}async first(){queries.push(this.query);const value=sql.prepare(this.query).get(...this.values)??null;if(afterRead?.match(this.query)){const hook=afterRead;afterRead=undefined;await hook.run();}return value;}async all(){queries.push(this.query);return {success:true,results:sql.prepare(this.query).all(...this.values)};}
  async run(){queries.push(this.query);return {success:true,meta:{changes:Number(sql.prepare(this.query).run(...this.values).changes)}};}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const hook=beforeBatch;beforeBatch=undefined;if(hook)await hook();sql.exec('BEGIN');let result;try{result=statements.map((s,index)=>{if(index===failAt){failAt=-1;throw Error('synthetic SQL failure with secret');}queries.push(s.query);return {success:true,meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}};});sql.exec('COMMIT');}catch(error){sql.exec('ROLLBACK');throw error;}if(lose){lose=false;throw Error('synthetic lost committed response');}if(truncated){truncated=false;return result.slice(0,-1);}if(unsuccessful){unsuccessful=false;return result.map((item,index)=>({...item,success:index!==1}));}return result;}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},manager:User={id:'north-manager',name:'North manager',email:'north@example.test',roles:['coach','scorer']},other:User={id:'south-manager',name:'South manager',email:'south@example.test',roles:['coach']},target:User={id:'target',name:'Club helper',email:'helper@example.test',roles:['participant']};
 for(const user of [owner,manager,other,target])addAccount(sql,user);
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-secret'.repeat(4)};
 const person:Person={id:'person-north',name:'Same Name',bowTypes:['Recurve'],fields:{medical:'PRIVATE-MEDICAL'},coachIds:[manager.id],guardianIds:[target.id]},foreign:Person={id:'person-south',name:'Same Name',bowTypes:['Compound'],fields:{address:'PRIVATE-ADDRESS'},coachIds:[other.id],guardianIds:[other.id]};
 const seed=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await seed([...([owner,manager,other,target].map(user=>({collection:'identities',id:user.id,before:null,body:user}))),...([person,foreign].map(body=>({collection:'people',id:body.id,before:null,body})))]);
 const preset={id:'rules',name:'Test round',version:1,ends:2,arrowsPerEnd:3,marks:[{symbol:'10',points:10,tieOrder:1},{symbol:'M',points:0,tieOrder:0}],distance:18,unit:'m',face:'40cm',recordPolicy:'double',openingEnds:1,closingEnds:1,lowShotThreshold:6,recoveryTrigger:6,recoveryTarget:8,recoveryAcrossEnds:true};
 await seed([{collection:'presets',id:'rules@1',before:null,body:preset}]);
 const configuration=(eventId='north',version=0,overrides:Record<string,unknown>={})=>({...command(eventId,{name:'Open Event',date:'2026-11-22',timezone:'America/Los_Angeles',presetId:'rules',presetVersion:1,recordPolicy:'double'},version),host:{kind:'independent',name:'Local Open Host'},registrationOpen:true,...overrides});
 const north=configuration(),south=configuration('south');await saveEventConfiguration(env,owner,north);await saveEventConfiguration(env,owner,south);
 const grant=(id:string,eventId:string,userId:string,actions:('configure'|'register'|'manage-access')[]=['configure','register','manage-access'],version=0,extra:Record<string,unknown>={})=>command(id,{eventId,userId,actions,revoked:false,expiresAt:null,...extra},version);
 const managerGrant=grant('north-access','north',manager.id);await saveEventAuthority(env,owner,managerGrant);await saveEventAuthority(env,owner,grant('south-access','south',other.id));
 // Only an organizer's acceptance records a division. Later versions retain it.
 const accepted=new Set<string>(),ranked=(id:string,state:string)=>{if(state==='accepted')accepted.add(id);return accepted.has(id)?'Open':'';};
 const registration=(id='registration-north',personId=person.id,version=0,state='requested',overrides:Record<string,unknown>={})=>command(id,{eventId:'north',entryId:'entry-'+id,personId,bow:personId===foreign.id?'Compound':'Recurve',state,hostRef:{id:'north',version:1},representation:{kind:'external-club',declaredName:'Visiting Club'},representationSource:{kind:'declared'},setup:{name:personId===foreign.id?foreign.name:person.name,archerNumber:personId===foreign.id?'2':'1',division:ranked(id,state),distance:18,unit:'m',face:'40cm',shootingOrder:false},decisionReason:null,...overrides},version);
 return {sql,db,env,owner,manager,other,target,person,foreign,seed,north,south,managerGrant,configuration,grant,registration,queries,before:(hook:()=>Promise<void>)=>{beforeBatch=hook;},afterRead:(match:(query:string)=>boolean,run:()=>Promise<void>)=>{afterRead={match,run};},failAt:(index:number)=>{failAt=index;},lose:()=>{lose=true;},truncate:()=>{truncated=true;},unsuccessful:()=>{unsuccessful=true;},counts:()=>Object.fromEntries(['aggregates','journal','audit','mutations','event_authority_activations'].map(table=>[table,Number((sql.prepare('SELECT COUNT(*) AS n FROM '+table).get() as {n:number}).n)]))};
}
describe('scoped event management and registration commands',()=>{
 it('requires an explicit event decision, protects active assignments and replays the policy the manager saved',async()=>{
  const f=await fixture(),load=async()=> (await readManagedEvent(f.env,f.manager,'north')).event;
  expect((await load()).allowSelfScoring).toBeUndefined();
  const change=async(enabled:boolean)=>{
   const current=await load();
   return f.configuration('north',current.version,{definition:{...f.north.definition as object,allowSelfScoring:enabled}});
  };
  const enable=await change(true);
  await expect(saveEventConfiguration(f.env,f.other,enable)).rejects.toMatchObject({status:403});
  const receipt=await saveEventConfiguration(f.env,f.manager,enable);
  expect((await load()).allowSelfScoring).toBe(true);
  expect((await readManagedEvent(f.env,f.owner,'south')).event.allowSelfScoring).toBeUndefined();
  await expect(saveEventConfiguration(f.env,f.manager,f.configuration('north',2))).rejects.toMatchObject({status:409});
  const active={id:'self',eventId:'north',roundId:'north',entryIds:['entry'],keeperName:f.target.name,
    userId:f.target.id,keeperId:f.target.id,actions:['score'],mode:'digital',slot:'A',selfScoring:true,
    expiresAt:'2099-01-01T00:00:00.000Z',revoked:false};
  const disable=await change(false);
  // Simulate a concurrent assignment made after the organizer reviewed the policy.
  f.before(async()=>{await f.seed([{collection:'grants',id:active.id,before:null,body:active}]);});
  await expect(saveEventConfiguration(f.env,f.manager,disable)).rejects.toMatchObject({status:409});
  await expect(saveEventConfiguration(f.env,f.manager,disable)).rejects.toMatchObject({status:409,message:expect.stringContaining('Remove active')});
  expect((await load()).allowSelfScoring).toBe(true);
  const before=await get(f.db,1,'grants',active.id);
  await f.seed([{collection:'grants',id:active.id,before,body:{...active,revoked:true}}]);
  await saveEventConfiguration(f.env,f.manager,disable);
  expect((await load()).allowSelfScoring).toBe(false);
  expect(await saveEventConfiguration(f.env,f.manager,enable)).toEqual(receipt);
  expect((await load()).allowSelfScoring).toBe(false);
 });
 it('creates private audience defaults with explicit host and a pinned draft, without expanding account roles',async()=>{
  const f=await fixture(),event=(await get<Event>(f.db,1,'events','north'))!.body;
  expect(event.audience).toMatchObject({spectatorSharing:false,venueSharing:false,participantPublished:false});expect(event.participantLive).toBe(false);
  expect((await get(f.db,1,'rounds','north'))!.body).toMatchObject({status:'draft',presetId:'rules',presetVersion:1});
  expect((await readManagedEvent(f.env,f.manager,'north')).actions).toEqual(['configure','register','manage-access']);
  await expect(saveEventConfiguration(f.env,f.manager,f.configuration('unauthorized'))).rejects.toMatchObject({status:403});
  await expect(saveEventConfiguration(f.env,f.owner,f.configuration('unknown',0,{host:{kind:'unknown'}}))).rejects.toMatchObject({status:400});
  expect(f.sql.prepare('SELECT roles FROM members WHERE user_id=?').get(f.manager.id)).toEqual({roles:JSON.stringify(f.manager.roles)});
 });
 it('shows only explicit open discovery and exact guardian people, with no organizer roster or private foreign fields',async()=>{
  const f=await fixture();await saveEventConfiguration(f.env,f.owner,f.configuration('south',1,{registrationOpen:false}));
  const visible=await listManagedEvents(f.env,f.target);expect(visible.events.map(item=>item.event.id)).toEqual(['north']);expect(visible.events[0]).toMatchObject({actions:[],canRequest:true});
  const detail=await readManagedEvent(f.env,f.target,'north');expect(detail.people).toEqual([{id:f.person.id,name:f.person.name,bowTypes:['Recurve']}]);expect(detail.accounts).toEqual([]);expect(detail.authorities).toEqual([]);
  expect(JSON.stringify(detail)).not.toMatch(/PRIVATE|guardianIds|coachIds|@example|publicToken|venueToken|medical|address|"scores"|"notes"/);
  await expect(readManagedEvent(f.env,f.target,'south')).rejects.toMatchObject({status:403});
  await expect(readEventRelationship(f.env,f.target,'north',{kind:'registration',targetId:f.foreign.id,bow:'Compound'})).rejects.toMatchObject({status:403});
  expect(await hasEventAccess(f.db,await site(f.db),f.target)).toBe(true);
 });
 it('keeps requests, waiting and private decisions separate from shooting entries until explicit acceptance',async()=>{
  const f=await fixture(),request=f.registration();const first=await saveEventRegistration(f.env,f.target,request);
  expect(first.submitted).toEqual(request);expect(await get(f.db,1,'entries','entry-registration-north')).toBeNull();
  const wait=f.registration(undefined,undefined,1,'waitlisted',{decisionReason:'Private capacity review'});await saveEventRegistration(f.env,f.manager,wait);
  expect(await get(f.db,1,'entries','entry-registration-north')).toBeNull();
  const accepted=f.registration(undefined,undefined,2,'accepted');const receipt=await saveEventRegistration(f.env,f.manager,accepted);
  expect((receipt.record as EventRegistration).history.map(item=>item.definition.state)).toEqual(['requested','waitlisted','accepted']);
  expect((await get<Entry>(f.db,1,'entries','entry-registration-north'))!.body).toMatchObject({archerId:f.person.id,status:'accepted',archerNumber:'1',groupId:null,laneId:null});
  expect(await get(f.db,1,'clubMemberships','registration-north')).toBeNull();expect((await get<Person>(f.db,1,'people',f.person.id))!.body).toEqual(f.person);
  await expect(saveEventRegistration(f.env,f.target,f.registration('forged',f.foreign.id,0,'accepted'))).rejects.toMatchObject({status:403});
  const history=await readEventManagementHistory(f.env,f.target,'north',{kind:'registration',id:'registration-north'});expect(history.history).toHaveLength(3);
 });
 it('denies guessed workspace profiles to organizers and atomically creates an explicit minimal accepted walk-in',async()=>{
  const f=await fixture();await expect(saveEventRegistration(f.env,f.manager,f.registration())).rejects.toMatchObject({status:403});
  const input=f.registration('guest','guest',0,'accepted',{setup:{name:'Unclaimed Visitor',archerNumber:'3',division:'Open',distance:18,unit:'m',face:'40cm',shootingOrder:false}}),newPerson={id:'guest',name:'Unclaimed Visitor',bowTypes:['Recurve']};
  const result=await saveEventRegistration(f.env,f.manager,{...input,newPerson});expect(result.person).toEqual(newPerson);
  expect((await get<Person>(f.db,1,'people','guest'))!.body).toEqual({...newPerson,fields:{},coachIds:[],guardianIds:[]});
  expect(f.sql.prepare('SELECT COUNT(*) AS n FROM "user"').get()).toEqual({n:4});
  await expect(saveEventRegistration(f.env,f.manager,{...f.registration('collision',f.foreign.id,0,'accepted'),newPerson:{...newPerson,id:f.foreign.id}})).rejects.toMatchObject({status:403});
 });
 it('freezes accepted host, date, setup and representation, while closing requests and withdrawing remain possible',async()=>{
  const f=await fixture();await saveEventRegistration(f.env,f.owner,f.registration(undefined,undefined,0,'accepted'));
  const head=(await get<EventRegistration>(f.db,1,'eventRegistrations','registration-north'))!.body;
  expect((await readManagedEvent(f.env,f.manager,'north')).hostLocked).toBe(true);
  const config=f.configuration('north',1,{host:{kind:'independent',name:'Another Host'}});await expect(saveEventConfiguration(f.env,f.owner,config)).rejects.toMatchObject({status:409});
  const date=f.configuration('north',1);await expect(saveEventConfiguration(f.env,f.owner,{...date,definition:{...date.definition as object,date:'2026-11-23'}})).rejects.toMatchObject({status:409});
  await saveEventConfiguration(f.env,f.manager,f.configuration('north',1,{registrationOpen:false}));
  await expect(saveEventRegistration(f.env,f.manager,f.registration(undefined,undefined,1,'accepted',{representation:{kind:'independent'}}))).rejects.toMatchObject({status:409});
  await expect(saveEventRegistration(f.env,f.manager,f.registration(undefined,undefined,1,'waitlisted'))).rejects.toMatchObject({status:400});
  await saveEventRegistration(f.env,f.target,f.registration(undefined,undefined,1,'withdrawn'));
  expect((await get<Entry>(f.db,1,'entries',head.entryId))!.body.status).toBe('withdrawn');
  const current=await readManagedEvent(f.env,f.target,'north');expect(current.canRequest).toBe(false);expect(current.registrations[0]).toMatchObject({captureLocked:true,state:'withdrawn',hostRef:{id:'north',version:1}});
 });
 it('retains exact historical receipts after later amendments and recovers lost/concurrent command responses once',async()=>{
  const f=await fixture(),input=f.configuration('third');f.lose();const receipt=await saveEventConfiguration(f.env,f.owner,input);const before=f.counts();
  expect(await saveEventConfiguration(f.env,f.owner,input)).toEqual(receipt);expect(f.counts()).toEqual(before);
  await saveEventConfiguration(f.env,f.owner,{...f.configuration('third',1),definition:{...input.definition as object,name:'Later Name'}});
  expect(await saveEventConfiguration(f.env,f.owner,input)).toEqual(receipt);
  await expect(saveEventConfiguration(f.env,f.owner,{...input,registrationOpen:false})).rejects.toMatchObject({status:409});
  const request=f.registration();f.before(async()=>{await saveEventRegistration(f.env,f.target,request);});const accepted=await saveEventRegistration(f.env,f.target,request);expect((accepted.record as EventRegistration).revision).toBe(1);expect((await readManagedEvent(f.env,f.target,'north')).registrations).toHaveLength(1);
 });
 it('requires current action even on exact retry and does not leak old registrations after narrowing',async()=>{
  const f=await fixture(),request=f.registration();await saveEventRegistration(f.env,f.target,request);const action=f.registration(undefined,undefined,1,'waitlisted');await saveEventRegistration(f.env,f.manager,action);
  await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['configure'],1));
  await expect(saveEventRegistration(f.env,f.manager,action)).rejects.toMatchObject({status:403});expect((await readManagedEvent(f.env,f.manager,'north')).registrations).toEqual([]);
  await expect(readEventManagementHistory(f.env,f.manager,'north',{kind:'registration',id:'registration-north'})).rejects.toMatchObject({status:403});
 });
 it('guards current guardian relationships at transaction and at replay',async()=>{
  const f=await fixture(),input=f.registration();f.before(async()=>{const row=await get<Person>(f.db,1,'people',f.person.id);await f.seed([{collection:'people',id:f.person.id,before:row,body:{...row!.body,guardianIds:[]}}]);});
  await expect(saveEventRegistration(f.env,f.target,input)).rejects.toMatchObject({status:403});expect(await get(f.db,1,'eventRegistrations','registration-north')).toBeNull();
 });
 it.each(['session','member','activation','expiry','generation'] as const)('rechecks %s at the actual mutation marker',async mode=>{
  const f=await fixture(),input=f.configuration('north',1);f.before(async()=>{
   if(mode==='session')f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').run('2000-01-01T00:00:00.000Z','session-'+f.manager.id);
   if(mode==='member')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.manager.id);
   if(mode==='activation')f.sql.exec('DELETE FROM event_authority_activations');
   if(mode==='expiry')f.sql.prepare(`UPDATE aggregates SET body=json_set(body,'$.expiresAt','2000-01-01T00:00:00.000Z','$.history[#-1].definition.expiresAt','2000-01-01T00:00:00.000Z') WHERE collection='eventAuthorities' AND id='north-access'`).run();
   if(mode==='generation')f.sql.exec('UPDATE site SET generation=2');
  });await expect(saveEventConfiguration(f.env,f.manager,input)).rejects.toMatchObject({status:mode==='generation'?409:403});expect((await get(f.db,1,'eventHosts','north'))!.version).toBe(1);
 });
 it('prevents self expansion, new scoped accounts and reactivation while retaining exact historical authority',async()=>{
  const f=await fixture();await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['register','manage-access'],1));
  await expect(saveEventAuthority(f.env,f.manager,f.grant('north-access','north',f.manager.id,['configure','manage-access'],2))).rejects.toMatchObject({status:403});
  await expect(saveEventAuthority(f.env,f.manager,f.grant('new-helper','north',f.target.id,['register']))).rejects.toMatchObject({status:403});
  await saveEventAuthority(f.env,f.owner,f.grant('helper','north',f.target.id,['configure','register']));await saveEventAuthority(f.env,f.manager,f.grant('helper','north',f.target.id,['register'],1));
  f.sql.exec('DELETE FROM event_authority_activations');await expect(saveEventAuthority(f.env,f.target,f.grant('helper','north',f.target.id,['register'],2))).rejects.toMatchObject({status:403});
  expect((await get<EventAuthority>(f.db,1,'eventAuthorities','helper'))!.body.history).toHaveLength(2);
 });
 it('allows ordinary active local invited accounts without fabricating email verification',async()=>{
  const f=await fixture();f.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run(f.target.id);await saveEventAuthority(f.env,f.owner,f.grant('helper','north',f.target.id,['register']));
  expect(f.sql.prepare('SELECT emailVerified FROM "user" WHERE id=?').get(f.target.id)).toEqual({emailVerified:0});
  const hosted={...f.env,APP_ORIGIN:'https://north.example.test',WORKSPACE_SITE_ID:(await site(f.db)).site_id,HOSTED_ISSUER:'https://identity.example.test',HOSTED_CLIENT_ID:'synthetic',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:'north',HOSTED_WORKSPACE_NAME:'North'};
  await expect(saveEventAuthority(hosted,f.owner,f.grant('helper','north',f.target.id,['register'],1))).rejects.toMatchObject({status:403});
 });
 it('rejects stale versions, wrong generations and immutable foreign scope without side effects',async()=>{
  const f=await fixture(),before=f.counts();await expect(saveEventConfiguration(f.env,f.owner,f.configuration('north',0))).rejects.toMatchObject({status:409});await expect(saveEventConfiguration(f.env,f.owner,{...f.configuration('north',1),expectedGeneration:2})).rejects.toMatchObject({status:409});
  await expect(saveEventAuthority(f.env,f.owner,f.grant('north-access','south',f.manager.id,['configure'],1))).rejects.toMatchObject({status:403});expect(f.counts()).toEqual(before);
 });
 it.each(Array.from({length:10},(_,index)=>index))('rolls back every creation statement fault at %i',async index=>{
  const f=await fixture(),before=f.counts();f.failAt(index);await expect(saveEventConfiguration(f.env,f.owner,f.configuration('failed'))).rejects.toMatchObject({status:503});expect(f.counts()).toEqual(before);expect(await get(f.db,1,'events','failed')).toBeNull();
 });
 it('registers authenticated routes with bounded and sanitized responses',async()=>{
  const f=await fixture(),app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',f.target);await next();});eventManagementRoutes(app);
  const result=await app.request('http://localhost/api/event-management/north',{},f.env);expect(result.status).toBe(200);expect(await result.json()).toMatchObject({eventId:'north',canRequest:true});
  const bad=await app.request('http://localhost/api/event-management/north?unknown=true',{},f.env);expect(bad.status).toBe(400);
 });
 it('retains accepted setup through a profile rename and bow change, and preserves a guardian-visible private decision',async()=>{
  const f=await fixture(),input=f.registration(undefined,undefined,0,'accepted',{decisionReason:'Private organizer review'});await saveEventRegistration(f.env,f.owner,input);
  const row=await get<Person>(f.db,1,'people',f.person.id);await f.seed([{collection:'people',id:f.person.id,before:row,body:{...row!.body,name:'Updated profile',bowTypes:['Compound']}}]);
  const retained={...input,commandId:crypto.randomUUID(),expectedVersion:1,definition:{...input.definition as object,state:'withdrawn'}};
  await expect(saveEventRegistration(f.env,f.target,{...retained,definition:{...retained.definition,decisionReason:null}})).rejects.toMatchObject({status:403});
  const receipt=await saveEventRegistration(f.env,f.target,retained);expect(receipt.record).toMatchObject({state:'withdrawn',bow:'Recurve',setup:{name:f.person.name},decisionReason:'Private organizer review'});
 });
 it.each(['dns','dnf','disqualified'] as const)('does not turn operational %s into accepted through a registration amendment',async status=>{
  const f=await fixture(),input=f.registration(undefined,undefined,0,'accepted');await saveEventRegistration(f.env,f.owner,input);const entry=await get<Entry>(f.db,1,'entries','entry-registration-north');await f.seed([{collection:'entries',id:entry!.id,before:entry,body:{...entry!.body,status}}]);
  await saveEventRegistration(f.env,f.manager,f.registration(undefined,undefined,1,'accepted',{decisionReason:'Clarified private reason'}));expect((await get<Entry>(f.db,1,'entries',entry!.id))!.body.status).toBe(status);
  await expect(saveEventRegistration(f.env,f.manager,f.registration(undefined,undefined,2,'withdrawn'))).rejects.toMatchObject({status:409});
 });
 it('does not reactivate prepared withdrawn scoring through acceptance',async()=>{
  const f=await fixture();await saveEventRegistration(f.env,f.owner,f.registration(undefined,undefined,0,'accepted'));
  await f.seed([{collection:'laneVisits',id:'captured',before:null,body:{id:'captured',eventId:'north',entryId:'entry-registration-north'}}]);await saveEventRegistration(f.env,f.manager,f.registration(undefined,undefined,1,'withdrawn'));
  await expect(saveEventRegistration(f.env,f.manager,f.registration(undefined,undefined,2,'accepted'))).rejects.toMatchObject({status:409});expect((await get<Entry>(f.db,1,'entries','entry-registration-north'))!.body.status).toBe('withdrawn');
 });
 it('records an existing accepted entry from its exact original setup rather than today’s profile capabilities',async()=>{
  const f=await fixture(),input=f.registration(undefined,undefined,0,'accepted',{bow:'Barebow',setup:{name:'Historical Entry Name',archerNumber:'1',division:'Open',distance:18,unit:'m',face:'40cm',shootingOrder:false}}),definition=input.definition as Record<string,unknown>;
  await f.seed([{collection:'entries',id:'entry-registration-north',before:null,body:{id:'entry-registration-north',eventId:'north',archerId:f.person.id,bow:'Barebow',...definition.setup as object,status:'accepted',groupId:null,laneId:null}}]);
  const receipt=await saveEventRegistration(f.env,f.owner,input);expect(receipt.record).toMatchObject({bow:'Barebow',setup:{name:'Historical Entry Name'}});expect((await get<Person>(f.db,1,'people',f.person.id))!.body).toEqual(f.person);
 });
 it.each(['dns','dnf','disqualified','withdrawn'] as const)('preserves legacy %s when explicitly recording original participation',async status=>{
  const f=await fixture(),input=f.registration(undefined,undefined,0,'accepted'),definition=input.definition as {setup:object};
  await f.seed([{collection:'entries',id:'entry-registration-north',before:null,body:{id:'entry-registration-north',eventId:'north',archerId:f.person.id,bow:'Recurve',...definition.setup,status,groupId:null,laneId:null}}]);
  if(status==='withdrawn')await expect(saveEventRegistration(f.env,f.owner,input)).rejects.toMatchObject({status:409});else expect((await saveEventRegistration(f.env,f.owner,input)).record).toMatchObject({state:'accepted'});
  expect((await get<Entry>(f.db,1,'entries','entry-registration-north'))!.body.status).toBe(status);
 });
 it('rechecks the action after a concurrent identical commit before returning its retained private receipt',async()=>{
  const f=await fixture();await saveEventRegistration(f.env,f.target,f.registration());const input=f.registration(undefined,undefined,1,'waitlisted');
  f.before(async()=>{await saveEventRegistration(f.env,f.manager,input);await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['configure'],1));});
  await expect(saveEventRegistration(f.env,f.manager,input)).rejects.toMatchObject({status:403});expect((await get<EventRegistration>(f.db,1,'eventRegistrations','registration-north'))!.body.state).toBe('waitlisted');
 });
 it.each(['truncate','unsuccessful'] as const)('does not acknowledge %s batch results and recovers the exact durable receipt on retry',async failure=>{
  const f=await fixture(),input=f.configuration('uncertain');f[failure]();await expect(saveEventConfiguration(f.env,f.owner,input)).rejects.toMatchObject({status:503});const before=f.counts(),receipt=await saveEventConfiguration(f.env,f.owner,input);expect(receipt.submitted).toEqual(input);expect(f.counts()).toEqual(before);
 });
 it('can close requests with a retained club host after that club is renamed or deactivated',async()=>{
  const f=await fixture();await saveClub(f.env,f.owner,command('club',{name:'Original Club',active:true}));const host={kind:'club',clubId:'club',clubVersion:1,name:'Original Club'};
  await saveEventConfiguration(f.env,f.owner,f.configuration('north',1,{host}));await saveEventRegistration(f.env,f.owner,f.registration(undefined,undefined,0,'accepted',{hostRef:{id:'north',version:2}}));
  await saveClub(f.env,f.owner,command('club',{name:'Renamed Club',active:false},1));await saveEventConfiguration(f.env,f.manager,f.configuration('north',2,{host,registrationOpen:false}));
  expect((await get<EventHost>(f.db,1,'eventHosts','north'))!.body).toMatchObject({host,registrationOpen:false});
 });
 it('does not lock an unrelated event from another event or generation history',async()=>{
  const f=await fixture();await saveEventRegistration(f.env,f.owner,f.registration(undefined,undefined,0,'accepted'));
  await saveEventConfiguration(f.env,f.owner,f.configuration('south',1,{host:{kind:'independent',name:'Changed unrelated host'}}));
  f.sql.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,body) VALUES(2,'rounds','foreign-round',1,'south',?)`).run(JSON.stringify({id:'foreign-round',eventId:'south',status:'open'}));
  await saveEventConfiguration(f.env,f.owner,f.configuration('south',2,{host:{kind:'independent',name:'Still editable'}}));expect((await get<EventHost>(f.db,1,'eventHosts','south'))!.body.host).toEqual({kind:'independent',name:'Still editable'});
 });
 it.each(['detail','history','replay'] as const)('does not return stale private %s after a permission narrows during a read',async mode=>{
  const f=await fixture(),input=f.registration();await saveEventRegistration(f.env,f.target,input);const decision=f.registration(undefined,undefined,1,'waitlisted',{decisionReason:'Private reason'});await saveEventRegistration(f.env,f.manager,decision);let reads=0;
  f.afterRead(query=>query==='SELECT * FROM site WHERE id=1'&&++reads===2,async()=>{await saveEventAuthority(f.env,f.owner,f.grant('north-access','north',f.manager.id,['configure'],1));});
  await expect(mode==='detail'?readManagedEvent(f.env,f.manager,'north'):mode==='history'?readEventManagementHistory(f.env,f.manager,'north',{kind:'registration',id:'registration-north'}):saveEventRegistration(f.env,f.manager,decision)).rejects.toMatchObject({status:409});
 });
 it('uses SQL current summaries and caps every relationship page while exact lookups find later records',async()=>{
  const f=await fixture();for(let n=0;n<27;n++){const id='person-'+String(n).padStart(2,'0'),name='Guest '+n;await saveEventRegistration(f.env,f.manager,{...f.registration('registration-'+id,id,0,'accepted',{setup:{name,archerNumber:String(100+n),division:'Open',distance:18,unit:'m',face:'40cm',shootingOrder:false}}),newPerson:{id,name,bowTypes:['Recurve']}});}
  f.queries.length=0;const first=await readManagedEvent(f.env,f.manager,'north');expect(first.registrations).toHaveLength(25);expect(first.registrationsNext).not.toBeNull();expect(first.people.length).toBeLessThanOrEqual(50);expect(first.registrations[0]).not.toHaveProperty('history');
  const second=await readManagedEvent(f.env,f.manager,'north',{registrationsAfter:first.registrationsNext});expect(second.registrations).toHaveLength(2);
  const selected=await readEventRelationship(f.env,f.manager,'north',{kind:'registration',targetId:'person-26',bow:'Recurve'});expect(selected.record).toMatchObject({personId:'person-26',revision:1,captureLocked:true});
  expect(f.queries.some(query=>query.includes("json_remove(r.body,'$.history')"))).toBe(true);
 });
});

async function guestFixture(){
 const f=await fixture(),eventId='guest-event';
 // Both accounts and two unrelated roster records deliberately share a name.
 const visitor:User={id:'visitor',name:f.person.name,email:'visitor@example.test',roles:['participant']};
 const stranger:User={id:'namesake',name:f.person.name,email:'namesake@example.test',roles:['participant']};
 for(const user of [visitor,stranger])addAccount(f.sql,user);
 await f.seed([visitor,stranger].map(body=>({collection:'identities',id:body.id,before:null,body})));
 await saveEventConfiguration(f.env,f.owner,f.configuration('south',1,{registrationOpen:false}));
 const open=f.configuration(eventId,0,{guestRequests:true});
 await saveEventConfiguration(f.env,f.owner,open);
 const detail=(user=visitor)=>readManagedEvent(f.env,user,eventId);
 const profile=async(user=visitor)=>{
  const view=await detail(user);
  expect(view.guestProfile).toEqual({id:expect.any(String),name:user.name});
  const row=f.sql.prepare('SELECT person_id FROM archer_profiles WHERE generation=1 AND user_id=?').get(user.id);
  expect(row).toEqual({person_id:view.guestProfile!.id});
  return view.guestProfile!;
 };
 const registrationId='guest-request',entryId='entry-'+registrationId;
 const registration=(personId:string,state='requested',version=0,overrides:Record<string,unknown>={})=>
  f.registration(registrationId,personId,version,state,{eventId,hostRef:{id:eventId,version:1},...overrides});
 const request=(guest:{id:string;name:string},overrides:Record<string,unknown>={})=>
  ({...registration(guest.id,'requested',0,overrides),newPerson:{id:guest.id,name:guest.name,bowTypes:['Recurve']}});
 const access=()=>({
  accounts:f.sql.prepare('SELECT user_id,roles,active FROM members ORDER BY user_id').all(),
  related:f.sql.prepare(`SELECT collection,id,version,body FROM aggregates WHERE generation=1 AND
   (collection IN ('eventAuthorities','clubAuthorities','clubMemberships','grants','identities') OR
   (collection='people' AND id IN (?,?))) ORDER BY collection,id`).all(f.person.id,f.foreign.id),
  activations:f.sql.prepare('SELECT * FROM event_authority_activations ORDER BY authority_id').all(),
  profiles:f.sql.prepare('SELECT * FROM archer_profiles ORDER BY user_id').all(),
 });
 return {...f,visitor,stranger,eventId,detail,profile,registrationId,entryId,registration,request,access};
}

describe('guest requests from independent archer accounts',()=>{
 it('requires organizer opt-in and limits discovery to events open to guests',async()=>{
  const f=await guestFixture(),state=await site(f.db);
  const invalid=f.configuration('invalid',0,{registrationOpen:false,guestRequests:true});
  await expect(saveEventConfiguration(f.env,f.owner,invalid)).rejects.toThrow();
  expect(await get(f.db,1,'events','invalid')).toBeNull();
  expect(await hasEventAccess(f.db,state,f.visitor)).toBe(true);
  const list=await listManagedEvents(f.env,f.visitor);
  expect(list.canCreate).toBe(false);
  expect(list.events).toMatchObject([{event:{id:f.eventId,status:'draft'},actions:[],canRequest:true}]);
  for(const id of ['north','south'])await expect(readManagedEvent(f.env,f.visitor,id)).rejects.toThrow();
  const view=await f.detail();
  expect(view).toMatchObject({actions:[],canRequest:true,canCreatePerson:false,canAddAccount:false,host:{guestRequests:true},
   registrations:[],people:[],authorities:[],accounts:[]});
  expect(JSON.stringify(view)).not.toMatch(/PRIVATE|person-north|person-south|guardianIds|coachIds|@example|publicToken|venueToken/);
  const own=await f.profile(),other=await f.profile(f.stranger);
  expect(view.guestProfile).toEqual(own);
  expect([other.id,f.person.id,f.foreign.id]).not.toContain(own.id);
  expect(await get(f.db,1,'people',own.id)).toBeNull();
  const event=(await get<Event>(f.db,1,'events',f.eventId))!;
  await f.seed([{collection:'events',id:event.id,before:event,body:{...event.body,status:'active'}}]);
  expect(await f.detail()).toMatchObject({canRequest:true,guestProfile:own,event:{status:'active'}});
 });

 it.each([{kind:'independent'},{kind:'external-club',declaredName:'Visiting Club'}])(
  'accepts a declared $kind affiliation only after a separate organizer decision',async representation=>{
   const f=await guestFixture(),profile=await f.profile(),access=f.access();
   const input=f.request(profile,{representation});
   f.lose();
   const receipt=await saveEventRegistration(f.env,f.visitor,input);
   expect(receipt.record).toMatchObject({personId:profile.id,state:'requested',entryId:f.entryId,representation});
   const before=f.counts();
   expect(await saveEventRegistration(f.env,f.visitor,input)).toEqual(receipt);
   await expect(saveEventRegistration(f.env,f.visitor,{...input,reason:'A different request.'})).rejects.toThrow();
   expect(f.counts()).toEqual(before);
   expect((await listManagedEvents(f.env,f.visitor)).events.map(row=>row.event.id)).toEqual([f.eventId]);
   await expect(readManagedEvent(f.env,f.visitor,'north')).rejects.toThrow();
   expect((await f.detail()).registrations).toMatchObject([{id:f.registrationId,state:'requested',personId:profile.id}]);
   expect((await f.detail(f.owner)).registrations).toMatchObject([{id:f.registrationId,state:'requested'}]);
   const approve=f.registration(profile.id,'accepted',1,{representation});
   for(const user of [f.visitor,f.stranger,f.manager])await expect(saveEventRegistration(f.env,user,approve)).rejects.toThrow();
   expect(f.sql.prepare("SELECT count(*) n FROM aggregates WHERE collection='entries'").get()).toEqual({n:0});
   expect(f.access()).toEqual(access);
   const decision=await saveEventRegistration(f.env,f.owner,approve);
   expect(decision.record).toMatchObject({state:'accepted',personId:profile.id,representation,representationSource:{kind:'declared'},
    hostRef:{id:f.eventId,version:1},history:[{actorId:f.visitor.id},{actorId:f.owner.id}]});
   expect((await get<Entry>(f.db,1,'entries',f.entryId))!.body).toMatchObject({eventId:f.eventId,archerId:profile.id,
    name:f.visitor.name,bow:'Recurve',status:'accepted'});
   expect(await saveEventRegistration(f.env,f.visitor,input)).toEqual(receipt);
   const changed=representation.kind==='independent'?{kind:'external-club',declaredName:'Another club'}:{kind:'independent'};
   await expect(saveEventRegistration(f.env,f.owner,f.registration(profile.id,'accepted',2,{representation:changed}))).rejects.toThrow();
   await expect(saveEventConfiguration(f.env,f.owner,f.configuration(f.eventId,1,{host:{kind:'independent',name:'Different host'}}))).rejects.toThrow();
   await saveEventConfiguration(f.env,f.owner,f.configuration(f.eventId,1,{registrationOpen:false}));
   expect(await saveEventRegistration(f.env,f.visitor,input)).toEqual(receipt);
   expect((await f.detail()).registrations[0]).toMatchObject({state:'accepted',hostRef:{id:f.eventId,version:1},representation});
   expect(f.access()).toEqual(access);
  });

 it('lets only an organizer set the division, without breaking a request already stored with one',async()=>{
  const f=await guestFixture(),me=await f.profile(),blank=f.request(me),before=f.counts();
  const setup=(blank.definition as {setup:object}).setup,ranked={...blank,definition:{...blank.definition as object,setup:{...setup,division:'Open'}}};
  await expect(saveEventRegistration(f.env,f.visitor,ranked)).rejects.toMatchObject({status:403,message:'Only an organizer can set a division.'});
  expect(f.counts()).toEqual(before);
  await saveEventRegistration(f.env,f.visitor,blank);
  // The same rule covers a linked member changing their own request.
  await expect(saveEventRegistration(f.env,f.target,{...f.registration(f.person.id,'requested',0,{eventId:'north',entryId:'own-entry',hostRef:{id:'north',version:1},setup:{...setup,name:f.person.name,division:'Open'}}),id:'own'})).rejects.toMatchObject({status:403,message:'Only an organizer can set a division.'});
  await expect(saveEventRegistration(f.env,f.visitor,{...f.registration(me.id,'withdrawn',1),definition:{...ranked.definition,state:'withdrawn'}})).rejects.toMatchObject({status:403});

  // Rebuild what an earlier version stored for a request that carried a division.
  const stored=f.sql.prepare("SELECT seq,body FROM journal WHERE collection='_commits' AND entity_id=?").get(String(blank.commandId)) as {seq:number;body:string};
  const marker=JSON.parse(stored.body),old={...marker.eventCommand.submitted,definition:{...marker.eventCommand.submitted.definition,setup:{...marker.eventCommand.submitted.definition.setup,division:'Open'}}};
  const requestHash=await hash(JSON.stringify({kind:'registration',eventId:f.eventId,...old}));
  f.sql.prepare('UPDATE journal SET body=? WHERE seq=?').run(JSON.stringify({...marker,eventCommand:{...marker.eventCommand,requestHash,submitted:old}}),stored.seq);
  const record=JSON.parse(String(f.sql.prepare("SELECT body FROM aggregates WHERE collection='eventRegistrations' AND id=?").get(f.registrationId)!.body));
  record.setup.division='Open';Object.assign(record.history[0],{requestHash});record.history[0].definition.setup.division='Open';
  for(const table of ['aggregates','journal'])f.sql.prepare(`UPDATE ${table} SET body=? WHERE collection='eventRegistrations' AND ${table==='journal'?'entity_id':'id'}=?`).run(JSON.stringify(record),f.registrationId);
  const kept=f.counts(),receipt=await saveEventRegistration(f.env,f.visitor,ranked);
  expect(receipt.record).toMatchObject({state:'requested',setup:{division:'Open'}});expect(f.counts()).toEqual(kept);
  // Keeping the stored value is not setting one.
  await saveEventRegistration(f.env,f.visitor,{...f.registration(me.id,'withdrawn',1),definition:{...ranked.definition,state:'withdrawn'}});
 });
 it('never uses a shared name to expose a request, look up its history or replay a receipt',async()=>{
  const f=await guestFixture(),profile=await f.profile(),other=await f.profile(f.stranger),input=f.request(profile);
  await saveEventRegistration(f.env,f.visitor,input);
  const view=await f.detail(f.stranger);
  expect(view).toMatchObject({guestProfile:other,registrations:[],people:[],authorities:[],accounts:[]});
  expect(JSON.stringify(view)).not.toContain(profile.id);
  await expect(readEventRelationship(f.env,f.stranger,f.eventId,{kind:'registration',targetId:profile.id,bow:'Recurve'})).rejects.toThrow();
  await expect(readEventManagementHistory(f.env,f.stranger,f.eventId,{kind:'registration',id:f.registrationId})).rejects.toThrow();
  const before=f.counts();
  await expect(saveEventRegistration(f.env,f.stranger,input)).rejects.toThrow();
  await expect(saveEventRegistration(f.env,f.stranger,f.registration(profile.id,'withdrawn',1))).rejects.toThrow();
  expect(f.counts()).toEqual(before);
 });

 it('adds a second bow to one verified guest and keeps each approved entry separate',async()=>{
  const f=await guestFixture(),me=await f.profile(),first=f.request(me);
  await saveEventRegistration(f.env,f.visitor,first);
  const second={...f.request(me,{bow:'Compound',entryId:'other-bow'}),id:'second-request',newPerson:{...me,bowTypes:['Compound']}};
  const again={...second,commandId:crypto.randomUUID(),definition:{...second.definition as object,bow:'Recurve'},newPerson:first.newPerson};
  await expect(saveEventRegistration(f.env,f.visitor,again)).rejects.toMatchObject({status:409});
  const secondReceipt=await saveEventRegistration(f.env,f.visitor,second);
  expect(await saveEventRegistration(f.env,f.visitor,second)).toEqual(secondReceipt);
  expect((await get<Person>(f.db,1,'people',me.id))?.body).toMatchObject({bowTypes:['Recurve','Compound'],guardianIds:[f.visitor.id]});
  expect((await f.detail()).people).toEqual([{...me,bowTypes:['Recurve','Compound']}]);
  expect((await f.detail()).registrations).toHaveLength(2);
  await saveEventRegistration(f.env,f.owner,f.registration(me.id,'accepted',1));
  await saveEventRegistration(f.env,f.owner,{...f.registration(me.id,'accepted',1,{bow:'Compound',entryId:'other-bow'}),id:'second-request'});
  await saveEventRegistration(f.env,f.visitor,f.registration(me.id,'withdrawn',2));
  expect((await get<Entry>(f.db,1,'entries',f.entryId))?.body.status).toBe('withdrawn');
  expect((await get<Entry>(f.db,1,'entries','other-bow'))?.body).toMatchObject({archerId:me.id,bow:'Compound',status:'accepted',archerNumber:'1'});
 });
 it('keeps the original host and representation when withdrawing a request after closing',async()=>{
  const f=await guestFixture(),me=await f.profile(),input=f.request(me);
  await saveEventRegistration(f.env,f.visitor,input);
  await saveEventConfiguration(f.env,f.owner,f.configuration(f.eventId,1,{registrationOpen:false}));
  await expect(saveEventRegistration(f.env,f.visitor,f.registration(me.id,'withdrawn',1,{representation:{kind:'independent'}}))).rejects.toMatchObject({status:403});
  const receipt=await saveEventRegistration(f.env,f.visitor,f.registration(me.id,'withdrawn',1));
  expect(receipt.record).toMatchObject({state:'withdrawn',hostRef:{id:f.eventId,version:1},representation:{kind:'external-club',declaredName:'Visiting Club'}});
  expect(await get(f.db,1,'entries',f.entryId)).toBeNull();
 });

 it('rejects forged identities, direct acceptance and claims to an internal club',async()=>{
  const f=await guestFixture(),me=await f.profile(),other=await f.profile(f.stranger);
  await saveClub(f.env,f.owner,command('club',{name:'Local club',active:true}));
  const input=f.request(me),before=f.counts(),access=f.access();
  const forged={id:crypto.randomUUID(),name:me.name};
  for(const attempt of [
   f.request(other),f.request(forged),f.request({id:f.person.id,name:me.name}),
   {...input,newPerson:{...input.newPerson,id:other.id}},
   {...input,newPerson:{...input.newPerson,name:'Impersonated archer'}},
   {...input,newPerson:{...input.newPerson,bowTypes:['Compound']}},
   {...input,definition:{...input.definition as object,state:'accepted'}},
   f.request(me,{representation:{kind:'club',clubId:'club',clubVersion:1,name:'Local club'}}),
   f.request(me,{representation:{kind:'unknown'}}),
   f.request(me,{eventId:'north',hostRef:{id:'north',version:1}}),
  ])await expect(saveEventRegistration(f.env,f.visitor,attempt)).rejects.toThrow();
  expect(f.counts()).toEqual(before);
  expect(f.access()).toEqual(access);
  for(const id of [me.id,forged.id,other.id])expect(await get(f.db,1,'people',id)).toBeNull();
 });

 it.each(['session','member','profile','account name'] as const)('rechecks the active %s before committing guest data',async kind=>{
  const f=await guestFixture(),profile=await f.profile(),before=f.counts();
  f.before(async()=>{
   if(kind==='session')f.sql.prepare('UPDATE "session" SET expiresAt=1 WHERE userId=?').run(f.visitor.id);
   if(kind==='member')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.visitor.id);
   if(kind==='profile')f.sql.prepare('UPDATE archer_profiles SET person_id=? WHERE user_id=?').run(crypto.randomUUID(),f.visitor.id);
   if(kind==='account name')f.sql.prepare('UPDATE "user" SET name=? WHERE id=?').run('Changed name',f.visitor.id);
  });
  await expect(saveEventRegistration(f.env,f.visitor,f.request(profile))).rejects.toThrow();
  expect(f.counts()).toEqual(before);
  expect(await get(f.db,1,'people',profile.id)).toBeNull();
  expect(await get(f.db,1,'eventRegistrations',f.registrationId)).toBeNull();
 });

 it('refuses a stale profile and rechecks the link before returning the original receipt',async()=>{
  const f=await guestFixture(),profile=await f.profile(),input=f.request(profile);
  await saveEventRegistration(f.env,f.visitor,input);
  f.sql.prepare('DELETE FROM archer_profiles WHERE user_id=?').run(f.visitor.id);
  const before=f.counts();
  await expect(saveEventRegistration(f.env,f.visitor,input)).rejects.toThrow();
  await expect(saveEventRegistration(f.env,f.visitor,f.request(profile))).rejects.toThrow();
  expect(f.counts()).toEqual(before);
 });

 it.each(['registration','event'] as const)('refuses new guests after the %s closes',async what=>{
  const f=await guestFixture(),profile=await f.profile(),input=f.request(profile);
  if(what==='registration')await saveEventConfiguration(f.env,f.owner,f.configuration(f.eventId,1,{registrationOpen:false}));
  else{
   const event=(await get<Event>(f.db,1,'events',f.eventId))!;
   await f.seed([{collection:'events',id:event.id,before:event,body:{...event.body,status:'closed'}}]);
  }
  const before=f.counts();
  expect((await listManagedEvents(f.env,f.visitor)).events).toEqual([]);
  await expect(saveEventRegistration(f.env,f.visitor,input)).rejects.toThrow();
  expect(f.counts()).toEqual(before);
  expect(await get(f.db,1,'people',profile.id)).toBeNull();
 });
});
