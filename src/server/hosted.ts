import type {Env} from './db';
import type {User} from '../domain/types';
import type {WorkspaceAuthContext,WorkspaceDestination} from '../domain/auth-context';
import {confirmationLink,createIdentityProvider,identityProviderResponse,type IdentityProviderContext} from './identity-provider';
import {hostedBinding,hostedConfig} from './hosted-auth';
import {listHostedMembershipsForSubject,reserveHostedMembership} from './hosted-memberships';
import {acceptHostedInvitation,reviewHostedInvitation} from './hosted-invitations';
import {reviewHostedOwnership,transferHostedOwner,readHostedOwnershipOutcome,cancelHostedOwnership} from './hosted-member-lifecycle';
import {reserveHostedOwnership,readHostedOwnership,listHostedOwnership,listRecentHostedOwnership,completeHostedOwnership,type HostedOwnershipRecord} from './hosted-ownership';
import {listWorkspaceReservations,listWorkspaceReservationsForRevocation,provisionWorkspace,type DirectoryContext} from './hosted-directory';
import {beginHostedRevocation,applyHostedRevocation,completeHostedRevocation,passwordAccount,resetHostedPassword,type HostedRevocation} from './hosted-revocation';
import {issueCode,matchCode,passwordEmail,passwordMailer,unusableCode,type PasswordMailer} from './password-codes';
import {EMAIL_BUCKET_LIMIT,consumeAuth,requestSource} from './auth-admission';
import {HostedEnrollmentError,workspaceReservationSchema,type HostedActor,type DirectoryReservation} from './hosted-contract';
import {z} from 'zod';
import {enrollHostedOwner} from './hosted-enrollment';
import {resolveWorkspaceEnv} from './workspaces';
import {readJson} from './request';
import {staticResponse} from './static-response';
import {HTTPException} from 'hono/http-exception';

const unavailable=()=>new HostedEnrollmentError(503,'unavailable','Account services are temporarily unavailable. Your saved workspace records are unchanged.');
function origin(value:unknown,local:boolean):value is string{
 if(typeof value!=='string')return false;
 try{const url=new URL(value);return url.origin===value&&!url.username&&!url.password&&(url.protocol==='https:'||local&&url.protocol==='http:');}catch{return false;}
}
export function identityContext(env:Env):IdentityProviderContext|null{
 const values=[env.IDENTITY_ORIGIN,env.IDENTITY_DB,env.IDENTITY_SECRET];if(values.every(value=>value===undefined))return null;
 const local=(env.APP_ENV??env.ENVIRONMENT)==='local';
 if(!origin(env.IDENTITY_ORIGIN,local)||!env.IDENTITY_DB||typeof env.IDENTITY_DB.prepare!=='function'||typeof env.IDENTITY_DB.batch!=='function'||!env.IDENTITY_SECRET||env.IDENTITY_SECRET.length<32)throw unavailable();
 const db=env.IDENTITY_DB;
 return {db,origin:env.IDENTITY_ORIGIN,secret:env.IDENTITY_SECRET,local,
  isOperator:async userId=>!!await db.prepare('SELECT 1 FROM identity_operators WHERE user_id=? AND active=1').bind(userId).first(),
  sendVerificationEmail:env.IDENTITY_MAILER?async message=>{
   const result=await env.IDENTITY_MAILER!.fetch(new Request('https://identity-mailer.internal/verification',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(message)}));
   if(!result.ok)throw unavailable();await result.body?.cancel();
  }:undefined,
 };
}
function directoryContext(env:Env,identity:IdentityProviderContext):DirectoryContext{
 const maxOwnedWorkspaces=env.HOSTED_MAX_OWNED_WORKSPACES===undefined?3:Number(env.HOSTED_MAX_OWNED_WORKSPACES);
 if(!Number.isSafeInteger(maxOwnedWorkspaces)||maxOwnedWorkspaces<1||maxOwnedWorkspaces>1000)throw unavailable();
 return {db:identity.db,issuer:identity.origin,local:identity.local,maxOwnedWorkspaces};
}
async function accountActor(identity:IdentityProviderContext,request:Request):Promise<HostedActor|null>{
 const session=await createIdentityProvider(identity).api.getSession({headers:request.headers,query:{disableCookieCache:true}});
 if(!session?.user||!session.user.emailVerified)return null;
 return {issuer:identity.origin,subject:session.user.id,name:session.user.name,email:session.user.email,emailVerified:true};
}

