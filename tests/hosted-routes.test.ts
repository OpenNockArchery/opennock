import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {serializeSignedCookie} from 'better-call';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import rootWorker from '../src/server/index';
import {createIdentityProvider} from '../src/server/identity-provider';
import {identityContext} from '../src/server/hosted';
import {registerWorkspaceSlot} from '../src/server/hosted-directory';
import {resolveWorkspaceEnv,type WorkspaceManifest} from '../src/server/workspaces';
import type {Env} from '../src/server/db';
import {createSampleData} from '../src/domain/seed';

const issuer='https://identity.routes.test',databases:DatabaseSync[]=[];
beforeEach(()=>{vi.spyOn(console,'info').mockImplementation(()=>{});});
afterEach(()=>{vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});
function database(identity=false){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 const files=readdirSync(new URL('../'+(identity?'identity-migrations/':'migrations/'),import.meta.url)).filter(name=>name.endsWith('.sql')).sort();
 for(const file of files)sql.exec(readFileSync(new URL('../'+(identity?'identity-migrations/':'migrations/')+file,import.meta.url),'utf8'));
 const faults={read:false,batch:false,loseEnrollmentResponse:false,loseMemberResponse:false,loseOwnershipResponse:false,loseOwnershipFinalizationResponse:false},queries:{query:string;values:SQLInputValue[]}[]=[];
 const hooks={beforeBatch:undefined as (()=>Promise<void>)|undefined};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  execute(){queries.push({query:this.query,values:this.values});if(faults.read)throw Error('private-synthetic-database-detail');const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};}
  async first(column?:string){const row=this.execute().results[0];return column?row?.[column]??null:row??null;}
  async all(){return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async exec(query:string){sql.exec(query);return {count:1,duration:0};},async batch(statements:Statement[]){
  const beforeBatch=hooks.beforeBatch;hooks.beforeBatch=undefined;await beforeBatch?.();
  sql.exec('BEGIN');let result;
  try{result=statements.map((statement,index)=>{if(faults.batch&&index===statements.length-1)throw Error('private-synthetic-transaction-detail');return statement.execute();});sql.exec('COMMIT');}catch(error){sql.exec('ROLLBACK');throw error;}
  if(faults.loseEnrollmentResponse&&statements.some(statement=>statement.query.includes('INSERT INTO hosted_enrollments'))){faults.loseEnrollmentResponse=false;throw Error('private-synthetic-response-loss');}
  if(faults.loseMemberResponse&&statements.some(statement=>statement.query.includes('INSERT INTO hosted_member_admissions'))){faults.loseMemberResponse=false;throw Error('private-synthetic-member-response-loss');}
  if(faults.loseOwnershipResponse&&statements.some(statement=>statement.query.includes('INSERT INTO hosted_owner_transfers'))){faults.loseOwnershipResponse=false;throw Error('private-synthetic-ownership-response-loss');}
  if(faults.loseOwnershipFinalizationResponse&&statements.some(statement=>statement.query.includes('UPDATE directory_owners SET'))){faults.loseOwnershipFinalizationResponse=false;throw Error('private-synthetic-ownership-finalization-loss');}
  return result;
 }} as unknown as D1Database;
 return {sql,db,faults,queries,hooks};
}
async function fixture(){
 const central=database(true),fallback=database();
 const slots=['a','b'].map(label=>{
  const value=database(),siteId='site-'+label,origin=`https://${label}.routes.test`,workspaceId='workspace-'+label,secret=`synthetic-workspace-${label}-secret`.repeat(3);
  value.sql.prepare('UPDATE site SET site_id=?').run(siteId);
  const evidence={get:async()=>null,put:async()=>null,delete:async()=>{}} as unknown as R2Bucket;
  return {...value,siteId,origin,workspaceId,secret,evidence};
 });
 const manifest:WorkspaceManifest={version:1,workspaces:slots.map((slot,index)=>({origin:slot.origin,siteId:slot.siteId,dbBinding:`DB_${index}`,evidenceBinding:`EVIDENCE_${index}`,authSecretBinding:`SECRET_${index}`,hosted:{id:slot.workspaceId,name:`Configured ${index}`,issuer,clientId:`client-${index}`,clientSecretBinding:`CLIENT_SECRET_${index}`}}))};
 const env:Env={DB:fallback.db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-unused-root-secret'.repeat(3),APP_ENV:'local',APP_ORIGIN:slots[0].origin,IDENTITY_ORIGIN:issuer,IDENTITY_DB:central.db,IDENTITY_SECRET:'synthetic-separate-identity-secret'.repeat(3),WORKSPACE_MANIFEST:JSON.stringify(manifest),BUILD_ID:'synthetic-hosted-routes'};
 for(const [index,slot] of slots.entries())Object.assign(env,{[`DB_${index}`]:slot.db,[`EVIDENCE_${index}`]:slot.evidence,[`SECRET_${index}`]:slot.secret,[`CLIENT_SECRET_${index}`]:`synthetic-client-${index}-secret`.repeat(3)});
 const context=identityContext(env)!;
 for(const slot of slots)await registerWorkspaceSlot({db:central.db,issuer,local:true,maxOwnedWorkspaces:3},{id:slot.workspaceId,siteId:slot.siteId,origin:slot.origin,generation:1});
 const provider=createIdentityProvider(context),core=await provider.$context;
 const seed=async({eligible=true,verified=true,email='owner@example.test'}={})=>{
  // Only this explicit test fixture manufactures verified accounts/sessions.
  const user=await core.internalAdapter.createUser({name:'Synthetic Owner',email,emailVerified:verified},{method:'test-fixture'});
  if(eligible)central.sql.prepare('INSERT INTO identity_customers(user_id,active) VALUES(?,1)').run(user.id);
  const session=await core.internalAdapter.createSession(user.id);
  const cookie=(await serializeSignedCookie('__Secure-opennock-identity.session_token',session!.token,context.secret,{httpOnly:true,secure:true,path:'/'})).split(';')[0];
  return {user,cookie,session};
 };
 const send=async(request:Request,bindings=env)=>{
  const pending:Promise<unknown>[]=[];
  const execution={waitUntil:(promise:Promise<unknown>)=>pending.push(promise),passThroughOnException(){},props:{}} as unknown as ExecutionContext;
  const response=await rootWorker.fetch(request,bindings,execution);await Promise.all(pending);return response;
 };
 const call=(path:string,{body,cookie='',origin=issuer,headers={}}:{body?:unknown;cookie?:string;origin?:string;headers?:Record<string,string>}={})=>send(new Request(origin+path,{method:body===undefined?'GET':'POST',headers:{Accept:'application/json',...(cookie?{Cookie:cookie}:{}),...(body===undefined?{}:{Origin:origin,'Content-Type':'application/json'}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})}));
 const create=(cookie:string,input={commandId:crypto.randomUUID(),name:'My Club Workspace'})=>call('/api/hosted/workspaces',{cookie,body:input});
 const workspaceCookie=async(slot=slots[0],selectedId?:string)=>{
  await resolveWorkspaceEnv(new Request(slot.origin+'/api/session'),env);const id=selectedId??String(slot.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id),token=crypto.randomUUID(),at=new Date().toISOString();
  // Explicit synthetic workspace session: the real enrollment trigger still
  // checks its local binding; issuer sessions above use the provider adapter.
  slot.sql.prepare('INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) SELECT ?,?,?,?,?,?,0,m.hosted_epoch,s.generation FROM members m JOIN site s ON s.id=1 WHERE m.user_id=?').run(crypto.randomUUID(),token,id,new Date(Date.now()+15*60_000).toISOString(),at,at,id);
  return {id,cookie:(await serializeSignedCookie('__Secure-better-auth.session_token',token,slot.secret,{httpOnly:true,secure:true,path:'/'})).split(';')[0]};
 };
 return {central,fallback,slots,manifest,env,context,provider,seed,send,call,create,workspaceCookie};
}
const count=(sql:DatabaseSync,table:string)=>Number(sql.prepare(`SELECT COUNT(*) n FROM "${table}"`).get()!.n);
const navigation=(slot:Awaited<ReturnType<typeof fixture>>['slots'][number],name='My Club Workspace')=>({id:slot.workspaceId,siteId:slot.siteId,name,origin:slot.origin});

describe('hosted HTTP identity and workspace boundary',()=>{
 it('enrolls only the server session identity into the exact configured workspace and returns an allowlisted destination',async()=>{
  const f=await fixture(),actor=await f.seed(),response=await f.create(actor.cookie);
  expect(response.status,await response.clone().text()).toBe(200);expect(await response.json()).toEqual({workspace:navigation(f.slots[0])});expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(f.slots[0].sql.prepare('SELECT issuer,subject FROM hosted_identities').get()).toEqual({issuer,subject:actor.user.id});
  expect(f.slots[0].sql.prepare('SELECT name,email FROM "user"').get()).toEqual({name:actor.user.name,email:actor.user.email});
  expect(f.slots[0].sql.prepare('SELECT roles,active FROM members').get()).toEqual({roles:'["admin"]',active:1});
  expect(count(f.slots[1].sql,'user')).toBe(0);expect(count(f.fallback.sql,'user')).toBe(0);expect(count(f.central.sql,'directory_enrollments')).toBe(1);
  expect(await (await f.call('/api/hosted/workspaces',{cookie:actor.cookie})).json()).toEqual({workspaces:[navigation(f.slots[0])],pending:[]});
  const log=JSON.stringify(vi.mocked(console.info).mock.calls);for(const privateValue of [actor.user.id,actor.user.email,actor.cookie,f.env.IDENTITY_SECRET!])expect(log).not.toContain(privateValue);
 });
 it.each(['missing','unverified','ineligible','revoked-customer'] as const)('rejects %s creation before reserving or mutating a workspace',async kind=>{
  const f=await fixture(),actor=await f.seed({verified:kind!=='unverified',eligible:kind!=='ineligible'});
  if(kind==='revoked-customer')f.central.sql.exec('UPDATE identity_customers SET active=0');
  const response=await f.create(kind==='missing'?'':actor.cookie);expect(response.status).toBe(kind==='missing'||kind==='unverified'?401:403);
  expect(count(f.central.sql,'directory_enrollments')).toBe(0);for(const slot of f.slots)expect(count(slot.sql,'user')).toBe(0);
 });
 it.each(['actor','receipt','subject','workspaceId','origin','userId'] as const)('rejects caller-supplied %s instead of treating it as trusted enrollment metadata',async key=>{
  const f=await fixture(),actor=await f.seed(),body={commandId:crypto.randomUUID(),name:'Requested Workspace',[key]:key==='actor'?{issuer,subject:'forged',emailVerified:true}:{userId:'forged',origin:f.slots[1].origin}};
  const response=await f.call('/api/hosted/workspaces',{cookie:actor.cookie,body});expect(response.status).toBe(400);expect(count(f.central.sql,'directory_enrollments')).toBe(0);expect(count(f.slots[0].sql,'user')).toBe(0);
 });
 it('retries the identical command without another owner, and refuses a changed command body',async()=>{
  const f=await fixture(),actor=await f.seed(),input={commandId:crypto.randomUUID(),name:'Stable Request'};
  const first=await f.create(actor.cookie,input),body=await first.json();expect(first.status).toBe(200);
  const journal=count(f.slots[0].sql,'journal');for(let attempt=0;attempt<3;attempt++){const retry=await f.create(actor.cookie,input);expect(retry.status).toBe(200);expect(await retry.json()).toEqual(body);}
  expect(count(f.slots[0].sql,'journal')).toBe(journal);expect(count(f.slots[0].sql,'user')).toBe(1);expect(count(f.central.sql,'directory_enrollments')).toBe(1);expect(count(f.slots[1].sql,'user')).toBe(0);
  expect((await f.create(actor.cookie,{...input,name:'Changed'})).status).toBe(409);
 });
 it('recovers a committed workspace response loss through the original pending command without reallocating',async()=>{
  const f=await fixture(),actor=await f.seed(),input={commandId:crypto.randomUUID(),name:'Recoverable Request'};f.slots[0].faults.loseEnrollmentResponse=true;
  const failed=await f.create(actor.cookie,input);expect(failed.status).toBe(503);expect(failed.headers.get('Retry-After')).toBe('2');expect(await failed.text()).not.toContain('private-synthetic');
  expect(count(f.slots[0].sql,'user')).toBe(1);const pending=await (await f.call('/api/hosted/workspaces',{cookie:actor.cookie})).json() as {workspaces:unknown[];pending:Record<string,unknown>[]};expect(pending.workspaces).toEqual([]);expect(pending.pending).toHaveLength(1);expect(Object.keys(pending.pending[0]).sort()).toEqual(['commandId','createdAt','name']);expect(pending.pending[0].commandId).toBe(input.commandId);
  const retry=await f.create(actor.cookie,input);expect(retry.status).toBe(200);expect(await retry.json()).toEqual({workspace:navigation(f.slots[0],input.name)});expect(count(f.slots[0].sql,'user')).toBe(1);expect(count(f.slots[1].sql,'user')).toBe(0);
 });
 it('does not let a second account discover or resume another account command',async()=>{
  const f=await fixture(),a=await f.seed(),b=await f.seed({email:'other@example.test'}),input={commandId:crypto.randomUUID(),name:'First Account'};
  expect((await f.create(a.cookie,input)).status).toBe(200);expect(await (await f.call('/api/hosted/workspaces',{cookie:b.cookie})).json()).toEqual({workspaces:[],pending:[]});
  const second=await f.create(b.cookie,input);expect(second.status).toBe(200);expect(await second.json()).toEqual({workspace:navigation(f.slots[1],input.name)});expect(f.slots[1].sql.prepare('SELECT subject FROM hosted_identities').get()!.subject).toBe(b.user.id);
 });
 it('ignores forged routing headers and fails closed when an operator catalog points at the wrong site',async()=>{
  const f=await fixture(),actor=await f.seed();f.env.WORKSPACE_MANIFEST=JSON.stringify({...f.manifest,workspaces:[{...f.manifest.workspaces[0],siteId:'wrong-site'},f.manifest.workspaces[1]]});
  const input={commandId:crypto.randomUUID(),name:'Mapping Test'},failed=await f.create(actor.cookie,input);expect(failed.status).toBe(503);expect(count(f.slots[0].sql,'user')).toBe(0);expect(count(f.slots[1].sql,'user')).toBe(0);
  f.env.WORKSPACE_MANIFEST=JSON.stringify(f.manifest);
  const fixed=await f.call('/api/hosted/workspaces',{cookie:actor.cookie,body:input,headers:{'X-Forwarded-Host':new URL(f.slots[1].origin).host,'X-Workspace':f.slots[1].siteId,Forwarded:'host=attacker.test'}});expect(fixed.status).toBe(200);expect(await fixed.json()).toEqual({workspace:navigation(f.slots[0],input.name)});expect(count(f.slots[1].sql,'user')).toBe(0);
 });
 it('removes inactive memberships from navigation and never resurrects them on exact retry',async()=>{
  const f=await fixture(),actor=await f.seed(),input={commandId:crypto.randomUUID(),name:'Removed Access'};expect((await f.create(actor.cookie,input)).status).toBe(200);
  const local=await f.workspaceCookie();f.slots[0].sql.exec('UPDATE members SET active=0');const journal=count(f.slots[0].sql,'journal');
  expect(await (await f.call('/api/hosted/workspaces',{cookie:actor.cookie})).json()).toEqual({workspaces:[],pending:[]});expect((await f.create(actor.cookie,input)).status).toBe(503);
  expect((await f.call('/api/hosted/workspaces',{origin:f.slots[0].origin,cookie:local.cookie})).status).toBe(401);expect(f.slots[0].sql.prepare('SELECT active FROM members').get()!.active).toBe(0);expect(count(f.slots[0].sql,'journal')).toBe(journal);
 });
 it('rejects local owner setup for an uninitialized hosted binding, even in local development',async()=>{
  const f=await fixture(),slot=f.slots[0];const response=await f.call('/api/setup',{origin:slot.origin,body:{name:'Forged Owner',email:'forged@example.test',password:'synthetic-password-123'}});expect(response.status).toBe(403);
  expect(count(slot.sql,'user')).toBe(0);expect(count(slot.sql,'members')).toBe(0);expect(slot.sql.prepare('SELECT initialized,setup_claim FROM site').get()).toEqual({initialized:0,setup_claim:null});expect(count(f.central.sql,'directory_enrollments')).toBe(0);
 });
 it('returns hosted session descriptors without secrets and keeps identity and workspace cookies separate',async()=>{
  const f=await fixture(),actor=await f.seed();expect((await f.create(actor.cookie)).status).toBe(200);const slot=f.slots[0],local=await f.workspaceCookie();
  const anonymous=await (await f.call('/api/session',{origin:slot.origin,cookie:actor.cookie})).json();expect(anonymous).toEqual({user:null,initialized:true,setupAllowed:false,auth:{version:1,mode:'hosted',workspace:{id:slot.workspaceId,siteId:slot.siteId,name:'Configured 0'},signInPath:'/api/hosted/sign-in',accountSecurityPath:'/api/hosted/account',directoryPath:'/api/hosted/workspaces'}});
  const signed=await f.call('/api/session',{origin:slot.origin,cookie:local.cookie}),body=await signed.json() as {user:{id:string};auth:{deviceIdentity:{userId:string;loginIdentifier:string}}};expect(signed.status).toBe(200);expect(body.user.id).toBe(local.id);expect(body.auth.deviceIdentity).toEqual({userId:local.id,loginIdentifier:actor.user.email});
  const text=JSON.stringify(body);for(const secret of [slot.secret,f.env.IDENTITY_SECRET!,'synthetic-client-0-secret'])expect(text).not.toContain(secret);expect(text).not.toContain(actor.user.id);
  expect(await (await f.call('/api/hosted/session',{cookie:local.cookie})).json()).toEqual({user:null,signupEnabled:false,canCreateWorkspace:false,passwordEmail:false});expect(await (await f.call('/api/hosted/session',{cookie:actor.cookie})).json()).toEqual({user:{id:actor.user.id,name:actor.user.name,email:actor.user.email,emailVerified:true,twoFactorEnabled:false},signupEnabled:false,canCreateWorkspace:true,passwordEmail:false});
  expect(await (await f.call('/api/hosted/workspaces',{origin:slot.origin,cookie:local.cookie})).json()).toEqual({workspaces:[navigation(slot)]});
  const account=await f.call('/api/hosted/account',{origin:slot.origin,cookie:local.cookie});expect(account.status).toBe(303);expect(account.headers.get('Location')).toBe(issuer+'/account/security');
 });
 it('signs out only the requesting account across its linked workspace sessions',async()=>{
  const f=await fixture(),a=await f.seed(),b=await f.seed({email:'other@example.test'});expect((await f.create(a.cookie)).status).toBe(200);expect((await f.create(b.cookie)).status).toBe(200);
  const localA=await f.workspaceCookie(f.slots[0]),localB=await f.workspaceCookie(f.slots[1]);
  const denied=await f.call('/api/hosted/sign-out',{cookie:a.cookie,body:{},headers:{Origin:f.slots[0].origin}});expect(denied.status).toBe(403);expect(count(f.slots[0].sql,'session')).toBe(1);
  const response=await f.call('/api/hosted/sign-out',{cookie:a.cookie,body:{subject:b.user.id,userId:localB.id}});expect(response.status,await response.clone().text()).toBe(200);expect(response.headers.getSetCookie().join(';')).toContain('opennock-identity.session_token=');
  expect(count(f.slots[0].sql,'session')).toBe(0);expect(count(f.slots[1].sql,'session')).toBe(1);expect(f.central.sql.prepare('SELECT userId FROM session').all()).toEqual([{userId:b.user.id}]);
  expect(await (await f.call('/api/session',{origin:f.slots[0].origin,cookie:localA.cookie})).json()).toMatchObject({user:null});expect(await (await f.call('/api/session',{origin:f.slots[1].origin,cookie:localB.cookie})).json()).toMatchObject({user:{id:localB.id}});
  expect((await f.call('/api/hosted/workspaces',{cookie:a.cookie})).status).toBe(401);expect(count(f.slots[0].sql,'members')).toBe(1);
 });
 it('retains the signed-cookie receipt for a sign-out retry after issuer revocation and partial workspace failure',async()=>{
  const f=await fixture(),actor=await f.seed();for(const name of ['First','Second'])expect((await f.create(actor.cookie,{commandId:crypto.randomUUID(),name})).status).toBe(200);
  await f.workspaceCookie(f.slots[0]);await f.workspaceCookie(f.slots[1]);f.slots[1].faults.read=true;
  const first=await f.call('/api/hosted/sign-out',{cookie:actor.cookie,body:{}});expect(first.status).toBe(503);expect(first.headers.get('Retry-After')).toBe('2');expect(await first.text()).not.toContain('private-synthetic');
  expect(count(f.slots[0].sql,'session')).toBe(0);expect(count(f.slots[1].sql,'session')).toBe(1);expect(count(f.central.sql,'session')).toBe(0);
  expect(first.headers.getSetCookie().join(';')).not.toContain('opennock-identity.session_token=');
  f.slots[1].faults.read=false;const retry=await f.call('/api/hosted/sign-out',{cookie:actor.cookie,body:{}});expect(retry.status).toBe(200);expect(count(f.central.sql,'session')).toBe(0);for(const slot of f.slots){expect(count(slot.sql,'session')).toBe(0);expect(count(slot.sql,'hosted_enrollments')).toBe(1);}
 });
 it('allows a live account to revoke its sessions after email verification is removed',async()=>{
  const f=await fixture(),actor=await f.seed();expect((await f.create(actor.cookie)).status).toBe(200);await f.workspaceCookie();
  f.central.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run(actor.user.id);
  expect((await f.call('/api/hosted/workspaces',{cookie:actor.cookie})).status).toBe(401);
  const response=await f.call('/api/hosted/sign-out',{cookie:actor.cookie,body:{}});expect(response.status,await response.clone().text()).toBe(200);
  expect(count(f.central.sql,'session')).toBe(0);expect(count(f.slots[0].sql,'session')).toBe(0);expect(count(f.slots[0].sql,'hosted_enrollments')).toBe(1);
 });
 it('routes discovery and account pages only on the configured issuer and rejects cross-origin creation',async()=>{
  const f=await fixture(),actor=await f.seed(),response=await f.call('/.well-known/openid-configuration');expect(response.status).toBe(200);expect(await response.json()).toMatchObject({issuer,token_endpoint:issuer+'/api/auth/oauth2/token'});
  const root=await f.call('/');expect(root.status).toBe(303);expect(root.headers.get('Location')).toBe(issuer+'/account');
  expect((await f.call('/api/hosted/workspaces',{cookie:actor.cookie,body:{commandId:crypto.randomUUID(),name:'Cross Origin'},headers:{Origin:f.slots[0].origin}})).status).toBe(403);expect(count(f.central.sql,'directory_enrollments')).toBe(0);
  expect((await f.call('/api/ready',{origin:'https://unknown.routes.test',headers:{'X-Forwarded-Host':new URL(issuer).host}})).status).toBe(404);
  expect((await f.call('/.well-known/openid-configuration',{origin:f.slots[0].origin})).status).toBe(404);
 });
 it('preserves OAuth form bytes and applies the actual 16 KiB limit before the provider processes them',async()=>{
  const f=await fixture(),path=issuer+'/api/auth/oauth2/token',base='client_id=unregistered%2Bclient&grant_type=authorization_code&code=synthetic%2Bcode%3D&redirect_uri=https%3A%2F%2Fa.routes.test%2Fapi%2Fauth%2Fcallback%2Fopennock-hosted&code_verifier=synthetic-verifier-that-is-long-enough-0123456789&padding=';
  const form=base+'x'.repeat(16_384-base.length);
  const response=await f.send(new Request(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:form}));expect(response.status,await response.clone().text()).toBe(400);expect(await response.json()).toMatchObject({error:'invalid_client',error_description:'client not found'});expect(f.central.queries.some(query=>query.query.includes('oauthClient')&&query.values.includes('unregistered+client'))).toBe(true);
  const before=count(f.central.sql,'auth_admission'),large=await f.send(new Request(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','Content-Length':'1'},body:form+'x'}));expect(large.status).toBe(413);expect(count(f.central.sql,'auth_admission')).toBe(before);
  const utf8=await f.send(new Request(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'é'.repeat(8193)}));expect(utf8.status).toBe(413);
 });
 it('sanitizes body and identity dependency failures without allocating or exposing private errors',async()=>{
  const f=await fixture(),actor=await f.seed();
  const malformed=await f.send(new Request(issuer+'/api/hosted/workspaces',{method:'POST',headers:{Origin:issuer,Cookie:actor.cookie,'Content-Type':'application/json'},body:'{'}));expect(malformed.status).toBe(400);
  const oversized=await f.call('/api/hosted/workspaces',{cookie:actor.cookie,body:{commandId:crypto.randomUUID(),name:'x'.repeat(16_384)}});expect(oversized.status).toBe(413);
  const brokenBody=new ReadableStream<Uint8Array>({pull(controller){controller.error(Error('private-synthetic-stream-detail'));}});
  const failed=await f.send(new Request(issuer+'/api/auth/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:brokenBody,duplex:'half'} as RequestInit));expect(failed.status).toBe(503);expect(failed.headers.get('Retry-After')).toBe('2');expect(await failed.text()).not.toContain('private-synthetic');
  f.central.faults.read=true;const unavailable=await f.create(actor.cookie);expect(unavailable.status).toBe(503);expect(await unavailable.text()).not.toContain('private-synthetic');f.central.faults.read=false;
  expect(count(f.central.sql,'directory_enrollments')).toBe(0);expect(count(f.slots[0].sql,'user')).toBe(0);
 });
});

async function invitationFixture(){
 const f=await fixture(),owner=await f.seed(),member=await f.seed({email:'member@example.test',eligible:false});
 expect((await f.create(owner.cookie)).status).toBe(200);const slot=f.slots[0],ownerSession=await f.workspaceCookie(slot);
 const input={commandId:crypto.randomUUID(),token:'a'.repeat(64),email:member.user.email,name:'Invited Adult',roles:['scorer','coach']};
 const create=()=>f.call('/api/admin/hosted/invitations',{origin:slot.origin,cookie:ownerSession.cookie,body:input});
 const request={workspaceId:slot.workspaceId,token:input.token};
 const preview=(cookie=member.cookie,body:unknown=request)=>f.call('/api/hosted/invitations/preview',{cookie,body});
 const accept=(cookie=member.cookie,body:unknown=request)=>f.call('/api/hosted/invitations/accept',{cookie,body});
 return {...f,owner,member,slot,ownerSession,input,createInvitation:create,preview,accept};
}
describe('hosted invitation HTTP workflow',()=>{
 it('explicitly admits an existing verified account, indexes its workspace, and creates no archer relationship or scoring grant',async()=>{
  const f=await invitationFixture(),created=await f.createInvitation();expect(created.status,await created.clone().text()).toBe(200);
  const invitation=await created.json() as {url:string;issuer:string;invitation:{id:string}};
  const link=new URL(invitation.url);expect(link.origin).toBe(issuer);expect(link.pathname).toBe('/account/invitation');expect(link.search).toBe('');expect(new URLSearchParams(link.hash.slice(1)).get('token')).toBe(f.input.token);
  const preview=await f.preview();expect(preview.status,await preview.clone().text()).toBe(200);expect(await preview.json()).toMatchObject({workspace:navigation(f.slot),invitation:{id:f.input.commandId,email:f.member.user.email,roles:['coach','scorer']},alreadyAccepted:false});
  const accepted=await f.accept();expect(accepted.status,await accepted.clone().text()).toBe(200);const result=await accepted.json() as {receipt:{userId:string;subject:string;invitationId:string};workspace:unknown};
  expect(result.workspace).toEqual(navigation(f.slot));expect(result.receipt.subject).toBe(f.member.user.id);expect(result.receipt.invitationId).toBe(f.input.commandId);expect(result.receipt.userId).not.toBe(f.ownerSession.id);
  expect(count(f.slot.sql,'workspace_owners')).toBe(1);expect(count(f.slot.sql,'hosted_enrollments')).toBe(1);expect(count(f.slot.sql,'hosted_member_admissions')).toBe(1);
  expect(f.slot.sql.prepare("SELECT collection FROM aggregates WHERE collection IN ('people','grants','cohorts')").all()).toEqual([]);
  expect(await (await f.call('/api/hosted/workspaces',{cookie:f.member.cookie})).json()).toEqual({workspaces:[navigation(f.slot)],pending:[]});
  const local=await f.workspaceCookie(f.slot,result.receipt.userId);expect((await f.call('/api/bootstrap',{origin:f.slot.origin,cookie:local.cookie})).status).toBe(200);
  expect((await f.call('/api/admin/hosted/invitations',{origin:f.slot.origin,cookie:local.cookie})).status).toBe(403);
  const logs=JSON.stringify(vi.mocked(console.info).mock.calls);for(const value of [f.input.token,f.member.user.email,f.member.cookie])expect(logs).not.toContain(value);
 });
 it('recovers lost member-commit response exactly without another account or regrant after later removal',async()=>{
  const f=await invitationFixture();expect((await f.createInvitation()).status).toBe(200);f.slot.faults.loseMemberResponse=true;
  const lost=await f.accept();expect(lost.status).toBe(503);expect(lost.headers.get('Retry-After')).toBe('2');expect(count(f.slot.sql,'hosted_member_admissions')).toBe(1);
  const before=count(f.slot.sql,'journal'),retry=await f.accept();expect(retry.status,await retry.clone().text()).toBe(200);const value=await retry.json() as {receipt:{userId:string}};
  expect(count(f.slot.sql,'user')).toBe(2);expect(count(f.slot.sql,'journal')).toBe(before);
  f.slot.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(value.receipt.userId);
  const replay=await f.accept();expect(replay.status,await replay.clone().text()).toBe(200);expect(await replay.json()).toEqual(value);expect(count(f.slot.sql,'journal')).toBe(before);
  expect(f.slot.sql.prepare('SELECT active FROM members WHERE user_id=?').get(value.receipt.userId)).toEqual({active:0});
  expect(await (await f.call('/api/hosted/workspaces',{cookie:f.member.cookie})).json()).toEqual({workspaces:[],pending:[]});
 });
 it('does not commit a local member if directory reservation fails and supports exact subsequent recovery',async()=>{
  const f=await invitationFixture();expect((await f.createInvitation()).status).toBe(200);f.central.faults.batch=true;
  const failed=await f.accept();expect(failed.status).toBe(503);expect(count(f.slot.sql,'user')).toBe(1);expect(count(f.slot.sql,'hosted_member_admissions')).toBe(0);
  f.central.faults.batch=false;expect((await f.accept()).status).toBe(200);expect(count(f.slot.sql,'user')).toBe(2);
 });
 it('rejects restore into a hosted target with a pending invitation before changing generation or access',async()=>{
  const f=await invitationFixture();const exported=await f.call('/api/export',{origin:f.slot.origin,cookie:f.ownerSession.cookie});expect(exported.status,await exported.clone().text()).toBe(200);const bundle=await exported.json();
  expect((await f.createInvitation()).status).toBe(200);const before=f.slot.sql.prepare('SELECT generation,revision FROM site').get();
  const restore=await f.call('/api/restore',{origin:f.slot.origin,cookie:f.ownerSession.cookie,body:{bundle}});expect(restore.status,await restore.clone().text()).toBe(409);expect(await restore.text()).toContain('no pending invitations');
  expect(f.slot.sql.prepare('SELECT generation,revision FROM site').get()).toEqual(before);expect(count(f.slot.sql,'hosted_invitations')).toBe(1);expect(count(f.slot.sql,'members')).toBe(1);
 });
 it('lists and revokes invitations without exposing capabilities and keeps revocation final',async()=>{
  const f=await invitationFixture();expect((await f.createInvitation()).status).toBe(200);
  const list=await f.call('/api/admin/hosted/invitations',{origin:f.slot.origin,cookie:f.ownerSession.cookie});expect(list.status).toBe(200);const text=await list.text();expect(text).not.toContain(f.input.token);expect(text).not.toContain('token_hash');expect(JSON.parse(text).invitations).toHaveLength(1);
  const revokeBody={commandId:crypto.randomUUID()},path='/api/admin/hosted/invitations/'+f.input.commandId+'/revoke';
  for(let i=0;i<2;i++){const response=await f.call(path,{origin:f.slot.origin,cookie:f.ownerSession.cookie,body:revokeBody});expect(response.status,await response.clone().text()).toBe(200);expect(await response.json()).toMatchObject({invitation:{status:'revoked'}});}
  expect((await f.accept()).status).toBe(403);expect(count(f.slot.sql,'user')).toBe(1);
 });
 it('rejects missing/unverified/wrong-account and wrong-workspace capabilities without joining anyone',async()=>{
  const f=await invitationFixture();expect((await f.createInvitation()).status).toBe(200);const unverified=await f.seed({email:'unverified@example.test',verified:false});
  expect((await f.preview('')).status).toBe(401);expect((await f.preview(unverified.cookie)).status).toBe(401);expect((await f.preview(f.owner.cookie)).status).toBe(403);
  expect((await f.preview(f.member.cookie,{workspaceId:f.slots[1].workspaceId,token:f.input.token})).status).toBe(403);
  expect((await f.preview(f.member.cookie,{workspaceId:f.slot.workspaceId,token:'b'.repeat(64)})).status).toBe(403);
  expect((await f.accept(f.member.cookie,{workspaceId:f.slot.workspaceId,token:f.input.token,subject:f.owner.user.id})).status).toBe(400);
  const cross=await f.call('/api/hosted/invitations/accept',{cookie:f.member.cookie,body:{workspaceId:f.slot.workspaceId,token:f.input.token},headers:{Origin:f.slot.origin}});expect(cross.status).toBe(403);
  expect(count(f.slot.sql,'user')).toBe(1);expect(count(f.slot.sql,'hosted_member_admissions')).toBe(0);
 });
 it('includes admitted member indexes in hosted logout without ending the workspace owner session',async()=>{
  const f=await invitationFixture();expect((await f.createInvitation()).status).toBe(200);const response=await f.accept();expect(response.status).toBe(200);const accepted=await response.json() as {receipt:{userId:string}};
  const memberLocal=await f.workspaceCookie(f.slot,accepted.receipt.userId);
  expect((await f.call('/api/hosted/sign-out',{cookie:f.member.cookie,body:{}})).status).toBe(200);
  expect(f.slot.sql.prepare('SELECT userId FROM session').all()).toEqual([{userId:f.ownerSession.id}]);
  expect(await (await f.call('/api/session',{origin:f.slot.origin,cookie:memberLocal.cookie})).json()).toMatchObject({user:null});
  expect((await f.call('/api/bootstrap',{origin:f.slot.origin,cookie:f.ownerSession.cookie})).status).toBe(200);
 });
});

describe('hosted membership lifecycle HTTP boundary',()=>{
 async function admitted(){const f=await invitationFixture();expect((await f.createInvitation()).status).toBe(200);const accepted=await f.accept();expect(accepted.status).toBe(200);const value=await accepted.json() as {receipt:{userId:string}},memberLocal=await f.workspaceCookie(f.slot,value.receipt.userId);return {...f,memberId:value.receipt.userId,memberLocal};}
 async function review(f:Awaited<ReturnType<typeof admitted>>){const response=await f.call('/api/admin/hosted/members/'+f.memberId,{origin:f.slot.origin,cookie:f.ownerSession.cookie});expect(response.status,await response.clone().text()).toBe(200);return await response.json() as {generation:number;revision:number;reviewHash:string;member:{epoch:number}};}
 function command(f:Awaited<ReturnType<typeof admitted>>,r:Awaited<ReturnType<typeof review>>,action:'roles'|'remove'|'restore',roles?:string[]){return {commandId:crypto.randomUUID(),userId:f.memberId,action,...(roles?{roles}:{}),expectedGeneration:r.generation,expectedRevision:r.revision,expectedMemberEpoch:r.member.epoch,reviewHash:r.reviewHash,reason:'Reviewed synthetic membership change'};}
 const change=(f:Awaited<ReturnType<typeof admitted>>,body:unknown,cookie=f.ownerSession.cookie)=>f.call('/api/admin/hosted/members/changes',{origin:f.slot.origin,cookie,body});
 it('reviews removal, ends member access, restores stable identity without restoring sessions, and does not replay old changes',async()=>{
  const f=await admitted(),first=await review(f),remove=command(f,first,'remove'),removed=await change(f,remove);expect(removed.status,await removed.clone().text()).toBe(200);const original=await removed.json();
  expect(original).toMatchObject({version:1,commandId:remove.commandId,action:'remove',member:{userId:f.memberId,active:false,epoch:1}});
  expect((await f.call('/api/bootstrap',{origin:f.slot.origin,cookie:f.memberLocal.cookie})).status).toBe(401);expect((await f.call('/api/bootstrap',{origin:f.slot.origin,cookie:f.ownerSession.cookie})).status).toBe(200);
  expect(await (await f.call('/api/hosted/workspaces',{cookie:f.member.cookie})).json()).toEqual({workspaces:[],pending:[]});
  const restored=await change(f,command(f,await review(f),'restore',['participant']));expect(restored.status,await restored.clone().text()).toBe(200);expect(await restored.json()).toMatchObject({member:{userId:f.memberId,roles:['participant'],active:true,epoch:2}});
  expect((await f.call('/api/bootstrap',{origin:f.slot.origin,cookie:f.memberLocal.cookie})).status).toBe(401);
  const before=count(f.slot.sql,'journal'),replay=await change(f,remove);expect(replay.status).toBe(200);expect(await replay.json()).toEqual(original);expect(count(f.slot.sql,'journal')).toBe(before);expect(f.slot.sql.prepare('SELECT active,roles,hosted_epoch FROM members WHERE user_id=?').get(f.memberId)).toEqual({active:1,roles:'["participant"]',hosted_epoch:2});
  const fresh=await f.workspaceCookie(f.slot,f.memberId);expect((await f.call('/api/bootstrap',{origin:f.slot.origin,cookie:fresh.cookie})).status).toBe(200);expect(count(f.slot.sql,'user')).toBe(2);
 });
 it('requires current owner authority even from an invited administrator',async()=>{
  const f=await admitted();const promote=await change(f,command(f,await review(f),'roles',['admin']));expect(promote.status,await promote.clone().text()).toBe(200);const admin=await f.workspaceCookie(f.slot,f.memberId);
  for(const path of ['/api/admin/hosted/members','/api/admin/hosted/members/'+f.ownerSession.id])expect((await f.call(path,{origin:f.slot.origin,cookie:admin.cookie})).status).toBe(403);
  const current=await review(f),body=command(f,current,'remove');expect((await change(f,body,admin.cookie)).status).toBe(403);expect((await change(f,body,'')).status).toBe(401);expect(f.slot.sql.prepare('SELECT active FROM members WHERE user_id=?').get(f.memberId)).toEqual({active:1});
 });
 it('rejects stale review, forged fields and cross-origin changes without effect',async()=>{
  const f=await admitted(),first=await review(f),body=command(f,first,'remove');
  expect((await change(f,{...body,actorId:f.ownerSession.id})).status).toBe(400);
  expect((await f.call('/api/admin/hosted/members/changes',{origin:f.slot.origin,cookie:f.ownerSession.cookie,body,headers:{Origin:issuer}})).status).toBe(403);
  const newInvite={...f.input,commandId:crypto.randomUUID(),token:'c'.repeat(64)};expect((await f.call('/api/admin/hosted/invitations',{origin:f.slot.origin,cookie:f.ownerSession.cookie,body:newInvite})).status).toBe(200);
  expect((await change(f,body)).status).toBe(409);expect(f.slot.sql.prepare('SELECT active FROM members WHERE user_id=?').get(f.memberId)).toEqual({active:1});expect(count(f.slot.sql,'hosted_member_commands')).toBe(0);
  const logs=JSON.stringify(vi.mocked(console.info).mock.calls);for(const privateValue of [f.member.user.email,f.memberLocal.cookie,body.reviewHash])expect(logs).not.toContain(privateValue);
 });
});

async function ownershipFixture(){
 const f=await invitationFixture();expect((await f.createInvitation()).status).toBe(200);const accepted=await f.accept();expect(accepted.status).toBe(200);const memberId=(await accepted.json() as {receipt:{userId:string}}).receipt.userId;
 const memberReview=await f.call('/api/admin/hosted/members/'+memberId,{origin:f.slot.origin,cookie:f.ownerSession.cookie});expect(memberReview.status).toBe(200);const review=await memberReview.json() as {generation:number;revision:number;reviewHash:string;member:{epoch:number}};
 const promoted=await f.call('/api/admin/hosted/members/changes',{origin:f.slot.origin,cookie:f.ownerSession.cookie,body:{commandId:crypto.randomUUID(),userId:memberId,action:'roles',roles:['admin'],expectedGeneration:review.generation,expectedRevision:review.revision,expectedMemberEpoch:review.member.epoch,reviewHash:review.reviewHash,reason:'Explicitly grant admin before ownership review'}});expect(promoted.status,await promoted.clone().text()).toBe(200);
 const memberSession=await f.workspaceCookie(f.slot,memberId),ownershipReview=await f.call('/api/admin/hosted/ownership/review/'+memberId,{origin:f.slot.origin,cookie:f.ownerSession.cookie});expect(ownershipReview.status,await ownershipReview.clone().text()).toBe(200);
 const current=await ownershipReview.json() as {generation:number;revision:number;reviewHash:string;ownerEpoch:number;member:{epoch:number}};
 const command={commandId:crypto.randomUUID(),userId:memberId,expectedGeneration:current.generation,expectedRevision:current.revision,expectedOwnerEpoch:current.ownerEpoch,expectedTargetEpoch:current.member.epoch,reviewHash:current.reviewHash,reason:'Explicit synthetic transfer to existing administrator'};
 const transfer=(body:unknown=command,cookie=f.ownerSession.cookie,headers:Record<string,string>={})=>f.call('/api/admin/hosted/ownership',{origin:f.slot.origin,cookie,body,headers});
 const recover=(action:'reconcile'|'cancel',cookie=f.owner.cookie,body:unknown={})=>f.call('/api/hosted/ownership/'+command.commandId+'/'+action,{cookie,body});
 return {...f,memberId,memberSession,command,transfer,recover};
}
describe('hosted ownership HTTP saga',()=>{
 it('moves local and directory ownership after explicit administrator review, preserves enrollment and requires fresh sessions for both accounts',async()=>{
  const f=await ownershipFixture(),initial={directory:f.central.sql.prepare('SELECT * FROM directory_enrollments').all(),local:f.slot.sql.prepare('SELECT * FROM hosted_enrollments').all()};
  const response=await f.transfer();expect(response.status,await response.clone().text()).toBe(200);const result=await response.json();
  expect(result).toMatchObject({status:'transferred',commandId:f.command.commandId,workspaceId:f.slot.workspaceId,siteId:f.slot.siteId,generation:1,fromUserId:f.ownerSession.id,toUserId:f.memberId});
  expect(f.slot.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.memberId);expect(f.central.sql.prepare('SELECT subject,user_id,version FROM directory_owners').get()).toEqual({subject:f.member.user.id,user_id:f.memberId,version:2});
  expect({directory:f.central.sql.prepare('SELECT * FROM directory_enrollments').all(),local:f.slot.sql.prepare('SELECT * FROM hosted_enrollments').all()}).toEqual(initial);
  for(const cookie of [f.ownerSession.cookie,f.memberSession.cookie])expect((await f.call('/api/bootstrap',{origin:f.slot.origin,cookie})).status).toBe(401);
  const fresh=await f.workspaceCookie(f.slot,f.memberId);expect((await f.call('/api/admin/hosted/members',{origin:f.slot.origin,cookie:fresh.cookie})).status).toBe(200);
  const originalFresh=await f.workspaceCookie(f.slot,f.ownerSession.id);expect((await f.call('/api/bootstrap',{origin:f.slot.origin,cookie:originalFresh.cookie})).status).toBe(200);expect((await f.call('/api/admin/hosted/members',{origin:f.slot.origin,cookie:originalFresh.cookie})).status).toBe(403);
  for(const account of [f.owner,f.member])expect(await (await f.call('/api/hosted/workspaces',{cookie:account.cookie})).json()).toMatchObject({workspaces:[navigation(f.slot)]});
  expect(await (await f.recover('reconcile')).json()).toEqual(result);expect(count(f.slot.sql,'hosted_owner_transfers')).toBe(1);
  const text=JSON.stringify(result),logs=JSON.stringify(vi.mocked(console.info).mock.calls);for(const value of [f.owner.user.id,f.member.user.id,f.command.reviewHash])expect(text).not.toContain(value);for(const value of [f.command.reviewHash,f.owner.cookie,f.member.user.email])expect(logs).not.toContain(value);
 });
 it.each(['reconcile','cancel'] as const)('recovers a lost local commit through issuer %s without repeating or reversing the transfer',async action=>{
  const f=await ownershipFixture();f.slot.faults.loseOwnershipResponse=true;const response=await f.transfer();expect(response.status).toBe(503);expect(await response.text()).not.toContain('private-synthetic');
  expect(f.slot.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.memberId);expect(f.central.sql.prepare('SELECT subject FROM directory_owners').get()!.subject).toBe(f.owner.user.id);
  expect((await f.transfer()).status).toBe(401);const pending=await f.call('/api/hosted/ownership',{cookie:f.owner.cookie});expect(pending.status).toBe(200);expect(await pending.json()).toMatchObject({transfers:[{commandId:f.command.commandId,workspaceId:f.slot.workspaceId}]});
  const before=count(f.slot.sql,'journal'),recovery=await f.recover(action);expect(recovery.status,await recovery.clone().text()).toBe(200);const value=await recovery.json();expect(value).toMatchObject({status:'transferred',commandId:f.command.commandId});
  expect(await (await f.recover(action)).json()).toEqual(value);expect(count(f.slot.sql,'journal')).toBe(before);expect(count(f.slot.sql,'hosted_owner_transfers')).toBe(1);expect(f.central.sql.prepare('SELECT subject FROM directory_owners').get()!.subject).toBe(f.member.user.id);
  expect(await (await f.call('/api/hosted/ownership',{cookie:f.owner.cookie})).json()).toEqual({transfers:[],recent:[{...(value as Record<string,unknown>),workspaceName:'My Club Workspace'}]});
 });
 it('recovers a completed directory finalization by command after its HTTP response is lost',async()=>{
  const f=await ownershipFixture();f.central.faults.loseOwnershipFinalizationResponse=true;expect((await f.transfer()).status).toBe(503);
  expect(f.central.sql.prepare('SELECT status FROM directory_ownership_transfers').get()!.status).toBe('transferred');const before=count(f.slot.sql,'journal'),history=f.central.sql.prepare('SELECT * FROM directory_ownership_transfers').all();
  // A fresh account page knows neither the command nor its lost receipt.
  f.central.queries.length=0;const listed=await f.call('/api/hosted/ownership',{cookie:f.owner.cookie});expect(listed.status).toBe(200);const recovered=await listed.json() as {transfers:unknown[];recent:Record<string,unknown>[]};
  expect(recovered.transfers).toEqual([]);expect(recovered.recent).toHaveLength(1);expect(recovered.recent[0]).toMatchObject({status:'transferred',commandId:f.command.commandId,workspaceName:'My Club Workspace',workspaceId:f.slot.workspaceId,siteId:f.slot.siteId,fromUserId:f.ownerSession.id,toUserId:f.memberId,generation:1});
  expect(Object.keys(recovered.recent[0]).sort()).toEqual(['status','commandId','workspaceId','workspaceName','siteId','generation','fromUserId','toUserId','revision','at'].sort());
  expect(f.central.queries.filter(row=>row.query.includes('json_each(?)'))).toHaveLength(1);
  expect(await (await f.call('/api/hosted/ownership',{cookie:f.member.cookie})).json()).toEqual({transfers:[],recent:[]});expect((await f.call('/api/hosted/ownership')).status).toBe(401);
  const response=await f.recover('reconcile');expect(response.status,await response.clone().text()).toBe(200);const result=await response.json();expect(recovered.recent).toEqual([{...(result as Record<string,unknown>),workspaceName:'My Club Workspace'}]);
  const text=JSON.stringify(recovered);for(const secret of [f.owner.user.id,f.member.user.id,f.command.reviewHash,f.command.reason])expect(text).not.toContain(secret);
  expect(count(f.slot.sql,'journal')).toBe(before);expect(f.central.sql.prepare('SELECT * FROM directory_ownership_transfers').all()).toEqual(history);
 });
 it('retains a reservation after a local failure and requires a permanent cancellation before releasing capacity',async()=>{
  const f=await ownershipFixture();f.slot.faults.batch=true;expect((await f.transfer()).status).toBe(503);f.slot.faults.batch=false;
  expect(count(f.slot.sql,'hosted_owner_transfers')).toBe(0);expect(f.central.sql.prepare('SELECT status FROM directory_ownership_transfers').get()!.status).toBe('reserved');
  expect(await (await f.recover('reconcile')).json()).toMatchObject({status:'reserved'});expect(count(f.slot.sql,'hosted_owner_transfers')).toBe(0);
  const cancelled=await f.recover('cancel');expect(cancelled.status,await cancelled.clone().text()).toBe(200);const value=await cancelled.json();expect(value).toMatchObject({status:'cancelled',commandId:f.command.commandId});expect(f.slot.sql.prepare('SELECT outcome FROM hosted_owner_transfers').get()!.outcome).toBe('cancelled');
  expect(await (await f.transfer()).json()).toEqual(value);expect(f.slot.sql.prepare('SELECT user_id FROM workspace_owners').get()!.user_id).toBe(f.ownerSession.id);expect(f.central.sql.prepare('SELECT subject FROM directory_owners').get()!.subject).toBe(f.owner.user.id);
  expect(await (await f.call('/api/hosted/ownership',{cookie:f.owner.cookie})).json()).toEqual({transfers:[],recent:[{...(value as Record<string,unknown>),workspaceName:'My Club Workspace'}]});
 });
 it('rejects forged review/receipt fields, cross-origin requests, other accounts and unverified recovery',async()=>{
  const f=await ownershipFixture();expect((await f.transfer({...f.command,fromSubject:f.member.user.id})).status).toBe(400);expect((await f.transfer(f.command,f.ownerSession.cookie,{Origin:issuer})).status).toBe(403);
  expect((await f.transfer(f.command,f.memberSession.cookie)).status).toBe(403);expect((await f.transfer({...f.command,expectedOwnerEpoch:f.command.expectedOwnerEpoch+1})).status).toBe(409);expect(count(f.central.sql,'directory_ownership_transfers')).toBe(0);
  f.slot.faults.batch=true;expect((await f.transfer()).status).toBe(503);f.slot.faults.batch=false;
  expect((await f.recover('reconcile',f.member.cookie)).status).toBe(403);expect((await f.recover('cancel','')).status).toBe(401);expect((await f.recover('cancel',f.owner.cookie,{receipt:{status:'cancelled'}})).status).toBe(400);
  const cross=await f.call('/api/hosted/ownership/'+f.command.commandId+'/cancel',{cookie:f.owner.cookie,body:{},headers:{Origin:f.slot.origin}});expect(cross.status).toBe(403);
  f.central.sql.prepare('UPDATE user SET emailVerified=0 WHERE id=?').run(f.owner.user.id);expect((await f.recover('cancel')).status).toBe(401);expect(count(f.slot.sql,'hosted_owner_transfers')).toBe(0);expect(f.central.sql.prepare('SELECT status FROM directory_ownership_transfers').get()!.status).toBe('reserved');
 });
 it('provides a fixed unauthenticated recovery hand-off without granting access or accepting redirect destinations',async()=>{
  const f=await fixture(),command=crypto.randomUUID(),response=await f.call('/api/hosted/account?ownership='+command,{origin:f.slots[0].origin});
  expect(response.status).toBe(303);expect(response.headers.get('Location')).toBe(issuer+'/account/security#ownership='+command);expect(count(f.central.sql,'directory_ownership_transfers')).toBe(0);
  const plain=await f.call('/api/hosted/account',{origin:f.slots[0].origin});expect(plain.headers.get('Location')).toBe(issuer+'/account/security');
  for(const invalid of ['not-a-uuid','https://attacker.test','%2F%2Fattacker.test'])expect((await f.call('/api/hosted/account?ownership='+invalid,{origin:f.slots[0].origin})).status).toBe(400);
  expect((await f.call('/api/hosted/ownership/'+command+'/reconcile',{body:{}})).status).toBe(401);expect(count(f.central.sql,'directory_ownership_transfers')).toBe(0);
 });
});


describe('managed event sample-data isolation',()=>{
 it.each(['host','reserved-entry'] as const)('rejects a sample creation overlapping a managed %s without partial mutation',async kind=>{
  const f=await fixture(),actor=await f.seed();expect((await f.create(actor.cookie)).status).toBe(200);
  const local=await f.workspaceCookie(),slot=f.slots[0],sample=createSampleData(slot.siteId);
  const call=(path:string,body:unknown)=>f.call(path,{origin:slot.origin,cookie:local.cookie,body});
  const ok=async(path:string,body:unknown)=>{const response=await call(path,body);expect(response.status,await response.clone().text()).toBe(200);return response.json() as Promise<any>;};
  await ok('/api/admin/presets',{item:sample.presets[0]});
  if(kind==='host'){
   const event=sample.events[0];await ok('/api/event-management/configuration',{commandId:crypto.randomUUID(),id:event.id,expectedGeneration:1,expectedVersion:0,reason:'Create an explicit managed event before sample import.',definition:{name:event.name,date:event.date,timezone:event.timezone,presetId:event.presetId,presetVersion:event.presetVersion,recordPolicy:event.recordPolicy},host:{kind:'independent',name:'Synthetic organizer'},registrationOpen:false});
  }else{
   const event={...sample.events[0],id:'separate-request-event'};await ok('/api/admin/events',{item:event});await ok('/api/admin/people',{item:sample.people[0]});
   const entry=sample.entries[0];await ok('/api/event-management/registration',{commandId:crypto.randomUUID(),id:crypto.randomUUID(),expectedGeneration:1,expectedVersion:0,reason:'Reserve an entry pending review.',definition:{eventId:event.id,entryId:entry.id,personId:entry.archerId,bow:entry.bow,state:'requested',hostRef:null,representation:{kind:'unknown'},representationSource:{kind:'declared'},setup:{name:entry.name,archerNumber:entry.archerNumber,division:'',distance:entry.distance,unit:entry.unit,face:entry.face,shootingOrder:entry.shootingOrder},decisionReason:null}});
  }
  const before={aggregates:slot.sql.prepare('SELECT * FROM aggregates ORDER BY collection,id').all(),journal:count(slot.sql,'journal'),revision:slot.sql.prepare('SELECT revision FROM site').get()};
  const response=await call('/api/admin/seed',{});expect(response.status,await response.clone().text()).toBe(409);expect(await response.text()).toContain('registration');
  expect(slot.sql.prepare('SELECT * FROM aggregates ORDER BY collection,id').all()).toEqual(before.aggregates);expect(count(slot.sql,'journal')).toBe(before.journal);expect(slot.sql.prepare('SELECT revision FROM site').get()).toEqual(before.revision);expect(count(f.slots[1].sql,'aggregates')).toBe(0);
 });
});

it('sample creation loses its site-revision CAS when an event host commits after the exclusion read',async()=>{
 const f=await fixture(),actor=await f.seed();expect((await f.create(actor.cookie)).status).toBe(200);
 const local=await f.workspaceCookie(),slot=f.slots[0],sample=createSampleData(slot.siteId),call=(path:string,body:unknown)=>f.call(path,{origin:slot.origin,cookie:local.cookie,body});
 expect((await call('/api/admin/presets',{item:sample.presets[0]})).status).toBe(200);
 slot.hooks.beforeBatch=async()=>{const event=sample.events[0],response=await call('/api/event-management/configuration',{commandId:crypto.randomUUID(),id:event.id,expectedGeneration:1,expectedVersion:0,reason:'A concurrent organizer creates the managed event.',definition:{name:event.name,date:event.date,timezone:event.timezone,presetId:event.presetId,presetVersion:event.presetVersion,recordPolicy:event.recordPolicy},host:{kind:'independent',name:'Concurrent organizer'},registrationOpen:false});expect(response.status,await response.clone().text()).toBe(200);};
 const response=await call('/api/admin/seed',{});expect(response.status,await response.clone().text()).toBe(409);
 expect(slot.sql.prepare("SELECT COUNT(*) n FROM aggregates WHERE collection='eventHosts'").get()!.n).toBe(1);
 for(const collection of ['people','entries','groups','lanes'])expect(slot.sql.prepare('SELECT COUNT(*) n FROM aggregates WHERE collection=?').get(collection)!.n).toBe(0);
 expect(slot.sql.prepare("SELECT COUNT(*) n FROM audit WHERE kind='sample-data-created'").get()!.n).toBe(0);
});

it('serves account pages with the same browser policy as the workspace app',async()=>{
 const f=await fixture(),env={...f.env,ASSETS:{fetch:async()=>new Response('account shell',{headers:{'Content-Type':'text/html',ETag:'"shell"'}})} as unknown as Fetcher};
 for(const path of ['/account','/account/sign-in','/icon.svg']){
  const response=await f.send(new Request(issuer+path),env);
  expect(response.status).toBe(200);expect(await response.text()).toBe('account shell');expect(response.headers.get('ETag')).toBe('"shell"');
  expect(response.headers.get('Content-Security-Policy')).toContain("script-src 'self'");expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
  expect(response.headers.get('X-Frame-Options')).toBe('DENY');expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');expect(response.headers.get('Cache-Control')).toBe('no-store, no-transform');
 }
});
