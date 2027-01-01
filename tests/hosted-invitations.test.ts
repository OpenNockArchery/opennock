import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {acceptHostedInvitation,createHostedInvitation,listHostedInvitations,reviewHostedInvitation,revokeHostedInvitation,type HostedInvitationInput,type HostedInvitationReservation} from '../src/server/hosted-invitations';
import {enrollHostedOwner} from '../src/server/hosted-enrollment';
import {HostedEnrollmentError,HOSTED_PROVIDER_ID,type HostedActor,type WorkspaceReservation} from '../src/server/hosted-contract';
import {hash,type Env} from '../src/server/db';
import type {User} from '../src/domain/types';

const databases:DatabaseSync[]=[],instant=1_800_000_000_000;
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(instant);});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});
async function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql','0003_auth_admission.sql','0004_hosted_enrollment.sql','0005_hosted_auth.sql','0006_hosted_revocation.sql','0007_hosted_invitations.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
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
 const owner:User={id:crypto.randomUUID(),email:'owner@example.test',name:'Owner',roles:['admin']},origin='https://workspace.invites.test',issuer='https://identity.invites.test';
 sql.prepare('UPDATE site SET site_id=?').run('workspace-site');
 const r:WorkspaceReservation={version:1,id:crypto.randomUUID(),commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),workspaceId:'workspace',origin,siteId:'workspace-site',generation:1,userId:owner.id,issuer,subject:'owner-subject',workspaceName:'Workspace',ownerName:owner.name,ownerEmail:owner.email,providerId:HOSTED_PROVIDER_ID,createdAt:new Date().toISOString()};await enrollHostedOwner(db,r);control.batches=0;control.lengths=[];
 const env={DB:db,EVIDENCE:{},BETTER_AUTH_SECRET:'synthetic-secret-for-testing-only',APP_ENV:'production',APP_ORIGIN:origin,WORKSPACE_SITE_ID:r.siteId,HOSTED_ISSUER:issuer,HOSTED_CLIENT_ID:'synthetic-client',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:r.workspaceId,HOSTED_WORKSPACE_NAME:'Workspace'} as Env;
 const actor:HostedActor={issuer,subject:'invited-subject',email:'invited@example.test',name:'Verified invited account',emailVerified:true};
 const input:HostedInvitationInput={commandId:crypto.randomUUID(),token:crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-',''),email:actor.email,name:'Invited by organizer',roles:['scorer']};
 const reservation:HostedInvitationReservation={issuer,subject:actor.subject,origin,workspaceId:r.workspaceId,siteId:r.siteId,userId:crypto.randomUUID(),invitationId:input.commandId,generation:1};
 const snapshot=()=>Object.fromEntries(['site','user','account','members','aggregates','journal','audit','mutations','workspace_owners','hosted_identities','hosted_invitations','hosted_invitation_commands','hosted_member_admissions','session'].map(table=>[table,sql.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
 const invite=()=>createHostedInvitation(env,owner,input),accept=()=>acceptHostedInvitation(env,actor,input.token,reservation);
 return {sql,db,env,owner,actor,input,reservation,control,snapshot,invite,accept};
}
async function rejected(promise:Promise<unknown>,status:number,message?:string){const error=await promise.then(()=>null,error=>error);expect(error).toBeInstanceOf(HostedEnrollmentError);expect(error.status).toBe(status);if(message)expect(error.message).toContain(message);expect(error.message).not.toMatch(/private synthetic|CHECK constraint|UNIQUE constraint/);}
const count=(sql:DatabaseSync,table:string)=>Number(sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n);

describe('hosted invitation capabilities and audited administration',()=>{
 it('stores only the token hash, fixes a seven-day expiry and audits the exact canonical roles',async()=>{
  const f=await fixture(),value=await f.invite();expect(value).toMatchObject({id:f.input.commandId,generation:1,email:f.actor.email,name:f.input.name,roles:['scorer'],status:'pending',expiresAt:new Date(instant+7*86400000).toISOString()});
  expect(f.sql.prepare('SELECT token_hash FROM hosted_invitations').get()!.token_hash).toBe(await hash(f.input.token));expect(JSON.stringify(f.snapshot())).not.toContain(f.input.token);
  expect(f.sql.prepare('SELECT kind FROM audit ORDER BY rowid DESC LIMIT 1').get()!.kind).toBe('hosted-invitation-created');expect(count(f.sql,'members')).toBe(1);expect(count(f.sql,'workspace_owners')).toBe(1);expect(count(f.sql,'session')).toBe(0);
  const before=f.snapshot();expect(await f.invite()).toEqual(value);expect(f.snapshot()).toEqual(before);
 });
 it('rejects malformed tokens, duplicate roles, unknown fields and changed command content without writes',async()=>{
  const f=await fixture();for(const patch of [{token:'weak'},{roles:['scorer','scorer']},{actorId:f.owner.id},{email:'bad'}]){const before=f.snapshot();await rejected(createHostedInvitation(f.env,f.owner,{...f.input,...patch} as HostedInvitationInput),400);expect(f.snapshot()).toEqual(before);}
  await f.invite();const before=f.snapshot();await rejected(createHostedInvitation(f.env,f.owner,{...f.input,roles:['admin']}),409);await rejected(createHostedInvitation(f.env,f.owner,{...f.input,commandId:crypto.randomUUID()}),409);expect(f.snapshot()).toEqual(before);
 });
 it.each(Array.from({length:5},(_,index)=>index))('rolls back invitation creation when transaction statement %i fails',async index=>{
  const f=await fixture(),before=f.snapshot();f.control.failAt=index;await rejected(f.invite(),503);expect(f.snapshot()).toEqual(before);f.control.failAt=-1;expect((await f.invite()).status).toBe('pending');
 });
 it.each(Array.from({length:6},(_,index)=>index))('rolls back invitation revocation when transaction statement %i fails',async index=>{
  const f=await fixture();await f.invite();const before=f.snapshot(),command={commandId:crypto.randomUUID(),invitationId:f.input.commandId};f.control.failAt=index;await rejected(revokeHostedInvitation(f.env,f.owner,command),503);expect(f.snapshot()).toEqual(before);f.control.failAt=-1;expect((await revokeHostedInvitation(f.env,f.owner,command)).status).toBe('revoked');
 });
 it.each(['inactive','roles','session','revision'])('rechecks admin %s at the actual create write',async change=>{
  const f=await fixture(),user={...f.owner,sessionId:'admin-session'};f.sql.prepare('INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId,hostedLogoutVersion) VALUES(?,?,?,?,?,?,0)').run(user.sessionId,'2099-01-01T00:00:00.000Z','admin-token',instant,instant,user.id);
  f.control.beforeBatch=()=>{if(change==='inactive')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(user.id);if(change==='roles')f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('["scorer"]',user.id);if(change==='session')f.sql.exec('DELETE FROM session');if(change==='revision')f.sql.exec('UPDATE site SET revision=revision+1');};
  await rejected(createHostedInvitation(f.env,user,f.input),409);expect(count(f.sql,'hosted_invitations')).toBe(0);expect(count(f.sql,'audit')).toBe(1);
 });
 it('paginates bounded metadata without tokens and requires a fresh active administrator',async()=>{
  const f=await fixture();for(let i=0;i<3;i++)await createHostedInvitation(f.env,f.owner,{...f.input,commandId:crypto.randomUUID(),token:String(i).repeat(64)});
  const first=await listHostedInvitations(f.env,f.owner,{limit:2}),next=await listHostedInvitations(f.env,f.owner,{limit:2,cursor:first.nextCursor});expect(first.invitations).toHaveLength(2);expect(next.invitations).toHaveLength(1);expect(new Set([...first.invitations,...next.invitations].map(value=>value.id)).size).toBe(3);expect(next.nextCursor).toBeUndefined();expect(JSON.stringify(first)).not.toContain('token');
  f.sql.exec('UPDATE members SET active=0');await rejected(listHostedInvitations(f.env,f.owner),403);
 });
 it('revokes with exact command receipts, blocks acceptance, and preserves all membership',async()=>{
  const f=await fixture();await f.invite();const command={commandId:crypto.randomUUID(),invitationId:f.input.commandId},result=await revokeHostedInvitation(f.env,f.owner,command),before=f.snapshot();expect(result.status).toBe('revoked');expect(await revokeHostedInvitation(f.env,f.owner,command)).toEqual(result);expect(f.snapshot()).toEqual(before);await rejected(f.accept(),403);
  await rejected(revokeHostedInvitation(f.env,f.owner,{...command,invitationId:crypto.randomUUID()}),409);expect(count(f.sql,'members')).toBe(1);
 });
});

describe('explicit hosted member acceptance',()=>{
 it('atomically admits one verified subject using the reserved local ID, never a profile, owner, guardian or scoring grant',async()=>{
  const f=await fixture();await f.invite();const review=await reviewHostedInvitation(f.env,f.actor,f.input.token);expect(review).toMatchObject({alreadyAccepted:false,invitation:{generation:1}});expect(review.existingUserId).toBeUndefined();const receipt=await f.accept();
  expect(receipt).toEqual({version:1,invitationId:f.input.commandId,workspaceId:'workspace',siteId:'workspace-site',generation:1,userId:f.reservation.userId,issuer:f.actor.issuer,subject:f.actor.subject,acceptedAt:new Date(instant).toISOString(),revision:5});
  expect(f.sql.prepare('SELECT name,email,emailVerified FROM user WHERE id=?').get(receipt.userId)).toEqual({name:f.actor.name,email:f.actor.email,emailVerified:1});
  expect(f.sql.prepare('SELECT roles,active FROM members WHERE user_id=?').get(receipt.userId)).toEqual({roles:'["scorer"]',active:1});expect(count(f.sql,'workspace_owners')).toBe(1);expect(count(f.sql,'session')).toBe(0);
  expect(f.sql.prepare("SELECT COUNT(*) n FROM aggregates WHERE collection<>'identities'").get()!.n).toBe(0);
  expect(f.sql.prepare('SELECT providerId,accountId,password,accessToken,refreshToken,idToken FROM account WHERE userId=?').get(receipt.userId)).toEqual({providerId:HOSTED_PROVIDER_ID,accountId:f.actor.subject,password:null,accessToken:null,refreshToken:null,idToken:null});
  const row=f.sql.prepare('SELECT * FROM hosted_member_admissions').get()!;expect(JSON.parse(String(row.receipt))).toEqual(receipt);expect(row.mutation_id).toBe(f.sql.prepare("SELECT mutation_id FROM journal WHERE entity_id=? ORDER BY seq DESC LIMIT 1").get(receipt.userId)!.mutation_id);expect(JSON.stringify(f.snapshot())).not.toContain(f.input.token);
 });
 it.each(Array.from({length:12},(_,index)=>index))('rolls back every acceptance effect when statement %i fails and permits exact retry',async index=>{
  const f=await fixture();await f.invite();const before=f.snapshot();f.control.failAt=index;await rejected(f.accept(),503);expect(f.snapshot()).toEqual(before);f.control.failAt=-1;expect((await f.accept()).userId).toBe(f.reservation.userId);
 });
 it.each([0,6,11])('refuses failed batch result %i with no acknowledgement',async index=>{
  const f=await fixture();await f.invite();const before=f.snapshot();f.control.unsuccessfulAt=index;await rejected(f.accept(),503);expect(f.snapshot()).toEqual(before);
 });
 it('recovers a lost or truncated commit receipt without regranting removed membership',async()=>{
  const f=await fixture();await f.invite();f.control.loseResponse=true;await rejected(f.accept(),503);f.control.loseResponse=false;f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.reservation.userId);const before=f.snapshot(),receipt=await f.accept();expect(receipt.userId).toBe(f.reservation.userId);expect(f.snapshot()).toEqual(before);
  const g=await fixture();await g.invite();g.control.truncate=true;await rejected(g.accept(),503);g.control.truncate=false;expect((await g.accept()).userId).toBe(g.reservation.userId);expect(count(g.sql,'hosted_member_admissions')).toBe(1);
 });
 it('rechecks the current generation before returning a just-committed receipt',async()=>{
  const f=await fixture();await f.invite();f.control.afterBatch=()=>f.sql.exec('UPDATE site SET generation=2');await rejected(f.accept(),403);expect(count(f.sql,'hosted_member_admissions')).toBe(1);expect(f.sql.prepare('SELECT generation FROM hosted_member_admissions').get()!.generation).toBe(1);
 });
 it('coalesces simultaneous exact accepts into one immutable identity receipt',async()=>{
  const f=await fixture();await f.invite();const results=await Promise.all(Array.from({length:15},()=>f.accept()));expect(new Set(results.map(value=>JSON.stringify(value))).size).toBe(1);expect(count(f.sql,'hosted_member_admissions')).toBe(1);expect(count(f.sql,'members')).toBe(2);expect(count(f.sql,'user')).toBe(2);expect(f.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='hosted-invitation-accepted'").get()!.n).toBe(1);
 });
 it('allows only one verified subject to consume an invitation even when their verified emails match',async()=>{
  const f=await fixture();await f.invite();const subjects=Array.from({length:8},(_,index)=>({...f.actor,subject:`competing-subject-${index}`})),results=await Promise.allSettled(subjects.map(actor=>acceptHostedInvitation(f.env,actor,f.input.token,{...f.reservation,subject:actor.subject,userId:crypto.randomUUID()})));
  expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);expect(count(f.sql,'hosted_member_admissions')).toBe(1);expect(count(f.sql,'members')).toBe(2);expect(count(f.sql,'user')).toBe(2);
  const winner=results.findIndex(result=>result.status==='fulfilled'),loser=subjects.find(actor=>actor.subject!==subjects[winner].subject)!;await rejected(reviewHostedInvitation(f.env,loser,f.input.token),403);
 });
 it.each(['unverified','issuer','email','subject','generation','invitation','origin','local-id'])('rejects mismatched %s identity or internal reservation without writes',async change=>{
  const f=await fixture();await f.invite();const before=f.snapshot(),actor={...f.actor},reservation={...f.reservation};if(change==='unverified')actor.emailVerified=false;if(change==='issuer')actor.issuer='https://wrong.test';if(change==='email')actor.email='other@example.test';if(change==='subject')reservation.subject='wrong';if(change==='generation')reservation.generation=2;if(change==='invitation')reservation.invitationId=crypto.randomUUID();if(change==='origin')reservation.origin='https://wrong.test';if(change==='local-id')reservation.userId=f.owner.id;
  await rejected(acceptHostedInvitation(f.env,actor,f.input.token,reservation),['unverified','issuer','email'].includes(change)?403:409);expect(f.snapshot()).toEqual(before);
 });
 it.each(['expires','revoked','generation','creator','revision'])('guards %s changes between acceptance review and transaction',async change=>{
  const f=await fixture();await f.invite();f.control.beforeBatch=()=>{if(change==='expires')f.sql.exec("UPDATE hosted_invitations SET expires_at='2000-01-01T00:00:00.000Z'");if(change==='revoked')f.sql.exec("UPDATE hosted_invitations SET revoked_at='2026-01-01T00:00:00.000Z'");if(change==='generation')f.sql.exec('UPDATE site SET generation=generation+1');if(change==='creator')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.owner.id);if(change==='revision')f.sql.exec('UPDATE site SET revision=revision+1');};
  await rejected(f.accept(),409);expect(count(f.sql,'members')).toBe(1);expect(count(f.sql,'hosted_member_admissions')).toBe(0);
 });
 it('retains historical accepted status and original receipt after expiry, while refusing generation changes',async()=>{
  const f=await fixture();await f.invite();const receipt=await f.accept(),current=f.snapshot();vi.setSystemTime(instant+7*86400000);expect(await f.accept()).toEqual(receipt);expect((await reviewHostedInvitation(f.env,f.actor,f.input.token)).invitation.status).toBe('accepted');expect(f.snapshot()).toEqual(current);
  await rejected(revokeHostedInvitation(f.env,f.owner,{commandId:crypto.randomUUID(),invitationId:f.input.commandId}),409,'already accepted');expect(f.snapshot()).toEqual(current);
  f.sql.exec('UPDATE site SET generation=2');await rejected(f.accept(),403);
 });
 it('refuses expired pending invitations and never appends commands for repeated revoked-token retirement',async()=>{
  const f=await fixture();await f.invite();const command={commandId:crypto.randomUUID(),invitationId:f.input.commandId};await revokeHostedInvitation(f.env,f.owner,command);const before=f.snapshot();
  for(let i=0;i<5;i++)expect((await revokeHostedInvitation(f.env,f.owner,{...command,commandId:crypto.randomUUID()})).status).toBe('revoked');expect(f.snapshot()).toEqual(before);await rejected(f.accept(),403);
  const g=await fixture();await g.invite();vi.setSystemTime(instant+7*86400000);const expired=g.snapshot();await rejected(g.accept(),403);await rejected(revokeHostedInvitation(g.env,g.owner,{commandId:crypto.randomUUID(),invitationId:g.input.commandId}),409,'expired');expect(g.snapshot()).toEqual(expired);
 });
 it('preserves an existing non-UUID hosted local user ID',async()=>{
  const f=await fixture();f.reservation.userId='stable-existing-auth-id';await f.invite();const first=await f.accept();expect(first.userId).toBe('stable-existing-auth-id');
  const input={...f.input,commandId:crypto.randomUUID(),token:'d'.repeat(64)};await createHostedInvitation(f.env,f.owner,input);expect((await reviewHostedInvitation(f.env,f.actor,input.token)).existingUserId).toBe(first.userId);expect((await acceptHostedInvitation(f.env,f.actor,input.token,{...f.reservation,invitationId:input.commandId})).userId).toBe(first.userId);expect(count(f.sql,'user')).toBe(2);
 });
 it('never matches an existing local account by email',async()=>{
  const f=await fixture();await f.invite();f.sql.prepare('INSERT INTO user(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,?,?)').run(crypto.randomUUID(),'Unrelated local identity',f.actor.email,instant,instant);const before=f.snapshot();await rejected(f.accept(),409,'different account with your email');expect(f.snapshot()).toEqual(before);
 });
 it('reuses only the exact active binding with unchanged roles and refuses inactive membership restoration',async()=>{
  const f=await fixture();await f.invite();await f.accept();const newInput={...f.input,commandId:crypto.randomUUID(),token:'b'.repeat(64)};await createHostedInvitation(f.env,f.owner,newInput);expect((await reviewHostedInvitation(f.env,f.actor,newInput.token)).existingUserId).toBe(f.reservation.userId);
  const reservation={...f.reservation,invitationId:newInput.commandId};await acceptHostedInvitation(f.env,f.actor,newInput.token,reservation);expect(count(f.sql,'user')).toBe(2);expect(count(f.sql,'workspace_owners')).toBe(1);
  const adminInvite={...f.input,commandId:crypto.randomUUID(),token:'c'.repeat(64),roles:['admin'] as HostedInvitationInput['roles']};await createHostedInvitation(f.env,f.owner,adminInvite);await rejected(reviewHostedInvitation(f.env,f.actor,adminInvite.token),409,'already a member');
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.reservation.userId);await rejected(reviewHostedInvitation(f.env,f.actor,adminInvite.token),409,'access was removed');expect(f.sql.prepare('SELECT roles,active FROM members WHERE user_id=?').get(f.reservation.userId)).toEqual({roles:'["scorer"]',active:0});
 });
});