/** Navigation is derived from the trusted catalog and current local membership.
 * A stale directory receipt never grants or resurrects workspace access. */
async function destinations(env:Env,records:DirectoryReservation[]):Promise<WorkspaceDestination[]>{
 const result:WorkspaceDestination[]=[];
 for(const record of records){
  if(record.status!=='active')continue;
  const reservation=record.reservation;
  const selected=await resolveWorkspaceEnv(new Request(new URL('/api/session',reservation.origin)),env),config=hostedConfig(selected);
  if(!config||config.workspaceId!==reservation.workspaceId||config.siteId!==reservation.siteId||config.issuer!==reservation.issuer)throw unavailable();
  const member=await hostedBinding(selected,config,reservation.userId,reservation.subject);
  if(member)result.push({id:reservation.workspaceId,siteId:reservation.siteId,name:reservation.workspaceName,origin:reservation.origin});
 }
 return result;
}
const invitationRequest=z.object({workspaceId:z.string().min(1).max(200),token:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const invalidInvitation=()=>new HostedEnrollmentError(403,'identity-required','This invitation is unavailable for this account. Check the original link and sign in with its intended verified account.');
/** Only the immutable operator catalog chooses a binding. The browser supplies
 * an ID to validate, never a hostname, database binding or account identity. */
async function invitationWorkspace(env:Env,identity:IdentityProviderContext,workspaceId:string){
 const row=await identity.db.prepare(`SELECT w.id,w.origin,w.site_id,e.reservation FROM directory_workspaces w
  JOIN directory_enrollments e ON e.id=w.reservation_id AND e.workspace_id=w.id
  WHERE w.id=? AND w.state='active' AND e.receipt IS NOT NULL`).bind(workspaceId).first<{id:string;origin:string;site_id:string;reservation:string}>();
 if(!row)throw invalidInvitation();
 const parsed=workspaceReservationSchema.safeParse(JSON.parse(row.reservation));
 if(!parsed.success)throw unavailable();const reservation=parsed.data;
 if(reservation.workspaceId!==row.id||reservation.siteId!==row.site_id||reservation.origin!==row.origin||reservation.issuer!==identity.origin)throw unavailable();
 const selected=await resolveWorkspaceEnv(new Request(new URL('/api/session',row.origin)),env),config=hostedConfig(selected);
 if(!config||config.issuer!==identity.origin||config.workspaceId!==row.id||config.siteId!==row.site_id)throw unavailable();
 return {selected,config,workspace:{id:row.id,origin:row.origin,siteId:row.site_id,name:reservation.workspaceName}};
}
async function allDestinations(env:Env,identity:IdentityProviderContext,actor:HostedActor,records:DirectoryReservation[]){
 const result=await destinations(env,records),seen=new Set(result.map(value=>value.id));
 for(const member of await listHostedMembershipsForSubject(directoryContext(env,identity),actor)){
  if(seen.has(member.workspaceId))continue;
  const target=await invitationWorkspace(env,identity,member.workspaceId);
  if(member.origin!==target.workspace.origin||member.siteId!==target.workspace.siteId)throw unavailable();
  if(await hostedBinding(target.selected,target.config,member.userId,actor.subject)){result.push(target.workspace);seen.add(member.workspaceId);}
 }
 return result;
}
export async function workspaceAuthContext(env:Env,user:User|null):Promise<WorkspaceAuthContext>{
 const config=hostedConfig(env);if(!config)return {version:1,mode:'local'};
 let deviceIdentity:{userId:string;loginIdentifier:string}|undefined;
 if(user){
  const linked=await env.DB.prepare('SELECT device_login_identifier FROM hosted_identities WHERE issuer=? AND user_id=?').bind(config.issuer,user.id).first<{device_login_identifier:string}>();
  if(!linked?.device_login_identifier)throw unavailable();
  deviceIdentity={userId:user.id,loginIdentifier:linked.device_login_identifier};
 }
 return {version:1,mode:'hosted',workspace:{id:config.workspaceId,siteId:config.siteId,name:config.workspaceName},signInPath:'/api/hosted/sign-in',accountSecurityPath:'/api/hosted/account',directoryPath:'/api/hosted/workspaces',...(deviceIdentity?{deviceIdentity}:{})};
}
export async function workspaceDestinations(env:Env,user:User):Promise<WorkspaceDestination[]>{
 const config=hostedConfig(env),identity=identityContext(env);if(!config||!identity||config.issuer!==identity.origin)throw unavailable();
 const link=await env.DB.prepare('SELECT subject FROM hosted_identities WHERE issuer=? AND user_id=?').bind(config.issuer,user.id).first<{subject:string}>();
 if(!link)throw unavailable();
 const actor:HostedActor={issuer:config.issuer,subject:link.subject,name:user.name,email:user.email,emailVerified:true};
 return allDestinations(env,identity,actor,await listWorkspaceReservations(directoryContext(env,identity),actor));
}

const ownershipChange=z.object({commandId:z.uuid(),userId:z.string().min(1).max(200),expectedGeneration:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),expectedRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),expectedOwnerEpoch:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),expectedTargetEpoch:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),reviewHash:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().trim().min(1).max(2000)}).strict();
/** Browser responses contain stable local identities and confirmation only.
 * Issuer subjects, reservations and trusted local receipts stay server-side. */
