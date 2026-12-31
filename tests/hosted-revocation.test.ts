import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {serializeSignedCookie} from 'better-call';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {beginHostedRevocation,applyHostedRevocation,completeHostedRevocation,HOSTED_LOGOUT_RECEIPTS,HOSTED_LOGOUT_COMPLETE_MS} from '../src/server/hosted-revocation';
import {enrollHostedOwner} from '../src/server/hosted-enrollment';
import type {IdentityProviderContext} from '../src/server/identity-provider';
import type {Env} from '../src/server/db';
import type {WorkspaceReservation} from '../src/server/hosted-contract';

const databases:DatabaseSync[]=[],instant=1_800_000_000_000,issuer='https://identity.revocation.test',secret='synthetic-issuer-revocation-secret'.repeat(2);
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(instant);});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});
function database(identity:boolean){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of identity?['0001_workspace_directory.sql','0002_identity_auth.sql','0003_hosted_revocation.sql','0004_workspace_memberships.sql']:['0001_initial.sql','0002_operation_journal.sql','0003_auth_admission.sql','0004_hosted_enrollment.sql','0005_hosted_auth.sql','0006_hosted_revocation.sql','0007_hosted_invitations.sql','0008_hosted_member_sessions.sql','0009_hosted_member_lifecycle.sql'])sql.exec(readFileSync(new URL('../'+(identity?'identity-migrations/':'migrations/')+file,import.meta.url),'utf8'));
 const control={failAt:-1,failRead:false,loseResponse:false,batches:0,reads:0,truncate:false,unsuccessful:false};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  execute(){const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};}
  async first(column?:string){control.reads++;if(control.failRead)throw Error('synthetic-private-dependency');const row=sql.prepare(this.query).get(...this.values);return column?row?.[column]??null:row??null;}
  async all(){return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async exec(query:string){sql.exec(query);return {count:1,duration:0};},async batch(statements:Statement[]){control.batches++;sql.exec('BEGIN');let committed=false;try{const result=statements.map((s,index)=>{if(index===control.failAt)throw Error('synthetic-private-batch');return s.execute();});sql.exec('COMMIT');committed=true;if(control.loseResponse)throw Error('synthetic-private-lost-receipt');if(control.unsuccessful)result[0].success=false;return control.truncate?result.slice(1):result;}catch(error){if(!committed)sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 return {sql,db,control};
}
async function fixture(){
 const identity=database(true),context:IdentityProviderContext={db:identity.db,origin:issuer,secret,local:false,isOperator:async()=>false};
 const subject='synthetic-subject',other='synthetic-other';
 for(const id of [subject,other])identity.sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,?,?)').run(id,'Synthetic adult',id+'@example.test',new Date(instant).toISOString(),new Date(instant).toISOString());
 let sequence=0;
 const signed=async(token:string,key=secret)=>(await serializeSignedCookie('__Secure-opennock-identity.session_token',token,key,{httpOnly:true,secure:true,path:'/'})).split(';')[0];
 const session=async(user=subject,expires=instant+7*86400_000)=>{
  const id='session-'+ ++sequence,token='synthetic-private-token-'+sequence;
  identity.sql.prepare('INSERT INTO "session"(id,token,userId,createdAt,updatedAt,expiresAt) VALUES(?,?,?,?,?,?)').run(id,token,user,new Date(Date.now()).toISOString(),new Date(Date.now()).toISOString(),new Date(expires).toISOString());
  return {id,token,cookie:await signed(token)};
 };
 const initial=await session(),request=(cookie=initial.cookie)=>new Request(issuer+'/api/hosted/sign-out',{method:'POST',headers:{Origin:issuer,Cookie:cookie}});
 const workspace=async(label:string,prepare=true)=>{
  const local=database(false),siteId='site-'+label,origin='https://'+label+'.revocation.test';local.sql.prepare('UPDATE site SET site_id=?').run(siteId);
  const r:WorkspaceReservation={version:1,id:crypto.randomUUID(),commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),workspaceId:'workspace-'+label,origin,siteId,generation:1,userId:crypto.randomUUID(),issuer,subject,workspaceName:label,ownerName:'Synthetic adult',ownerEmail:subject+'@example.test',providerId:'opennock-hosted',createdAt:new Date(instant).toISOString()};
  if(prepare)await enrollHostedOwner(local.db,r);
  const env={DB:local.db,APP_ENV:'production',APP_ORIGIN:origin,WORKSPACE_SITE_ID:siteId,HOSTED_ISSUER:issuer,HOSTED_WORKSPACE_ID:r.workspaceId,HOSTED_WORKSPACE_NAME:label,HOSTED_CLIENT_ID:'client-'+label,HOSTED_CLIENT_SECRET:'synthetic-secret',IDENTITY_ORIGIN:issuer,IDENTITY_DB:identity.db} as Env;
  const insert=(version:number)=>{const id=crypto.randomUUID();local.sql.prepare('INSERT INTO "session"(id,token,userId,createdAt,updatedAt,expiresAt,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) VALUES(?,?,?,?,?,?,?,0,1)').run(id,id,r.userId,new Date(Date.now()).toISOString(),new Date(Date.now()).toISOString(),new Date(Date.now()+900_000).toISOString(),version);return id;};
  return {...local,env,insert,enroll:()=>enrollHostedOwner(local.db,r)};
 };
 return {identity,context,subject,other,initial,request,signed,session,workspace};
}
function count(sql:DatabaseSync,table:string){return Number(sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n);}
async function rejects(promise:Promise<unknown>,status:number){const error=await promise.then(()=>null,error=>error);expect(error).toMatchObject({status});expect(String(error)).not.toContain('synthetic-private');}

