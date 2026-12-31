import {cardFor,changeEnd,createPractice,type CardReceipt,type PracticeLibrary} from '../src/domain/quick-practice';
import {privatePractice} from '../src/server/quick-practice';
import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {Hono} from 'hono';
import type {User,Person} from '../src/domain/types';
import type {Club,ClubAuthority,ClubMembership} from '../src/domain/clubs';
import {filterBootstrap,rawBootstrap} from '../src/server/access';
import {saveComparisonView} from '../src/server/cohorts';
import {defaultPreset} from '../src/domain/seed';
import {defaultAnalysisMetrics} from '../src/domain/analysis';
import {coachingRoster,rosterPermissions,clubNavigation,clubRoutes,listClubs,readClub,readClubHistory,readClubRelationship,saveClub,saveClubAuthority,saveClubMembership} from '../src/server/clubs';
import {commit,get,site,type Env,type Change} from '../src/server/db';
import type {AppEnv} from '../src/server/index';

const databases:DatabaseSync[]=[];
afterEach(()=>databases.splice(0).forEach(db=>db.close()));
const command=(id:string,definition:unknown,expectedVersion=0)=>({id,definition,expectedVersion,expectedGeneration:1,commandId:crypto.randomUUID(),reason:'Explicitly reviewed club change.'});
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>)|undefined,afterRead:{match:(query:string)=>boolean;run:()=>Promise<void>}|undefined,failAt=-1,lose=false,truncated=false,unsuccessful=false;
 const queries:string[]=[];
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}async first(){queries.push(this.query);const value=sql.prepare(this.query).get(...this.values)??null;if(afterRead?.match(this.query)){const hook=afterRead;afterRead=undefined;await hook.run();}return value;}async all(){queries.push(this.query);return {success:true,results:sql.prepare(this.query).all(...this.values)};}}
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const hook=beforeBatch;beforeBatch=undefined;if(hook)await hook();sql.exec('BEGIN');let result;try{result=statements.map((s,index)=>{if(index===failAt){failAt=-1;throw Error('synthetic SQL failure with secret');}queries.push(s.query);if(s.query.trim().startsWith('SELECT '))return {success:true,results:sql.prepare(s.query).all(...s.values),meta:{changes:0}};return {success:true,meta:{changes:Number(sql.prepare(s.query).run(...s.values).changes)}};});sql.exec('COMMIT');}catch(error){sql.exec('ROLLBACK');throw error;}if(lose){lose=false;throw Error('synthetic lost committed response');}if(truncated){truncated=false;return result.slice(0,-1);}if(unsuccessful){unsuccessful=false;return result.map((item,index)=>({...item,success:index!==1}));}return result;}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},manager:User={id:'north-manager',name:'North manager',email:'north@example.test',roles:['coach','scorer']},other:User={id:'south-manager',name:'South manager',email:'south@example.test',roles:['coach']},target:User={id:'target',name:'Club helper',email:'helper@example.test',roles:['participant']};
 for(const user of [owner,manager,other,target]){sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(user.id,user.name,user.email,1,0,0);sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));const sid='session-'+user.id;sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run(sid,new Date(Date.now()+3600_000).toISOString(),'token-'+user.id,0,0,user.id);Object.defineProperty(user,'sessionId',{value:sid});}
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-secret'.repeat(4)};
 const person:Person={id:'person-north',name:'Same Name',bowTypes:['Recurve'],fields:{medical:'PRIVATE-MEDICAL'},coachIds:[manager.id],guardianIds:[target.id]},foreign:Person={id:'person-south',name:'Same Name',bowTypes:['Compound'],fields:{address:'PRIVATE-ADDRESS'},coachIds:[other.id],guardianIds:[other.id]};
 const seed=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 await seed([...([owner,manager,other,target].map(user=>({collection:'identities',id:user.id,before:null,body:user}))),...([person,foreign].map(body=>({collection:'people',id:body.id,before:null,body})))]);
 const north=command('north',{name:'North Club',active:true}),south=command('south',{name:'South Club',active:true});await saveClub(env,owner,north);await saveClub(env,owner,south);
 const grant=(id:string,clubId:string,userId:string,actions:('metadata'|'roster'|'manage-access')[]=['metadata','roster','manage-access'],expectedVersion=0,options:{revoked?:boolean;expiresAt?:string|null}={})=>command(id,{clubId,userId,actions,revoked:options.revoked??false,expiresAt:options.expiresAt??null},expectedVersion);
 const managerGrant=grant('north-access','north',manager.id);await saveClubAuthority(env,owner,'north',managerGrant);await saveClubAuthority(env,owner,'south',grant('south-access','south',other.id));
 const membership=(id='north-member',personId=person.id,expectedVersion=0,periods=[{id:'first-period',joinedOn:'2026-01-01',leftOn:null as string|null}])=>command(id,{clubId:'north',personId,periods},expectedVersion);
 const base=membership();await saveClubMembership(env,owner,'north',base);await saveClubMembership(env,owner,'south',command('south-member',{clubId:'south',personId:foreign.id,periods:[{id:'first',joinedOn:'2026-01-01',leftOn:null}]}));
 return {sql,db,env,owner,manager,other,target,person,foreign,seed,north,south,managerGrant,grant,membership,base,queries,before:(hook:()=>Promise<void>)=>{beforeBatch=hook;},afterRead:(match:(query:string)=>boolean,run:()=>Promise<void>)=>{afterRead={match,run};},failAt:(index:number)=>{failAt=index;},lose:()=>{lose=true;},truncate:()=>{truncated=true;},unsuccessful:()=>{unsuccessful=true;},counts:()=>Object.fromEntries(['aggregates','journal','audit','mutations','club_authority_activations'].map(table=>[table,Number((sql.prepare('SELECT COUNT(*) AS n FROM '+table).get() as {n:number}).n)]))};
}
describe('club management authority and durable command boundary',()=>{
 it('exposes minimal scoped roster and navigation without keeper/coaching/profile data',async()=>{
  const f=await fixture();const detail=await readClub(f.env,f.manager,'north'),navigation=await clubNavigation(f.db,await site(f.db),f.manager);
  expect(navigation).toEqual([{clubId:'north',name:'North Club',actions:['metadata','roster','manage-access']}]);expect(detail.people).toEqual([{id:f.person.id,name:f.person.name,bowTypes:['Recurve']}]);expect(detail.accounts).toEqual([{id:f.manager.id,name:f.manager.name}]);
  expect(JSON.stringify(detail)).not.toMatch(/PRIVATE|guardianIds|coachIds|medical|address|@example|scores|goals|notes/);expect(detail.memberships[0]).not.toHaveProperty('history');expect(detail.memberships[0].historyCount).toBe(1);
  await expect(readClub(f.env,f.manager,'south')).rejects.toMatchObject({status:403});await expect(readClubRelationship(f.env,f.manager,'north',{kind:'membership',targetId:f.foreign.id})).rejects.toMatchObject({status:403});
  expect(f.manager.roles).toEqual(['coach','scorer']);expect(f.sql.prepare('SELECT roles FROM members WHERE user_id=?').get(f.manager.id)).toEqual({roles:JSON.stringify(f.manager.roles)});
 });
 it('separates metadata, roster and manage-access capabilities and permits only workspace admins to create clubs',async()=>{
  const f=await fixture();await saveClubAuthority(f.env,f.owner,'north',f.grant('helper-access','north',f.target.id,['roster']));const detail=await readClub(f.env,f.target,'north');expect(detail.authorities).toEqual([]);expect(detail.accounts).toEqual([]);expect(detail.actions).toEqual(['roster']);
  await expect(saveClub(f.env,f.target,command('new-club',{name:'Unauthorized',active:true}))).rejects.toMatchObject({status:403});await expect(saveClub(f.env,f.target,command('north',{name:'Unauthorized',active:true},1))).rejects.toMatchObject({status:403});await expect(readClubHistory(f.env,f.target,'north',{kind:'authority',id:'north-access'})).rejects.toMatchObject({status:403});
  await saveClub(f.env,f.manager,command('north',{name:'North renamed',active:true},1));expect((await listClubs(f.env,f.target)).clubs[0].club.name).toBe('North renamed');
 });
 it('rejects guessed foreign people and creates explicit unclaimed profiles without account or relationship authority',async()=>{
  const f=await fixture();await expect(saveClubMembership(f.env,f.manager,'north',f.membership('guessed',f.foreign.id))).rejects.toMatchObject({status:403});
  const beforeUsers=f.sql.prepare('SELECT COUNT(*) AS n FROM "user"').get(),input={...f.membership('guest-membership','guest'),newPerson:{id:'guest',name:'Unclaimed Guest',bowTypes:['Barebow']}};const receipt=await saveClubMembership(f.env,f.manager,'north',input);
  expect(receipt.person).toEqual(input.newPerson);expect((await get<Person>(f.db,1,'people','guest'))!.body).toEqual({...input.newPerson,fields:{},coachIds:[],guardianIds:[]});expect(f.sql.prepare('SELECT COUNT(*) AS n FROM "user"').get()).toEqual(beforeUsers);
  await expect(saveClubMembership(f.env,f.manager,'north',{...f.membership('collision',f.foreign.id),newPerson:{...input.newPerson,id:f.foreign.id}})).rejects.toMatchObject({status:403});
  await saveClubMembership(f.env,f.owner,'north',f.membership('shared',f.foreign.id));expect((await readClub(f.env,f.manager,'north')).people).toHaveLength(3);
 });
 it('retains exact dated corrections, simultaneous memberships, historical command results and immutable source profiles',async()=>{
  const f=await fixture(),first=await saveClubMembership(f.env,f.owner,'north',f.base),changed=f.membership('north-member',f.person.id,1,[{id:'first-period',joinedOn:'2026-02-01',leftOn:'2026-03-01'},{id:'return',joinedOn:'2026-04-01',leftOn:null}]);
  const corrected=await saveClubMembership(f.env,f.manager,'north',changed);expect(corrected.record.history[0]).toEqual(first.record.history[0]);expect(await saveClubMembership(f.env,f.owner,'north',f.base)).toEqual(first);expect((await get<Person>(f.db,1,'people',f.person.id))!.body).toEqual(f.person);
  const history=await readClubHistory(f.env,f.manager,'north',{kind:'membership',id:'north-member'});expect(history.history.map(row=>row.version)).toEqual([2,1]);expect(history).toMatchObject({clubId:'north',kind:'membership',recordId:'north-member',recordVersion:2,nextBefore:null});
  const erased=await saveClubMembership(f.env,f.manager,'north',f.membership('north-member',f.person.id,2,[]));expect((erased.record as ClubMembership).periods).toEqual([]);expect(erased.record.history).toHaveLength(3);expect(erased.record.history[1]).toEqual(corrected.record.history[1]);
 });
 it('uses exact command identity across record/kind and recovers concurrent identical and lost committed receipts once',async()=>{
  const f=await fixture(),input=command('new-club',{name:'Concurrent Club',active:true});const before=f.counts();f.before(async()=>{await saveClub(f.env,f.owner,input);});const saved=await saveClub(f.env,f.owner,input);expect(await saveClub(f.env,f.owner,input)).toEqual(saved);expect(f.counts().audit-before.audit).toBe(1);
  await expect(saveClub(f.env,f.owner,{...input,definition:{name:'Changed retry',active:true}})).rejects.toMatchObject({status:409});await expect(saveClub(f.env,f.owner,{...input,id:'different-club'})).rejects.toMatchObject({status:409});
  const next=command('new-club',{name:'Later Name',active:true},1);f.lose();const later=await saveClub(f.env,f.owner,next);expect(later.record.revision).toBe(2);expect(await saveClub(f.env,f.owner,input)).toEqual(saved);expect((await get(f.db,1,'clubs','new-club'))!.version).toBe(2);
 });
 it('prevents stale reviewed writes and rechecks revocation even for exact historical replay',async()=>{
  const f=await fixture(),input=command('north',{name:'Allowed before removal',active:true},1);await saveClub(f.env,f.manager,input);
  await expect(saveClub(f.env,f.manager,command('north',{name:'Stale',active:true},1))).rejects.toMatchObject({status:409});await saveClubAuthority(f.env,f.owner,'north',f.grant('north-access','north',f.manager.id,['metadata','roster','manage-access'],1,{revoked:true}));
  await expect(saveClub(f.env,f.manager,input)).rejects.toMatchObject({status:403});expect(await clubNavigation(f.db,await site(f.db),f.manager)).toEqual([]);
 });
 it.each(['detail','history','replay'] as const)('withholds an in-flight %s when authority narrows during its final fresh check',async mode=>{
  const f=await fixture(),input=f.membership('north-member',f.person.id,1,[]);await saveClubMembership(f.env,f.manager,'north',input);let watermarks=0;
  f.afterRead(query=>query==='SELECT * FROM site WHERE id=1'&&++watermarks===2,async()=>{await saveClubAuthority(f.env,f.owner,'north',f.grant('north-access','north',f.manager.id,['metadata'],1));});
  await expect(mode==='detail'?readClub(f.env,f.manager,'north'):mode==='history'?readClubHistory(f.env,f.manager,'north',{kind:'membership',id:'north-member'}):saveClubMembership(f.env,f.manager,'north',input)).rejects.toMatchObject({status:409});
 });
 it('checks the required action again before a concurrent identical-command recovery returns its receipt',async()=>{
  const f=await fixture(),input=f.membership('north-member',f.person.id,1,[]);
  f.before(async()=>{await saveClubMembership(f.env,f.manager,'north',input);await saveClubAuthority(f.env,f.owner,'north',f.grant('north-access','north',f.manager.id,['metadata'],1));});
  await expect(saveClubMembership(f.env,f.manager,'north',input)).rejects.toMatchObject({status:403});expect((await get(f.db,1,'clubMemberships','north-member'))!.version).toBe(2);
 });
 it('does not permit self expansion, new-account grants, renewed revoked grants or extended delegation expiry',async()=>{
  const f=await fixture();await saveClubAuthority(f.env,f.owner,'north',f.grant('north-access','north',f.manager.id,['manage-access','roster'],1,{expiresAt:'2099-01-01T00:00:00.000Z'}));
  await expect(saveClubAuthority(f.env,f.manager,'north',f.grant('north-access','north',f.manager.id,['metadata','roster','manage-access'],2))).rejects.toMatchObject({status:403});await expect(saveClubAuthority(f.env,f.manager,'north',f.grant('new-account','north',f.target.id,['roster']))).rejects.toMatchObject({status:403});
  await saveClubAuthority(f.env,f.owner,'north',f.grant('helper-access','north',f.target.id,['metadata','roster'],0,{expiresAt:'2098-01-01T00:00:00.000Z'}));
  await expect(saveClubAuthority(f.env,f.manager,'north',f.grant('helper-access','north',f.target.id,['roster'],1,{expiresAt:'2099-01-01T00:00:00.000Z'}))).rejects.toMatchObject({status:403});
  const reduced=await saveClubAuthority(f.env,f.manager,'north',f.grant('helper-access','north',f.target.id,['roster'],1,{expiresAt:'2097-01-01T00:00:00.000Z'}));expect((reduced.record as ClubAuthority).actions).toEqual(['roster']);
  await saveClubAuthority(f.env,f.manager,'north',f.grant('helper-access','north',f.target.id,['roster'],2,{revoked:true,expiresAt:'2097-01-01T00:00:00.000Z'}));await expect(saveClubAuthority(f.env,f.manager,'north',f.grant('helper-access','north',f.target.id,['roster'],3,{expiresAt:'2097-01-01T00:00:00.000Z'}))).rejects.toMatchObject({status:403});
 });
 it('requires local activation and issued context even when retained authority history otherwise matches',async()=>{
  const f=await fixture();f.sql.exec('DELETE FROM club_authority_activations');expect(await clubNavigation(f.db,await site(f.db),f.manager)).toEqual([]);await expect(readClub(f.env,f.manager,'north')).rejects.toMatchObject({status:403});
  await saveClubAuthority(f.env,f.owner,'north',f.grant('north-access','north',f.manager.id,['roster'],1));expect((await readClub(f.env,f.manager,'north')).actions).toEqual(['roster']);
  f.sql.prepare("UPDATE site SET site_id='different-destination'").run();expect(await clubNavigation(f.db,await site(f.db),f.manager)).toEqual([]);
 });
 it('admits active local invited accounts without inventing verification, but rejects unverified hosted targets',async()=>{
  const f=await fixture();f.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run(f.target.id);
  expect((await readClub(f.env,f.owner,'north')).accounts.some(row=>row.id===f.target.id)).toBe(true);
  expect((await readClubRelationship(f.env,f.owner,'north',{kind:'authority',targetId:f.target.id})).record).toBeNull();
  await saveClubAuthority(f.env,f.owner,'north',f.grant('local-invited','north',f.target.id,['roster']));expect(f.sql.prepare('SELECT emailVerified FROM "user" WHERE id=?').get(f.target.id)).toEqual({emailVerified:0});
  const g=await fixture(),state=await site(g.db),hosted={...g.env,APP_ENV:'local',APP_ORIGIN:'http://workspace.localhost',HOSTED_ISSUER:'http://identity.localhost',HOSTED_CLIENT_ID:'synthetic-client',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:'workspace',HOSTED_WORKSPACE_NAME:'Workspace',WORKSPACE_SITE_ID:state.site_id};g.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run(g.target.id);
  expect((await readClub(hosted,g.owner,'north')).accounts.some(row=>row.id===g.target.id)).toBe(false);await expect(readClubRelationship(hosted,g.owner,'north',{kind:'authority',targetId:g.target.id})).rejects.toMatchObject({status:403});await expect(saveClubAuthority(hosted,g.owner,'north',g.grant('hosted-unverified','north',g.target.id,['roster']))).rejects.toMatchObject({status:403});
  g.sql.prepare('UPDATE "user" SET emailVerified=1 WHERE id=?').run(g.target.id);g.before(async()=>{g.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run(g.target.id);});await expect(saveClubAuthority(hosted,g.owner,'north',g.grant('hosted-race','north',g.target.id,['roster']))).rejects.toMatchObject({status:409});expect(await get(g.db,1,'clubAuthorities','hosted-race')).toBeNull();
 });
 it.each(['permission','activation','member','session','generation','club','target'] as const)('rejects a %s race inside the atomic transaction with no partial history',async race=>{
  const f=await fixture(),input=race==='target'?f.grant('helper-access','north',f.target.id,['roster']):f.membership('race-guest','race-person');const body=race==='target'?input:{...input,newPerson:{id:'race-person',name:'Race Guest',bowTypes:['Recurve']}};
  f.before(async()=>{if(race==='permission')await saveClubAuthority(f.env,f.owner,'north',f.grant('north-access','north',f.manager.id,['metadata','roster','manage-access'],1,{revoked:true}));else if(race==='activation')f.sql.prepare('DELETE FROM club_authority_activations WHERE authority_id=?').run('north-access');else if(race==='member')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.manager.id);else if(race==='session')f.sql.prepare('DELETE FROM "session" WHERE userId=?').run(f.manager.id);else if(race==='generation')f.sql.exec('UPDATE site SET generation=generation+1');else if(race==='club')await saveClub(f.env,f.owner,command('north',{name:'Inactive',active:false},1));else f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.target.id);});
  await expect(race==='target'?saveClubAuthority(f.env,f.owner,'north',body):saveClubMembership(f.env,f.manager,'north',body)).rejects.toMatchObject({status:expect.any(Number)});expect(await get(f.db,1,'people','race-person')).toBeNull();expect(await get(f.db,1,'clubMemberships','race-guest')).toBeNull();if(race==='target')expect(await get(f.db,1,'clubAuthorities','helper-access')).toBeNull();
 });
 it('checks wall-clock authority expiry at commit even without a revision change',async()=>{
  const f=await fixture();await saveClubAuthority(f.env,f.owner,'north',f.grant('north-access','north',f.manager.id,['roster'],1,{expiresAt:new Date(Date.now()+150).toISOString()}));const input={...f.membership('expired-guest','expired-person'),newPerson:{id:'expired-person',name:'Expired Guest',bowTypes:['Recurve']}};
  f.before(async()=>{await new Promise(resolve=>setTimeout(resolve,200));});await expect(saveClubMembership(f.env,f.manager,'north',input)).rejects.toMatchObject({status:403});expect(await get(f.db,1,'people','expired-person')).toBeNull();
 });
 it('rejects unauthenticated command callers and expired sessions without depending on provider calls',async()=>{
  const f=await fixture(),unsigned={...f.owner};await expect(saveClub(f.env,unsigned,command('unsigned',{name:'Unsigned',active:true}))).rejects.toMatchObject({status:401});f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').run(Date.now()-1,f.owner.id);await expect(saveClub(f.env,f.owner,command('expired',{name:'Expired',active:true}))).rejects.toMatchObject({status:403});
 });
 it.each([0,1,2,3,4,5,6,7])('rolls back every explicit unclaimed-person statement failure %s',async index=>{
  const f=await fixture(),before=f.counts(),input={...f.membership('atomic-guest','atomic-person'),newPerson:{id:'atomic-person',name:'Atomic Guest',bowTypes:['Recurve']}};f.failAt(index);await expect(saveClubMembership(f.env,f.manager,'north',input)).rejects.toMatchObject({status:503});expect(f.counts()).toEqual(before);expect(await get(f.db,1,'people','atomic-person')).toBeNull();
 });
 it.each([0,1,2,3,4,5,6,7,8])('rolls back identity, authority, activation and journal together at statement failure %s',async index=>{
  const f=await fixture();f.sql.prepare("DELETE FROM aggregates WHERE collection='identities' AND id=?").run(f.target.id);const before=f.counts(),input=f.grant('atomic-authority','north',f.target.id,['roster']);f.failAt(index);await expect(saveClubAuthority(f.env,f.owner,'north',input)).rejects.toMatchObject({status:503});expect(f.counts()).toEqual(before);expect(await get(f.db,1,'clubAuthorities','atomic-authority')).toBeNull();expect(await get(f.db,1,'identities',f.target.id)).toBeNull();
 });
 it.each(['truncate','unsuccessful'] as const)('does not acknowledge a %s batch result and recovers its committed receipt on exact retry',async mode=>{
  const f=await fixture(),input=command('uncertain',{name:'Uncertain Club',active:true});f[mode]();await expect(saveClub(f.env,f.owner,input)).rejects.toMatchObject({status:503});const receipt=await saveClub(f.env,f.owner,input);expect(receipt.record.revision).toBe(1);expect((await get(f.db,1,'clubs','uncertain'))!.version).toBe(1);
 });
 it('enforces logical scope uniqueness and server-issued context; authority snapshot precedes its portable reference',async()=>{
  const f=await fixture();await expect(saveClubMembership(f.env,f.owner,'north',f.membership('duplicate',f.person.id))).rejects.toMatchObject({status:409});await expect(saveClubAuthority(f.env,f.owner,'north',f.grant('duplicate','north',f.manager.id))).rejects.toMatchObject({status:409});
  const value=f.grant('helper-access','north',f.target.id,['roster']);await expect(saveClubAuthority(f.env,f.owner,'north',{...value,definition:{...value.definition as object,issuedSiteId:'forged',issuedGeneration:1}})).rejects.toMatchObject({status:400});
  f.sql.prepare("DELETE FROM aggregates WHERE collection='identities' AND id=?").run(f.target.id);const receipt=await saveClubAuthority(f.env,f.owner,'north',value);const rows=f.sql.prepare('SELECT seq,collection FROM journal WHERE mutation_id=(SELECT mutation_id FROM journal WHERE seq=?) ORDER BY seq').all(receipt.revision);expect(rows.map(row=>row.collection)).toEqual(['identities','clubAuthorities','_commits']);
 });
 it('keeps page reads and exact relationship lookup bounded without fetching every retained history',async()=>{
  const f=await fixture();for(let index=0;index<28;index++){const id='new-'+String(index).padStart(2,'0');await saveClubMembership(f.env,f.manager,'north',{...f.membership('membership-'+id,id),newPerson:{id,name:'Guest '+index,bowTypes:['Recurve']}});}
  f.queries.splice(0);const first=await readClub(f.env,f.manager,'north');expect(first.memberships).toHaveLength(25);expect(first.membersNext).toBeTruthy();expect(first.people.length).toBeLessThanOrEqual(50);const second=await readClub(f.env,f.manager,'north',{membersAfter:first.membersNext!});expect(second.memberships).toHaveLength(4);expect(second.membersNext).toBeNull();
  const exact=await readClubRelationship(f.env,f.manager,'north',{kind:'membership',targetId:f.person.id});expect(exact.record).toMatchObject({id:'north-member',revision:1,historyCount:1});expect(exact.record).not.toHaveProperty('history');expect(f.queries.filter(query=>query.includes("collection='clubMemberships'")&&query.includes('ORDER BY id LIMIT')).every(query=>query.includes("json_remove(body,'$.history')"))).toBe(true);
  const plan=f.sql.prepare("EXPLAIN QUERY PLAN SELECT id,version,json_remove(body,'$.history') FROM aggregates WHERE generation=1 AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.clubId')='north' AND id>'' ORDER BY id LIMIT 26").all();expect(JSON.stringify(plan)).toContain('aggregate_club_membership_page');
 });
 it('registers strict scoped routes and rejects unsupported fields without widening generic admin APIs',async()=>{
  const f=await fixture(),app=new Hono<AppEnv>();app.use('*',async(c,next)=>{c.set('user',f.manager);await next();});clubRoutes(app);
  expect((await app.request('http://localhost/api/clubs/north',{},f.env)).status).toBe(200);expect((await app.request('http://localhost/api/clubs/south',{},f.env)).status).toBe(403);expect((await app.request('http://localhost/api/clubs/north?foreign=true',{},f.env)).status).toBe(400);
  const response=await app.request('http://localhost/api/clubs/north/membership',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...f.membership('forged',f.foreign.id),roles:['admin']})},f.env);expect(response.status).toBe(400);
 });
 it('refuses an additional club before it would make bounded navigation unusable',async()=>{
  const f=await fixture(),base=(await get<Club>(f.db,1,'clubs','north'))!;for(let index=0;index<198;index++){const id='capacity-'+index;f.sql.prepare("INSERT INTO aggregates(generation,collection,id,version,body) VALUES(1,'clubs',?,1,?)").run(id,JSON.stringify({...base.body,id}));}const before=f.counts();await expect(saveClub(f.env,f.owner,command('overflow',{name:'Overflow',active:true}))).rejects.toMatchObject({status:413});expect(f.counts()).toEqual(before);expect((await listClubs(f.env,f.owner)).clubs).toHaveLength(200);
 });
});