function ownershipResult(record:HostedOwnershipRecord){
 const r=record.reservation;
 return {status:record.status,commandId:r.commandId,workspaceId:r.workspaceId,siteId:r.siteId,generation:r.generation,fromUserId:r.fromUserId,toUserId:r.toUserId,
  ...(record.status==='transferred'?{revision:record.receipt.revision,at:record.receipt.transferredAt}:record.status==='cancelled'?{at:record.receipt.cancelledAt}:{at:r.createdAt})};
}
export async function reviewWorkspaceOwnership(env:Env,user:User,userId:string){
 const result=await reviewHostedOwnership(env,user,userId);return {...result.review,ownerEpoch:result.from.epoch};
}
export async function transferWorkspaceOwnership(env:Env,user:User,input:unknown){
 const parsed=ownershipChange.safeParse(input);if(!parsed.success)throw new HostedEnrollmentError(400,'invalid-request','The ownership transfer request is invalid.');
 const value=parsed.data,config=hostedConfig(env),identity=identityContext(env);
 if(!config||!identity||config.issuer!==identity.origin)throw unavailable();
 const linked=await env.DB.prepare('SELECT subject FROM hosted_identities WHERE issuer=? AND user_id=?').bind(config.issuer,user.id).first<{subject:string}>();if(!linked)throw unavailable();
 const actor:HostedActor={issuer:config.issuer,subject:linked.subject,name:user.name,email:user.email,emailVerified:true},context=directoryContext(env,identity);
 let record=await readHostedOwnership(context,actor,value.commandId);
 if(record){
  const r=record.reservation;
  if(r.workspaceId!==config.workspaceId||r.siteId!==config.siteId||r.fromUserId!==user.id||r.toUserId!==value.userId||r.generation!==value.expectedGeneration||r.expectedRevision!==value.expectedRevision||r.expectedOwnerEpoch!==value.expectedOwnerEpoch||r.expectedTargetEpoch!==value.expectedTargetEpoch||r.reviewHash!==value.reviewHash||r.reason!==value.reason)throw new HostedEnrollmentError(409,'command-conflict','This ownership command already identifies a different review. Open account transfer recovery to check its result.');
 }else{
  const current=await reviewHostedOwnership(env,user,value.userId),review=current.review;
  if(review.generation!==value.expectedGeneration||review.revision!==value.expectedRevision||review.reviewHash!==value.reviewHash||current.from.epoch!==value.expectedOwnerEpoch||current.to.epoch!==value.expectedTargetEpoch||current.from.subject!==actor.subject||current.from.issuer!==actor.issuer||current.to.issuer!==actor.issuer)throw new HostedEnrollmentError(409,'command-conflict','Ownership or membership changed. Review the intended new owner again.');
  record=await reserveHostedOwnership(context,actor,{commandId:value.commandId,workspaceId:config.workspaceId,siteId:config.siteId,generation:review.generation,fromUserId:user.id,toSubject:current.to.subject,toUserId:current.to.userId,expectedOwnerEpoch:current.from.epoch,expectedTargetEpoch:current.to.epoch,expectedRevision:review.revision,reviewHash:review.reviewHash,reason:value.reason});
 }
 if(record.status!=='reserved')return ownershipResult(record);
 // Recovery reads the original reservation. It must never manufacture another
 // transfer or release quota based on an absent receipt while one may commit.
 let outcome=await readHostedOwnershipOutcome(env,record.reservation);
 if(!outcome){try{outcome={status:'transferred',receipt:await transferHostedOwner(env,user,record.reservation)};}catch(error){if(error instanceof HostedEnrollmentError&&error.status===409)throw new HostedEnrollmentError(409,'command-conflict','Ownership changed during this review. Open account transfer recovery to check or cancel the original transfer before starting another.');throw error;}}
 return ownershipResult(await completeHostedOwnership(context,actor,record.reservation.id,outcome));
}

