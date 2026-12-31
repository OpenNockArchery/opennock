import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {reserveHostedMembership,listHostedMembershipsForSubject,HOSTED_MEMBERSHIP_LIMIT,HOSTED_WORKSPACE_MEMBERSHIP_LIMIT,HOSTED_SUBJECT_MEMBERSHIP_LIMIT} from '../src/server/hosted-memberships';
import {registerWorkspaceSlot,reserveWorkspace,completeWorkspaceReservation,type DirectoryContext} from '../src/server/hosted-directory';
import type {HostedActor} from '../src/server/hosted-contract';

const databases:DatabaseSync[]=[],issuer='https://identity.memberships.test';
const actor:HostedActor={issuer,subject:'synthetic-member',name:'Synthetic Member',email:'member@example.test',emailVerified:true};
afterEach(()=>{for(const sql of databases.splice(0))sql.close();});
function fixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_workspace_directory.sql','0004_workspace_memberships.sql','0005_workspace_ownership.sql'])sql.exec(readFileSync(new URL('../identity-migrations/'+file,import.meta.url),'utf8'));
 const control={failAt:-1,loseResponse:false,truncate:false,unsuccessful:false,failRead:false,unsuccessfulRead:false,batches:0};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n)}};}
  async all(){if(control.failRead)throw Error('synthetic-private-database-failure');return {...this.execute(),success:!control.unsuccessfulRead};}
  async run(){return this.execute();}
  async first(column?:string){const row=this.execute().results[0];return column?row?.[column]??null:row??null;}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){control.batches++;sql.exec('BEGIN');let committed=false;try{const result=statements.map((s,index)=>{if(index===control.failAt)throw Error('synthetic-private-batch-failure');return s.execute();});sql.exec('COMMIT');committed=true;if(control.loseResponse)throw Error('synthetic-private-lost-response');if(control.unsuccessful)result[0].success=false;return control.truncate?result.slice(1):result;}catch(error){if(!committed)sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 const ctx:DirectoryContext={db,issuer,local:false,maxOwnedWorkspaces:1000};
 const active=(workspaceId='alpha')=>{sql.prepare("INSERT INTO directory_workspaces(id,origin,site_id,generation,state,reservation_id) VALUES(?,?,?,1,'active',?)").run(workspaceId,'https://'+workspaceId+'.memberships.test','site-'+workspaceId,'reservation-'+workspaceId);};
 const rows=()=>sql.prepare('SELECT * FROM directory_memberships ORDER BY issuer,subject,workspace_id').all();
 const counters=()=>sql.prepare('SELECT * FROM directory_membership_capacity ORDER BY scope,identity').all();
 const seed=(subject:string,workspaceId:string,userId=crypto.randomUUID())=>{sql.prepare('INSERT INTO directory_memberships(issuer,subject,workspace_id,site_id,origin,user_id,created_at) VALUES(?,?,?,?,?,?,?)').run(issuer,subject,workspaceId,'site-'+workspaceId,'https://'+workspaceId+'.memberships.test',userId,new Date().toISOString());};
 return {sql,db,ctx,control,active,rows,counters,seed};
}
async function failure(value:Promise<unknown>,status:number,reason='unavailable'){
 const error=await value.then(()=>null,error=>error);expect(error).toMatchObject({status,reason});expect(String(error)).not.toContain('synthetic-private');
}

describe('durable hosted member directory index',()=>{
 it('fixes one local identity before admission, including twenty concurrent retries and changed display profile',async()=>{
  const f=fixture();f.active();const records=await Promise.all(Array.from({length:20},()=>reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'})));
  expect(new Set(records.map(record=>JSON.stringify(record))).size).toBe(1);expect(records[0]).toMatchObject({issuer,subject:actor.subject,workspaceId:'alpha',siteId:'site-alpha',origin:'https://alpha.memberships.test'});
  expect(records[0].userId).toMatch(/^[a-f0-9-]{36}$/);expect(f.rows()).toHaveLength(1);
  const before=f.rows();expect(await reserveHostedMembership(f.ctx,{...actor,email:'changed@example.test',name:'Renamed'},{workspaceId:'alpha'})).toEqual(records[0]);expect(f.rows()).toEqual(before);
  expect(f.counters().map(row=>row.entries)).toEqual([1,1,1]);
 });
 it('preserves a server-proven existing local user ID and rejects rebinding, including replay after membership removal',async()=>{
  const f=fixture();f.active();const record=await reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha',existingUserId:'old-local-id'}),before=f.rows();
  expect(record.userId).toBe('old-local-id');expect(await reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'})).toEqual(record);
  await failure(reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha',existingUserId:'another-local-id'}),409,'command-conflict');expect(f.rows()).toEqual(before);
  // There is deliberately no local authority mirror or active flag here. A
  // removed membership cannot be reactivated by an exact directory replay.
  expect(await listHostedMembershipsForSubject(f.ctx,actor)).toEqual([record]);expect(f.sql.prepare("SELECT name FROM sqlite_master WHERE name IN ('members','user','hosted_identities','hosted_member_admissions')").all()).toEqual([]);
 });
 it('does not merge subjects sharing email and does not share local IDs across workspaces',async()=>{
  const f=fixture();f.active('alpha');f.active('beta');const first=await reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'}),second=await reserveHostedMembership(f.ctx,{...actor,subject:'different-subject'},{workspaceId:'alpha'}),third=await reserveHostedMembership(f.ctx,actor,{workspaceId:'beta'});
  expect(new Set([first.userId,second.userId,third.userId]).size).toBe(3);expect(await listHostedMembershipsForSubject(f.ctx,actor)).toEqual([first,third]);
  await failure(reserveHostedMembership(f.ctx,{...actor,subject:'third-subject'},{workspaceId:'alpha',existingUserId:first.userId}),503,'capacity');expect(f.rows()).toHaveLength(3);
 });
 it('retains exact owner enrollment records and indexes their existing local ID without creating another owner',async()=>{
  const f=fixture();await registerWorkspaceSlot(f.ctx,{id:'alpha',origin:'https://alpha.memberships.test',siteId:'site-alpha',generation:1});const commandId=crypto.randomUUID(),owner=await reserveWorkspace(f.ctx,actor,{commandId,name:'Alpha'}),r=owner.reservation;
  await completeWorkspaceReservation(f.ctx,actor,commandId,{version:1,reservationId:r.id,workspaceId:r.workspaceId,siteId:r.siteId,generation:r.generation,userId:r.userId,activatedAt:new Date().toISOString(),revision:2});
  const before=f.sql.prepare('SELECT * FROM directory_enrollments').all();const index=await reserveHostedMembership(f.ctx,actor,{workspaceId:r.workspaceId,existingUserId:r.userId});
  expect(index.userId).toBe(r.userId);expect(f.sql.prepare('SELECT * FROM directory_enrollments').all()).toEqual(before);
 });
 it('lists pending indexes for logout without requiring a verified email, while reservation requires a verified exact issuer',async()=>{
  const f=fixture();f.active();const record=await reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'});
  const unverified={...actor,emailVerified:false};expect(await listHostedMembershipsForSubject(f.ctx,unverified)).toEqual([record]);
  for(const changed of [{...actor,emailVerified:false},{...actor,issuer:'https://other.test'},{...actor,subject:''}])await failure(reserveHostedMembership(f.ctx,changed,{workspaceId:'alpha'}),403,'identity-required');
  await failure(listHostedMembershipsForSubject(f.ctx,{issuer:'https://other.test',subject:actor.subject}),403,'identity-required');expect(f.rows()).toHaveLength(1);
 });
 it.each([0,1])('rolls back every inserted index and capacity counter when statement %i fails',async failAt=>{
  const f=fixture();f.active();const before=f.counters();f.control.failAt=failAt;await failure(reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'}),503);expect(f.rows()).toEqual([]);expect(f.counters()).toEqual(before);f.control.failAt=-1;
  expect((await reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'})).userId).toBeTruthy();expect(f.rows()).toHaveLength(1);
 });
 it.each(['loseResponse','truncate','unsuccessful'] as const)('recovers the original reserved identity after %s without another counter increment',async kind=>{
  const f=fixture();f.active();f.control[kind]=true;await failure(reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'}),503);const before=f.rows(),counters=f.counters();expect(before).toHaveLength(1);f.control[kind]=false;
  expect((await reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'})).userId).toBe(before[0].user_id);expect(f.rows()).toEqual(before);expect(f.counters()).toEqual(counters);
 });
 it('rejects unknown, inactive and caller-supplied catalog identities without allocating an index',async()=>{
  const f=fixture();await registerWorkspaceSlot(f.ctx,{id:'alpha',origin:'https://alpha.memberships.test',siteId:'site-alpha',generation:1});
  for(const workspaceId of ['missing','alpha'])await failure(reserveHostedMembership(f.ctx,actor,{workspaceId}),503,'capacity');
  for(const extra of [{workspaceId:'alpha',origin:'https://other.test'},{workspaceId:'alpha',siteId:'other'},{workspaceId:'alpha',existingUserId:''},{workspaceId:'',userId:'caller-chosen'}])await failure(reserveHostedMembership(f.ctx,actor,extra),400,'invalid-request');expect(f.rows()).toEqual([]);
 });
 it.each(['catalog-site','catalog-origin','catalog-state','malformed-user','malformed-date','missing-catalog'] as const)('fails closed on %s corruption instead of silently selecting or hiding another binding',async kind=>{
  const f=fixture();f.active();await reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'});f.sql.exec('DROP TRIGGER directory_membership_immutable');
  if(kind==='catalog-site')f.sql.exec("UPDATE directory_workspaces SET site_id='changed-site'");
  if(kind==='catalog-origin')f.sql.exec("UPDATE directory_workspaces SET origin='https://changed.test'");
  if(kind==='catalog-state')f.sql.exec("UPDATE directory_workspaces SET state='reserved'");
  if(kind==='malformed-user')f.sql.exec("UPDATE directory_memberships SET user_id=''");
  if(kind==='malformed-date')f.sql.exec("UPDATE directory_memberships SET created_at='not-a-date'");
  if(kind==='missing-catalog'){f.sql.exec('PRAGMA foreign_keys=OFF');f.sql.exec('DELETE FROM directory_workspaces');}
  await failure(listHostedMembershipsForSubject(f.ctx,actor),503);await failure(reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'}),503);
 });
 it('sanitizes failed/unsuccessful listing and has immutable index rows',async()=>{
  const f=fixture();f.active();await reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'});expect(()=>f.sql.exec("UPDATE directory_memberships SET user_id='changed'")).toThrow('immutable');
  f.control.failRead=true;await failure(listHostedMembershipsForSubject(f.ctx,actor),503);f.control.failRead=false;f.control.unsuccessfulRead=true;await failure(listHostedMembershipsForSubject(f.ctx,actor),503);
 });
 it('enforces the global cap atomically while exact prior reservations remain readable',async()=>{
  const f=fixture();for(let index=0;index<5;index++)f.active('workspace-'+index);
  f.sql.exec('BEGIN');for(let index=0;index<HOSTED_MEMBERSHIP_LIMIT-1;index++)f.seed('subject-'+index,'workspace-'+(index%5));f.sql.exec('COMMIT');
  const results=await Promise.allSettled(Array.from({length:20},(_,index)=>reserveHostedMembership(f.ctx,{...actor,subject:'contender-'+index},{workspaceId:'workspace-0'})));expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);expect(f.rows()).toHaveLength(HOSTED_MEMBERSHIP_LIMIT);
  const winner=results.find(result=>result.status==='fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof reserveHostedMembership>>>;
  expect(await reserveHostedMembership(f.ctx,{...actor,subject:winner.value.subject},{workspaceId:winner.value.workspaceId})).toEqual(winner.value);expect(f.sql.prepare("SELECT entries FROM directory_membership_capacity WHERE scope='global'").get()!.entries).toBe(HOSTED_MEMBERSHIP_LIMIT);
 });
 it('bounds workspace membership separately without monopolizing another workspace',async()=>{
  const f=fixture();f.active('alpha');f.active('beta');f.sql.exec('BEGIN');for(let index=0;index<HOSTED_WORKSPACE_MEMBERSHIP_LIMIT;index++)f.seed('subject-'+index,'alpha');f.sql.exec('COMMIT');
  await failure(reserveHostedMembership(f.ctx,actor,{workspaceId:'alpha'}),503,'capacity');expect((await reserveHostedMembership(f.ctx,actor,{workspaceId:'beta'})).workspaceId).toBe('beta');
 });
 it('bounds each subject lookup and retains all historical pending indexes within that bound',async()=>{
  const f=fixture();f.sql.exec('BEGIN');for(let index=0;index<HOSTED_SUBJECT_MEMBERSHIP_LIMIT;index++){const workspaceId='workspace-'+index;f.active(workspaceId);f.seed(actor.subject,workspaceId);}f.active('overflow');f.sql.exec('COMMIT');
  expect(await listHostedMembershipsForSubject(f.ctx,actor)).toHaveLength(HOSTED_SUBJECT_MEMBERSHIP_LIMIT);await failure(reserveHostedMembership(f.ctx,actor,{workspaceId:'overflow'}),503,'capacity');
  // A corrupt oversized result must never silently truncate a logout sweep.
  f.seed(actor.subject,'overflow');await failure(listHostedMembershipsForSubject(f.ctx,actor),503);
 });
});
