import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {exportJWK,generateKeyPair,SignJWT,type JWTPayload} from 'jose';
import {afterEach,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import {auth,authenticationResponse,currentUser} from '../src/server/auth';
import {hostedAuth,hostedConfig,HOSTED_SESSION_SECONDS} from '../src/server/hosted-auth';
import {enrollHostedOwner} from '../src/server/hosted-enrollment';
import {HOSTED_PROVIDER_ID,type WorkspaceReservation} from '../src/server/hosted-contract';
import type {Env} from '../src/server/db';
import {exportBundle,restoreBundle} from '../src/server/portability';
import type {User} from '../src/domain/types';
import {applyHostedRevocation,type HostedRevocation} from '../src/server/hosted-revocation';
import {createHostedInvitation,acceptHostedInvitation} from '../src/server/hosted-invitations';
import {reserveHostedMembership} from '../src/server/hosted-memberships';
import {hostedBinding} from '../src/server/hosted-auth';

const instant=1_800_000_000_000,databases:DatabaseSync[]=[];
let keys:Awaited<ReturnType<typeof generateKeyPair>>,wrongKeys:Awaited<ReturnType<typeof generateKeyPair>>,jwk:Awaited<ReturnType<typeof exportJWK>>;
beforeAll(async()=>{keys=await generateKeyPair('RS256');wrongKeys=await generateKeyPair('RS256');jwk={...await exportJWK(keys.publicKey),kid:'synthetic-signing-key',alg:'RS256',use:'sig'};});
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(instant);});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();vi.unstubAllGlobals();for(const db of databases.splice(0))db.close();});

