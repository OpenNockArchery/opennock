import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import {completeWorkspaceReservation,provisionWorkspace,registerWorkspaceSlot,reserveWorkspace,type DirectoryContext,type WorkspaceSlot} from '../src/server/hosted-directory';
import {HostedEnrollmentError,type DirectoryReservation,type HostedActor,type WorkspaceEnrollmentReceipt,type WorkspaceReservation} from '../src/server/hosted-contract';

const databases:DatabaseSync[]=[];
const issuer='https://accounts.opennock.test';
const actor:HostedActor={issuer,subject:'adult-one',name:'Synthetic Adult',email:'synthetic@example.test',emailVerified:true};
const request=(name='Synthetic workspace')=>({commandId:crypto.randomUUID(),name});
const slot=(id='alpha'):WorkspaceSlot=>({id,origin:`https://${id}.opennock.test`,siteId:`site-${id}`,generation:1});
const receipt=(r:WorkspaceReservation):WorkspaceEnrollmentReceipt=>({version:1,reservationId:r.id,workspaceId:r.workspaceId,siteId:r.siteId,generation:r.generation,userId:r.userId,activatedAt:'2026-11-22T12:00:00.000Z',revision:1});

function fixture(maxOwnedWorkspaces=10){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 sql.exec(readFileSync(new URL('../identity-migrations/0001_workspace_directory.sql',import.meta.url),'utf8'));
 sql.exec(readFileSync(new URL('../identity-migrations/0005_workspace_ownership.sql',import.meta.url),'utf8'));
 sql.exec('CREATE TABLE injected_failure(value INTEGER NOT NULL CHECK(value>0))');
 const control={batches:0,failBatch:-1,failAt:1,dropResponseBatch:-1,unsuccessfulAt:-1,reads:0,failRead:false};
 class Statement {
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n)}};}
  async all(){return this.execute();}
  async run(){return this.execute();}
  async first(column?:string){control.reads++;if(control.failRead)throw new Error('synthetic private database error');const row=sql.prepare(this.query).get(...this.values);return column?row?.[column]??null:row??null;}
 }
 const db={prepare:(query:string)=>new Statement(query),batch:async(statements:Statement[])=>{
  const batchNumber=++control.batches;sql.exec('BEGIN');
  let results;
  try{
   results=statements.map((statement,index)=>{
    // This fails inside SQLite after any preceding writes have run. The real
    // transaction, rather than a mock map, must roll back those writes.
    if(batchNumber===control.failBatch&&index===control.failAt)sql.exec('INSERT INTO injected_failure VALUES(0)');
    const result=statement.execute();if(index===control.unsuccessfulAt)result.success=false;return result;
   });
   sql.exec('COMMIT');
  }catch(error){sql.exec('ROLLBACK');throw error;}
  // Simulate a committed transaction whose response never reaches the caller.
  if(batchNumber===control.dropResponseBatch)throw new Error('synthetic response lost after commit');
  return results;
 }} as unknown as D1Database;
 const ctx:DirectoryContext={db,issuer,local:false,maxOwnedWorkspaces};
 const workspaces=()=>sql.prepare('SELECT * FROM directory_workspaces ORDER BY id').all();
 const enrollments=()=>sql.prepare('SELECT * FROM directory_enrollments ORDER BY id').all();
 const snapshot=()=>({workspaces:workspaces(),enrollments:enrollments()});
 const register=async(...ids:string[])=>{for(const id of ids)await registerWorkspaceSlot(ctx,slot(id));};
 return {ctx,sql,control,workspaces,enrollments,snapshot,register};
}

afterEach(()=>{for(const sql of databases.splice(0))sql.close();});

function expectFailure(error:unknown,status:number,reason:string){
 expect(error).toBeInstanceOf(HostedEnrollmentError);expect(error).toMatchObject({status,reason});
}

