import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {enrollHostedOwner} from '../src/server/hosted-enrollment';
import {HOSTED_PROVIDER_ID,HostedEnrollmentError,type WorkspaceReservation} from '../src/server/hosted-contract';
import {provisionWorkspace,registerWorkspaceSlot,type DirectoryContext} from '../src/server/hosted-directory';
import {exportBundle,restoreBundle} from '../src/server/portability';
import {site,type Env} from '../src/server/db';
import type {User} from '../src/domain/types';

const databases:DatabaseSync[]=[],instant=1_800_000_000_000;
const tables=['site','user','account','session','members','invites','aggregates','journal','audit','operations','mutations','verification','twoFactor','workspace_owners','hosted_identities','hosted_enrollments'];
const statementCount=12;
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(instant);});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});

function fixture(label='A'){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql','0003_auth_admission.sql','0004_hosted_enrollment.sql','0016_quick_practice.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 sql.prepare('UPDATE site SET site_id=?').run(`site-${label}`);
 const control={batches:0,statementCounts:[] as number[],failAt:-1,unsuccessfulAt:-1,loseResponse:false,failRead:false,beforeBatch:undefined as (()=>void)|undefined};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};}
  async first(column?:string){if(control.failRead)throw Error('private SQL dependency detail');const row=sql.prepare(this.query).get(...this.values);return column?row?.[column]??null:row??null;}
  async all(){return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
  control.batches++;control.statementCounts.push(statements.length);control.beforeBatch?.();sql.exec('BEGIN');let committed=false;
  try{
   const results=statements.map((statement,index)=>{
    // A real CHECK constraint failure, after preceding SQL has run, must roll
    // back every authentication, identity, authority and receipt write.
    if(index===control.failAt)sql.exec("INSERT INTO site(id,site_id) VALUES(2,'private-failure')");
    const result=statement.execute();if(index===control.unsuccessfulAt)result.success=false;return result;
   });
   if(results.some(result=>!result.success)){sql.exec('ROLLBACK');return results;}
   sql.exec('COMMIT');committed=true;
   if(control.loseResponse)throw Error('private after-commit transport detail');return results;
  }catch(error){if(!committed)sql.exec('ROLLBACK');throw error;}
 }} as unknown as D1Database;
 const reservation:WorkspaceReservation={version:1,id:crypto.randomUUID(),commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),workspaceId:`workspace-${label}`,origin:`https://${label.toLowerCase()}.workspace.test`,siteId:`site-${label}`,generation:1,userId:crypto.randomUUID(),issuer:'https://identity.synthetic.test',subject:'private-hosted-subject',workspaceName:'Synthetic workspace',ownerName:'Synthetic owner',ownerEmail:'owner@example.test',providerId:HOSTED_PROVIDER_ID,createdAt:new Date(instant-1000).toISOString()};
 const snapshot=()=>Object.fromEntries(tables.map(table=>[table,sql.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
 return {sql,db,reservation,control,snapshot};
}
function directoryFixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 sql.exec(readFileSync(new URL('../identity-migrations/0001_workspace_directory.sql',import.meta.url),'utf8'));
 sql.exec(readFileSync(new URL('../identity-migrations/0005_workspace_ownership.sql',import.meta.url),'utf8'));
 const control={failCompletion:false};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){
  sql.exec('BEGIN');try{
   const results=statements.map(statement=>{
    if(control.failCompletion&&statement.query.startsWith("UPDATE directory_workspaces SET state='active'"))sql.exec("INSERT INTO directory_workspaces(id,origin,site_id,generation) VALUES('private-failure','https://failure.test','failure',0)");
    return statement.execute();
   });sql.exec('COMMIT');return results;
  }catch(error){sql.exec('ROLLBACK');throw error;}
 }} as unknown as D1Database;
 const context:DirectoryContext={db,issuer:'https://identity.synthetic.test',local:false,maxOwnedWorkspaces:3};
 return {sql,context,control};
}
async function rejected(promise:Promise<unknown>,status:400|409|503,reason:string){
 const error=await promise.then(()=>null,error=>error);
 expect(error).toBeInstanceOf(HostedEnrollmentError);expect(error).toMatchObject({status,reason});
 for(const privateValue of ['private SQL','private after-commit','CHECK constraint','private-failure'])expect(error.message).not.toContain(privateValue);
}