async function fixture(beforeMigration=false){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of ['0001_initial.sql','0002_operation_journal.sql','0003_auth_admission.sql','0004_hosted_enrollment.sql','0016_quick_practice.sql','0017_archer_profiles.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 const faults={beforeSessionInsert:undefined as (()=>void)|undefined,binding:false,beforeVersionRead:undefined as (()=>void)|undefined,afterVersionRead:undefined as (()=>void)|undefined,versionReads:0};
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  async first(column?:string){if(faults.binding&&this.query.startsWith('SELECT h.subject'))throw Error('synthetic-private-binding-secret');const row=sql.prepare(this.query).get(...this.values);return column?row?.[column]??null:row??null;}
  execute(){if(/^insert into "session"/i.test(this.query))faults.beforeSessionInsert?.();const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};}
  async all(){return this.execute();}async run(){return this.execute();}
 }
 const db={prepare:(query:string)=>new Statement(query),async exec(query:string){sql.exec(query);return {count:1,duration:0};},async batch(statements:Statement[]){sql.exec('BEGIN');try{const result=statements.map(statement=>statement.execute());sql.exec('COMMIT');return result;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 const origin='https://club.synthetic.test',issuer='https://identity.synthetic.test';
 sql.prepare('UPDATE site SET site_id=?').run('hosted-site');
 const reservation:WorkspaceReservation={version:1,id:crypto.randomUUID(),commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),workspaceId:'synthetic-workspace',origin,siteId:'hosted-site',generation:1,userId:crypto.randomUUID(),issuer,subject:'immutable-provider-subject',workspaceName:'Synthetic Club',ownerName:'Original owner',ownerEmail:'original@example.test',providerId:HOSTED_PROVIDER_ID,createdAt:new Date(instant).toISOString()};
 const migrate=()=>{for(const file of ['0005_hosted_auth.sql','0006_hosted_revocation.sql','0007_hosted_invitations.sql','0008_hosted_member_sessions.sql','0009_hosted_member_lifecycle.sql'])sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));};
 if(!beforeMigration)migrate();await enrollHostedOwner(db,reservation);if(beforeMigration)migrate();
 const central=new DatabaseSync(':memory:');databases.push(central);central.exec('CREATE TABLE user(id TEXT PRIMARY KEY,hostedLogoutVersion INTEGER NOT NULL DEFAULT 0)');central.prepare('INSERT INTO user(id) VALUES(?)').run(reservation.subject);
 const identityDb={prepare:(query:string)=>({bind:(...values:SQLInputValue[])=>({async first(){faults.versionReads++;faults.beforeVersionRead?.();const row=central.prepare(query).get(...values)??null;faults.afterVersionRead?.();return row;}})})} as unknown as D1Database;
 const env={DB:db,IDENTITY_DB:identityDb,IDENTITY_ORIGIN:issuer,BETTER_AUTH_SECRET:'synthetic-local-secret'.repeat(3),APP_ORIGIN:origin,APP_ENV:'production',WORKSPACE_SITE_ID:reservation.siteId,HOSTED_ISSUER:issuer,HOSTED_CLIENT_ID:'synthetic-client',HOSTED_CLIENT_SECRET:'synthetic-client-secret',HOSTED_WORKSPACE_ID:reservation.workspaceId,HOSTED_WORKSPACE_NAME:reservation.workspaceName} as Env;
 const provider={claims:{} as JWTPayload,wrongSignature:false,missingIdToken:false,unavailable:false,nonce:'',requests:[] as {url:string;method:string;body:string}[],discoveryIssuer:issuer};
 const fetchMock=vi.fn(async(input:RequestInfo|URL,init?:RequestInit)=>{
  const request=new Request(input,init);provider.requests.push({url:request.url,method:request.method,body:request.body?await request.clone().text():''});
  if(provider.unavailable)throw Error('synthetic-private-provider-failure');
  if(request.url===issuer+'/.well-known/openid-configuration')return Response.json({issuer:provider.discoveryIssuer,authorization_endpoint:issuer+'/api/auth/oauth2/authorize',token_endpoint:issuer+'/api/auth/oauth2/token',userinfo_endpoint:issuer+'/api/auth/oauth2/userinfo',jwks_uri:issuer+'/api/auth/jwks',id_token_signing_alg_values_supported:['RS256']});
  if(request.url===issuer+'/api/auth/jwks')return Response.json({keys:[jwk]});
  if(request.url===issuer+'/api/auth/oauth2/token'){
   const token=await new SignJWT({sub:reservation.subject,email:reservation.ownerEmail,email_verified:true,name:'Fresh provider name',nonce:provider.nonce,opennock_logout_version:0,...provider.claims}).setProtectedHeader({alg:'RS256',kid:'synthetic-signing-key'}).setIssuer(String(provider.claims.iss??issuer)).setAudience(provider.claims.aud??env.HOSTED_CLIENT_ID!).setIssuedAt().setExpirationTime(provider.claims.exp??Math.floor(Date.now()/1000)+300).sign(provider.wrongSignature?wrongKeys.privateKey:keys.privateKey);
   return Response.json({access_token:'synthetic-access-token',token_type:'Bearer',expires_in:300,scope:'openid profile email',...(!provider.missingIdToken?{id_token:token}:{})});
  }
  throw Error('Unexpected external request '+request.url);
 });vi.stubGlobal('fetch',fetchMock);
 const start=async()=>{
  const request=new Request(origin+'/api/hosted/sign-in',{headers:{Origin:origin}});
  const response=await hostedAuth(env,request).api.signInSocial({headers:request.headers,body:{provider:HOSTED_PROVIDER_ID,callbackURL:'/'},asResponse:true});
  expect(response.status,await response.clone().text()).toBe(200);
  const body=await response.json() as {url:string},url=new URL(body.url);
  expect(url.origin).toBe(issuer);expect(url.searchParams.get('code_challenge_method')).toBe('S256');expect(url.searchParams.get('code_challenge')).toBeTruthy();expect(url.searchParams.get('nonce')).toBeTruthy();
  provider.nonce=url.searchParams.get('nonce')!;
  return {state:url.searchParams.get('state')!,cookie:response.headers.getSetCookie().map(value=>value.split(';')[0]).join('; '),url};
 };
 const finish=async(flow:Awaited<ReturnType<typeof start>>,state=flow.state)=>{provider.nonce=flow.url.searchParams.get('nonce')!;return authenticationResponse(env,new Request(origin+'/api/auth/callback/'+HOSTED_PROVIDER_ID+'?'+new URLSearchParams({code:'synthetic-code',state,iss:issuer}),{headers:{Cookie:flow.cookie}}));};
 const login=async()=>finish(await start());
 const sessions=()=>sql.prepare('SELECT * FROM "session"').all();
 const cookie=(response:Response)=>response.headers.getSetCookie().map(value=>value.split(';')[0]).filter(value=>value.startsWith('__Secure-better-auth.session_token=')).join('; ');
 return {sql,db,central,env,reservation,origin,issuer,provider,fetchMock,faults,start,finish,login,sessions,cookie};
}
async function denied(response:Response){expect(response.status,await response.clone().text()).toBe(302);const target=new URL(response.headers.get('Location')!);expect(target.origin).toBe('https://club.synthetic.test');expect(target.pathname).toBe('/');expect(target.searchParams.get('error')).toBeTruthy();expect(response.headers.getSetCookie().join('')).not.toContain('__Secure-better-auth.session_token=');}
/** Isolate the authentication race from lifecycle policy: perform the same
 * atomic epoch transition but deliberately retain sessions to test the read
 * fence independently of the production lifecycle's session deletion. */