it('links one practice card across North and South without merging names or granting club permissions',async()=>{
 const f=await fixture(),s=await site(f.db);
 const call=<T=unknown>(u:User,action:string,body:object)=>privatePractice(f.env,u,{actor:u.id,generation:s.generation,siteId:s.site_id,action,...body}) as Promise<T>;
 // South's organizer scores two namesakes. Only the North archer's account
 // may associate its own private card with the managed North profile.
 const before=await readClub(f.env,f.manager,'north');
 const p=createPractice([f.person.name,f.foreign.name],{ends:1,perEnd:1,distance:null,unit:'m'});
 const [north,south]=p.guests;
 p.changes.push(changeEnd(p,north.code,1,{value:'9'}),changeEnd(p,south.code,1,{value:'M'}));
 p.finished=true;
 await call(f.other,'save',{practice:p});
 const {token}=await call<{token:string}>(f.other,'share',{id:p.id,guest:north.code});
 await expect(call(f.target,'redeem',{token,person:f.foreign.id})).rejects.toMatchObject({status:404});
 const linked=await call<CardReceipt>(f.target,'redeem',{token,person:f.person.id});
 expect(linked.card).toEqual(cardFor(p,north.code));expect(linked.person).toBe(f.person.id);
 expect((await call<PracticeLibrary>(f.target,'library',{offset:0})).cards).toEqual([linked]);
 for(const u of [f.manager,f.owner,f.other])expect((await call<PracticeLibrary>(u,'library',{offset:0})).cards).toEqual([]);
 await expect(readClub(f.env,f.other,'north')).rejects.toMatchObject({status:403});
 expect(await readClub(f.env,f.manager,'north')).toEqual(before);
 expect(await clubNavigation(f.db,s,f.target)).toEqual([]);
});