describe('hosted workspace operator catalog',()=>{
 it('registers only immutable unique slots and permits exact registration after reservation and activation',async()=>{
  const f=fixture();await f.register('alpha');await f.register('alpha');expect(f.workspaces()).toHaveLength(1);
  const input=request(),reserved=await reserveWorkspace(f.ctx,actor,input);await f.register('alpha');
  const active=await completeWorkspaceReservation(f.ctx,actor,input.commandId,receipt(reserved.reservation));const before=f.snapshot();
  await f.register('alpha');expect(f.snapshot()).toEqual(before);
  for(const changed of [{...slot(),origin:'https://other.opennock.test'},{...slot(),siteId:'other-site'},{...slot(),generation:2},{...slot('beta'),origin:slot().origin},{...slot('beta'),siteId:slot().siteId}]){
   await expect(registerWorkspaceSlot(f.ctx,changed)).rejects.toMatchObject({status:503,reason:'unavailable'});expect(f.snapshot()).toEqual(before);
  }
  expect(await reserveWorkspace(f.ctx,actor,input)).toEqual(active);
 });

 it.each(['http://alpha.opennock.test','https://alpha.opennock.test/','https://alpha.opennock.test/path','https://alpha.opennock.test?workspace=beta','https://alpha.opennock.test#fragment','https://user:secret@alpha.opennock.test','https://alpha.opennock.test:443','https://ALPHA.opennock.test','javascript:alert(1)','null',issuer])('rejects hostile or noncanonical hosted origin %s before a database write',async origin=>{
  const f=fixture();await expect(registerWorkspaceSlot(f.ctx,{...slot(),origin})).rejects.toMatchObject({status:400,reason:'invalid-request'});expect(f.control.batches).toBe(0);expect(f.workspaces()).toEqual([]);
 });

 it('accepts explicit local HTTP origins only when local mode is enabled',async()=>{
  const f=fixture(),local={...f.ctx,issuer:'http://accounts.localhost:4179',local:true};
  await registerWorkspaceSlot(local,{...slot(),origin:'http://alpha.localhost:4179'});
  expect((await reserveWorkspace(local,{...actor,issuer:local.issuer},request())).reservation.origin).toBe('http://alpha.localhost:4179');
  await expect(registerWorkspaceSlot({...local,local:false},slot('beta'))).rejects.toMatchObject({status:503,reason:'unavailable'});
 });

 it('caps the operator catalog at 1000 without preventing exact existing registration',async()=>{
  const f=fixture(),insert=f.sql.prepare('INSERT INTO directory_workspaces(id,origin,site_id,generation) VALUES(?,?,?,1)');
  f.sql.exec('BEGIN');for(let index=0;index<1000;index++){const s=slot(`workspace-${index}`);insert.run(s.id,s.origin,s.siteId);}f.sql.exec('COMMIT');
  await registerWorkspaceSlot(f.ctx,slot('workspace-0'));const before=f.snapshot();
  await expect(registerWorkspaceSlot(f.ctx,slot('overflow'))).rejects.toMatchObject({status:503,reason:'capacity'});expect(f.snapshot()).toEqual(before);
 });

 it('rejects invalid configuration and slot shape without touching the catalog',async()=>{
  const f=fixture();
  for(const maxOwnedWorkspaces of [0,-1,1.5,1001,NaN,Infinity])await expect(registerWorkspaceSlot({...f.ctx,maxOwnedWorkspaces},slot())).rejects.toMatchObject({status:503,reason:'unavailable'});
  for(const changed of [{...slot(),generation:0},{...slot(),generation:1.5},{...slot(),id:''},{...slot(),siteId:''},{...slot(),dbBinding:'attacker'}])await expect(registerWorkspaceSlot(f.ctx,changed)).rejects.toMatchObject({status:400,reason:'invalid-request'});
  expect(f.control.batches).toBe(0);expect(f.workspaces()).toEqual([]);
 });
});