function membershipChange(f:Awaited<ReturnType<typeof fixture>>,userId:string,active:number,roles:string[]){
 f.sql.exec('BEGIN');try{
  f.sql.exec('UPDATE hosted_membership_clock SET epoch=epoch+1 WHERE id=1');
  f.sql.prepare('UPDATE members SET active=?,roles=?,hosted_epoch=(SELECT epoch FROM hosted_membership_clock WHERE id=1) WHERE user_id=?').run(active,JSON.stringify(roles),userId);
  f.sql.exec('COMMIT');
 }catch(error){f.sql.exec('ROLLBACK');throw error;}
}
async function admittedMember(f:Awaited<ReturnType<typeof fixture>>,beforeAcceptance?:(member:{subject:string;userId:string})=>Promise<void>){
 for(const file of ['0001_workspace_directory.sql','0004_workspace_memberships.sql'])f.central.exec(readFileSync(new URL('../identity-migrations/'+file,import.meta.url),'utf8'));
 f.central.prepare("INSERT INTO directory_workspaces(id,origin,site_id,generation,state,reservation_id) VALUES(?,?,?,1,'active',?)").run(f.reservation.workspaceId,f.origin,f.reservation.siteId,f.reservation.id);
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }
  bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
  execute(){const results=f.central.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(f.central.prepare('SELECT changes() n').get()!.n)}};}
  async all(){return this.execute();}async first(){return this.execute().results[0]??null;}
 }
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){f.central.exec('BEGIN');try{const results=statements.map(s=>s.execute());f.central.exec('COMMIT');return results;}catch(error){f.central.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
 const actor={issuer:f.issuer,subject:'invited-verified-subject',name:'Invited adult',email:'invited@example.test',emailVerified:true},token='a'.repeat(64);
 f.central.prepare('INSERT INTO user(id) VALUES(?)').run(actor.subject);
 const invitation=await createHostedInvitation(f.env,{id:f.reservation.userId,name:f.reservation.ownerName,email:f.reservation.ownerEmail,roles:['admin']},{commandId:crypto.randomUUID(),token,email:actor.email,name:actor.name,roles:['scorer']});
 const index=await reserveHostedMembership({db,issuer:f.issuer,local:false,maxOwnedWorkspaces:3},actor,{workspaceId:f.reservation.workspaceId});
 await beforeAcceptance?.(index);
 const reservation={...index,invitationId:invitation.id,generation:invitation.generation};
 const receipt=await acceptHostedInvitation(f.env,actor,token,reservation);
 f.provider.claims={sub:actor.subject,email:actor.email,email_verified:true};
 return {actor,token,index,reservation,receipt};
}

describe('hosted relying-party authentication',()=>{
 it('binds actual OAuth state and session to the local membership epoch without exposing it as client input',async()=>{
  const f=await fixture(),flow=await f.start();
  const state=f.sql.prepare('SELECT value FROM verification').all().map(row=>JSON.parse(String(row.value))).find(row=>row.oauthState===flow.state);
  expect(state.serverContext).toEqual({opennockWorkspace:{version:1,workspaceId:f.reservation.workspaceId,siteId:f.reservation.siteId,generation:1,membershipClock:0}});
  const response=await f.finish(flow);expect(response.headers.get('Location')).toBe('/');
  expect(f.sessions()[0]).toMatchObject({hostedLogoutVersion:0,hostedMembershipEpoch:0,hostedGeneration:1});
  const session=await auth(f.env,new Request(f.origin)).api.getSession({headers:new Headers({Cookie:f.cookie(response)}),query:{disableCookieCache:true}});
  expect(session?.session).not.toHaveProperty('hostedLogoutVersion');expect(session?.session).not.toHaveProperty('hostedMembershipEpoch');expect(session?.session).not.toHaveProperty('hostedGeneration');
  await expect(hostedAuth(f.env,new Request(f.origin)).api.signInSocial({body:{provider:HOSTED_PROVIDER_ID,callbackURL:'/',additionalData:{serverContext:{opennockWorkspace:{membershipClock:999}}}}})).rejects.toMatchObject({status:'FORBIDDEN'});
 });
 it.each(['missing','site','workspace','generation','clock'] as const)('rejects %s trusted callback context, including old callbacks from before the membership contract',async kind=>{
  const f=await fixture(),flow=await f.start(),row=f.sql.prepare('SELECT id,value FROM verification').all().find(row=>JSON.parse(String(row.value)).oauthState===flow.state)!;
  const state=JSON.parse(String(row.value));
  if(kind==='missing')delete state.serverContext;else state.serverContext.opennockWorkspace[{site:'siteId',workspace:'workspaceId',generation:'generation',clock:'membershipClock'}[kind]]=kind==='generation'?2:kind==='clock'?'0':'wrong';
  f.sql.prepare('UPDATE verification SET value=? WHERE id=?').run(JSON.stringify(state),row.id!);
  await denied(await f.finish(flow));expect(f.sessions()).toHaveLength(0);
 });
 it('invalidates old member sessions and pre-change OAuth flows through removal and restoration without changing stable identity',async()=>{
  const f=await fixture(),member=await admittedMember(f),response=await f.login(),flow=await f.start(),device=f.sql.prepare('SELECT device_login_identifier FROM hosted_identities WHERE user_id=?').get(member.index.userId)!.device_login_identifier;
  const request=new Request(f.origin+'/api/operations',{headers:{Cookie:f.cookie(response)}}),providerCalls=f.provider.requests.length;
  membershipChange(f,member.index.userId,0,['scorer']);expect(await currentUser(f.env,request)).toBeNull();
  membershipChange(f,member.index.userId,1,['participant']);expect(await currentUser(f.env,request)).toBeNull();expect(f.provider.requests).toHaveLength(providerCalls);
  await denied(await f.finish(flow));expect(f.sessions()).toHaveLength(1);
  const fresh=await f.login();expect(fresh.headers.get('Location')).toBe('/');expect((await currentUser(f.env,new Request(f.origin,{headers:{Cookie:f.cookie(fresh)}})))?.roles).toEqual(['participant']);
  expect(f.sessions().find(row=>row.hostedMembershipEpoch===2)).toMatchObject({userId:member.index.userId,hostedGeneration:1,hostedLogoutVersion:0});
  expect(f.sql.prepare('SELECT device_login_identifier FROM hosted_identities WHERE user_id=?').get(member.index.userId)!.device_login_identifier).toBe(device);
 });
 it.each(['before-read','after-read','held-insert'] as const)('blocks a role-change callback race %s without borrowing the new role',async timing=>{
  const f=await fixture(),member=await admittedMember(f),flow=await f.start();
  const change=()=>membershipChange(f,member.index.userId,1,['coach']);
  if(timing==='before-read')change();if(timing==='after-read')f.faults.beforeVersionRead=change;if(timing==='held-insert')f.faults.beforeSessionInsert=change;
  const response=await f.finish(flow);if(timing==='held-insert')expect(response.status).toBe(503);else{await denied(response);expect(new URL(response.headers.get('Location')!).searchParams.get('error')).toBe(timing==='before-read'?'workspace_membership_changed':'unable_to_create_session');}expect(f.sessions()).toHaveLength(0);
 });
 it('preserves another member’s current session and in-flight login when one membership changes',async()=>{
  const f=await fixture(),member=await admittedMember(f);f.provider.claims={};
  const owner=await f.login(),ownerFlow=await f.start(),request=new Request(f.origin,{headers:{Cookie:f.cookie(owner)}});
  membershipChange(f,member.index.userId,1,['participant']);
  const calls=f.provider.requests.length;f.faults.versionReads=0;expect((await currentUser(f.env,request))?.id).toBe(f.reservation.userId);expect(f.provider.requests).toHaveLength(calls);expect(f.faults.versionReads).toBe(0);
  expect((await f.finish(ownerFlow)).headers.get('Location')).toBe('/');expect(f.sessions()).toHaveLength(2);expect(f.sessions().every(row=>row.hostedMembershipEpoch===0)).toBe(true);
 });
 it('keeps the membership fence independent from global logout and rejects obsolete or absent fields at actual INSERT',async()=>{
  const f=await fixture(),member=await admittedMember(f);membershipChange(f,member.index.userId,1,['participant']);
  const insert=(epoch:unknown,generation:unknown)=>f.sql.prepare('INSERT INTO session(id,token,userId,createdAt,updatedAt,expiresAt,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) VALUES(?,?,?,?,?,?,0,?,?)').run(crypto.randomUUID(),crypto.randomUUID(),member.index.userId,new Date(instant).toISOString(),new Date(instant).toISOString(),new Date(instant+900000).toISOString(),epoch as SQLInputValue,generation as SQLInputValue);
  for(const [epoch,generation] of [[0,1],[null,1],[1,null],[1,2],[2,1],[-1,1],[0.5,1]])expect(()=>insert(epoch,generation)).toThrow();
  insert(1,1);expect(f.sessions()).toHaveLength(1);expect(f.sessions()[0].hostedLogoutVersion).toBe(0);
  expect(()=>f.sql.exec('UPDATE hosted_membership_clock SET epoch=0')).toThrow();expect(()=>f.sql.prepare('UPDATE members SET hosted_epoch=0 WHERE user_id=?').run(member.index.userId)).toThrow();
 });
 it('admits a verified invited account through the actual provider flow without owner, scoring or profile authority, and never reactivates it by replay',async()=>{
  const f=await fixture(),member=await admittedMember(f),response=await f.login();expect(response.headers.get('Location')).toBe('/');expect(f.sessions()).toHaveLength(1);
  const request=new Request(f.origin+'/api/bootstrap',{headers:{Cookie:f.cookie(response)}}),calls=f.provider.requests.length;f.faults.versionReads=0;const user=await currentUser(f.env,request);expect(user).toMatchObject({id:member.index.userId,roles:['scorer']});expect(f.provider.requests).toHaveLength(calls);expect(f.faults.versionReads).toBe(0);
  expect(f.sql.prepare('SELECT user_id FROM workspace_owners').all()).toEqual([{user_id:f.reservation.userId}]);expect(f.sql.prepare('SELECT COUNT(*) n FROM hosted_enrollments').get()!.n).toBe(1);
  expect(f.sql.prepare("SELECT collection FROM aggregates WHERE collection IN ('grants','people','cohorts')").all()).toEqual([]);
  f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(member.index.userId);expect(await currentUser(f.env,request)).toBeNull();await denied(await f.login());
  expect(await acceptHostedInvitation(f.env,member.actor,member.token,member.reservation)).toEqual(member.receipt);expect(f.sql.prepare('SELECT active FROM members WHERE user_id=?').get(member.index.userId)!.active).toBe(0);
 });
 it('preserves a pending-index logout fence through later invitation acceptance and requires a fresh signed version',async()=>{
  const f=await fixture(),member=await admittedMember(f,async index=>{
   expect(f.central.prepare('SELECT user_id FROM directory_memberships WHERE subject=?').get(index.subject)!.user_id).toBe(index.userId);
   expect(f.sql.prepare('SELECT 1 FROM hosted_identities WHERE subject=?').get(index.subject)).toBeUndefined();
   f.central.prepare('UPDATE user SET hostedLogoutVersion=1 WHERE id=?').run(index.subject);
   await applyHostedRevocation(f.env,{issuer:f.issuer,subject:index.subject,version:1,receiptId:'a'.repeat(64),expiresAt:instant+3600000,complete:false});
  });
  await denied(await f.login());expect(f.sessions()).toHaveLength(0);f.provider.claims.opennock_logout_version=1;
  expect((await f.login()).headers.get('Location')).toBe('/');expect(f.sessions()).toHaveLength(1);expect(f.sessions()[0]).toMatchObject({userId:member.index.userId,hostedLogoutVersion:1});
 });
 it('rejects an invited member callback held at the actual session insert after logout',async()=>{
  const f=await fixture(),member=await admittedMember(f);
  f.faults.beforeSessionInsert=()=>{f.central.prepare('UPDATE user SET hostedLogoutVersion=1 WHERE id=?').run(member.actor.subject);f.sql.prepare('INSERT INTO hosted_logout_fences(issuer,subject,minimum_version) VALUES(?,?,1) ON CONFLICT(issuer,subject) DO UPDATE SET minimum_version=1').run(f.issuer,member.actor.subject);};
  expect((await f.login()).status).toBe(503);expect(f.sessions()).toHaveLength(0);
 });
 it.each(['missing','issuer','subject','workspace','site','generation'] as const)('rejects a %s member admission proof in both the local read and final session insert',async kind=>{
  const f=await fixture(),member=await admittedMember(f);f.sql.exec('DROP TRIGGER hosted_member_admission_immutable');
  if(kind==='missing')f.sql.prepare('DELETE FROM hosted_member_admissions WHERE user_id=?').run(member.index.userId);
  else{const column={issuer:'issuer',subject:'subject',workspace:'workspace_id',site:'site_id',generation:'generation'}[kind];f.sql.prepare(`UPDATE hosted_member_admissions SET ${column}=? WHERE user_id=?`).run(kind==='generation'?2:'mismatched',member.index.userId);}
  expect(await hostedBinding(f.env,hostedConfig(f.env)!,member.index.userId,member.actor.subject,0)).toBe(false);
  expect(()=>f.sql.prepare('INSERT INTO session(id,token,userId,createdAt,updatedAt,expiresAt,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) VALUES(?,?,?,?,?,?,0,0,1)').run('denied-session','denied-token',member.index.userId,new Date(instant).toISOString(),new Date(instant).toISOString(),new Date(instant+900000).toISOString())).toThrow('authority');
  await denied(await f.login());expect(f.sessions()).toHaveLength(0);
 });
 it('completes the maintained state/nonce/PKCE signed-token flow for the exact admitted identity without storing tokens or changing local identity',async()=>{
  const f=await fixture(),response=await f.login();expect(response.status,await response.clone().text()).toBe(302);expect(response.headers.get('Location')).toBe('/');expect(f.sessions()).toHaveLength(1);
  expect(f.sql.prepare('SELECT id,email,name FROM "user"').get()).toEqual({id:f.reservation.userId,email:f.reservation.ownerEmail,name:f.reservation.ownerName});
  expect(f.sql.prepare('SELECT password,accessToken,refreshToken,idToken FROM account').get()).toEqual({password:null,accessToken:null,refreshToken:null,idToken:null});
  expect(f.sessions()[0]).toMatchObject({userId:f.reservation.userId,expiresAt:new Date(instant+HOSTED_SESSION_SECONDS*1000).toISOString()});
  expect(f.provider.requests.filter(row=>row.url.endsWith('/token'))).toHaveLength(1);expect(new URLSearchParams(f.provider.requests.find(row=>row.url.endsWith('/token'))!.body).get('code_verifier')).toBeTruthy();
 });
 it.each(['different-subject','unverified','string-verified','missing-verified','issuer','audience','nonce','expired','signature','missing-token','state'] as const)('rejects %s on every fresh callback without email merging',async kind=>{
  const f=await fixture(),flow=await f.start();
  if(kind==='different-subject')f.provider.claims.sub='other-subject-same-email';
  if(kind==='unverified')f.provider.claims.email_verified=false;
  if(kind==='string-verified')f.provider.claims.email_verified='true';
  if(kind==='missing-verified')f.provider.claims.email_verified=undefined;
  if(kind==='issuer')f.provider.claims.iss='https://different.synthetic.test';
  if(kind==='audience')f.provider.claims.aud='different-client';
  if(kind==='nonce')f.provider.claims.nonce='different-nonce';
  if(kind==='expired')f.provider.claims.exp=Math.floor(instant/1000)-100;
  if(kind==='signature')f.provider.wrongSignature=true;
  if(kind==='missing-token')f.provider.missingIdToken=true;
  await denied(await f.finish(flow,kind==='state'?'unrecognized-state':flow.state));expect(f.sessions()).toHaveLength(0);
  expect(f.sql.prepare('SELECT COUNT(*) n FROM "user"').get()!.n).toBe(1);expect(f.sql.prepare('SELECT COUNT(*) n FROM account').get()!.n).toBe(1);
 });
 it('does not reuse a consumed callback or accept a discovery issuer that differs from the configured identity authority',async()=>{
  const f=await fixture(),flow=await f.start();expect((await f.finish(flow)).headers.get('Location')).toBe('/');await denied(await f.finish(flow));expect(f.sessions()).toHaveLength(1);
  const second=await f.start();f.provider.discoveryIssuer='https://different.synthetic.test';f.provider.claims.iss=f.provider.discoveryIssuer;
  await denied(await f.finish(second));expect(f.sessions()).toHaveLength(1);
 });
 it.each(['before-read','after-read','held-insert'] as const)('blocks an older signed assertion when logout occurs %s',async timing=>{
  const f=await fixture(),flow=await f.start();
  const revoke=()=>{f.central.exec('UPDATE user SET hostedLogoutVersion=1');f.sql.prepare('INSERT INTO hosted_logout_fences(issuer,subject,minimum_version) VALUES(?,?,1) ON CONFLICT(issuer,subject) DO UPDATE SET minimum_version=1').run(f.issuer,f.reservation.subject);};
  if(timing==='before-read')f.faults.beforeVersionRead=revoke;
  if(timing==='after-read')f.faults.afterVersionRead=revoke;
  if(timing==='held-insert')f.faults.beforeSessionInsert=revoke;
  const response=await f.finish(flow);if(timing==='held-insert')expect(response.status).toBe(503);else await denied(response);
  expect(f.sessions()).toHaveLength(0);expect(f.sql.prepare('SELECT minimum_version FROM hosted_logout_fences').get()!.minimum_version).toBe(1);
 });
 it('requires the current issuer version even for a new workspace with no sweep fence, and preserves fresh sessions during an old logout retry',async()=>{
  const f=await fixture();f.central.exec('UPDATE user SET hostedLogoutVersion=1');await denied(await f.login());expect(f.sessions()).toHaveLength(0);
  f.provider.claims.opennock_logout_version=1;const response=await f.login();expect(response.headers.get('Location')).toBe('/');expect(f.sessions()).toHaveLength(1);expect(f.sessions()[0].hostedLogoutVersion).toBe(1);
  const old:HostedRevocation={issuer:f.issuer,subject:f.reservation.subject,version:1,receiptId:'a'.repeat(64),expiresAt:instant+1000,complete:true};await applyHostedRevocation(f.env,old);expect(f.sessions()).toHaveLength(1);
  expect((await currentUser(f.env,new Request(f.origin,{headers:{Cookie:f.cookie(response)}})))?.id).toBe(f.reservation.userId);
 });
 it.each([undefined,-1,0.5,'0',Number.MAX_SAFE_INTEGER])('rejects invalid signed logout version %s',async version=>{
  const f=await fixture();f.provider.claims.opennock_logout_version=version;await denied(await f.login());expect(f.sessions()).toHaveLength(0);
 });
 it.each(['member','identity','account','site','workspace','enrollment','unverified-local'] as const)('rejects a missing or mismatched %s binding',async kind=>{
  const f=await fixture(),flow=await f.start();
  if(kind==='member')f.sql.exec('UPDATE members SET active=0');
  if(kind==='identity')f.sql.exec("UPDATE hosted_identities SET subject='other-subject'");
  if(kind==='account')f.sql.exec("UPDATE account SET accountId='other-subject'");
  if(kind==='site')f.env.WORKSPACE_SITE_ID='different-site';
  if(kind==='workspace')f.env.HOSTED_WORKSPACE_ID='different-workspace';
  if(kind==='enrollment')f.sql.exec('DELETE FROM hosted_enrollments');
  if(kind==='unverified-local')f.sql.exec('UPDATE "user" SET emailVerified=0');
  await denied(await f.finish(flow));expect(f.sessions()).toHaveLength(0);
 });
 it('atomically refuses a session if membership is revoked after callback checks',async()=>{
  const f=await fixture();f.faults.beforeSessionInsert=()=>f.sql.exec('UPDATE members SET active=0');const response=await f.login();expect(response.status).toBe(503);expect(await response.text()).not.toContain('authority');expect(f.sessions()).toHaveLength(0);expect(f.sql.prepare('SELECT active FROM members').get()!.active).toBe(0);
 });
 it('uses local session/binding checks during provider outages, expires absolutely and immediately observes local removal',async()=>{
  const f=await fixture(),response=await f.login(),request=new Request(f.origin+'/api/session',{headers:{Cookie:f.cookie(response)}});
  f.fetchMock.mockClear();f.faults.versionReads=0;f.provider.unavailable=true;
  expect((await currentUser(f.env,request))?.id).toBe(f.reservation.userId);expect(f.fetchMock).not.toHaveBeenCalled();
  vi.setSystemTime(instant+10*60_000);expect((await currentUser(f.env,request))?.id).toBe(f.reservation.userId);expect(f.sessions()[0].expiresAt).toBe(new Date(instant+HOSTED_SESSION_SECONDS*1000).toISOString());
  f.sql.exec('UPDATE members SET active=0');expect(await currentUser(f.env,request)).toBeNull();f.sql.exec('UPDATE members SET active=1');
  vi.setSystemTime(instant+HOSTED_SESSION_SECONDS*1000+1);expect(await currentUser(f.env,request)).toBeNull();expect(f.fetchMock).not.toHaveBeenCalled();expect(f.faults.versionReads).toBe(0);
 });
 it('allows retained destination ownership after restore generation advances, preserving original device identity despite profile changes',async()=>{
  const source=await fixture(),f=await fixture(true);
  const owner=(target:typeof f):User=>({id:target.reservation.userId,name:target.reservation.ownerName,email:target.reservation.ownerEmail,roles:['admin']});
  const responseBeforeRestore=await f.login(),flowBeforeRestore=await f.start(),bundle=await exportBundle(source.env,owner(source));
  expect(JSON.stringify(bundle)).not.toContain(source.reservation.subject);expect(JSON.stringify(bundle)).not.toContain('device_login_identifier');
  expect(await restoreBundle(f.env,owner(f),bundle)).toMatchObject({ok:true,report:{generation:2}});
  expect(await currentUser(f.env,new Request(f.origin,{headers:{Cookie:f.cookie(responseBeforeRestore)}}))).toBeNull();
  await denied(await f.finish(flowBeforeRestore));
  f.provider.claims.email='renamed@example.test';
  const response=await f.login();expect(response.headers.get('Location')).toBe('/');expect(f.sessions().filter(row=>row.hostedGeneration===2)).toHaveLength(1);
  expect(f.sql.prepare('SELECT device_login_identifier FROM hosted_identities').get()!.device_login_identifier).toBe(f.reservation.ownerEmail);
  expect(f.sql.prepare('SELECT email FROM "user"').get()!.email).toBe(f.reservation.ownerEmail);
  expect(()=>f.sql.exec("UPDATE hosted_identities SET device_login_identifier='changed@example.test'")).toThrow();
 });
 it('blocks local credentials, identity mutation, linking and direct ID-token sign-in',async()=>{
  const f=await fixture();
  for(const path of ['sign-in/email','sign-up/email','sign-in/username','link-social','unlink-account','change-password','update-user','two-factor/verify-otp']){
   const response=await authenticationResponse(f.env,new Request(f.origin+'/api/auth/'+path,{method:'POST',headers:{Origin:f.origin,'Content-Type':'application/json'},body:JSON.stringify({email:f.reservation.ownerEmail,password:'synthetic-password-123',username:'synthetic',name:'changed',provider:HOSTED_PROVIDER_ID,providerId:HOSTED_PROVIDER_ID,code:'000000'})}));
   expect([400,403,404]).toContain(response.status);
  }
  await expect(hostedAuth(f.env,new Request(f.origin)).api.signInSocial({body:{provider:HOSTED_PROVIDER_ID,callbackURL:'/',idToken:{token:'synthetic-direct-token'}}})).rejects.toMatchObject({status:'FORBIDDEN'});
  expect(f.sessions()).toHaveLength(0);expect(f.sql.prepare('SELECT COUNT(*) n FROM account').get()!.n).toBe(1);
 });
 it('does not expose binding dependency details or issue a session',async()=>{
  const f=await fixture();f.faults.binding=true;const response=await f.login();await denied(response);expect(response.headers.get('Location')).not.toContain('synthetic-private');expect(await response.text()).not.toContain('synthetic-private');expect(f.sessions()).toHaveLength(0);
 });
 it('prevents duplicate provider subjects rather than choosing an email owner',async()=>{
  const f=await fixture();expect(()=>f.sql.prepare('INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(crypto.randomUUID(),f.reservation.subject,HOSTED_PROVIDER_ID,f.reservation.userId,instant,instant)).toThrow();
 });
 it('never creates a session through the provider-free auth instance or reuses a fresh proof after a successful callback',async()=>{
  const f=await fixture();expect(await (await auth(f.env,new Request(f.origin)).$context).internalAdapter.createSession(f.reservation.userId)).toBeNull();
  expect(f.sessions()).toHaveLength(0);expect(f.fetchMock).not.toHaveBeenCalled();
  const flow=await f.start(),request=new Request(f.origin+'/api/auth/callback/'+HOSTED_PROVIDER_ID+'?'+new URLSearchParams({code:'synthetic-code',state:flow.state,iss:f.issuer}),{headers:{Cookie:flow.cookie}}),instance=hostedAuth(f.env,request);
  expect((await instance.handler(request)).headers.get('Location')).toBe('/');
  expect(await (await instance.$context).internalAdapter.createSession(f.reservation.userId)).toBeNull();expect(f.sessions()).toHaveLength(1);
 });
 it('uses short local sessions without background renewal or hosted provider I/O',async()=>{
  const f=await fixture(),env={...f.env};for(const name of ['HOSTED_ISSUER','HOSTED_CLIENT_ID','HOSTED_CLIENT_SECRET','HOSTED_WORKSPACE_ID','HOSTED_WORKSPACE_NAME'] as const)delete env[name];
  const instance=auth(env,new Request(f.origin));expect(instance.options.emailAndPassword?.enabled).toBe(true);expect(instance.options.session?.expiresIn).toBe(30*60);expect(instance.options.session?.disableSessionRefresh).toBe(true);await instance.$context;expect(f.fetchMock).not.toHaveBeenCalled();
 });
 it('validates all-or-none operator configuration and exact origins',async()=>{
  const f=await fixture();expect(hostedConfig({} as Env)).toBeNull();expect(hostedConfig(f.env)).toMatchObject({issuer:f.issuer,origin:f.origin,siteId:f.reservation.siteId});
  for(const change of [{HOSTED_CLIENT_ID:undefined},{HOSTED_ISSUER:f.issuer+'/'},{HOSTED_ISSUER:'http://identity.test'},{HOSTED_ISSUER:f.origin},{APP_ORIGIN:undefined},{WORKSPACE_SITE_ID:undefined},{HOSTED_CLIENT_SECRET:'  secret'}])expect(()=>hostedConfig({...f.env,...change})).toThrow();
  expect(hostedConfig({...f.env,APP_ENV:'local',APP_ORIGIN:'http://localhost:4180',HOSTED_ISSUER:'http://localhost:4181'})).not.toBeNull();
 });
});