describe('club selection in private coaching',()=>{
 it('returns only coaching and roster intersections, without exposing uncoached members, profile fields or edit history',async()=>{
  const f=await fixture();
  await saveClubMembership(f.env,f.owner,'north',f.membership('visitor',f.foreign.id));
  await saveClubAuthority(f.env,f.owner,'north',f.grant('helper','north',f.target.id,['roster']));
  const state=await site(f.db);
  const roster=async(user:User,id='north')=>coachingRoster(f.db,state,user,id);
  const view=await roster(f.manager);
  expect(view.members).toEqual([{id:'north-member',personId:f.person.id,revision:1,periods:[{id:'first-period',joinedOn:'2026-01-01',leftOn:null}]}]);
  expect(JSON.stringify(view)).not.toMatch(/visitor|person-south|PRIVATE|coachIds|guardianIds|history|actorName|name|reason|medical|goals|notes/);
  expect((await roster(f.owner)).members).toHaveLength(2);
  await expect(roster(f.manager,'south')).rejects.toMatchObject({status:403});
  await expect(roster(f.other)).rejects.toMatchObject({status:403});
  await expect(roster(f.target)).rejects.toMatchObject({status:403});
  await saveClubMembership(f.env,f.owner,'north',f.membership('north-member',f.person.id,1,[]));
  await expect(coachingRoster(f.db,state,f.manager,'north')).rejects.toMatchObject({status:409});
 });
 it('checks all retained revisions on save, bootstrap and replay, even if the current view no longer selects the club',async()=>{
  const f=await fixture(),preset={...defaultPreset,id:'test-rules'};
  await f.seed([{collection:'presets',id:preset.id+'@'+preset.version,before:null,body:preset}]);
  const definition={population:{kind:'club',clubId:'north'},from:'2026-11-01',to:'2026-11-30',setup:{presetId:preset.id,presetVersion:preset.version,bow:'Recurve',distance:18,unit:'m',face:'40 cm'},metrics:defaultAnalysisMetrics(preset),includeProvisional:false,doubleOnly:false,selection:{kind:'matching'},display:{tab:'archers',sort:'date-desc',columns:['total']}};
  const command={id:'my-view',name:'North analysis',commandId:'my-command',expectedVersion:0,definition};
  const read=async()=>{
   const state=await site(f.db),raw=await rawBootstrap(f.db,state,f.manager);
   return filterBootstrap(raw,f.manager,await rosterPermissions(f.db,state,f.manager));
  };
  await expect(saveComparisonView(f.env,f.other,command)).rejects.toMatchObject({status:403});
  const first=await saveComparisonView(f.env,f.manager,command);
  expect(await saveComparisonView(f.env,f.manager,command)).toEqual(first);
  const revise={...command,commandId:'revise',expectedVersion:1,reason:'Selected one archer',definition:{...definition,population:{kind:'archers',archerIds:[f.person.id]}}};
  await saveComparisonView(f.env,f.manager,revise);
  const visible=await read();expect(visible.comparisonViews?.[0].history).toHaveLength(2);
  expect(visible.clubMemberships).toBeUndefined();expect(visible.clubAuthorities).toBeUndefined();
  expect(JSON.stringify(visible.comparisonViews)).not.toContain('first-period');
  await saveClubAuthority(f.env,f.owner,'north',f.grant('north-access','north',f.manager.id,['metadata'],1));
  expect((await read()).comparisonViews).toEqual([]);
  for(const request of [command,revise,{...revise,expectedVersion:2,commandId:'third'}])await expect(saveComparisonView(f.env,f.manager,request)).rejects.toMatchObject({status:403});
  const state=await site(f.db);
  await expect(coachingRoster(f.db,state,f.manager,'north')).rejects.toMatchObject({status:403});
 });
});