describe('atomic workspace owner enrollment',()=>{
 it('commits the local identity, hosted link, membership, distinct ownership, journal, audit and receipt together without a session or credentials',async()=>{
  const f=fixture(),receipt=await enrollHostedOwner(f.db,f.reservation),state=await site(f.db),r=f.reservation;
  expect(receipt).toEqual({version:1,reservationId:r.id,workspaceId:r.workspaceId,siteId:r.siteId,generation:1,userId:r.userId,activatedAt:new Date(instant).toISOString(),revision:2});
  expect(state).toMatchObject({site_id:r.siteId,generation:1,initialized:1,revision:receipt.revision,setup_claim:null});
  expect(f.sql.prepare('SELECT id,email,name,emailVerified,createdAt FROM "user"').get()).toEqual({id:r.userId,email:r.ownerEmail,name:r.ownerName,emailVerified:1,createdAt:new Date(instant).toISOString()});
  expect(f.sql.prepare('SELECT accountId,providerId,userId,password,accessToken,refreshToken,idToken FROM account').get()).toEqual({accountId:r.subject,providerId:HOSTED_PROVIDER_ID,userId:r.userId,password:null,accessToken:null,refreshToken:null,idToken:null});
  expect(f.sql.prepare('SELECT * FROM members').get()).toEqual({user_id:r.userId,roles:'["admin"]',active:1});
  expect(f.sql.prepare('SELECT * FROM workspace_owners').get()).toEqual({id:1,user_id:r.userId,established_at:receipt.activatedAt});
  expect(f.sql.prepare('SELECT * FROM hosted_identities').get()).toEqual({issuer:r.issuer,subject:r.subject,user_id:r.userId,linked_at:receipt.activatedAt});
  const aggregate=f.sql.prepare('SELECT collection,id,version,body FROM aggregates').get()!;
  expect(aggregate).toMatchObject({collection:'identities',id:r.userId,version:1});expect(JSON.parse(String(aggregate.body))).toEqual({id:r.userId,name:r.ownerName,email:r.ownerEmail,roles:['admin']});
  const journal=f.sql.prepare('SELECT seq,mutation_id,collection,body FROM journal ORDER BY seq').all();
  expect(journal.map(row=>[row.seq,row.collection])).toEqual([[1,'identities'],[2,'_commits']]);expect(new Set(journal.map(row=>row.mutation_id)).size).toBe(1);
  expect(f.sql.prepare('SELECT mutation_id,actor_id,kind FROM audit').get()).toEqual({mutation_id:journal[0].mutation_id,actor_id:r.userId,kind:'hosted-owner-enrolled'});
  expect(JSON.parse(String(f.sql.prepare('SELECT receipt FROM hosted_enrollments').get()!.receipt))).toEqual(receipt);
  for(const table of ['session','verification','twoFactor','invites','operations'])expect(f.sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n).toBe(0);
  expect(f.control.statementCounts).toEqual([statementCount]);
 });

 it.each(Array.from({length:statementCount},(_,index)=>index))('rolls back all effects when SQL statement %i fails, and permits an exact retry',async index=>{
  const f=fixture(),before=f.snapshot();f.control.failAt=index;
  await rejected(enrollHostedOwner(f.db,f.reservation),503,'unavailable');expect(f.snapshot()).toEqual(before);
  f.control.failAt=-1;expect((await enrollHostedOwner(f.db,f.reservation)).userId).toBe(f.reservation.userId);
 });

 it.each(Array.from({length:statementCount},(_,index)=>index))('refuses a receipt if batch statement %i reports unsuccessful',async index=>{
  const f=fixture(),before=f.snapshot();f.control.unsuccessfulAt=index;
  await rejected(enrollHostedOwner(f.db,f.reservation),503,'unavailable');expect(f.snapshot()).toEqual(before);
 });

 it('returns one original receipt for concurrent duplicate requests and an after-commit lost response',async()=>{
  const f=fixture();f.control.loseResponse=true;
  await rejected(enrollHostedOwner(f.db,f.reservation),503,'unavailable');
  const committed=f.snapshot();f.control.loseResponse=false;vi.setSystemTime(instant+60_000);
  const receipts=await Promise.all(Array.from({length:20},()=>enrollHostedOwner(f.db,{...f.reservation})));
  expect(receipts.every(receipt=>JSON.stringify(receipt)===JSON.stringify(receipts[0]))).toBe(true);expect(receipts[0].activatedAt).toBe(new Date(instant).toISOString());
  expect(f.snapshot()).toEqual(committed);expect(f.control.batches).toBe(1);
 });

 it('commits once when identical initial commands arrive concurrently before any receipt exists',async()=>{
  const f=fixture(),receipts=await Promise.all(Array.from({length:20},()=>enrollHostedOwner(f.db,{...f.reservation})));
  expect(receipts.every(receipt=>JSON.stringify(receipt)===JSON.stringify(receipts[0]))).toBe(true);
  for(const table of ['user','account','members','workspace_owners','hosted_identities','hosted_enrollments','mutations','audit'])expect(f.sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n).toBe(1);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM journal').get()!.n).toBe(2);expect((await site(f.db)).revision).toBe(2);
 });

 it('allows only one owner among competing initial reservations',async()=>{
  const f=fixture(),reservations=Array.from({length:20},(_,index)=>({...f.reservation,id:crypto.randomUUID(),commandId:crypto.randomUUID(),userId:crypto.randomUUID(),subject:`competitor-${index}`,ownerEmail:`competitor-${index}@example.test`}));
  const results=await Promise.allSettled(reservations.map(reservation=>enrollHostedOwner(f.db,reservation)));
  expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);
  for(const result of results)if(result.status==='rejected')expect(result.reason).toMatchObject({status:409,reason:'workspace-conflict'});
  for(const table of ['user','account','members','workspace_owners','hosted_identities','hosted_enrollments','mutations','audit'])expect(f.sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n).toBe(1);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM journal').get()!.n).toBe(2);
 });

 it.each(['commandId','requestHash','workspaceId','origin','siteId','generation','userId','issuer','subject','workspaceName','ownerName','ownerEmail','createdAt'] as const)('rejects a changed immutable %s on replay',async field=>{
  const f=fixture();await enrollHostedOwner(f.db,f.reservation);const before=f.snapshot(),changed={...f.reservation};
  if(field==='generation')changed.generation++;
  else if(field==='commandId'||field==='userId')changed[field]=crypto.randomUUID();
  else if(field==='origin'||field==='issuer')changed[field]='https://different.synthetic.test';
  else if(field==='ownerEmail')changed[field]='another@example.test';
  else if(field==='createdAt')changed[field]=new Date(instant).toISOString();
  else if(field==='requestHash')changed[field]='b'.repeat(64);
  else changed[field]+=' changed';
  await rejected(enrollHostedOwner(f.db,changed),409,'command-conflict');expect(f.snapshot()).toEqual(before);
 });

 it.each(['wrong-site','wrong-generation','initialized','revision','setup-claim','domain','membership','invitation','journal','mutation'] as const)('rejects a %s target without making partial enrollment records',async kind=>{
  const f=fixture();
  if(kind==='wrong-site')f.reservation.siteId='another-site';
  else if(kind==='wrong-generation')f.reservation.generation=2;
  else if(kind==='initialized')f.sql.exec('UPDATE site SET initialized=1');
  else if(kind==='revision')f.sql.exec('UPDATE site SET revision=1');
  else if(kind==='setup-claim')f.sql.exec("UPDATE site SET setup_claim='other-owner-claim'");
  else if(kind==='domain')f.sql.exec("INSERT INTO aggregates(generation,collection,id,version,body) VALUES(1,'people','historical-person',1,'{}')");
  else if(kind==='membership')f.sql.exec("INSERT INTO members(user_id,roles) VALUES('existing-user','[\"participant\"]')");
  else if(kind==='invitation')f.sql.exec("INSERT INTO invites(id,token_hash,email,name,roles,expires_at,created_by) VALUES('invite','token-hash','invited@example.test','Invited','[]','2000-01-01','owner')");
  else if(kind==='journal')f.sql.exec("INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,at) VALUES('old',1,'identities','old',1,'{}','2000-01-01')");
  else f.sql.exec("INSERT INTO mutations(id,generation,actor_id,at) VALUES('old',1,'old','2000-01-01')");
  const before=f.snapshot();await rejected(enrollHostedOwner(f.db,f.reservation),409,'workspace-conflict');expect(f.snapshot()).toEqual(before);
 });

 it('does not merge an existing account or profile with the same email and name',async()=>{
  const f=fixture(),r=f.reservation;
  f.sql.prepare('INSERT INTO "user"(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)').run('existing-local-user',r.ownerName,r.ownerEmail,new Date(instant).toISOString(),new Date(instant).toISOString());
  f.sql.prepare('INSERT INTO aggregates(generation,collection,id,version,body) VALUES(1,?,?,1,?)').run('people','archer',JSON.stringify({id:'archer',name:r.ownerName,guardianIds:['existing-local-user']}));
  const before=f.snapshot();await rejected(enrollHostedOwner(f.db,r),409,'workspace-conflict');expect(f.snapshot()).toEqual(before);
 });

 it('rechecks freshness inside the transaction after a competing setup or restore changes the target',async()=>{
  const f=fixture();f.control.beforeBatch=()=>{f.sql.exec('UPDATE site SET generation=2');f.control.beforeBatch=undefined;};
  await rejected(enrollHostedOwner(f.db,f.reservation),409,'workspace-conflict');
  expect(f.sql.prepare('SELECT generation,initialized FROM site').get()).toEqual({generation:2,initialized:0});
  for(const table of tables.filter(table=>table!=='site'))expect(f.sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n).toBe(0);
 });

 it('replays a historical receipt after membership removal without restoring authority or links',async()=>{
  const f=fixture(),receipt=await enrollHostedOwner(f.db,f.reservation);
  f.sql.exec('UPDATE members SET active=0,roles=\'[]\'; DELETE FROM workspace_owners; DELETE FROM hosted_identities');
  const removed=f.snapshot();expect(await enrollHostedOwner(f.db,f.reservation)).toEqual(receipt);expect(f.snapshot()).toEqual(removed);
 });

 it('keeps another active workspace isolated despite matching hosted subject, email and local identifiers',async()=>{
  const a=fixture('A'),b=fixture('B');b.reservation.userId=a.reservation.userId;
  const receipts=await Promise.all([enrollHostedOwner(a.db,a.reservation),enrollHostedOwner(b.db,b.reservation)]);
  expect(receipts.map(receipt=>receipt.siteId)).toEqual(['site-A','site-B']);const beforeB=b.snapshot();
  await rejected(enrollHostedOwner(b.db,a.reservation),409,'workspace-conflict');expect(b.snapshot()).toEqual(beforeB);
 });

 it('allows ordinary fresh-target restore while excluding hosted control and credential data from portable exports',async()=>{
  const a=fixture('Source'),b=fixture('Target');await enrollHostedOwner(a.db,a.reservation);await enrollHostedOwner(b.db,b.reservation);
  const env=(f:ReturnType<typeof fixture>)=>({DB:f.db,EVIDENCE:{get:async()=>null,put:async()=>{},delete:async()=>{}},BETTER_AUTH_SECRET:'synthetic-secret'.repeat(3)} as unknown as Env);
  const user=(f:ReturnType<typeof fixture>):User=>({id:f.reservation.userId,name:f.reservation.ownerName,email:f.reservation.ownerEmail,roles:['admin']});
  const bundle=await exportBundle(env(a),user(a)),serialized=JSON.stringify(bundle);
  for(const value of [a.reservation.issuer,a.reservation.subject,a.reservation.id,a.reservation.requestHash,HOSTED_PROVIDER_ID,'hosted_identities','hosted_enrollments','workspace_owners'])expect(serialized).not.toContain(value);
  const controlBefore=Object.fromEntries(['user','account','members','workspace_owners','hosted_identities','hosted_enrollments'].map(table=>[table,b.sql.prepare(`SELECT * FROM "${table}"`).all()]));
  expect(await restoreBundle(env(b),user(b),bundle)).toMatchObject({ok:true,report:{generation:2}});
  for(const [table,rows] of Object.entries(controlBefore))expect(b.sql.prepare(`SELECT * FROM "${table}"`).all()).toEqual(rows);
  expect((await site(b.db)).site_id).toBe(b.reservation.siteId);
  const restored=b.snapshot();await rejected(enrollHostedOwner(b.db,b.reservation),409,'workspace-conflict');expect(b.snapshot()).toEqual(restored);
 });

 it('recovers the actual directory and workspace databases through lost workspace receipt and failed directory completion without another owner',async()=>{
  const directory=directoryFixture(),workspace=fixture(),spare=fixture('Spare');
  for(const f of [workspace,spare])await registerWorkspaceSlot(directory.context,{id:f.reservation.workspaceId,origin:f.reservation.origin,siteId:f.reservation.siteId,generation:f.reservation.generation});
  const actor={issuer:directory.context.issuer,subject:'directory-account',name:'Verified adult',email:'verified@example.test',emailVerified:true};
  const command={commandId:crypto.randomUUID(),name:'Real integration workspace'},seen:WorkspaceReservation[]=[];
  const activate=async(reservation:WorkspaceReservation)=>{
   seen.push(reservation);
   // This stands in for the operator-owned binding catalog, never a customer
   // supplied database selector. It still calls the real enrollment primitive.
   expect([reservation.workspaceId,reservation.siteId,reservation.origin,reservation.generation]).toEqual([workspace.reservation.workspaceId,workspace.reservation.siteId,workspace.reservation.origin,1]);
   return enrollHostedOwner(workspace.db,reservation);
  };
  const spareBefore=spare.snapshot();workspace.control.loseResponse=true;
  await rejected(provisionWorkspace(directory.context,actor,command,activate),503,'unavailable');
  const reserved=directory.sql.prepare('SELECT reservation,receipt FROM directory_enrollments').get()!,original=JSON.parse(String(reserved.reservation)) as WorkspaceReservation;
  expect(reserved.receipt).toBeNull();expect(directory.sql.prepare('SELECT state FROM directory_workspaces WHERE id=?').get(original.workspaceId)).toEqual({state:'reserved'});
  const committed=workspace.snapshot(),receipt=JSON.parse(String(workspace.sql.prepare('SELECT receipt FROM hosted_enrollments').get()!.receipt));
  expect(receipt).toMatchObject({reservationId:original.id,userId:original.userId,siteId:original.siteId,generation:original.generation,revision:2});
  expect(workspace.sql.prepare('SELECT id,email FROM "user"').get()).toEqual({id:original.userId,email:actor.email});

  workspace.control.loseResponse=false;directory.control.failCompletion=true;
  await rejected(provisionWorkspace(directory.context,actor,command,activate),503,'unavailable');
  expect(directory.sql.prepare('SELECT reservation,receipt FROM directory_enrollments').get()).toEqual(reserved);
  expect(directory.sql.prepare('SELECT state FROM directory_workspaces WHERE id=?').get(original.workspaceId)).toEqual({state:'reserved'});
  expect(workspace.snapshot()).toEqual(committed);

  directory.control.failCompletion=false;vi.setSystemTime(instant+60_000);
  const active=await provisionWorkspace(directory.context,actor,command,activate);
  expect(active).toEqual({status:'active',reservation:original,receipt});
  expect(directory.sql.prepare('SELECT state FROM directory_workspaces WHERE id=?').get(original.workspaceId)).toEqual({state:'active'});
  expect(directory.sql.prepare('SELECT COUNT(*) n FROM directory_enrollments').get()!.n).toBe(1);
  expect(directory.sql.prepare('SELECT state,reservation_id FROM directory_workspaces WHERE id=?').get(spare.reservation.workspaceId)).toEqual({state:'available',reservation_id:null});
  expect(await provisionWorkspace(directory.context,actor,command,activate)).toEqual(active);expect(seen).toHaveLength(3);
  expect(seen.every(reservation=>JSON.stringify(reservation)===JSON.stringify(original))).toBe(true);
  expect(workspace.snapshot()).toEqual(committed);expect(spare.snapshot()).toEqual(spareBefore);
  for(const table of ['audit','mutations','hosted_enrollments','workspace_owners','members','user','account'])expect(workspace.sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n).toBe(1);
  expect(workspace.control.batches).toBe(1);expect(workspace.sql.prepare('SELECT COUNT(*) n FROM "session"').get()!.n).toBe(0);
 });

 it('does not expose dependency detail or start a transaction after invalid input or a failed receipt read',async()=>{
  const f=fixture(),before=f.snapshot();
  await rejected(enrollHostedOwner(f.db,{...f.reservation,userId:'untrusted'}),400,'invalid-request');expect(f.control.batches).toBe(0);
  await rejected(enrollHostedOwner(f.db,{...f.reservation,ownerName:` ${f.reservation.ownerName} `}),400,'invalid-request');expect(f.control.batches).toBe(0);
  f.control.failRead=true;await rejected(enrollHostedOwner(f.db,f.reservation),503,'unavailable');expect(f.control.batches).toBe(0);expect(f.snapshot()).toEqual(before);
 });
});