describe('atomic hosted workspace reservations',()=>{
 it('returns one stable reservation and local user for concurrent exact retries',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request();
  const records=await Promise.all(Array.from({length:20},()=>reserveWorkspace(f.ctx,actor,input)));
  expect(records.every(record=>JSON.stringify(record)===JSON.stringify(records[0]))).toBe(true);
  expect(records[0]).toMatchObject({status:'reserved',reservation:{workspaceId:'alpha',siteId:'site-alpha',generation:1,issuer,subject:actor.subject,workspaceName:input.name,ownerEmail:actor.email,providerId:'opennock-hosted'}});
  expect(records[0].reservation.userId).toMatch(/^[a-f0-9-]{36}$/);expect(f.enrollments()).toHaveLength(1);
  expect(f.workspaces().map(row=>row.state)).toEqual(['reserved','available']);
 });

 it('allocates the last slot to exactly one competing command and never overwrites the winner',async()=>{
  const f=fixture();await f.register('alpha');const inputs=Array.from({length:25},(_,index)=>request(`Workspace ${index}`));
  const results=await Promise.allSettled(inputs.map(input=>reserveWorkspace(f.ctx,actor,input)));
  const winners=results.filter((result):result is PromiseFulfilledResult<DirectoryReservation>=>result.status==='fulfilled');expect(winners).toHaveLength(1);
  for(const result of results)if(result.status==='rejected')expectFailure(result.reason,503,'capacity');
  const before=f.snapshot(),winner=winners[0].value;
  expect(await reserveWorkspace(f.ctx,actor,{commandId:winner.reservation.commandId,name:winner.reservation.workspaceName})).toEqual(winner);expect(f.snapshot()).toEqual(before);expect(f.enrollments()).toHaveLength(1);
 });

 it('rejects a changed command payload and preserves the original owner snapshot through profile changes',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request(' Original name '),original=await reserveWorkspace(f.ctx,actor,input),before=f.snapshot();
  expect(original.reservation.workspaceName).toBe('Original name');
  await expect(reserveWorkspace(f.ctx,actor,{...input,name:'Changed name'})).rejects.toMatchObject({status:409,reason:'command-conflict'});expect(f.snapshot()).toEqual(before);
  expect(await reserveWorkspace(f.ctx,{...actor,name:'Changed Adult',email:'new-address@example.test'},{...input,name:'Original name'})).toEqual(original);expect(f.snapshot()).toEqual(before);
 });

 it('keeps distinct verified subjects separate even with the same email and command ID',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request();
  const [one,two]=await Promise.all([reserveWorkspace(f.ctx,actor,input),reserveWorkspace(f.ctx,{...actor,subject:'adult-two'},input)]);
  expect(one.reservation.ownerEmail).toBe(two.reservation.ownerEmail);expect(one.reservation.userId).not.toBe(two.reservation.userId);expect(one.reservation.workspaceId).not.toBe(two.reservation.workspaceId);expect(f.enrollments()).toHaveLength(2);
  await expect(completeWorkspaceReservation(f.ctx,{...actor,subject:'adult-two'},input.commandId,receipt(one.reservation))).rejects.toMatchObject({status:409,reason:'command-conflict'});
  expect(f.workspaces().every(row=>row.state==='reserved')).toBe(true);
 });

 it('requires the configured issuer and a verified server identity before allocating anything',async()=>{
  const f=fixture();await f.register('alpha');const before=f.snapshot(),batches=f.control.batches;
  for(const invalid of [{...actor,issuer:'https://other-issuer.test'},{...actor,emailVerified:false},{...actor,subject:''},{...actor,email:'invalid'},{...actor,roles:['admin']}])await expect(reserveWorkspace(f.ctx,invalid,request())).rejects.toMatchObject({status:403,reason:'identity-required'});
  expect(f.control.batches).toBe(batches);expect(f.snapshot()).toEqual(before);
 });

 it('rejects invalid requests and caller-supplied workspace selectors before allocation',async()=>{
  const f=fixture();await f.register('alpha');const before=f.snapshot(),batches=f.control.batches;
  for(const invalid of [{commandId:'not-a-uuid',name:'Workspace'},{...request(),name:' '},{...request(),name:'x'.repeat(101)},{...request(),origin:'https://attacker.test'},{...request(),workspaceId:'alpha'},{...request(),dbBinding:'OTHER_DB'}])await expect(reserveWorkspace(f.ctx,actor,invalid)).rejects.toMatchObject({status:400,reason:'invalid-request'});
  expect(f.control.batches).toBe(batches);expect(f.snapshot()).toEqual(before);
 });

 it('counts both pending and active reservations against a write-time owner quota while preserving retries',async()=>{
  const f=fixture(2);await f.register('alpha','beta','gamma','delta');const firstInput=request(),first=await reserveWorkspace(f.ctx,actor,firstInput);
  const active=await completeWorkspaceReservation(f.ctx,actor,firstInput.commandId,receipt(first.reservation));
  const results=await Promise.allSettled(Array.from({length:10},()=>reserveWorkspace(f.ctx,actor,request())));
  expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);for(const result of results)if(result.status==='rejected')expectFailure(result.reason,503,'capacity');
  expect(f.enrollments()).toHaveLength(2);expect(f.workspaces().filter(row=>row.state==='active')).toHaveLength(1);expect(f.workspaces().filter(row=>row.state==='reserved')).toHaveLength(1);
  expect(await reserveWorkspace(f.ctx,actor,firstInput)).toEqual(active);
  expect((await reserveWorkspace(f.ctx,{...actor,subject:'independent-adult'},request())).status).toBe('reserved');
 });

 it.each([1,2])('rolls back reservation writes when SQLite statement %s fails and retries without an orphan',async failAt=>{
  const f=fixture();await f.register('alpha');const before=f.snapshot(),input=request();f.control.failBatch=f.control.batches+1;f.control.failAt=failAt;
  await expect(reserveWorkspace(f.ctx,actor,input)).rejects.toMatchObject({status:503,reason:'unavailable'});expect(f.snapshot()).toEqual(before);
  f.control.failBatch=-1;const result=await reserveWorkspace(f.ctx,actor,input);expect(result.status).toBe('reserved');expect(f.enrollments()).toHaveLength(1);expect(f.workspaces()[0].reservation_id).toBe(result.reservation.id);
 });

 it('recovers the original reservation after its committed database response is lost',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request();f.control.dropResponseBatch=f.control.batches+1;
  await expect(reserveWorkspace(f.ctx,actor,input)).rejects.toMatchObject({status:503,reason:'unavailable'});
  const before=f.snapshot(),stored=JSON.parse(String(before.enrollments[0].reservation)) as WorkspaceReservation;
  const result=await reserveWorkspace({...f.ctx},actor,input);expect(result.reservation).toEqual(stored);expect(f.snapshot()).toEqual(before);expect(f.workspaces()[1].state).toBe('available');
 });
});