async function boundedAuthRequest(request:Request){
 if(!request.body)return request;
 const reader=request.body.getReader(),parts:Uint8Array[]=[];let length=0;
 try{
  while(true){const next=await reader.read();if(next.done)break;length+=next.value.byteLength;if(length>16_384){await reader.cancel();return null;}parts.push(next.value);}
 }finally{reader.releaseLock();}
 const bytes=new Uint8Array(length);let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.byteLength;}
 const headers=new Headers(request.headers);headers.delete('Content-Length');
 return new Request(request.url,{method:request.method,headers,body:bytes,signal:request.signal});
}
/** Ends this person's sessions in every workspace that ever held a place for
 * them, including pending and removed ones. One failure does not spare the rest,
 * but nothing is marked complete unless every workspace confirmed. */
async function sweepWorkspaces(env:Env,identity:IdentityProviderContext,revocation:HostedRevocation){
 const context=directoryContext(env,identity),targets=new Map<string,{origin:string;siteId:string}>();
 for(const {reservation} of await listWorkspaceReservationsForRevocation(context,revocation))targets.set(reservation.workspaceId,reservation);
 // This index is written before local member admission. Include pending and
 // removed members so an interrupted acceptance cannot escape a logout fence.
 for(const member of await listHostedMembershipsForSubject(context,revocation))if(!targets.has(member.workspaceId))targets.set(member.workspaceId,member);
 const failures:unknown[]=[];
 for(const [workspaceId,target] of targets)try{
  const selected=await resolveWorkspaceEnv(new Request(new URL('/api/session',target.origin)),env),config=hostedConfig(selected);
  if(!config||config.workspaceId!==workspaceId||config.siteId!==target.siteId||config.issuer!==revocation.issuer)throw unavailable();
  await applyHostedRevocation(selected,revocation);
 }catch(error){failures.push(error);}
 if(failures.length)throw failures[0];
 await completeHostedRevocation(identity,revocation);
}