describe('durable hosted logout fences',()=>{
 it('revokes unverified live accounts too, creates one opaque receipt and does not affect another account',async()=>{
  const f=await fixture();await f.session(f.other);f.identity.sql.prepare('UPDATE user SET emailVerified=0 WHERE id=?').run(f.subject);
  const record=await beginHostedRevocation(f.context,f.request());expect(record).toMatchObject({issuer,subject:f.subject,version:1,complete:false});expect(record.receiptId).toMatch(/^[a-f0-9]{64}$/);
  expect(f.identity.sql.prepare('SELECT userId FROM session').all()).toEqual([{userId:f.other}]);expect(f.identity.sql.prepare('SELECT hostedLogoutVersion FROM user WHERE id=?').get(f.subject)!.hostedLogoutVersion).toBe(1);
  expect(JSON.stringify(f.identity.sql.prepare('SELECT * FROM hosted_logout_receipts').all())).not.toContain(f.initial.token);
 });
 it.each(['missing','unsigned','wrong-signature','unknown-signed','expired'] as const)('does not reserve or revoke for a %s cookie',async kind=>{
  const f=await fixture();let cookie=f.initial.cookie;
  if(kind==='missing')cookie='';if(kind==='unsigned')cookie='__Secure-opennock-identity.session_token='+f.initial.token;if(kind==='wrong-signature')cookie=await f.signed(f.initial.token,'wrong-secret');if(kind==='unknown-signed')cookie=await f.signed('unknown-token');if(kind==='expired'){f.identity.sql.exec("UPDATE session SET expiresAt='2020-01-01T00:00:00.000Z'");}
  const before=f.identity.control.reads;await rejects(beginHostedRevocation(f.context,f.request(cookie)),403);expect(count(f.identity.sql,'hosted_logout_receipts')).toBe(0);expect(count(f.identity.sql,'session')).toBe(1);expect(f.identity.control.batches).toBe(0);
  if(['missing','unsigned','wrong-signature'].includes(kind))expect(f.identity.control.reads).toBe(before);
 });
 it.each(Array.from({length:7},(_,index)=>index))('rolls back every revocation write on failure at statement %i',async index=>{
  const f=await fixture();f.identity.control.failAt=index;await rejects(beginHostedRevocation(f.context,f.request()),503);expect(count(f.identity.sql,'hosted_logout_receipts')).toBe(0);expect(count(f.identity.sql,'session')).toBe(1);expect(f.identity.sql.prepare('SELECT hostedLogoutVersion FROM user WHERE id=?').get(f.subject)!.hostedLogoutVersion).toBe(0);expect(f.identity.sql.prepare('SELECT entries FROM hosted_logout_capacity').get()!.entries).toBe(0);
 });
 it('coalesces concurrent exact logout commands and recovers a lost commit receipt without deleting a fresh issuer session',async()=>{
  const f=await fixture();f.identity.control.loseResponse=true;await rejects(beginHostedRevocation(f.context,f.request()),503);f.identity.control.loseResponse=false;
  const fresh=await f.session(),records=await Promise.all(Array.from({length:20},()=>beginHostedRevocation(f.context,f.request())));expect(new Set(records.map(value=>JSON.stringify(value))).size).toBe(1);expect(records[0].version).toBe(1);expect(f.identity.sql.prepare('SELECT id FROM session').all()).toEqual([{id:fresh.id}]);expect(count(f.identity.sql,'hosted_logout_receipts')).toBe(1);
 });
 it.each(['truncate','unsuccessful'] as const)('never acknowledges an %s batch result and permits safe receipt recovery',async kind=>{
  const f=await fixture();f.identity.control[kind]=true;await rejects(beginHostedRevocation(f.context,f.request()),503);f.identity.control[kind]=false;const record=await beginHostedRevocation(f.context,f.request());expect(record.version).toBe(1);
  const a=await f.workspace('a');a.insert(0);a.control[kind]=true;await rejects(applyHostedRevocation(a.env,record),503);a.control[kind]=false;const fresh=a.insert(1);await applyHostedRevocation(a.env,record);expect(a.sql.prepare('SELECT id FROM session').all()).toEqual([{id:fresh}]);
 });
 it('serializes initial duplicate requests that all began before the first receipt existed',async()=>{
  const f=await fixture(),records=await Promise.all(Array.from({length:20},()=>beginHostedRevocation(f.context,f.request())));expect(new Set(records.map(value=>JSON.stringify(value))).size).toBe(1);expect(count(f.identity.sql,'hosted_logout_receipts')).toBe(1);expect(records[0].version).toBe(1);
 });
 it('resumes a partial workspace sweep with the original cookie and preserves fresh sign-in sessions on old receipt replay',async()=>{
  const f=await fixture(),a=await f.workspace('a'),b=await f.workspace('b');a.insert(0);b.insert(0);
  const record=await beginHostedRevocation(f.context,f.request());await applyHostedRevocation(a.env,record);b.control.failAt=1;await rejects(applyHostedRevocation(b.env,record),503);
  expect(count(a.sql,'session')).toBe(0);expect(count(b.sql,'session')).toBe(1);expect(count(b.sql,'hosted_logout_fences')).toBe(0);expect(count(f.identity.sql,'session')).toBe(0);
  expect(()=>a.insert(0)).toThrow();const freshA=a.insert(1),freshIssuer=await f.session();b.control.failAt=-1;
  const retry=await beginHostedRevocation(f.context,f.request());expect(retry).toEqual(record);await applyHostedRevocation(a.env,retry);await applyHostedRevocation(b.env,retry);await completeHostedRevocation(f.context,retry);
  expect(a.sql.prepare('SELECT id FROM session').all()).toEqual([{id:freshA}]);expect(count(b.sql,'session')).toBe(0);expect(f.identity.sql.prepare('SELECT id FROM session').all()).toEqual([{id:freshIssuer.id}]);
  const complete=await beginHostedRevocation(f.context,f.request());expect(complete).toMatchObject({version:1,complete:true,expiresAt:instant+HOSTED_LOGOUT_COMPLETE_MS});vi.setSystemTime(instant+1000);await completeHostedRevocation(f.context,complete);expect((await beginHostedRevocation(f.context,f.request())).expiresAt).toBe(complete.expiresAt);
 });
 it('never lowers a newer workspace fence when an older sign-out retries',async()=>{
  const f=await fixture(),a=await f.workspace('a'),old=await beginHostedRevocation(f.context,f.request());await applyHostedRevocation(a.env,old);const fresh=await f.session(),next=await beginHostedRevocation(f.context,f.request(fresh.cookie));expect(next.version).toBe(2);await applyHostedRevocation(a.env,next);const id=a.insert(2);await applyHostedRevocation(a.env,old);expect(a.sql.prepare('SELECT id FROM session').all()).toEqual([{id}]);expect(()=>a.insert(1)).toThrow();
 });
 it('applies a fence before the reserved workspace has an identity, so later enrollment cannot admit an old version',async()=>{
  const f=await fixture(),a=await f.workspace('a',false),record=await beginHostedRevocation(f.context,f.request());await applyHostedRevocation(a.env,record);
  expect(a.sql.prepare('SELECT minimum_version FROM hosted_logout_fences').get()!.minimum_version).toBe(1);
  await a.enroll();expect(()=>a.insert(0)).toThrow();const fresh=a.insert(1);expect(a.sql.prepare('SELECT id FROM session').all()).toEqual([{id:fresh}]);
 });
 it('does not extend an expired receipt or turn it into a new logout against later sessions',async()=>{
  const f=await fixture(),record=await beginHostedRevocation(f.context,f.request());await completeHostedRevocation(f.context,record);const fresh=await f.session();vi.setSystemTime(instant+HOSTED_LOGOUT_COMPLETE_MS+1);await rejects(beginHostedRevocation(f.context,f.request()),403);expect(f.identity.sql.prepare('SELECT id FROM session').all()).toEqual([{id:fresh.id}]);expect(f.identity.sql.prepare('SELECT version FROM hosted_logout_receipts').get()!.version).toBe(1);
 });
 it('caps receipt state, permits existing receipts at capacity, and prunes no more than64 expired rows using its expiry index',async()=>{
  const f=await fixture(),record=await beginHostedRevocation(f.context,f.request()),fresh=await f.session();const insert=f.identity.sql.prepare('INSERT INTO hosted_logout_receipts(id,subject,version,attempt_id,expires_at) VALUES(?,?,?,?,?)');
  f.identity.sql.exec('BEGIN');for(let index=1;index<HOSTED_LOGOUT_RECEIPTS;index++)insert.run(String(index).padStart(64,'0'),f.other,1,'attempt',instant+10000);f.identity.sql.exec('COMMIT');
  expect(await beginHostedRevocation(f.context,f.request())).toEqual(record);await rejects(beginHostedRevocation(f.context,f.request(fresh.cookie)),503);expect(f.identity.sql.prepare('SELECT id FROM session').all()).toEqual([{id:fresh.id}]);
  f.identity.sql.prepare('UPDATE hosted_logout_receipts SET expires_at=? WHERE id<>?').run(instant-1,record.receiptId);expect((await beginHostedRevocation(f.context,f.request(fresh.cookie))).version).toBe(2);expect(count(f.identity.sql,'hosted_logout_receipts')).toBe(HOSTED_LOGOUT_RECEIPTS-64+1);expect(f.identity.sql.prepare('SELECT entries FROM hosted_logout_capacity').get()!.entries).toBe(HOSTED_LOGOUT_RECEIPTS-64+1);expect(JSON.stringify(f.identity.sql.prepare('EXPLAIN QUERY PLAN SELECT id FROM hosted_logout_receipts WHERE expires_at<=? ORDER BY expires_at LIMIT64'.replace('LIMIT64','LIMIT 64')).all(instant))).toContain('hosted_logout_receipts_expiry');
 });
});