describe('directory completion and recoverable workspace provisioning',()=>{
 it('binds completion to every reservation identity field and permits only an identical receipt replay',async()=>{
  const f=fixture();await f.register('alpha');const input=request(),pending=await reserveWorkspace(f.ctx,actor,input),correct=receipt(pending.reservation),before=f.snapshot();
  const mismatches=[{reservationId:crypto.randomUUID()},{workspaceId:'beta'},{siteId:'site-beta'},{generation:2},{userId:crypto.randomUUID()}];
  for(const mismatch of mismatches){await expect(completeWorkspaceReservation(f.ctx,actor,input.commandId,{...correct,...mismatch})).rejects.toMatchObject({status:409,reason:'command-conflict'});expect(f.snapshot()).toEqual(before);}
  for(const invalid of [{...correct,revision:0},{...correct,activatedAt:'yesterday'},{...correct,roles:['admin']}])await expect(completeWorkspaceReservation(f.ctx,actor,input.commandId,invalid)).rejects.toMatchObject({status:400,reason:'invalid-request'});
  await expect(completeWorkspaceReservation(f.ctx,actor,crypto.randomUUID(),correct)).rejects.toMatchObject({status:409,reason:'command-conflict'});
  const active=await completeWorkspaceReservation(f.ctx,actor,input.commandId,correct),committed=f.snapshot();expect(active).toEqual({...pending,status:'active',receipt:correct});
  expect(await completeWorkspaceReservation(f.ctx,actor,input.commandId,{...correct})).toEqual(active);expect(f.snapshot()).toEqual(committed);
  for(const changed of [{...correct,revision:2},{...correct,activatedAt:'2026-11-22T12:00:01.000Z'}])await expect(completeWorkspaceReservation(f.ctx,actor,input.commandId,changed)).rejects.toMatchObject({status:409,reason:'command-conflict'});
  expect(f.snapshot()).toEqual(committed);
 });

 it('makes concurrent exact completions idempotent and conflicting receipts leave one immutable winner',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request(),pending=await reserveWorkspace(f.ctx,actor,input),correct=receipt(pending.reservation);
  const results=await Promise.all(Array.from({length:10},()=>completeWorkspaceReservation(f.ctx,actor,input.commandId,correct)));expect(results.every(result=>JSON.stringify(result)===JSON.stringify(results[0]))).toBe(true);
  const otherInput=request(),other=await reserveWorkspace(f.ctx,actor,otherInput),first=receipt(other.reservation),second={...first,revision:2};
  const competing=await Promise.allSettled([completeWorkspaceReservation(f.ctx,actor,otherInput.commandId,first),completeWorkspaceReservation(f.ctx,actor,otherInput.commandId,second)]);
  expect(competing.filter(result=>result.status==='fulfilled')).toHaveLength(1);const loser=competing.find(result=>result.status==='rejected') as PromiseRejectedResult;expectFailure(loser.reason,409,'command-conflict');
  const winner=competing.find(result=>result.status==='fulfilled') as PromiseFulfilledResult<DirectoryReservation>;
  expect(await reserveWorkspace(f.ctx,actor,otherInput)).toEqual(winner.value);
 });

 it.each([1,2])('rolls back receipt and activation when completion statement %s fails',async failAt=>{
  const f=fixture();await f.register('alpha');const input=request(),pending=await reserveWorkspace(f.ctx,actor,input),correct=receipt(pending.reservation),before=f.snapshot();f.control.failBatch=f.control.batches+1;f.control.failAt=failAt;
  await expect(completeWorkspaceReservation(f.ctx,actor,input.commandId,correct)).rejects.toMatchObject({status:503,reason:'unavailable'});expect(f.snapshot()).toEqual(before);
  f.control.failBatch=-1;expect((await completeWorkspaceReservation(f.ctx,actor,input.commandId,correct)).status).toBe('active');
 });

 it('keeps the exact pending slot and user after failure before the workspace commits',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request(),attempts:WorkspaceReservation[]=[],durable=new Map<string,WorkspaceEnrollmentReceipt>();
  await expect(provisionWorkspace(f.ctx,actor,input,async r=>{attempts.push(r);throw new Error('synthetic private upstream failure');})).rejects.toMatchObject({status:503,reason:'unavailable'});
  expect(durable.size).toBe(0);expect(f.workspaces().map(row=>row.state)).toEqual(['reserved','available']);
  const resumed=await provisionWorkspace({...f.ctx},actor,input,async r=>{attempts.push(r);const result=receipt(r);durable.set(r.workspaceId,result);return result;});
  expect(attempts[1]).toEqual(attempts[0]);expect(resumed).toMatchObject({status:'active',reservation:attempts[0],receipt:durable.get('alpha')});expect(f.enrollments()).toHaveLength(1);
 });

 it('replays a lost workspace commit response against the same reservation without creating a second owner',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request(),attempts:WorkspaceReservation[]=[],durable=new Map<string,{reservation:WorkspaceReservation;receipt:WorkspaceEnrollmentReceipt}>();let commits=0,loseResponse=true;
  const activate=async(r:WorkspaceReservation)=>{
   attempts.push(r);let stored=durable.get(r.workspaceId);
   if(!stored){stored={reservation:r,receipt:receipt(r)};durable.set(r.workspaceId,stored);commits++;}
   expect(r).toEqual(stored.reservation);
   if(loseResponse){loseResponse=false;throw new Error('workspace committed; response lost');}return stored.receipt;
  };
  await expect(provisionWorkspace(f.ctx,actor,input,activate)).rejects.toMatchObject({status:503,reason:'unavailable'});expect(commits).toBe(1);expect(f.workspaces()[0].state).toBe('reserved');expect(f.enrollments()[0].receipt).toBeNull();
  const resumed=await provisionWorkspace({...f.ctx},actor,input,activate);expect(resumed.status).toBe('active');expect(attempts).toHaveLength(2);expect(attempts[1]).toEqual(attempts[0]);expect(commits).toBe(1);expect(durable.size).toBe(1);expect(f.workspaces()[1].state).toBe('available');
 });

 it('resumes after the workspace committed but directory activation rolled back',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request(),attempts:WorkspaceReservation[]=[],durable=new Map<string,WorkspaceEnrollmentReceipt>();let commits=0,failDirectory=true;
  const activate=async(r:WorkspaceReservation)=>{
   attempts.push(r);if(!durable.has(r.workspaceId)){durable.set(r.workspaceId,receipt(r));commits++;}
   if(failDirectory){failDirectory=false;f.control.failBatch=f.control.batches+1;f.control.failAt=1;}return durable.get(r.workspaceId)!;
  };
  await expect(provisionWorkspace(f.ctx,actor,input,activate)).rejects.toMatchObject({status:503,reason:'unavailable'});expect(commits).toBe(1);expect(f.enrollments()[0].receipt).toBeNull();expect(f.workspaces()[0].state).toBe('reserved');
  f.control.failBatch=-1;const resumed=await provisionWorkspace({...f.ctx},actor,input,activate);expect(resumed).toMatchObject({status:'active',receipt:durable.get('alpha')});expect(attempts[1]).toEqual(attempts[0]);expect(commits).toBe(1);expect(f.enrollments()).toHaveLength(1);
 });

 it('returns an already-active receipt after a lost directory response without activating the workspace again',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request();let calls=0;
  const activate=async(r:WorkspaceReservation)=>{calls++;f.control.dropResponseBatch=f.control.batches+1;return receipt(r);};
  await expect(provisionWorkspace(f.ctx,actor,input,activate)).rejects.toMatchObject({status:503,reason:'unavailable'});expect(f.workspaces()[0].state).toBe('active');
  const before=f.snapshot(),resumed=await provisionWorkspace({...f.ctx},actor,input,activate);expect(resumed.status).toBe('active');expect(resumed.receipt).toEqual(JSON.parse(String(before.enrollments[0].receipt)));expect(calls).toBe(1);expect(f.snapshot()).toEqual(before);
 });

 it('retains a failed trusted workspace activation for explicit recovery instead of silently reallocating',async()=>{
  const f=fixture();await f.register('alpha','beta');const input=request(),error=new HostedEnrollmentError(409,'workspace-conflict','The workspace state changed.');let attempts=0;
  await expect(provisionWorkspace(f.ctx,actor,input,async()=>{attempts++;throw error;})).rejects.toBe(error);expect(attempts).toBe(1);expect(f.workspaces().map(row=>row.state)).toEqual(['reserved','available']);
  const pending=await reserveWorkspace(f.ctx,actor,input);expect(pending.status).toBe('reserved');expect(f.enrollments()).toHaveLength(1);
 });

 it('fails closed on a failed directory read without exposing raw database errors or changing the reservation',async()=>{
  const f=fixture();await f.register('alpha');const input=request(),pending=await reserveWorkspace(f.ctx,actor,input),before=f.snapshot();f.control.failRead=true;
  await expect(completeWorkspaceReservation(f.ctx,actor,input.commandId,receipt(pending.reservation))).rejects.toMatchObject({status:503,reason:'unavailable',message:'Workspace enrollment is temporarily unavailable. Retry the original request.'});expect(f.snapshot()).toEqual(before);
 });

 it.each([0,1,2])('does not report success when D1 flags reservation statement %s unsuccessful',async index=>{
  const f=fixture();await f.register('alpha');f.control.unsuccessfulAt=index;const input=request();
  await expect(reserveWorkspace(f.ctx,actor,input)).rejects.toMatchObject({status:503,reason:'unavailable'});
  // A pessimistic response after commit must still recover the committed IDs.
  const stored=JSON.parse(String(f.enrollments()[0].reservation));f.control.unsuccessfulAt=-1;expect((await reserveWorkspace(f.ctx,actor,input)).reservation).toEqual(stored);
 });
});