const codeEmail=z.email().max(320).toLowerCase();
const codeRequest=z.object({email:codeEmail}).strict();
const codeRedemption=z.object({email:codeEmail,code:z.string().regex(/^\d{6}$/),password:z.string()}).strict();
const refuse=(status:400|500|503,message:string)=>new HTTPException(status,{message});
/** Returns the refusal when a limit is spent. It counts an email the same way
 * whether or not it has an account. */
async function limited(env:Env,identity:IdentityProviderContext,namespace:'ip'|'account',key:string[],rules:{window:number;max:number}[],message='Too many attempts. Try again later.'){
 const counters={...env,DB:identity.db,BETTER_AUTH_SECRET:identity.secret};
 for(const rule of rules){
  const decision=await consumeAuth(counters,namespace,JSON.stringify([...key,rule.window]),rule,EMAIL_BUCKET_LIMIT);
  if(decision.full)return Response.json({error:'We’re busy right now. Nothing changed. Try again in a few minutes.'},{status:503,headers:{'Retry-After':'60'}});
  if(!decision.allowed)return Response.json({error:message},{status:429,headers:{'Retry-After':String(decision.retryAfter??rule.window)}});
 }
 return null;
}
const passwordUser=(identity:IdentityProviderContext,email:string)=>identity.db.prepare(`SELECT u.id,u.name,u.email FROM "user" u WHERE u.email=? AND ${passwordAccount}`).bind(email).first<{id:string;name:string;email:string}>();
/** Runs after the reply, so neither the reply nor its timing tells whether the
 * email has an account. */
async function sendPasswordCode(identity:IdentityProviderContext,mailer:PasswordMailer,email:string){
 try{
  const user=await passwordUser(identity,email),code=user&&await issueCode(identity.db,identity.secret,user.id,passwordAccount);
  if(user&&code)await mailer(passwordEmail(user.email,user.name,code,identity.origin));
 }catch{console.error(JSON.stringify({event:'password_code_send_failed'}));}
}
async function passwordCodeRoute(request:Request,env:Env,identity:IdentityProviderContext,execution?:ExecutionContext):Promise<Response>{
 const mailer=passwordMailer(env);if(!mailer)throw refuse(503,'We can’t send password emails right now. Try again later.');
 const source=requestSource(env,request);
 const busy=await limited(env,identity,'ip',[source,'password-code'],[{window:60,max:10}]);if(busy)return busy;
 const parsed=codeRequest.safeParse(await readJson(request,4096));if(!parsed.success)throw refuse(400,'Enter a valid email address.');
 const {email}=parsed.data;
 const spent=await limited(env,identity,'account',['password-code',email],[{window:900,max:3}],'You’ve asked for several codes. Use the newest one, or try again in 15 minutes.');if(spent)return spent;
 const sending=sendPasswordCode(identity,mailer,email);
 if(execution)execution.waitUntil(sending);else await sending;
 return Response.json({ok:true});
}
/** Better Auth's own route tells new accounts apart when an email fails and lets
 * the caller choose the link's destination. This one does neither. */
