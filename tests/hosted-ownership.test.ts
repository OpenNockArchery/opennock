import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {completeHostedOwnership,listHostedOwnership,listRecentHostedOwnership,readHostedOwnership,reserveHostedOwnership,HOSTED_OWNERSHIP_LIMIT,HOSTED_WORKSPACE_OWNERSHIP_LIMIT,type HostedOwnershipRecord,type HostedOwnershipRequest} from '../src/server/hosted-ownership';
import {provisionWorkspace,registerWorkspaceSlot,reserveWorkspace,type DirectoryContext} from '../src/server/hosted-directory';
import {enrollHostedOwner} from '../src/server/hosted-enrollment';
import {reserveHostedMembership} from '../src/server/hosted-memberships';
import {createHostedInvitation,acceptHostedInvitation} from '../src/server/hosted-invitations';
import {cancelHostedOwnership,readHostedOwnershipOutcome,reviewHostedOwnership,transferHostedOwner,type HostedOwnershipReservation} from '../src/server/hosted-member-lifecycle';
import type {HostedActor} from '../src/server/hosted-contract';
import type {Env} from '../src/server/db';
import type {User} from '../src/domain/types';

const databases:DatabaseSync[]=[],instant=1_800_000_000_000,issuer='https://identity.ownership.test';
const actor:HostedActor={issuer,subject:'original-owner',name:'Original owner',email:'owner@example.test',emailVerified:true};
const recipient:HostedActor={issuer,subject:'next-owner',name:'Next owner',email:'next@example.test',emailVerified:true};
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(instant);});
afterEach(()=>{vi.useRealTimers();for(const db of databases.splice(0))db.close();});
function database(identity:boolean){
 const sql=new DatabaseSync(':memory:');databases.push(sql);const path=new URL(identity?'../identity-migrations/':'../migrations/',import.meta.url);
 for(const file of readdirSync(path).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL(file,path),'utf8'));
 const control={failAt:-1,drop:false,truncate:false,unsuccessful:false,failRead:false,batches:0,beforeBatch:undefined as undefined|(()=>Promise<void>)};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n)}};}
  async first(){if(control.failRead)throw Error('private synthetic ownership failure');return sql.prepare(this.query).get(...this.values)??null;}
  async all(){if(control.failRead)throw Error('private synthetic ownership failure');return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){control.batches++;if(control.beforeBatch){const hook=control.beforeBatch;control.beforeBatch=undefined;await hook();}sql.exec('BEGIN');let committed=false;try{
  const result=statements.map((s,i)=>{if(i===control.failAt)throw Error('private synthetic ownership batch');return s.execute();});sql.exec('COMMIT');committed=true;
  if(control.drop)throw Error('private synthetic lost response');if(control.unsuccessful)result[0].success=false;return control.truncate?result.slice(1):result;
 }catch(error){if(!committed)sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 return {sql,db,control};
}
function session(local:ReturnType<typeof database>,userId:string):User{
 const row=local.sql.prepare('SELECT u.id,u.name,u.email,m.roles,m.hosted_epoch FROM user u JOIN members m ON m.user_id=u.id WHERE u.id=?').get(userId)!;
 const sessionId=crypto.randomUUID();local.sql.prepare('INSERT INTO session(id,token,userId,createdAt,updatedAt,expiresAt,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) VALUES(?,?,?,?,?,?,0,?,(SELECT generation FROM site))').run(sessionId,sessionId,userId,new Date(instant).toISOString(),new Date(instant).toISOString(),new Date(instant+900000).toISOString(),row.hosted_epoch!);
 const user:User={id:String(row.id),name:String(row.name),email:String(row.email),roles:JSON.parse(String(row.roles))};Object.defineProperty(user,'sessionId',{value:sessionId});return user;
}
async function fixture(quota=3,sharedDirectory?:ReturnType<typeof database>,label='a'){
 const directory=sharedDirectory??database(true),local=database(false),ctx:DirectoryContext={db:directory.db,issuer,local:false,maxOwnedWorkspaces:quota};
 const workspaceId='club-'+label,siteId='site-'+label,origin='https://club-'+label+'.ownership.test';local.sql.prepare('UPDATE site SET site_id=?').run(siteId);
 await registerWorkspaceSlot(ctx,{id:workspaceId,siteId,origin,generation:1});
 const initial=await provisionWorkspace(ctx,actor,{commandId:crypto.randomUUID(),name:'Synthetic club'},r=>enrollHostedOwner(local.db,r));
 const env={DB:local.db,BETTER_AUTH_SECRET:'synthetic-only-secret'.repeat(3),APP_ENV:'production',APP_ORIGIN:origin,WORKSPACE_SITE_ID:siteId,HOSTED_ISSUER:issuer,HOSTED_CLIENT_ID:'client',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:workspaceId,HOSTED_WORKSPACE_NAME:'Synthetic club'} as Env;
 const owner=session(local,initial.reservation.userId),token='a'.repeat(64),invitation=await createHostedInvitation(env,owner,{commandId:crypto.randomUUID(),token,name:recipient.name,email:recipient.email,roles:['admin']});
 const index=await reserveHostedMembership(ctx,recipient,{workspaceId});await acceptHostedInvitation(env,recipient,token,{...index,invitationId:invitation.id,generation:1});
 const reviewed=await reviewHostedOwnership(env,owner,index.userId);
 const input:HostedOwnershipRequest={commandId:crypto.randomUUID(),workspaceId,siteId,generation:1,fromUserId:owner.id,toSubject:recipient.subject,toUserId:index.userId,expectedOwnerEpoch:reviewed.from.epoch,expectedTargetEpoch:reviewed.to.epoch,expectedRevision:reviewed.review.revision,reviewHash:reviewed.review.reviewHash,reason:'Explicit reviewed owner transfer'};
 const reserve=()=>reserveHostedOwnership(ctx,actor,input);
 const projection=()=>directory.sql.prepare('SELECT * FROM directory_owners WHERE workspace_id=?').get(workspaceId);
 const histories=()=>({initial:directory.sql.prepare('SELECT * FROM directory_enrollments').all(),local:local.sql.prepare('SELECT * FROM hosted_enrollments').all()});
 const usage=(subject:string)=>directory.sql.prepare("SELECT (SELECT COUNT(*) FROM directory_enrollments WHERE issuer=? AND subject=? AND receipt IS NULL)+(SELECT COUNT(*) FROM directory_owners WHERE issuer=? AND subject=?)+(SELECT COUNT(*) FROM directory_ownership_transfers WHERE issuer=? AND to_subject=? AND status='reserved') AS n").get(issuer,subject,issuer,subject,issuer,subject)!.n;
 return {directory,local,ctx,env,initial,owner,index,input,reserve,projection,histories,usage};
}
function reservation(record:HostedOwnershipRecord):HostedOwnershipReservation{return record.reservation;}
async function rejects(promise:Promise<unknown>,status:number){const error=await promise.then(()=>null,error=>error);expect(error).toMatchObject({status});expect(String(error)).not.toContain('private synthetic');}

describe('recoverable hosted ownership directory',()=>{
 it('backfills current owners from original active enrollments without changing the retained reservation',()=>{
  const sql=new DatabaseSync(':memory:');databases.push(sql);sql.exec(readFileSync(new URL('../identity-migrations/0001_workspace_directory.sql',import.meta.url),'utf8'));
  const r={id:crypto.randomUUID(),userId:'legacy-stable-owner'},receipt={activatedAt:new Date(instant).toISOString()},before=JSON.stringify(r);
  sql.prepare("INSERT INTO directory_workspaces(id,origin,site_id,generation,state,reservation_id) VALUES('legacy','https://legacy.ownership.test','legacy-site',1,'active',?)").run(r.id);
  sql.prepare("INSERT INTO directory_enrollments(id,issuer,subject,command_id,request_hash,workspace_id,reservation,receipt,created_at) VALUES(?,?,?,?,?,'legacy',?,?,?)").run(r.id,issuer,actor.subject,crypto.randomUUID(),'a'.repeat(64),before,JSON.stringify(receipt),receipt.activatedAt);
  sql.exec(readFileSync(new URL('../identity-migrations/0005_workspace_ownership.sql',import.meta.url),'utf8'));
  expect(sql.prepare('SELECT * FROM directory_owners').get()).toEqual({workspace_id:'legacy',issuer,subject:actor.subject,user_id:r.userId,version:1,updated_at:receipt.activatedAt});expect(sql.prepare('SELECT reservation FROM directory_enrollments').get()!.reservation).toBe(before);
 });
 it('indexes initial activation and reserves one stable transfer/target quota for concurrent exact commands',async()=>{
  const f=await fixture(),before=f.histories();expect(f.projection()).toMatchObject({subject:actor.subject,user_id:f.owner.id,version:1});expect(f.usage(actor.subject)).toBe(1);expect(f.usage(recipient.subject)).toBe(0);
  const records=await Promise.all(Array.from({length:20},()=>f.reserve()));expect(new Set(records.map(r=>JSON.stringify(r))).size).toBe(1);
  expect(f.directory.sql.prepare('SELECT COUNT(*) n FROM directory_ownership_transfers').get()!.n).toBe(1);expect(f.usage(recipient.subject)).toBe(1);expect(f.histories()).toEqual(before);expect(f.local.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.owner.id);
  expect(await listHostedOwnership(f.ctx,actor)).toEqual([records[0]]);expect(await readHostedOwnership(f.ctx,recipient,f.input.commandId)).toBeNull();
  expect(()=>f.directory.sql.exec("UPDATE directory_ownership_transfers SET to_subject='changed'")).toThrow('immutable');expect(()=>f.directory.sql.exec('DELETE FROM directory_ownership_transfers')).toThrow('retained');
 });
 it('recovers a real workspace commit with a lost response, then a lost directory completion, without rewriting enrollment or authority',async()=>{
  const f=await fixture(1),record=await f.reserve(),r=reservation(record),before=f.histories();f.local.control.drop=true;
  await rejects(transferHostedOwner(f.env,f.owner,r),503);f.local.control.drop=false;
  const outcome=await readHostedOwnershipOutcome(f.env,r);expect(outcome?.status).toBe('transferred');expect(f.local.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.index.userId);
  expect(f.projection()!.subject).toBe(actor.subject);expect(f.usage(actor.subject)).toBe(1);expect(f.usage(recipient.subject)).toBe(1);
  f.directory.control.drop=true;await rejects(completeHostedOwnership(f.ctx,actor,r.id,outcome!),503);f.directory.control.drop=false;
  const completed=await completeHostedOwnership(f.ctx,actor,r.id,(await readHostedOwnershipOutcome(f.env,r))!);expect(completed.status).toBe('transferred');expect(await f.reserve()).toEqual(completed);
  expect(f.projection()).toMatchObject({subject:recipient.subject,user_id:f.index.userId,version:2});expect(f.usage(actor.subject)).toBe(0);expect(f.usage(recipient.subject)).toBe(1);expect(f.histories()).toEqual(before);
  expect(f.local.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='hosted-ownership-transferred'").get()!.n).toBe(1);expect(f.local.sql.prepare('SELECT roles,active FROM members ORDER BY user_id').all()).toEqual([{roles:'["admin"]',active:1},{roles:'["admin"]',active:1}]);
  await registerWorkspaceSlot(f.ctx,{id:'club-b',siteId:'site-b',origin:'https://club-b.ownership.test',generation:1});
  await rejects(reserveWorkspace(f.ctx,recipient,{commandId:crypto.randomUUID(),name:'Over quota'}),503);expect((await reserveWorkspace(f.ctx,actor,{commandId:crypto.randomUUID(),name:'Released quota'})).status).toBe('reserved');
 });
 it('requires a durable local cancellation tombstone and defeats a transfer already waiting to commit',async()=>{
  const f=await fixture(),r=reservation(await f.reserve());expect(await readHostedOwnershipOutcome(f.env,r)).toBeNull();
  await rejects(completeHostedOwnership(f.ctx,actor,r.id,null as never),409);expect(f.usage(recipient.subject)).toBe(1);
  f.local.control.beforeBatch=async()=>{const outcome=await cancelHostedOwnership(f.env,r);expect(outcome.status).toBe('cancelled');};
  await rejects(transferHostedOwner(f.env,f.owner,r),409);const outcome=(await readHostedOwnershipOutcome(f.env,r))!;
  expect((await completeHostedOwnership(f.ctx,actor,r.id,outcome)).status).toBe('cancelled');expect(f.usage(recipient.subject)).toBe(0);expect(f.projection()!.subject).toBe(actor.subject);
  await rejects(transferHostedOwner(f.env,f.owner,r),409);expect((await f.reserve()).status).toBe('cancelled');expect(await listHostedOwnership(f.ctx,actor)).toEqual([]);
 });
 it('finalizes a winning local transfer when cancellation arrives after the commit',async()=>{
  const f=await fixture(),r=reservation(await f.reserve()),receipt=await transferHostedOwner(f.env,f.owner,r),outcome=await cancelHostedOwnership(f.env,r);
  expect(outcome).toEqual({status:'transferred',receipt});expect((await completeHostedOwnership(f.ctx,actor,r.id,outcome)).status).toBe('transferred');expect(f.projection()!.subject).toBe(recipient.subject);
 });
 it('discovers only the initiating account’s latest 50 terminal outcomes in stable creation order without rewriting provenance',async()=>{
  const f=await fixture(),before=f.histories(),completed:HostedOwnershipRecord[]=[];
  // Real reservations and local cancellation receipts, with tied timestamps,
  // establish both the recovery bound and the deterministic ID tie-breaker.
  for(let index=0;index<55;index++){
   vi.setSystemTime(instant+Math.floor(index/3)*1000);
   const record=await reserveHostedOwnership(f.ctx,actor,{...f.input,commandId:crypto.randomUUID()}),r=record.reservation;
   completed.push(await completeHostedOwnership(f.ctx,actor,r.id,await cancelHostedOwnership(f.env,r)));
  }
  vi.setSystemTime(instant+20_000);const pending=await reserveHostedOwnership(f.ctx,actor,{...f.input,commandId:crypto.randomUUID()});
  const ordered=[...completed].sort((a,b)=>b.reservation.createdAt.localeCompare(a.reservation.createdAt)||(a.reservation.id>b.reservation.id?-1:1)).slice(0,50);
  expect(await listRecentHostedOwnership(f.ctx,actor)).toEqual(ordered);expect(await listRecentHostedOwnership(f.ctx,actor)).toEqual(ordered);
  expect(await listHostedOwnership(f.ctx,actor)).toEqual([pending]);expect(await listRecentHostedOwnership(f.ctx,recipient)).toEqual([]);
  await rejects(listRecentHostedOwnership(f.ctx,{...actor,emailVerified:false}),403);
  expect(f.histories()).toEqual(before);expect(f.projection()!.subject).toBe(actor.subject);
  // The same bounded listing verifies retained immutable transfer receipts too.
  await completeHostedOwnership(f.ctx,actor,pending.reservation.id,await cancelHostedOwnership(f.env,pending.reservation));
  const reviewed=await reviewHostedOwnership(f.env,f.owner,f.index.userId),transfer=await reserveHostedOwnership(f.ctx,actor,{...f.input,commandId:crypto.randomUUID(),expectedRevision:reviewed.review.revision,reviewHash:reviewed.review.reviewHash});
  const terminal=await completeHostedOwnership(f.ctx,actor,transfer.reservation.id,{status:'transferred',receipt:await transferHostedOwner(f.env,f.owner,transfer.reservation)});
  const recent=await listRecentHostedOwnership(f.ctx,actor);expect(recent).toHaveLength(50);expect(recent).toContainEqual(terminal);expect(await listRecentHostedOwnership(f.ctx,recipient)).toEqual([]);expect(f.histories()).toEqual(before);
 });
 it('fails closed when recent terminal provenance is corrupted or the history query fails',async()=>{
  const f=await fixture(),record=await f.reserve(),r=record.reservation;await completeHostedOwnership(f.ctx,actor,r.id,await cancelHostedOwnership(f.env,r));
  f.directory.control.failRead=true;await rejects(listRecentHostedOwnership(f.ctx,actor),503);f.directory.control.failRead=false;
  f.directory.sql.exec('DROP TRIGGER directory_ownership_immutable');f.directory.sql.prepare("UPDATE directory_ownership_transfers SET outcome=json_set(outcome,'$.receipt.siteId','wrong') WHERE id=?").run(r.id);
  await rejects(listRecentHostedOwnership(f.ctx,actor),503);
 });
 it('charges pending initial reservations against incoming transfer quota and admits no partial transfer',async()=>{
  const f=await fixture(1);await registerWorkspaceSlot(f.ctx,{id:'pending',siteId:'site-pending',origin:'https://pending.ownership.test',generation:1});
  await reserveWorkspace(f.ctx,recipient,{commandId:crypto.randomUUID(),name:'Pending owned club'});await rejects(f.reserve(),503);
  expect(await listHostedOwnership(f.ctx,actor)).toEqual([]);expect(f.local.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.owner.id);
 });
 it('charges incoming transfers against initial reservation quota and accepts only one competing transfer per workspace',async()=>{
  const f=await fixture(1),inputs=Array.from({length:20},()=>({...f.input,commandId:crypto.randomUUID()}));
  const results=await Promise.allSettled(inputs.map(input=>reserveHostedOwnership(f.ctx,actor,input)));expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
  await registerWorkspaceSlot(f.ctx,{id:'new',siteId:'site-new',origin:'https://new.ownership.test',generation:1});await rejects(reserveWorkspace(f.ctx,recipient,{commandId:crypto.randomUUID(),name:'Over incoming quota'}),503);expect(f.usage(recipient.subject)).toBe(1);
 });
 it('serializes incoming quota across two independent workspaces and does not partially grant the losing transfer',async()=>{
  const a=await fixture(),b=await fixture(3,a.directory,'b');a.ctx.maxOwnedWorkspaces=1;b.ctx.maxOwnedWorkspaces=1;
  const results=await Promise.allSettled([a.reserve(),b.reserve()]);expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);expect(results.filter(result=>result.status==='rejected')).toHaveLength(1);
  expect(a.usage(recipient.subject)).toBe(1);expect(a.directory.sql.prepare("SELECT COUNT(*) n FROM directory_ownership_transfers WHERE status='reserved'").get()!.n).toBe(1);
  for(const f of [a,b])expect(f.local.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.owner.id);
 });
 it('supports transfer back to the original stable owner without creating a counterfeit member enrollment',async()=>{
  const f=await fixture(1),first=reservation(await f.reserve());await completeHostedOwnership(f.ctx,actor,first.id,{status:'transferred',receipt:await transferHostedOwner(f.env,f.owner,first)});
  const nextOwner=session(f.local,f.index.userId),review=await reviewHostedOwnership(f.env,nextOwner,f.owner.id);
  const input={...f.input,commandId:crypto.randomUUID(),fromUserId:f.index.userId,toSubject:actor.subject,toUserId:f.owner.id,expectedOwnerEpoch:review.from.epoch,expectedTargetEpoch:review.to.epoch,expectedRevision:review.review.revision,reviewHash:review.review.reviewHash};
  const second=reservation(await reserveHostedOwnership(f.ctx,recipient,input));await completeHostedOwnership(f.ctx,recipient,second.id,{status:'transferred',receipt:await transferHostedOwner(f.env,nextOwner,second)});
  expect(f.projection()).toMatchObject({subject:actor.subject,user_id:f.owner.id,version:3});expect(f.usage(actor.subject)).toBe(1);expect(f.usage(recipient.subject)).toBe(0);expect(f.local.sql.prepare('SELECT COUNT(*) n FROM hosted_enrollments').get()!.n).toBe(1);expect(f.local.sql.prepare('SELECT COUNT(*) n FROM hosted_member_admissions').get()!.n).toBe(1);
 });
 it.each([0,1])('rolls back directory reservation at statement %i without retaining capacity',async index=>{
  const f=await fixture();f.directory.control.failAt=index;await rejects(f.reserve(),503);expect(f.usage(recipient.subject)).toBe(0);expect(f.directory.sql.prepare("SELECT entries FROM directory_ownership_capacity WHERE scope='global'").get()!.entries).toBe(0);
 });
 it.each([0,1,2])('rolls back finalization at statement %i and recovers the original local receipt',async index=>{
  const f=await fixture(),r=reservation(await f.reserve()),receipt=await transferHostedOwner(f.env,f.owner,r);f.directory.control.failAt=index;await rejects(completeHostedOwnership(f.ctx,actor,r.id,{status:'transferred',receipt}),503);
  expect(f.projection()!.subject).toBe(actor.subject);expect((await readHostedOwnership(f.ctx,actor,f.input.commandId))!.status).toBe('reserved');f.directory.control.failAt=-1;
  expect((await completeHostedOwnership(f.ctx,actor,r.id,{status:'transferred',receipt})).status).toBe('transferred');expect(f.projection()!.version).toBe(2);
 });
 it.each(['drop','truncate','unsuccessful'] as const)('does not acknowledge %s reservation response and safely recovers one retained command',async fault=>{
  const f=await fixture();f.directory.control[fault]=true;await rejects(f.reserve(),503);f.directory.control[fault]=false;const record=await f.reserve();expect(record.status).toBe('reserved');expect(f.usage(recipient.subject)).toBe(1);expect(f.directory.sql.prepare("SELECT entries FROM directory_ownership_capacity WHERE scope='global'").get()!.entries).toBe(1);
 });
 it.each(['truncate','unsuccessful'] as const)('does not acknowledge %s finalization response and replays its exact committed outcome',async fault=>{
  const f=await fixture(),r=reservation(await f.reserve()),outcome=await cancelHostedOwnership(f.env,r);f.directory.control[fault]=true;await rejects(completeHostedOwnership(f.ctx,actor,r.id,outcome),503);f.directory.control[fault]=false;
  const record=await completeHostedOwnership(f.ctx,actor,r.id,outcome);expect(record.status).toBe('cancelled');expect(f.usage(recipient.subject)).toBe(0);
 });
 it.each(['reason','target','revision','generation','review'] as const)('rejects changed %s under an existing command',async field=>{
  const f=await fixture(),original=await f.reserve(),input={...f.input};if(field==='reason')input.reason='Changed reason';if(field==='target')input.toSubject='different-subject';if(field==='revision')input.expectedRevision++;if(field==='generation')input.generation++;if(field==='review')input.reviewHash='b'.repeat(64);
  await rejects(reserveHostedOwnership(f.ctx,actor,input),409);expect(await f.reserve()).toEqual(original);
 });
 it('rejects unverified/spoofed actors and mismatched target/site/local bindings without reserving authority',async()=>{
  const f=await fixture();for(const bad of [{...actor,emailVerified:false},{...actor,issuer:'https://other.test'}])await rejects(reserveHostedOwnership(f.ctx,bad,f.input),403);
  for(const input of [{...f.input,siteId:'wrong'},{...f.input,toUserId:'wrong'},{...f.input,toSubject:'wrong'},{...f.input,fromUserId:'wrong'}])await rejects(reserveHostedOwnership(f.ctx,actor,input),503);
  await rejects(reserveHostedOwnership(f.ctx,recipient,f.input),409);expect(await listHostedOwnership(f.ctx,actor)).toEqual([]);
 });
 it('rejects mismatched outcomes and binds recovery to the initiating verified account',async()=>{
  const f=await fixture(),r=reservation(await f.reserve()),receipt=await transferHostedOwner(f.env,f.owner,r);
  for(const altered of [{...receipt,reservationId:crypto.randomUUID()},{...receipt,siteId:'wrong'},{...receipt,toSubject:'other'},{...receipt,revision:r.expectedRevision},{...receipt,generation:2}])await rejects(completeHostedOwnership(f.ctx,actor,r.id,{status:'transferred',receipt:altered}),409);
  await rejects(completeHostedOwnership(f.ctx,recipient,r.id,{status:'transferred',receipt}),403);expect(f.projection()!.subject).toBe(actor.subject);
  await completeHostedOwnership(f.ctx,actor,r.id,{status:'transferred',receipt});
  await rejects(completeHostedOwnership(f.ctx,actor,r.id,{status:'cancelled',receipt:{version:1,reservationId:r.id,workspaceId:r.workspaceId,siteId:r.siteId,generation:r.generation,fromUserId:r.fromUserId,toUserId:r.toUserId,cancelledAt:new Date(instant).toISOString()}}),409);
 });
 it('retains capacity at each bound while exact pending replay remains available',async()=>{
  const f=await fixture(),first=await f.reserve();f.directory.sql.prepare("UPDATE directory_ownership_capacity SET entries=? WHERE scope='global'").run(HOSTED_OWNERSHIP_LIMIT);
  expect(await f.reserve()).toEqual(first);const outcome=await cancelHostedOwnership(f.env,first.reservation);await completeHostedOwnership(f.ctx,actor,first.reservation.id,outcome);
  await rejects(reserveHostedOwnership(f.ctx,actor,{...f.input,commandId:crypto.randomUUID()}),503);
  f.directory.sql.prepare("UPDATE directory_ownership_capacity SET entries=1 WHERE scope='global'").run();f.directory.sql.prepare("UPDATE directory_ownership_capacity SET entries=? WHERE scope='workspace'").run(HOSTED_WORKSPACE_OWNERSHIP_LIMIT);
  await rejects(reserveHostedOwnership(f.ctx,actor,{...f.input,commandId:crypto.randomUUID()}),503);expect(f.usage(recipient.subject)).toBe(0);
 });
 it('fails closed on corrupted reservation/catalog/history and sanitized dependency failures',async()=>{
  const f=await fixture(),record=await f.reserve();f.directory.control.failRead=true;await rejects(readHostedOwnership(f.ctx,actor,f.input.commandId),503);f.directory.control.failRead=false;
  f.directory.sql.exec('DROP TRIGGER directory_ownership_immutable');f.directory.sql.prepare("UPDATE directory_ownership_transfers SET reservation=json_set(reservation,'$.reason','changed after reservation') WHERE id=?").run(record.reservation.id);
  await rejects(readHostedOwnership(f.ctx,actor,f.input.commandId),503);await rejects(listHostedOwnership(f.ctx,actor),503);
 });
 it('cancels a stale-generation transfer durably without changing current authority or reviving the old command',async()=>{
  const f=await fixture(),r=reservation(await f.reserve());f.local.sql.exec('UPDATE site SET generation=generation+1');const outcome=await cancelHostedOwnership(f.env,r);
  expect((await completeHostedOwnership(f.ctx,actor,r.id,outcome)).status).toBe('cancelled');await rejects(transferHostedOwner(f.env,f.owner,r),409);expect(f.projection()!.subject).toBe(actor.subject);expect(f.usage(recipient.subject)).toBe(0);
 });
});
