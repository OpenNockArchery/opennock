import {readFileSync} from 'node:fs';
import {cancelHostedOwnership,changeHostedMember,listHostedMembers,readHostedOwnershipOutcome,reviewHostedMember,reviewHostedOwnership,transferHostedOwner,type HostedMemberChange,type HostedOwnershipReservation} from '../src/server/hosted-member-lifecycle';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {acceptHostedInvitation,createHostedInvitation,type HostedInvitationInput,type HostedInvitationReservation} from '../src/server/hosted-invitations';
import {enrollHostedOwner} from '../src/server/hosted-enrollment';
import {HostedEnrollmentError,HOSTED_PROVIDER_ID,type HostedActor,type WorkspaceReservation} from '../src/server/hosted-contract';
import {hash,type Env} from '../src/server/db';
import type {User} from '../src/domain/types';
import {activeClubAuthority,validateClubAppend,type ClubAuthority,type ClubAuthorityDefinition,type ClubAuthorityActivation} from '../src/domain/clubs';
import {clubAuthoritySchema} from '../src/server/clubs-schema';
import {activeEventAuthority,validateEventAppend,type EventAuthority,type EventAuthorityDefinition,type EventAuthorityActivation} from '../src/domain/event-management';
import {eventAuthoritySchema} from '../src/server/event-management-schema';