async function sendConfirmation(env:Env,identity:IdentityProviderContext,email:string){
 try{
  const user=await identity.db.prepare('SELECT id,email FROM "user" WHERE email=? AND emailVerified=0').bind(email).first<{id:string;email:string}>();
  // Silent, like the daily limit on codes.
  if(!user||await limited(env,identity,'account',['confirmation-day',user.id],[{window:86_400,max:5}]))return;
  await identity.sendVerificationEmail!({to:user.email,url:await confirmationLink(identity,user)});
 }catch{console.error(JSON.stringify({event:'confirmation_send_failed'}));}
}
async function confirmationRoute(request:Request,env:Env,identity:IdentityProviderContext,execution?:ExecutionContext):Promise<Response>{
 if(!identity.sendVerificationEmail)throw refuse(503,'We can’t send emails right now. Try again later.');
 const source=requestSource(env,request);
 const busy=await limited(env,identity,'ip',[source,'confirmation'],[{window:60,max:10}]);if(busy)return busy;
 const parsed=codeRequest.safeParse(await readJson(request,4096));if(!parsed.success)throw refuse(400,'Enter a valid email address.');
 const spent=await limited(env,identity,'account',['confirmation',parsed.data.email],[{window:900,max:3}],'You’ve asked for several emails. Use the newest one, or try again in 15 minutes.');if(spent)return spent;
 const sending=sendConfirmation(env,identity,parsed.data.email);
 if(execution)execution.waitUntil(sending);else await sending;
 return Response.json({ok:true});
}
async function redeemPasswordCode(request:Request,env:Env,identity:IdentityProviderContext,execution?:ExecutionContext):Promise<Response>{
 const source=requestSource(env,request);
 const busy=await limited(env,identity,'ip',[source,'password-code-redeem'],[{window:60,max:30}]);if(busy)return busy;
 const input=await readJson(request,4096);
 if(typeof input.password!=='string'||input.password.length<12||input.password.length>128)throw refuse(400,'Use a password of 12 to 128 characters.');
 const parsed=codeRedemption.safeParse(input);if(!parsed.success)throw refuse(400,unusableCode);
 const {email,code,password}=parsed.data;
 const spent=await limited(env,identity,'account',['password-code-redeem',email],[{window:900,max:10}]);if(spent)return spent;
 const matched=await matchCode(identity.db,identity.secret,email,passwordAccount,code);
 if(!matched)throw refuse(400,unusableCode);
 const hashed=await (await createIdentityProvider(identity).$context).password.hash(password);
 let revocation:Awaited<ReturnType<typeof resetHostedPassword>>;
 // Not a 503: that would say nothing was saved.
 try{revocation=await resetHostedPassword(identity,matched,hashed);}catch{throw refuse(500,'We can’t tell if your password changed. Try signing in with the new one.');}
 if(revocation==='full')throw refuse(503,'Your password didn’t change. Try again shortly.');
 if(!revocation)throw refuse(400,unusableCode);
 // The password has changed whatever happens next. A workspace that cannot be
 // reached still drops the old session when its 15-minute lease ends, or at the
 // next sign-in there. New sessions from the old sign-in are already refused.
 const swept=sweepWorkspaces(env,identity,revocation).then(()=>true,()=>{console.error(JSON.stringify({event:'password_code_sweep_failed'}));return false;});
 execution?.waitUntil(swept);
 return Response.json({ok:true,signedOut:await swept});
}
async function identityRoute(request:Request,env:Env,identity:IdentityProviderContext,execution?:ExecutionContext):Promise<Response>{
 const url=new URL(request.url),path=url.pathname;
 if(path.startsWith('/api/auth/')||path==='/.well-known/openid-configuration'||path==='/.well-known/oauth-authorization-server'){
  const bounded=await boundedAuthRequest(request);if(!bounded)return Response.json({error:'The account request is too large.'},{status:413});
  return identityProviderResponse(identity,bounded);
 }
 if(path==='/api/ready')return Response.json({ok:true,build:env.BUILD_ID??'local'});
 if(!path.startsWith('/api/')){
  if(path==='/')return Response.redirect(new URL('/account',url),303);
  return env.ASSETS?staticResponse(await env.ASSETS.fetch(request)):new Response('Account interface unavailable.',{status:503});
 }
 if(!['GET','HEAD','OPTIONS'].includes(request.method)&&request.headers.get('Origin')!==identity.origin)return Response.json({error:'Request origin is not allowed.'},{status:403});
 if(path==='/api/hosted/session'&&request.method==='GET'){
  const session=await createIdentityProvider(identity).api.getSession({headers:request.headers,query:{disableCookieCache:true}});
  const user=session?.user;
  const canCreateWorkspace=!!user?.emailVerified&&!!await identity.db.prepare('SELECT 1 FROM identity_customers WHERE user_id=? AND active=1').bind(user.id).first();
  return Response.json({user:user?{id:user.id,name:user.name,email:user.email,emailVerified:user.emailVerified,twoFactorEnabled:!!user.twoFactorEnabled}:null,signupEnabled:!!identity.sendVerificationEmail,canCreateWorkspace,passwordEmail:!!passwordMailer(env)});
 }
 if(path==='/api/hosted/confirmation'&&request.method==='POST')return confirmationRoute(request,env,identity,execution);
 if(path==='/api/hosted/password-code'&&request.method==='POST')return passwordCodeRoute(request,env,identity,execution);
 if(path==='/api/hosted/password-code/redeem'&&request.method==='POST')return redeemPasswordCode(request,env,identity,execution);
 const context=directoryContext(env,identity);
 if(path==='/api/hosted/sign-out'&&request.method==='POST'){
  // Sign-out remains available if email verification has been removed. The
  // signed-cookie receipt resumes a partial sweep after issuer sessions end.
  const revocation=await beginHostedRevocation(identity,request);
  await sweepWorkspaces(env,identity,revocation);
  return createIdentityProvider(identity).api.signOut({headers:request.headers,asResponse:true});
 }
 const actor=await accountActor(identity,request);if(!actor)return Response.json({error:'Sign in with a verified account to continue.'},{status:401});
 if(path==='/api/hosted/ownership'&&request.method==='GET'){
  const [pending,recent]=await Promise.all([listHostedOwnership(context,actor),listRecentHostedOwnership(context,actor)]);
  // A completion between the two reads may appear in both. Prefer its durable
  // terminal outcome instead of offering another pending action for that ID.
  const completed=new Set(recent.map(record=>record.reservation.id)),records=pending.filter(record=>!completed.has(record.reservation.id));
  const ids=[...new Set([...records,...recent].map(record=>record.reservation.workspaceId))];
  const names=ids.length?await identity.db.prepare(`SELECT w.id,json_extract(e.reservation,'$.workspaceName') AS name FROM directory_workspaces w JOIN directory_enrollments e ON e.id=w.reservation_id WHERE w.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all<{id:string;name:string}>():{success:true,results:[]};
  if(!names.success)throw unavailable();const byId=new Map(names.results.map(row=>[row.id,row.name]));
  const workspaceName=(id:string)=>{const name=byId.get(id);if(typeof name!=='string'||!name)throw unavailable();return name;};
  return Response.json({transfers:records.map(({reservation:r})=>({commandId:r.commandId,workspaceId:r.workspaceId,workspaceName:workspaceName(r.workspaceId),siteId:r.siteId,generation:r.generation,fromUserId:r.fromUserId,toUserId:r.toUserId,createdAt:r.createdAt})),recent:recent.map(record=>({...ownershipResult(record),workspaceName:workspaceName(record.reservation.workspaceId)}))});
 }
 const ownershipAction=path.match(/^\/api\/hosted\/ownership\/([^/]+)\/(reconcile|cancel)$/);
 if(ownershipAction&&request.method==='POST'){
  const commandId=z.uuid().safeParse(ownershipAction[1]),body=z.object({}).strict().safeParse(await readJson(request,16_384));
  if(!commandId.success||!body.success)throw new HostedEnrollmentError(400,'invalid-request','The ownership recovery request is invalid.');
  let record=await readHostedOwnership(context,actor,commandId.data);
  if(!record)throw new HostedEnrollmentError(403,'identity-required','This ownership transfer is unavailable for this account.');
  if(record.status==='reserved'){
   const target=await invitationWorkspace(env,identity,record.reservation.workspaceId);
   const outcome=ownershipAction[2]==='cancel'?await cancelHostedOwnership(target.selected,record.reservation):await readHostedOwnershipOutcome(target.selected,record.reservation);
   if(outcome)record=await completeHostedOwnership(context,actor,record.reservation.id,outcome);
  }
  return Response.json(ownershipResult(record));
 }
 if(path==='/api/hosted/workspaces'&&request.method==='GET'){
  const records=await listWorkspaceReservations(context,actor);
  return Response.json({workspaces:await allDestinations(env,identity,actor,records),pending:records.filter(record=>record.status==='reserved').map(({reservation})=>({commandId:reservation.commandId,name:reservation.workspaceName,createdAt:reservation.createdAt}))});
 }
 if((path==='/api/hosted/invitations/preview'||path==='/api/hosted/invitations/accept')&&request.method==='POST'){
  const parsed=invitationRequest.safeParse(await readJson(request,16_384));
  if(!parsed.success)throw new HostedEnrollmentError(400,'invalid-request','The invitation request is invalid.');
  const {workspaceId,token}=parsed.data,target=await invitationWorkspace(env,identity,workspaceId);
  const review=await reviewHostedInvitation(target.selected,actor,token);
  if(path.endsWith('/preview'))return Response.json({workspace:target.workspace,invitation:review.invitation,alreadyAccepted:review.alreadyAccepted});
  const member=await reserveHostedMembership(context,actor,{workspaceId,...(review.existingUserId?{existingUserId:review.existingUserId}:{})});
  const receipt=await acceptHostedInvitation(target.selected,actor,token,{...member,invitationId:review.invitation.id,generation:review.invitation.generation});
  return Response.json({workspace:target.workspace,receipt});
 }
 if(path==='/api/hosted/workspaces'&&request.method==='POST'){
  const eligible=await identity.db.prepare('SELECT 1 FROM identity_customers WHERE user_id=? AND active=1').bind(actor.subject).first();
  if(!eligible)return Response.json({error:'This account needs a hosted workspace invitation before it can create a workspace.'},{status:403});
  const input=await readJson(request,16_384);
  const record=await provisionWorkspace(context,actor,input as {commandId:string;name:string},async reservation=>{
   const selected=await resolveWorkspaceEnv(new Request(new URL('/api/session',reservation.origin)),env),config=hostedConfig(selected);
   if(!config||config.issuer!==actor.issuer||config.workspaceId!==reservation.workspaceId||config.siteId!==reservation.siteId)throw unavailable();
   return enrollHostedOwner(selected.DB,reservation);
  });
  const listed=await destinations(env,[record]);
  if(listed.length!==1)throw unavailable();
  return Response.json({workspace:listed[0]});
 }
 return Response.json({error:'Account route not found.'},{status:404});
}

type ApplicationFetch=(request:Request,env:Env,context?:ExecutionContext)=>Response|Promise<Response>;
/** Dedicated identity-origin protocol router. OAuth token exchanges do not use
 * workspace JSON/Origin middleware; maintained provider checks still apply. */
export function hostedFetch(application:ApplicationFetch):ApplicationFetch{
 return async(request,env,context)=>{
  let identity:IdentityProviderContext|null;
  try{identity=identityContext(env);}catch{return Response.json({error:unavailable().message},{status:503,headers:{'Cache-Control':'no-store'}});}
  if(!identity||new URL(request.url).origin!==identity.origin)return application(request,env,context);
  const requestId=crypto.randomUUID(),start=performance.now();let response:Response;
  try{response=await identityRoute(request,env,identity,context);}catch(error){
   const known=error instanceof HostedEnrollmentError||error instanceof HTTPException;
   response=Response.json({error:known?error.message:unavailable().message,requestId},{status:known?error.status:503});
  }
  const api=new URL(request.url).pathname.startsWith('/api/'),headers=new Headers(response.headers);headers.set('Cache-Control',api?'no-store':'no-store, no-transform');headers.set('X-Content-Type-Options','nosniff');headers.set('X-Request-ID',requestId);
  if(response.status===503&&!headers.has('Retry-After'))headers.set('Retry-After','2');
  // No URL, query, email, subject, credential, authorization code or request body.
  if(api||response.status>=400)console.info(JSON.stringify({event:'identity_request',requestId,method:request.method,status:response.status,durationMs:Math.round((performance.now()-start)*100)/100,build:env.BUILD_ID??'local'}));
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
 };
}