const databases:DatabaseSync[]=[],instant=1_800_000_000_000;
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(instant);});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql','0003_auth_admission.sql','0004_hosted_enrollment.sql','0005_hosted_auth.sql','0006_hosted_revocation.sql','0007_hosted_invitations.sql','0008_hosted_member_sessions.sql','0009_hosted_member_lifecycle.sql','0010_club_scope_indexes.sql','0011_event_management.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 const control={failAt:-1,unsuccessfulAt:-1,truncate:false,loseResponse:false,failRead:false,beforeBatch:undefined as (()=>void)|undefined,afterBatch:undefined as (()=>void)|undefined,batches:0,lengths:[] as number[]};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};}
  async first(column?:string){if(control.failRead)throw Error('private synthetic dependency');const row=sql.prepare(this.query).get(...this.values);return column?row?.[column]??null:row??null;}
  async all(){if(control.failRead)throw Error('private synthetic dependency');return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
  control.batches++;control.lengths.push(statements.length);control.beforeBatch?.();sql.exec('BEGIN');let committed=false;
  try{const results=statements.map((statement,index)=>{if(index===control.failAt)sql.exec("INSERT INTO site(id,site_id) VALUES(2,'private synthetic SQL')");const result=statement.execute();if(index===control.unsuccessfulAt)result.success=false;return result;});
   if(results.some(result=>!result.success)){sql.exec('ROLLBACK');return results;}sql.exec('COMMIT');committed=true;control.afterBatch?.();if(control.loseResponse)throw Error('private synthetic response lost');return control.truncate?results.slice(0,-1):results;
  }catch(error){if(!committed)sql.exec('ROLLBACK');throw error;}
 }} as unknown as D1Database;
 const owner:User&{sessionId:string}={sessionId:'owner-session',id:crypto.randomUUID(),email:'owner@example.test',name:'Owner',roles:['admin']},origin='https://workspace.invites.test',issuer='https://identity.invites.test';
 sql.prepare('UPDATE site SET site_id=?').run('workspace-site');
 const r:WorkspaceReservation={version:1,id:crypto.randomUUID(),commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),workspaceId:'workspace',origin,siteId:'workspace-site',generation:1,userId:owner.id,issuer,subject:'owner-subject',workspaceName:'Workspace',ownerName:owner.name,ownerEmail:owner.email,providerId:HOSTED_PROVIDER_ID,createdAt:new Date().toISOString()};await enrollHostedOwner(db,r);control.batches=0;control.lengths=[];
 sql.prepare('INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) VALUES(?,?,?,?,?,?,0,0,1)').run(owner.sessionId,'2099-01-01T00:00:00.000Z','owner-session-token',instant,instant,owner.id);
 const env={DB:db,EVIDENCE:{},BETTER_AUTH_SECRET:'synthetic-secret-for-testing-only',APP_ENV:'production',APP_ORIGIN:origin,WORKSPACE_SITE_ID:r.siteId,HOSTED_ISSUER:issuer,HOSTED_CLIENT_ID:'synthetic-client',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:r.workspaceId,HOSTED_WORKSPACE_NAME:'Workspace'} as Env;
 const actor:HostedActor={issuer,subject:'invited-subject',email:'invited@example.test',name:'Verified invited account',emailVerified:true};
 const input:HostedInvitationInput={commandId:crypto.randomUUID(),token:crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-',''),email:actor.email,name:'Invited by organizer',roles:['scorer','coach','participant']};
 const reservation:HostedInvitationReservation={issuer,subject:actor.subject,origin,workspaceId:r.workspaceId,siteId:r.siteId,userId:crypto.randomUUID(),invitationId:input.commandId,generation:1};
 const snapshot=()=>Object.fromEntries(['site','user','account','members','aggregates','journal','audit','mutations','workspace_owners','hosted_identities','hosted_invitations','hosted_invitation_commands','hosted_member_admissions','session','hosted_membership_clock','hosted_member_commands','hosted_owner_transfers','club_authority_activations','event_authority_activations'].map(table=>[table,sql.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
 const invite=()=>createHostedInvitation(env,owner,input),accept=()=>acceptHostedInvitation(env,actor,input.token,reservation);
 await invite();await accept();control.batches=0;control.lengths=[];
 const targetId=reservation.userId;
 const addSession=(userId=targetId,sessionId='member-session')=>sql.prepare('INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) SELECT ?,?,?,?,?,?,0,hosted_epoch,1 FROM members WHERE user_id=?').run(sessionId,'2099-01-01T00:00:00.000Z',sessionId+'-token',instant,instant,userId,userId);
 addSession();
 const seed=(collection:string,body:Record<string,unknown>)=>{sql.prepare('INSERT INTO aggregates(generation,collection,id,version,body) VALUES(1,?,?,1,?)').run(collection,String(body.id),JSON.stringify(body));sql.prepare('INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) VALUES(?,1,?,?,1,?,0,?)').run(String(sql.prepare('SELECT id FROM mutations LIMIT 1').get()!.id),collection,String(body.id),JSON.stringify(body),new Date().toISOString());sql.exec('UPDATE site SET revision=(SELECT MAX(seq) FROM journal)');};
 const seedScopes=()=>{seed('people',{id:'archer',name:'Archer',bowTypes:['Recurve'],fields:{},coachIds:[targetId,'other-coach'],guardianIds:[targetId,'other-guardian']});seed('grants',{id:'grant',userId:targetId,keeperId:targetId,keeperName:'Keeper',eventId:'event',entryIds:['entry'],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false});seed('cohorts',{id:'team',name:'Team',archerIds:['archer'],coachIds:[targetId,'other-coach']});seed('scores',{id:'retained-score',keeperId:targetId,eventId:'event',entryId:'entry',marks:['10'],revision:1});};
 const body=async(action:HostedMemberChange['action']='remove',roles?:HostedMemberChange['roles'])=>{const r=await reviewHostedMember(env,owner,targetId);return {commandId:crypto.randomUUID(),userId:targetId,action,...(roles?{roles}:{}),expectedGeneration:r.generation,expectedRevision:r.revision,expectedMemberEpoch:r.member.epoch,reviewHash:r.reviewHash,reason:'Explicit reviewed membership change'} satisfies HostedMemberChange;};
 return {sql,db,env,owner,actor,input,reservation,control,snapshot,invite,accept,targetId,addSession,seed,seedScopes,body};
}
async function rejected(promise:Promise<unknown>,status:number,message?:string){const error=await promise.then(()=>null,error=>error);expect(error).toBeInstanceOf(HostedEnrollmentError);expect(error.status).toBe(status);if(message)expect(error.message).toContain(message);expect(error.message).not.toMatch(/private synthetic|CHECK constraint|UNIQUE constraint/);}
const count=(sql:DatabaseSync,table:string)=>Number(sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n);

describe('reviewed hosted membership lifecycle',()=>{
 it('lists and reviews exact current identities and access links only for the current owner',async()=>{
  const f=await fixture();f.seedScopes();const list=await listHostedMembers(f.env,f.owner,{limit:1});expect(list.members).toHaveLength(1);expect(list.nextCursor).toBeDefined();const next=await listHostedMembers(f.env,f.owner,{cursor:list.nextCursor,limit:1});expect(next.members).toHaveLength(1);
  const r=await reviewHostedMember(f.env,f.owner,f.targetId);expect(r.member).toMatchObject({userId:f.targetId,active:true,owner:false,epoch:0,roles:['coach','participant','scorer']});expect(r.impact).toEqual({activeGrantIds:['grant'],coachPersonIds:['archer'],guardianPersonIds:['archer'],cohortIds:['team'],clubAuthorityIds:[],eventAuthorityIds:[]});expect(r.reviewHash).toMatch(/^[a-f0-9]{64}$/);expect(JSON.stringify(r)).not.toMatch(/device_login_identifier|owner-session-token|subject/);
  await rejected(listHostedMembers(f.env,{...f.owner,sessionId:undefined} as User),403);
  f.sql.prepare('UPDATE workspace_owners SET user_id=? WHERE id=1').run(f.targetId);await rejected(reviewHostedMember(f.env,f.owner,f.targetId),403);
 });
 it('removes all current access atomically, retains immutable identities and every historical score, and fences sessions',async()=>{
  const f=await fixture();f.seedScopes();const identity=f.sql.prepare('SELECT * FROM hosted_identities WHERE user_id=?').get(f.targetId),user=f.sql.prepare('SELECT * FROM user WHERE id=?').get(f.targetId),score=f.sql.prepare("SELECT * FROM aggregates WHERE collection='scores'").get(),command=await f.body();
  const receipt=await changeHostedMember(f.env,f.owner,command);expect(receipt).toMatchObject({version:1,commandId:command.commandId,action:'remove',member:{active:false,epoch:1,userId:f.targetId}});expect(receipt.revision).toBe(f.sql.prepare('SELECT revision FROM site').get()!.revision);
  expect(f.sql.prepare('SELECT active,hosted_epoch FROM members WHERE user_id=?').get(f.targetId)).toEqual({active:0,hosted_epoch:1});expect(f.sql.prepare('SELECT * FROM session WHERE userId=?').get(f.targetId)).toBeUndefined();expect(f.sql.prepare('SELECT * FROM session WHERE userId=?').get(f.owner.id)).toBeDefined();
  const read=(collection:string)=>JSON.parse(String(f.sql.prepare('SELECT body FROM aggregates WHERE collection=?').get(collection)!.body));expect(read('grants').revoked).toBe(true);expect(read('people')).toMatchObject({coachIds:['other-coach'],guardianIds:['other-guardian']});expect(read('cohorts')).toMatchObject({coachIds:['other-coach'],revision:2});expect(read('cohorts').history[0].definition.coachIds).toContain(f.targetId);expect(read('cohorts').history[1]).toMatchObject({id:command.commandId,actorId:f.owner.id,reason:command.reason});
  expect(f.sql.prepare('SELECT * FROM aggregates WHERE collection=\'scores\'').get()).toEqual(score);expect(f.sql.prepare('SELECT * FROM hosted_identities WHERE user_id=?').get(f.targetId)).toEqual(identity);expect(f.sql.prepare('SELECT * FROM user WHERE id=?').get(f.targetId)).toEqual(user);expect(count(f.sql,'workspace_owners')).toBe(1);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM journal WHERE collection='people'").get()!.n).toBe(2);expect(f.sql.prepare('SELECT epoch FROM hosted_membership_clock').get()!.epoch).toBe(1);
  const snapshot=f.snapshot();expect(await changeHostedMember(f.env,f.owner,command)).toEqual(receipt);expect(f.snapshot()).toEqual(snapshot);
 });
 it('restores only explicitly selected roles, never old access, and old remove replay cannot remove the restored member',async()=>{
  const f=await fixture();f.seedScopes();const remove=await f.body(),first=await changeHostedMember(f.env,f.owner,remove),restore=await f.body('restore',['participant']);expect((await changeHostedMember(f.env,f.owner,restore)).member).toMatchObject({active:true,roles:['participant'],epoch:2});
  expect(f.sql.prepare("SELECT json_extract(body,'$.revoked') revoked FROM aggregates WHERE collection='grants'").get()!.revoked).toBe(1);expect(JSON.parse(String(f.sql.prepare("SELECT body FROM aggregates WHERE collection='people'").get()!.body)).guardianIds).not.toContain(f.targetId);
  const snapshot=f.snapshot();expect(await changeHostedMember(f.env,f.owner,remove)).toEqual(first);expect(f.snapshot()).toEqual(snapshot);expect(()=>f.addSession()).not.toThrow();
 });
 it('role changes clear explicit scopes, retain historical author references, and invalidate current sessions',async()=>{
  const f=await fixture();f.seedScopes();const receipt=await changeHostedMember(f.env,f.owner,await f.body('roles',['admin']));expect(receipt.member).toMatchObject({roles:['admin'],active:true,epoch:1});expect(f.sql.prepare('SELECT * FROM session WHERE userId=?').get(f.targetId)).toBeUndefined();expect(f.sql.prepare("SELECT json_extract(body,'$.revoked') revoked FROM aggregates WHERE collection='grants'").get()!.revoked).toBe(1);
 });
 it('protects the last owner, rejects no-op, wrong lifecycle and malformed requests without writes',async()=>{
  const f=await fixture(),r=await reviewHostedMember(f.env,f.owner,f.owner.id),own={...(await f.body()),userId:f.owner.id,expectedRevision:r.revision,expectedMemberEpoch:r.member.epoch,reviewHash:r.reviewHash},before=f.snapshot();await rejected(changeHostedMember(f.env,f.owner,own),409,'owner can’t be changed');
  await rejected(changeHostedMember(f.env,f.owner,await f.body('roles',['participant','coach','scorer'])),409,'different roles');await rejected(changeHostedMember(f.env,f.owner,await f.body('restore',['scorer'])),409,'already active');
  for(const patch of [{roles:['scorer']},{reason:''},{actorId:f.owner.id},{expectedMemberEpoch:-1},{reviewHash:'bad'}])await rejected(changeHostedMember(f.env,f.owner,{...(await f.body()),...patch}),400);
  expect(f.snapshot()).toEqual(before);
 });
 it.each(['owner','owner-role','owner-session','owner-expiry','owner-fence','generation','revision','target-epoch','target-role','target-binding'])('guards %s changes at transaction time',async change=>{
  const f=await fixture(),command=await f.body();f.control.beforeBatch=()=>{
   if(change==='owner')f.sql.prepare('UPDATE workspace_owners SET user_id=?').run(f.targetId);
   if(change==='owner-role')f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('["scorer"]',f.owner.id);
   if(change==='owner-session')f.sql.prepare('DELETE FROM session WHERE userId=?').run(f.owner.id);
   if(change==='owner-expiry')f.sql.prepare("UPDATE session SET expiresAt='2000-01-01T00:00:00.000Z' WHERE userId=?").run(f.owner.id);
   if(change==='owner-fence')f.sql.prepare('INSERT INTO hosted_logout_fences VALUES(?,?,1)').run(f.actor.issuer,'owner-subject');
   if(change==='generation')f.sql.exec('UPDATE site SET generation=2');if(change==='revision')f.sql.exec('UPDATE site SET revision=revision+1');
   if(change==='target-epoch'){f.sql.exec('UPDATE hosted_membership_clock SET epoch=1');f.sql.prepare('UPDATE members SET hosted_epoch=1 WHERE user_id=?').run(f.targetId);}
   if(change==='target-role')f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('["admin"]',f.targetId);
   if(change==='target-binding')f.sql.prepare('UPDATE hosted_identities SET subject=? WHERE user_id=?').run('another-subject',f.targetId);
  };
  await rejected(changeHostedMember(f.env,f.owner,command),409);expect(count(f.sql,'hosted_member_commands')).toBe(0);expect(f.sql.prepare('SELECT active FROM members WHERE user_id=?').get(f.targetId)!.active).toBe(1);
 });
 it.each(Array.from({length:10},(_,index)=>index))('rolls back every lifecycle effect when statement %i fails',async index=>{
  const f=await fixture();f.seedScopes();const command=await f.body(),before=f.snapshot();f.control.failAt=index;await rejected(changeHostedMember(f.env,f.owner,command),503);expect(f.snapshot()).toEqual(before);f.control.failAt=-1;expect((await changeHostedMember(f.env,f.owner,command)).member.active).toBe(false);
 });
 it.each([0,4,9])('does not acknowledge a failed result at statement %i',async index=>{
  const f=await fixture(),command=await f.body(),before=f.snapshot();f.control.unsuccessfulAt=index;await rejected(changeHostedMember(f.env,f.owner,command),503);expect(f.snapshot()).toEqual(before);
 });
 it.each(['lost','truncated'])('recovers an exact %s response with one effect and no repeated epoch',async mode=>{
  const f=await fixture(),command=await f.body();f.control.loseResponse=mode==='lost';f.control.truncate=mode==='truncated';await rejected(changeHostedMember(f.env,f.owner,command),503);f.control.loseResponse=false;f.control.truncate=false;const before=f.snapshot(),receipt=await changeHostedMember(f.env,f.owner,command);expect(receipt.member.epoch).toBe(1);expect(f.snapshot()).toEqual(before);
 });
 it('coalesces exact races and rejects competing stale reviews, changed command content and generation replay',async()=>{
  const f=await fixture(),command=await f.body(),results=await Promise.all(Array.from({length:8},()=>changeHostedMember(f.env,f.owner,command)));expect(new Set(results.map(value=>JSON.stringify(value))).size).toBe(1);expect(count(f.sql,'hosted_member_commands')).toBe(1);expect(f.sql.prepare('SELECT epoch FROM hosted_membership_clock').get()!.epoch).toBe(1);
  await rejected(changeHostedMember(f.env,f.owner,{...command,reason:'Different command content'}),409);await rejected(changeHostedMember(f.env,f.owner,{...command,commandId:crypto.randomUUID()}),409);
  f.sql.exec('UPDATE site SET generation=2');await rejected(changeHostedMember(f.env,f.owner,command),403);
 });
 it('rejects stale review of changed access and oversized histories without a partial revocation',async()=>{
  const f=await fixture(),command=await f.body();f.seedScopes();const before=f.snapshot();await rejected(changeHostedMember(f.env,f.owner,command),409);expect(f.snapshot()).toEqual(before);
  const g=await fixture();g.seedScopes();const huge=JSON.parse(String(g.sql.prepare("SELECT body FROM aggregates WHERE collection='people'").get()!.body));huge.fields.huge='x'.repeat(1_800_000);g.sql.prepare("UPDATE aggregates SET body=? WHERE collection='people'").run(JSON.stringify(huge));const oversize=await g.body(),unchanged=g.snapshot();await rejected(changeHostedMember(g.env,g.owner,oversize),409,'too much access to change at once');expect(g.snapshot()).toEqual(unchanged);
 });
 it('fails closed on storage errors and enforces monotonic epochs and exact inserted session proof',async()=>{
  const f=await fixture(),command=await f.body(),before=f.snapshot();f.control.failRead=true;await rejected(changeHostedMember(f.env,f.owner,command),503);f.control.failRead=false;expect(f.snapshot()).toEqual(before);
  await changeHostedMember(f.env,f.owner,command);expect(()=>f.sql.exec('UPDATE hosted_membership_clock SET epoch=0')).toThrow();expect(()=>f.sql.prepare('UPDATE members SET hosted_epoch=0 WHERE user_id=?').run(f.targetId)).toThrow();await changeHostedMember(f.env,f.owner,await f.body('restore',['scorer']));
  for(const pair of [[null,1],[1,1],[2,2]])expect(()=>f.sql.prepare('INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) VALUES(?,?,?,?,?,?,0,?,?)').run(crypto.randomUUID(),'2099-01-01T00:00:00.000Z',crypto.randomUUID(),instant,instant,f.targetId,...pair)).toThrow();expect(()=>f.addSession()).not.toThrow();
 });
});

type LifecycleFixture=Awaited<ReturnType<typeof fixture>>;
function clubAuthorityFixture(f:LifecycleFixture,id='club-authority',change:Partial<ClubAuthorityDefinition>={},activated=true){
 const definition:ClubAuthorityDefinition={clubId:'club-'+id,userId:f.targetId,actions:['metadata','roster'],revoked:false,expiresAt:null,issuedSiteId:'workspace-site',issuedGeneration:1,...change};
 const head:ClubAuthority={id,...definition,revision:1,history:[{id:crypto.randomUUID(),version:1,at:new Date().toISOString(),actorId:f.owner.id,actorName:f.owner.name,reason:'Explicit synthetic club authority for lifecycle review',commandId:crypto.randomUUID(),requestHash:'b'.repeat(64),definition:structuredClone(definition)}]};
 const clubDefinition={name:'Synthetic '+id,active:true};f.seed('clubs',{id:definition.clubId,...clubDefinition,revision:1,history:[{...head.history[0],id:crypto.randomUUID(),commandId:crypto.randomUUID(),definition:clubDefinition}]});
 expect(clubAuthoritySchema.safeParse(head).success).toBe(true);f.seed('clubAuthorities',{...head});
 if(activated)f.sql.prepare('INSERT INTO club_authority_activations(generation,authority_id,authority_version) VALUES(1,?,1)').run(id);
 return head;
}
function readClubAuthority(f:LifecycleFixture,id:string):ClubAuthority {return clubAuthoritySchema.parse(JSON.parse(String(f.sql.prepare("SELECT body FROM aggregates WHERE generation=1 AND collection='clubAuthorities' AND id=?").get(id)!.body)));}
function clubActivation(f:LifecycleFixture,id:string):ClubAuthorityActivation|undefined {return f.sql.prepare('SELECT generation,authority_id authorityId,authority_version authorityVersion FROM club_authority_activations WHERE generation=1 AND authority_id=?').get(id) as unknown as ClubAuthorityActivation|undefined;}
function authorityIsActive(f:LifecycleFixture,head:ClubAuthority){return activeClubAuthority(head,{siteId:'workspace-site',generation:1,clubId:head.clubId,userId:f.targetId,action:'roster',at:new Date().toISOString()},clubActivation(f,head.id));}

describe('hosted membership changes include explicit club authority',()=>{
 it.each(['remove','roles'] as const)('%s revokes current club access with one attributed revision and preserves imported provenance',async action=>{
  const f=await fixture();f.seedScopes();const current=clubAuthorityFixture(f),second=clubAuthorityFixture(f,'second-club'),imported=clubAuthorityFixture(f,'imported',{issuedSiteId:'origin-site',issuedGeneration:44},false),historical=clubAuthorityFixture(f,'already-revoked',{revoked:true},false),unrelated=clubAuthorityFixture(f,'other-adult',{userId:f.owner.id});
  const historicalRow=f.sql.prepare("SELECT * FROM aggregates WHERE collection='clubAuthorities' AND id=?").get(historical.id),unrelatedRow=f.sql.prepare("SELECT * FROM aggregates WHERE collection='clubAuthorities' AND id=?").get(unrelated.id),activationBefore=f.sql.prepare('SELECT * FROM club_authority_activations ORDER BY authority_id').all();
  expect(authorityIsActive(f,current)).toBe(true);expect(authorityIsActive(f,imported)).toBe(false);const review=await reviewHostedMember(f.env,f.owner,f.targetId);expect(review.impact.clubAuthorityIds).toEqual([current.id,imported.id,second.id].sort());
  const command=await f.body(action,action==='roles'?['participant']:undefined),receipt=await changeHostedMember(f.env,f.owner,command);expect(receipt.impact.clubAuthorityIds).toEqual(review.impact.clubAuthorityIds);
  for(const original of [current,second,imported]){
   const next=readClubAuthority(f,original.id);expect(next).toMatchObject({id:original.id,clubId:original.clubId,userId:original.userId,issuedSiteId:original.issuedSiteId,issuedGeneration:original.issuedGeneration,actions:original.actions,revoked:true,revision:2});expect(next.history[0]).toEqual(original.history[0]);expect(validateClubAppend(original,next)).toEqual([]);expect(next.history[1]).toMatchObject({version:2,previousId:original.history[0].id,actorId:f.owner.id,actorName:f.owner.name,commandId:command.commandId,reason:command.reason,definition:{revoked:true,issuedSiteId:original.issuedSiteId,issuedGeneration:original.issuedGeneration}});expect(authorityIsActive(f,next)).toBe(false);
   const journal=f.sql.prepare("SELECT version,body FROM journal WHERE collection='clubAuthorities' AND entity_id=? ORDER BY seq").all(original.id);expect(journal.map(row=>row.version)).toEqual([1,2]);expect(JSON.parse(String(journal[0].body))).toEqual(original);expect(JSON.parse(String(journal[1].body))).toEqual(next);
  }
  expect(new Set([current,second,imported].map(head=>readClubAuthority(f,head.id).history[1].id)).size).toBe(3);expect(f.sql.prepare("SELECT * FROM aggregates WHERE collection='clubAuthorities' AND id=?").get(historical.id)).toEqual(historicalRow);expect(f.sql.prepare("SELECT * FROM aggregates WHERE collection='clubAuthorities' AND id=?").get(unrelated.id)).toEqual(unrelatedRow);
  expect(f.sql.prepare('SELECT * FROM club_authority_activations ORDER BY authority_id').all()).toEqual(activationBefore);expect(clubActivation(f,current.id)?.authorityVersion).toBe(1);expect(clubActivation(f,current.id)?.authorityVersion).not.toBe(readClubAuthority(f,current.id).revision);expect(clubActivation(f,imported.id)).toBeUndefined();
  const audit=JSON.parse(String(f.sql.prepare("SELECT after_json FROM audit WHERE kind=? ORDER BY rowid DESC LIMIT 1").get('hosted-member-'+action)!.after_json));expect(audit.clearedAccess.clubAuthorityIds).toEqual(receipt.impact.clubAuthorityIds);const after=f.snapshot();expect(await changeHostedMember(f.env,f.owner,command)).toEqual(receipt);expect(f.snapshot()).toEqual(after);
 });
 it('restores workspace membership without restoring, rewriting or activating revoked club permissions',async()=>{
  const f=await fixture(),current=clubAuthorityFixture(f),imported=clubAuthorityFixture(f,'imported',{issuedSiteId:'old-site',issuedGeneration:9},false),remove=await f.body();await changeHostedMember(f.env,f.owner,remove);
  const authorities=f.sql.prepare("SELECT * FROM aggregates WHERE collection='clubAuthorities' ORDER BY id").all(),history=f.sql.prepare("SELECT * FROM journal WHERE collection='clubAuthorities' ORDER BY seq").all(),activations=f.sql.prepare('SELECT * FROM club_authority_activations ORDER BY authority_id').all();
  expect((await reviewHostedMember(f.env,f.owner,f.targetId)).impact.clubAuthorityIds).toEqual([]);const receipt=await changeHostedMember(f.env,f.owner,await f.body('restore',['coach','scorer']));expect(receipt.member.active).toBe(true);expect(receipt.impact.clubAuthorityIds).toEqual([]);expect(f.sql.prepare("SELECT * FROM aggregates WHERE collection='clubAuthorities' ORDER BY id").all()).toEqual(authorities);expect(f.sql.prepare("SELECT * FROM journal WHERE collection='clubAuthorities' ORDER BY seq").all()).toEqual(history);expect(f.sql.prepare('SELECT * FROM club_authority_activations ORDER BY authority_id').all()).toEqual(activations);
  expect(authorityIsActive(f,readClubAuthority(f,current.id))).toBe(false);expect(authorityIsActive(f,readClubAuthority(f,imported.id))).toBe(false);const snapshot=f.snapshot();await changeHostedMember(f.env,f.owner,remove);expect(f.snapshot()).toEqual(snapshot);
 });
 it.each(Array.from({length:10},(_,index)=>index))('rolls back club history, activation and every member effect when lifecycle statement %i fails',async index=>{
  const f=await fixture();f.seedScopes();const head=clubAuthorityFixture(f),command=await f.body(),before=f.snapshot();f.control.failAt=index;await rejected(changeHostedMember(f.env,f.owner,command),503);expect(f.snapshot()).toEqual(before);expect(authorityIsActive(f,readClubAuthority(f,head.id))).toBe(true);f.control.failAt=-1;await changeHostedMember(f.env,f.owner,command);expect(authorityIsActive(f,readClubAuthority(f,head.id))).toBe(false);
 });
 it('rejects a stale review when new club access is granted after review without clearing any scope',async()=>{
  const f=await fixture(),command=await f.body();const head=clubAuthorityFixture(f),before=f.snapshot();await rejected(changeHostedMember(f.env,f.owner,command),409);expect(f.snapshot()).toEqual(before);expect(authorityIsActive(f,head)).toBe(true);
 });
 it('guards the reviewed authority aggregate version at the actual membership write',async()=>{
  const f=await fixture();f.seedScopes();const head=clubAuthorityFixture(f),command=await f.body();let raced:ReturnType<LifecycleFixture['snapshot']>|undefined;
  f.control.beforeBatch=()=>{f.sql.prepare("UPDATE aggregates SET version=version+1 WHERE collection='clubAuthorities' AND id=?").run(head.id);raced=f.snapshot();};await rejected(changeHostedMember(f.env,f.owner,command),409);expect(f.snapshot()).toEqual(raced);expect(f.sql.prepare('SELECT active,hosted_epoch FROM members WHERE user_id=?').get(f.targetId)).toEqual({active:1,hosted_epoch:0});expect(f.sql.prepare('SELECT * FROM session WHERE userId=?').get(f.targetId)).toBeDefined();
 });
 it('fails closed before revocation when any club authority has exhausted its complete history',async()=>{
  const f=await fixture();f.seedScopes();const head=clubAuthorityFixture(f),definition=head.history[0].definition,history=Array.from({length:200},(_,index)=>({...head.history[0],id:'club-revision-'+(index+1),version:index+1,...(index?{previousId:'club-revision-'+index}:{}),commandId:crypto.randomUUID(),definition:structuredClone(definition)})),full={...head,revision:200,history};expect(clubAuthoritySchema.safeParse(full).success).toBe(true);f.sql.prepare("UPDATE aggregates SET version=200,body=? WHERE collection='clubAuthorities' AND id=?").run(JSON.stringify(full),head.id);f.sql.prepare('UPDATE club_authority_activations SET authority_version=200 WHERE authority_id=?').run(head.id);
  const command=await f.body(),before=f.snapshot();await rejected(changeHostedMember(f.env,f.owner,command),409,'club authority history');expect(f.snapshot()).toEqual(before);expect(authorityIsActive(f,full)).toBe(true);
 });
});

function eventAuthorityFixture(f:LifecycleFixture,id='club-authority',change:Partial<EventAuthorityDefinition>={},activated=true){
 const definition:EventAuthorityDefinition={eventId:'club-'+id,userId:f.targetId,actions:['configure','register'],revoked:false,expiresAt:null,issuedSiteId:'workspace-site',issuedGeneration:1,...change};
 const head:EventAuthority={id,...definition,revision:1,history:[{id:crypto.randomUUID(),version:1,at:new Date().toISOString(),actorId:f.owner.id,actorName:f.owner.name,reason:'Explicit synthetic event authority for lifecycle review',commandId:crypto.randomUUID(),requestHash:'b'.repeat(64),definition:structuredClone(definition)}]};
 f.seed('events',{id:definition.eventId,name:'Synthetic '+id,date:'2027-01-15',timezone:'UTC',status:'draft',presetId:'test',presetVersion:1,recordPolicy:'single',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'});
 expect(eventAuthoritySchema.safeParse(head).success).toBe(true);f.seed('eventAuthorities',{...head});
 if(activated)f.sql.prepare('INSERT INTO event_authority_activations(generation,authority_id,authority_version) VALUES(1,?,1)').run(id);
 return head;
}
function readEventAuthority(f:LifecycleFixture,id:string):EventAuthority {return eventAuthoritySchema.parse(JSON.parse(String(f.sql.prepare("SELECT body FROM aggregates WHERE generation=1 AND collection='eventAuthorities' AND id=?").get(id)!.body)));}
function eventActivation(f:LifecycleFixture,id:string):EventAuthorityActivation|undefined {return f.sql.prepare('SELECT generation,authority_id authorityId,authority_version authorityVersion FROM event_authority_activations WHERE generation=1 AND authority_id=?').get(id) as unknown as EventAuthorityActivation|undefined;}
function eventAuthorityIsActive(f:LifecycleFixture,head:EventAuthority){return activeEventAuthority(head,{siteId:'workspace-site',generation:1,eventId:head.eventId,userId:f.targetId,action:'register',at:new Date().toISOString()},eventActivation(f,head.id));}

describe('hosted membership changes include explicit event authority',()=>{
 it('revokes club and event administration together without granting either again on restoration',async()=>{
  const f=await fixture(),club=clubAuthorityFixture(f),event=eventAuthorityFixture(f);
  const receipt=await changeHostedMember(f.env,f.owner,await f.body());
  expect(receipt.impact.clubAuthorityIds).toEqual([club.id]);expect(receipt.impact.eventAuthorityIds).toEqual([event.id]);
  expect(readClubAuthority(f,club.id).revoked).toBe(true);expect(readEventAuthority(f,event.id).revoked).toBe(true);
  await changeHostedMember(f.env,f.owner,await f.body('restore',['participant']));
  expect(authorityIsActive(f,readClubAuthority(f,club.id))).toBe(false);expect(eventAuthorityIsActive(f,readEventAuthority(f,event.id))).toBe(false);
 });
 it.each(['remove','roles'] as const)('%s revokes current event access with one attributed revision and preserves imported provenance',async action=>{
  const f=await fixture();f.seedScopes();const current=eventAuthorityFixture(f),second=eventAuthorityFixture(f,'second-club'),imported=eventAuthorityFixture(f,'imported',{issuedSiteId:'origin-site',issuedGeneration:44},false),historical=eventAuthorityFixture(f,'already-revoked',{revoked:true},false),unrelated=eventAuthorityFixture(f,'other-adult',{userId:f.owner.id});
  const historicalRow=f.sql.prepare("SELECT * FROM aggregates WHERE collection='eventAuthorities' AND id=?").get(historical.id),unrelatedRow=f.sql.prepare("SELECT * FROM aggregates WHERE collection='eventAuthorities' AND id=?").get(unrelated.id),activationBefore=f.sql.prepare('SELECT * FROM event_authority_activations ORDER BY authority_id').all();
  expect(eventAuthorityIsActive(f,current)).toBe(true);expect(eventAuthorityIsActive(f,imported)).toBe(false);const review=await reviewHostedMember(f.env,f.owner,f.targetId);expect(review.impact.eventAuthorityIds).toEqual([current.id,imported.id,second.id].sort());
  const command=await f.body(action,action==='roles'?['participant']:undefined),receipt=await changeHostedMember(f.env,f.owner,command);expect(receipt.impact.eventAuthorityIds).toEqual(review.impact.eventAuthorityIds);
  for(const original of [current,second,imported]){
   const next=readEventAuthority(f,original.id);expect(next).toMatchObject({id:original.id,eventId:original.eventId,userId:original.userId,issuedSiteId:original.issuedSiteId,issuedGeneration:original.issuedGeneration,actions:original.actions,revoked:true,revision:2});expect(next.history[0]).toEqual(original.history[0]);expect(validateEventAppend(original,next)).toEqual([]);expect(next.history[1]).toMatchObject({version:2,previousId:original.history[0].id,actorId:f.owner.id,actorName:f.owner.name,commandId:command.commandId,reason:command.reason,definition:{revoked:true,issuedSiteId:original.issuedSiteId,issuedGeneration:original.issuedGeneration}});expect(eventAuthorityIsActive(f,next)).toBe(false);
   const journal=f.sql.prepare("SELECT version,body FROM journal WHERE collection='eventAuthorities' AND entity_id=? ORDER BY seq").all(original.id);expect(journal.map(row=>row.version)).toEqual([1,2]);expect(JSON.parse(String(journal[0].body))).toEqual(original);expect(JSON.parse(String(journal[1].body))).toEqual(next);
  }
  expect(new Set([current,second,imported].map(head=>readEventAuthority(f,head.id).history[1].id)).size).toBe(3);expect(f.sql.prepare("SELECT * FROM aggregates WHERE collection='eventAuthorities' AND id=?").get(historical.id)).toEqual(historicalRow);expect(f.sql.prepare("SELECT * FROM aggregates WHERE collection='eventAuthorities' AND id=?").get(unrelated.id)).toEqual(unrelatedRow);
  expect(f.sql.prepare('SELECT * FROM event_authority_activations ORDER BY authority_id').all()).toEqual(activationBefore);expect(eventActivation(f,current.id)?.authorityVersion).toBe(1);expect(eventActivation(f,current.id)?.authorityVersion).not.toBe(readEventAuthority(f,current.id).revision);expect(eventActivation(f,imported.id)).toBeUndefined();
  const audit=JSON.parse(String(f.sql.prepare("SELECT after_json FROM audit WHERE kind=? ORDER BY rowid DESC LIMIT 1").get('hosted-member-'+action)!.after_json));expect(audit.clearedAccess.eventAuthorityIds).toEqual(receipt.impact.eventAuthorityIds);const after=f.snapshot();expect(await changeHostedMember(f.env,f.owner,command)).toEqual(receipt);expect(f.snapshot()).toEqual(after);
 });
 it('restores workspace membership without restoring, rewriting or activating revoked event permissions',async()=>{
  const f=await fixture(),current=eventAuthorityFixture(f),imported=eventAuthorityFixture(f,'imported',{issuedSiteId:'old-site',issuedGeneration:9},false),remove=await f.body();await changeHostedMember(f.env,f.owner,remove);
  const authorities=f.sql.prepare("SELECT * FROM aggregates WHERE collection='eventAuthorities' ORDER BY id").all(),history=f.sql.prepare("SELECT * FROM journal WHERE collection='eventAuthorities' ORDER BY seq").all(),activations=f.sql.prepare('SELECT * FROM event_authority_activations ORDER BY authority_id').all();
  expect((await reviewHostedMember(f.env,f.owner,f.targetId)).impact.eventAuthorityIds).toEqual([]);const receipt=await changeHostedMember(f.env,f.owner,await f.body('restore',['coach','scorer']));expect(receipt.member.active).toBe(true);expect(receipt.impact.eventAuthorityIds).toEqual([]);expect(f.sql.prepare("SELECT * FROM aggregates WHERE collection='eventAuthorities' ORDER BY id").all()).toEqual(authorities);expect(f.sql.prepare("SELECT * FROM journal WHERE collection='eventAuthorities' ORDER BY seq").all()).toEqual(history);expect(f.sql.prepare('SELECT * FROM event_authority_activations ORDER BY authority_id').all()).toEqual(activations);
  expect(eventAuthorityIsActive(f,readEventAuthority(f,current.id))).toBe(false);expect(eventAuthorityIsActive(f,readEventAuthority(f,imported.id))).toBe(false);const snapshot=f.snapshot();await changeHostedMember(f.env,f.owner,remove);expect(f.snapshot()).toEqual(snapshot);
 });
 it.each(Array.from({length:10},(_,index)=>index))('rolls back event history, activation and every member effect when lifecycle statement %i fails',async index=>{
  const f=await fixture();f.seedScopes();const head=eventAuthorityFixture(f),command=await f.body(),before=f.snapshot();f.control.failAt=index;await rejected(changeHostedMember(f.env,f.owner,command),503);expect(f.snapshot()).toEqual(before);expect(eventAuthorityIsActive(f,readEventAuthority(f,head.id))).toBe(true);f.control.failAt=-1;await changeHostedMember(f.env,f.owner,command);expect(eventAuthorityIsActive(f,readEventAuthority(f,head.id))).toBe(false);
 });
 it('rejects a stale review when new event access is granted after review without clearing any scope',async()=>{
  const f=await fixture(),command=await f.body();const head=eventAuthorityFixture(f),before=f.snapshot();await rejected(changeHostedMember(f.env,f.owner,command),409);expect(f.snapshot()).toEqual(before);expect(eventAuthorityIsActive(f,head)).toBe(true);
 });
 it('guards the reviewed authority aggregate version at the actual membership write',async()=>{
  const f=await fixture();f.seedScopes();const head=eventAuthorityFixture(f),command=await f.body();let raced:ReturnType<LifecycleFixture['snapshot']>|undefined;
  f.control.beforeBatch=()=>{f.sql.prepare("UPDATE aggregates SET version=version+1 WHERE collection='eventAuthorities' AND id=?").run(head.id);raced=f.snapshot();};await rejected(changeHostedMember(f.env,f.owner,command),409);expect(f.snapshot()).toEqual(raced);expect(f.sql.prepare('SELECT active,hosted_epoch FROM members WHERE user_id=?').get(f.targetId)).toEqual({active:1,hosted_epoch:0});expect(f.sql.prepare('SELECT * FROM session WHERE userId=?').get(f.targetId)).toBeDefined();
 });
 it('fails closed before revocation when any event authority has exhausted its complete history',async()=>{
  const f=await fixture();f.seedScopes();const head=eventAuthorityFixture(f),definition=head.history[0].definition,history=Array.from({length:200},(_,index)=>({...head.history[0],id:'club-revision-'+(index+1),version:index+1,...(index?{previousId:'club-revision-'+index}:{}),commandId:crypto.randomUUID(),definition:structuredClone(definition)})),full={...head,revision:200,history};expect(eventAuthoritySchema.safeParse(full).success).toBe(true);f.sql.prepare("UPDATE aggregates SET version=200,body=? WHERE collection='eventAuthorities' AND id=?").run(JSON.stringify(full),head.id);f.sql.prepare('UPDATE event_authority_activations SET authority_version=200 WHERE authority_id=?').run(head.id);
  const command=await f.body(),before=f.snapshot();await rejected(changeHostedMember(f.env,f.owner,command),409,'event authority history');expect(f.snapshot()).toEqual(before);expect(eventAuthorityIsActive(f,full)).toBe(true);
 });
});

async function ownershipFixture(){
 const f=await fixture();await changeHostedMember(f.env,f.owner,await f.body('roles',['admin','coach']));f.addSession();f.seedScopes();
 const review=await reviewHostedOwnership(f.env,f.owner,f.targetId),value={version:1 as const,commandId:crypto.randomUUID(),workspaceId:review.review.workspaceId,siteId:review.review.siteId,generation:review.review.generation,issuer:review.from.issuer,fromSubject:review.from.subject,fromUserId:review.from.userId,toSubject:review.to.subject,toUserId:review.to.userId,expectedOwnerEpoch:review.from.epoch,expectedTargetEpoch:review.to.epoch,expectedRevision:review.review.revision,reviewHash:review.review.reviewHash,reason:'The existing administrator takes responsibility for this workspace'};
 const reservation:HostedOwnershipReservation={...value,id:crypto.randomUUID(),requestHash:await hash(JSON.stringify(value)),createdAt:new Date().toISOString()};f.control.batches=0;f.control.lengths=[];return {...f,ownership:reservation};
}

describe('atomic local ownership outcomes for a recoverable directory saga',()=>{
 it('moves only current ownership, preserves enrollment and access history, fences both accounts and returns one historical receipt',async()=>{
  const f=await ownershipFixture(),enrollment=f.sql.prepare('SELECT * FROM hosted_enrollments').all(),identities=f.sql.prepare('SELECT * FROM hosted_identities ORDER BY user_id').all(),aggregates=f.sql.prepare('SELECT * FROM aggregates ORDER BY collection,id').all();
  expect(await readHostedOwnershipOutcome(f.env,f.ownership)).toBeNull();const receipt=await transferHostedOwner(f.env,f.owner,f.ownership);
  expect(receipt).toMatchObject({version:1,reservationId:f.ownership.id,fromUserId:f.owner.id,toUserId:f.targetId,fromSubject:'owner-subject',toSubject:f.actor.subject,generation:1});expect(receipt.revision).toBe(f.sql.prepare('SELECT revision FROM site').get()!.revision);
  expect(f.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.targetId);expect(f.sql.prepare('SELECT active,roles,hosted_epoch FROM members WHERE user_id=?').get(f.owner.id)).toEqual({active:1,roles:'["admin"]',hosted_epoch:2});expect(f.sql.prepare('SELECT active,roles,hosted_epoch FROM members WHERE user_id=?').get(f.targetId)).toEqual({active:1,roles:'["admin","coach"]',hosted_epoch:2});expect(count(f.sql,'session')).toBe(0);
  expect(f.sql.prepare('SELECT * FROM hosted_enrollments').all()).toEqual(enrollment);expect(f.sql.prepare('SELECT * FROM hosted_identities ORDER BY user_id').all()).toEqual(identities);expect(f.sql.prepare('SELECT * FROM aggregates ORDER BY collection,id').all()).toEqual(aggregates);
  const before=f.snapshot();expect(await transferHostedOwner(f.env,f.owner,f.ownership)).toEqual(receipt);expect(await readHostedOwnershipOutcome(f.env,f.ownership)).toEqual({status:'transferred',receipt});expect(await cancelHostedOwnership(f.env,f.ownership)).toEqual({status:'transferred',receipt});expect(f.snapshot()).toEqual(before);
  f.addSession(f.targetId,'new-owner-session');const newOwner={id:f.targetId,name:f.actor.name,email:f.actor.email,roles:['admin','coach'] as User['roles'],sessionId:'new-owner-session'};expect((await listHostedMembers(f.env,newOwner)).ownerId).toBe(f.targetId);await rejected(listHostedMembers(f.env,f.owner),403);
 });
 it.each(Array.from({length:9},(_,index)=>index))('rolls back transfer statement %i without changing owner, clock, sessions or provenance',async index=>{
  const f=await ownershipFixture(),before=f.snapshot();f.control.failAt=index;await rejected(transferHostedOwner(f.env,f.owner,f.ownership),503);expect(f.snapshot()).toEqual(before);f.control.failAt=-1;expect((await transferHostedOwner(f.env,f.owner,f.ownership)).toUserId).toBe(f.targetId);
 });
 it.each(Array.from({length:5},(_,index)=>index))('rolls back cancellation statement %i without falsely releasing its reservation',async index=>{
  const f=await ownershipFixture(),before=f.snapshot();f.control.failAt=index;await rejected(cancelHostedOwnership(f.env,f.ownership),503);expect(f.snapshot()).toEqual(before);f.control.failAt=-1;expect((await cancelHostedOwnership(f.env,f.ownership)).status).toBe('cancelled');
 });
 it('persists a cancellation tombstone before a delayed transfer and never writes a second outcome',async()=>{
  const f=await ownershipFixture(),receipt=await cancelHostedOwnership(f.env,f.ownership),before=f.snapshot();expect(receipt.status).toBe('cancelled');expect(await cancelHostedOwnership(f.env,f.ownership)).toEqual(receipt);await rejected(transferHostedOwner(f.env,f.owner,f.ownership),409,'cancelled');expect(f.snapshot()).toEqual(before);expect(f.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.owner.id);
 });
 it('makes concurrent cancellation and transfer select exactly one immutable outcome',async()=>{
  const f=await ownershipFixture(),results=await Promise.allSettled([transferHostedOwner(f.env,f.owner,f.ownership),cancelHostedOwnership(f.env,f.ownership)]),outcome=await readHostedOwnershipOutcome(f.env,f.ownership);expect(outcome).not.toBeNull();expect(count(f.sql,'hosted_owner_transfers')).toBe(1);expect(results.some(result=>result.status==='fulfilled')).toBe(true);expect(f.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(outcome!.status==='transferred'?f.targetId:f.owner.id);
 });
 it('recovers committed transfer and cancellation after response loss without a still-valid workspace owner session',async()=>{
  const f=await ownershipFixture();f.control.loseResponse=true;await rejected(transferHostedOwner(f.env,f.owner,f.ownership),503);f.control.loseResponse=false;expect(count(f.sql,'session')).toBe(0);const before=f.snapshot();expect((await readHostedOwnershipOutcome(f.env,f.ownership))?.status).toBe('transferred');expect((await transferHostedOwner(f.env,f.owner,f.ownership)).toUserId).toBe(f.targetId);expect(f.snapshot()).toEqual(before);
  const g=await ownershipFixture();g.control.loseResponse=true;await rejected(cancelHostedOwnership(g.env,g.ownership),503);g.control.loseResponse=false;const after=g.snapshot();expect((await cancelHostedOwnership(g.env,g.ownership)).status).toBe('cancelled');expect(g.snapshot()).toEqual(after);
 });
 it.each(['owner','owner-epoch','owner-binding','target-role','target-epoch','target-binding','target-active','target-admission','target-account','generation','revision','session'])('rechecks transfer %s at the actual transaction',async change=>{
  const f=await ownershipFixture();f.control.beforeBatch=()=>{
   if(change==='owner')f.sql.prepare('UPDATE workspace_owners SET user_id=?').run(f.targetId);
   if(change==='owner-epoch'||change==='target-epoch'){f.sql.exec('UPDATE hosted_membership_clock SET epoch=2');f.sql.prepare('UPDATE members SET hosted_epoch=2 WHERE user_id=?').run(change==='owner-epoch'?f.owner.id:f.targetId);}
   if(change==='owner-binding')f.sql.prepare('UPDATE hosted_identities SET subject=? WHERE user_id=?').run('new-subject',f.owner.id);
   if(change==='target-role')f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('["coach"]',f.targetId);
   if(change==='target-binding')f.sql.prepare('UPDATE hosted_identities SET subject=? WHERE user_id=?').run('new-subject',f.targetId);
   if(change==='target-active')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.targetId);
   if(change==='target-admission')f.sql.exec('DELETE FROM hosted_member_admissions');if(change==='target-account')f.sql.prepare('DELETE FROM account WHERE userId=?').run(f.targetId);
   if(change==='generation')f.sql.exec('UPDATE site SET generation=2');if(change==='revision')f.sql.exec('UPDATE site SET revision=revision+1');if(change==='session')f.sql.prepare('DELETE FROM session WHERE userId=?').run(f.owner.id);
  };
  await rejected(transferHostedOwner(f.env,f.owner,f.ownership),409);expect(count(f.sql,'hosted_owner_transfers')).toBe(0);
 });
 it('lets a durable cancellation retire stale generation, but never lets that old transfer commit',async()=>{
  const f=await ownershipFixture();f.sql.exec('UPDATE site SET generation=2');expect((await cancelHostedOwnership(f.env,f.ownership)).receipt.generation).toBe(1);await rejected(transferHostedOwner(f.env,f.owner,f.ownership),409,'cancelled');expect(f.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.owner.id);
 });
 it('refuses unbound reservations and changed recovery content without mutations',async()=>{
  const f=await ownershipFixture(),before=f.snapshot();for(const patch of [{workspaceId:'other'},{issuer:'https://other.test'},{reason:'Changed'},{requestHash:'0'.repeat(64)}])await rejected(transferHostedOwner(f.env,f.owner,{...f.ownership,...patch}),409);expect(f.snapshot()).toEqual(before);
  await cancelHostedOwnership(f.env,f.ownership);await rejected(readHostedOwnershipOutcome(f.env,{...f.ownership,createdAt:'2099-01-01T00:00:00.000Z'}),409);
 });
});
