import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {User} from '../domain/types';
import type {AppEnv} from './index';
import {auth,hasRole,userFromId} from './auth';
import {EMAIL_BUCKET_LIMIT,consumeAuth,requestSource,type AuthRule} from './auth-admission';
import {commit,hash,id,now,site,type AuditInput,type AuthorizationGuard,type Env} from './db';
import {sessionExpiry} from './event-access';
import {hostedConfig} from './hosted-auth';
import {CODE_MINUTES,codeStillOpen,issueCode,matchCode,passwordEmail,passwordMailer,unusableCode} from './password-codes';
import {readJson} from './request';

export const RESET_MINUTES=60;
// Every link that cannot be used gets this same reply. It does not say whether
// the link existed, who it was for, or why it stopped working. It also covers a
// first attempt whose success reply never arrived.
export const unusableLink='This link can’t be used. If you already chose a new password, sign in with it. Otherwise ask your club owner for a new link.';
const target=z.object({userId:z.string().min(1).max(200)}).strict();
const redemption=z.object({token:z.string().regex(/^[a-f0-9]{64}$/),password:z.string().min(12).max(128)}).strict();
const address=z.email().max(320).toLowerCase();
const codeRequest=z.object({email:address}).strict();
const codeRedemption=z.object({email:address,code:z.string().regex(/^\d{6}$/),password:z.string().min(12).max(128)}).strict();
const digest=(token:string)=>hash('opennock-password-reset-v1:'+token);
const gate='EXISTS(SELECT 1 FROM mutations WHERE id=?)';
function fail(message:string,status:400|403|409|503):never{throw new HTTPException(status,{message});}

/** The account that set up this workspace. A restore appends source history to
 * a later generation, so an imported row can never come first. */
export const ownerId=`(SELECT actor_id FROM audit WHERE kind IN ('owner-initialized','demo-owner-enrolled') ORDER BY generation,rowid LIMIT 1)`;
const passwordAccount=(user:string)=>`EXISTS(SELECT 1 FROM account WHERE userId=${user} AND providerId='credential' AND password IS NOT NULL)`;

function localOnly(env:Env){
 if(hostedConfig(env))fail('Hosted accounts recover their password at Open Nock sign-in.',403);
}
export class PasswordResetBusy extends HTTPException{
 constructor(status:429|503,message:string,readonly retryAfter:number){super(status,{message});}
}
async function admit(env:Env,namespace:'ip'|'account',key:unknown[],rule:AuthRule,message='Too many attempts. Try again shortly.',limit?:number){
 const decision=await consumeAuth(env,namespace,JSON.stringify(key),rule,limit)
  .catch(()=>{throw new PasswordResetBusy(503,'Password reset is temporarily unavailable. Try again shortly.',2);});
 if(decision.full&&limit)throw new PasswordResetBusy(503,'Password codes are busy right now. Your password hasn’t changed. Try again in a few minutes.',60);
 if(!decision.allowed)throw new PasswordResetBusy(429,message,decision.retryAfter??rule.window);
}

export async function isWorkspaceOwner(env:Env,user:User){
 if(!hasRole(user,'admin'))return false;
 const row=await env.DB.prepare(`SELECT ${ownerId} AS id`).first<{id:string|null}>();
 return row?.id===user.id;
}
async function requireOwner(env:Env,user:User){
 localOnly(env);
 if(!await isWorkspaceOwner(env,user))fail('Only the club owner can reset a member’s password.',403);
}
// Checked again inside the write. commit() already fences the member row and that
// the session exists; this adds the owner and the session's expiry.
function ownerGuard(user:User):AuthorizationGuard{
 const session=(user as User&{sessionId?:string}).sessionId;
 return {
  conditions:[`${ownerId}=?`,...(session?[`EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`]:[])],
  values:[user.id,...(session?[session,user.id]:[])],
 };
}

export async function createReset(env:Env,user:User,input:unknown,origin:string){
 await requireOwner(env,user);
 const parsed=target.safeParse(input);if(!parsed.success)fail('Choose a member.',400);
 const {userId}=parsed.data;
 if(userId===user.id)fail('You can’t make a reset link for your own account.',403);
 await admit(env,'account',['password-reset-create',user.id],{window:300,max:30});
 const token=Array.from(crypto.getRandomValues(new Uint8Array(32)),n=>n.toString(16).padStart(2,'0')).join('');
 const tokenHash=await digest(token),resetId=id(),at=now(),expiresAt=new Date(Date.now()+RESET_MINUTES*60_000).toISOString();
 const guard=ownerGuard(user);
 const saved=await commit(env.DB,await site(env.DB),user,[],{kind:'password-reset-created',after:{resetId,userId,expiresAt}},[],marker=>[
  env.DB.prepare(`UPDATE password_resets SET ended_at=?,end_reason='replaced',ended_by=? WHERE user_id=? AND ended_at IS NULL AND ${gate}`).bind(at,user.id,userId,marker),
  env.DB.prepare(`INSERT INTO password_resets(id,user_id,token_hash,created_by,created_at,expires_at) SELECT ?,?,?,?,?,? WHERE ${gate}`).bind(resetId,userId,tokenHash,user.id,at,expiresAt,marker),
 ],undefined,[],{
  conditions:[...guard.conditions,'EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1)',passwordAccount('?')],
  values:[...guard.values,userId,userId],
 });
 if(!saved)fail('This member can’t use a password link. Reload the list and check their access.',409);
 return {id:resetId,expiresAt,url:`${env.APP_ORIGIN||origin}/#reset=${token}`};
}

export async function revokeReset(env:Env,user:User,resetId:string){
 await requireOwner(env,user);
 const row=await env.DB.prepare('SELECT user_id FROM password_resets WHERE id=?').bind(resetId).first<{user_id:string}>();
 const guard=ownerGuard(user),at=now();
 const saved=!!row&&await commit(env.DB,await site(env.DB),user,[],{kind:'password-reset-revoked',after:{resetId,userId:row.user_id}},[],marker=>[
  env.DB.prepare(`UPDATE password_resets SET ended_at=?,end_reason='revoked',ended_by=? WHERE id=? AND ended_at IS NULL AND ${gate}`).bind(at,user.id,resetId,marker),
 ],undefined,[],{
  conditions:[...guard.conditions,'EXISTS(SELECT 1 FROM password_resets WHERE id=? AND ended_at IS NULL)'],
  values:[...guard.values,resetId],
 });
 if(!saved)fail('That link was already used, replaced or turned off.',409);
 return {ok:true};
}

export async function listResets(env:Env,user:User){
 if(hostedConfig(env)||!await isWorkspaceOwner(env,user))return {owner:false,members:[]};
 const rows=await env.DB.prepare(`SELECT u.id,u.name,u.email,o.id AS linkId,o.expires_at AS expiresAt,
   (SELECT max(ended_at) FROM password_resets WHERE user_id=u.id AND end_reason='used') AS resetAt
  FROM "user" u JOIN members m ON m.user_id=u.id AND m.active=1
  LEFT JOIN password_resets o ON o.user_id=u.id AND o.ended_at IS NULL AND o.expires_at>?
  WHERE u.id<>? AND ${passwordAccount('u.id')} ORDER BY u.name COLLATE NOCASE,u.email`)
  .bind(now(),user.id).all<{id:string;name:string;email:string;linkId:string|null;expiresAt:string|null;resetAt:string|null}>();
 return {owner:true,members:rows.results.map(({linkId,expiresAt,...member})=>({...member,link:linkId?{id:linkId,expiresAt}:null}))};
}

async function admitSource(env:Env,request:Request,name:string,max:number,limit?:number){
 await admit(env,'ip',[requestSource(env,request),name],{window:60,max},undefined,limit);
}
function checkPassword(input:unknown){
 const raw=(input as {password?:unknown}|null)?.password;
 if(typeof raw!=='string'||raw.length<12||raw.length>128)fail('Use a password of 12 to 128 characters.',400);
}
/** The password, the used link or code, every session and any half-finished or
 * remembered two-factor sign-in change in one transaction. The authenticator
 * itself is untouched. Nobody is signed in. */
async function savePassword(env:Env,request:Request,member:User,plain:string,proof:{audit:AuditInput;end:(at:string,marker:string)=>D1PreparedStatement;open:(at:string)=>{condition:string;values:string[]}}){
 const password=await (await auth(env,request).$context).password.hash(plain);
 const at=now(),state=await site(env.DB),open=proof.open(at);
 return commit(env.DB,state,member,[],proof.audit,[],marker=>[
  proof.end(at,marker),
  env.DB.prepare(`UPDATE account SET password=?,updatedAt=? WHERE userId=? AND providerId='credential' AND ${gate}`).bind(password,at,member.id,marker),
  env.DB.prepare(`DELETE FROM "session" WHERE userId=? AND ${gate}`).bind(member.id,marker),
  // Better Auth keeps pending two-factor challenges and "trust this device"
  // records here under the user ID. Both were earned with the old password.
  env.DB.prepare(`DELETE FROM verification WHERE value=? AND ${gate}`).bind(member.id,marker),
 ],undefined,[],{conditions:[open.condition,passwordAccount('?')],values:[...open.values,member.id]});
}

export async function redeemReset(env:Env,request:Request,input:unknown){
 localOnly(env);await admitSource(env,request,'password-reset',30);
 checkPassword(input);
 const parsed=redemption.safeParse(input);if(!parsed.success)fail(unusableLink,400);
 const tokenHash=await digest(parsed.data.token);
 const link=await env.DB.prepare('SELECT id,user_id FROM password_resets WHERE token_hash=? AND ended_at IS NULL AND expires_at>?').bind(tokenHash,now()).first<{id:string;user_id:string}>();
 const member=link&&await userFromId(env.DB,link.user_id);
 if(!link||!member)fail(unusableLink,400);
 // Only a valid link reaches the account budget and the slow password hash.
 await admit(env,'account',['password-reset',member.id],{window:300,max:10});
 const used=await savePassword(env,request,member,parsed.data.password,{
  audit:{kind:'password-reset-used',after:{resetId:link.id,userId:member.id}},
  end:(at,marker)=>env.DB.prepare(`UPDATE password_resets SET ended_at=?,end_reason='used',ended_by=user_id WHERE id=? AND ended_at IS NULL AND ${gate}`).bind(at,link.id,marker),
  open:at=>({condition:'EXISTS(SELECT 1 FROM password_resets WHERE id=? AND token_hash=? AND ended_at IS NULL AND expires_at>?)',values:[link.id,tokenHash,at]}),
 });
 if(!used)fail(unusableLink,400);
 return {ok:true};
}

const codeAccount='EXISTS(SELECT 1 FROM members m WHERE m.user_id=u.id AND m.active=1) AND '+passwordAccount('u.id');
async function memberByEmail(env:Env,email:string){
 const rows=(await env.DB.prepare(`SELECT u.id FROM "user" u WHERE lower(u.email)=? AND ${codeAccount} LIMIT 2`).bind(email).all<{id:string}>()).results;
 return rows.length===1?userFromId(env.DB,rows[0].id):null;
}
/** The reply is the same for every address. Looking it up, making the code and
 * sending it all happen after the reply, so timing says nothing either. */
export async function requestCode(env:Env,request:Request,input:unknown,origin:string){
 localOnly(env);
 const mailer=passwordMailer(env);if(!mailer)fail('Password emails aren’t set up yet. Ask your club owner for a reset link.',503);
 await admitSource(env,request,'password-code',10,EMAIL_BUCKET_LIMIT);
 const parsed=codeRequest.safeParse(input);if(!parsed.success)fail('Enter a valid email address.',400);
 const {email}=parsed.data;
 await admit(env,'account',['password-code',email],{window:900,max:3},'You’ve asked for several codes. Use the newest one, or try again in 15 minutes.',EMAIL_BUCKET_LIMIT);
 return async()=>{
  try{
   const member=await memberByEmail(env,email);if(!member)return;
   const code=await issueCode(env.DB,env.BETTER_AUTH_SECRET,member.id,codeAccount);
   if(code)await mailer(passwordEmail(member.email,member.name,code,env.APP_ORIGIN||origin));
  }catch{console.warn(JSON.stringify({event:'password_email_failed'}));}
 };
}
export async function redeemCode(env:Env,request:Request,input:unknown){
 localOnly(env);await admitSource(env,request,'password-code-redeem',30,EMAIL_BUCKET_LIMIT);
 checkPassword(input);
 const parsed=codeRedemption.safeParse(input);if(!parsed.success)fail(unusableCode,400);
 const {email}=parsed.data;
 // Counts for every address, so a refusal doesn't show which ones have accounts.
 await admit(env,'account',['password-code-redeem',email],{window:900,max:10},undefined,EMAIL_BUCKET_LIMIT);
 const code=await matchCode(env.DB,env.BETTER_AUTH_SECRET,email,codeAccount,parsed.data.code),member=code&&await userFromId(env.DB,code.user_id);
 if(!member)fail(unusableCode,400);
 const used=await savePassword(env,request,member,parsed.data.password,{
  audit:{kind:'password-reset-used',after:{codeId:code.id,userId:member.id,method:'email'}},
  end:(at,marker)=>env.DB.prepare(`UPDATE password_codes SET ended_at=?,end_reason='used' WHERE id=? AND ended_at IS NULL AND ${gate}`).bind(at,code.id,marker),
  open:at=>codeStillOpen(code,at),
 });
 if(!used)fail(unusableCode,400);
 return {ok:true};
}

async function lastReset(env:Env,user:User){
 if(hostedConfig(env))return {reset:null};
 const row=await env.DB.prepare(`SELECT * FROM (
   SELECT r.id,r.ended_at AS at,u.name AS by,0 AS email,r.seen_at IS NOT NULL AS seen FROM password_resets r LEFT JOIN "user" u ON u.id=r.created_by WHERE r.user_id=?1 AND r.end_reason='used'
   UNION ALL SELECT id,ended_at,NULL,1,seen_at IS NOT NULL FROM password_codes WHERE user_id=?1 AND end_reason='used') ORDER BY at DESC LIMIT 1`)
  .bind(user.id).first<{id:string;at:string;by:string|null;email:number;seen:number}>();
 return {reset:row?{...row,email:!!row.email,seen:!!row.seen}:null};
}

/** Uses only the link or code. These never read or set a session cookie. */
export function publicPasswordResetRoutes(app:Hono<AppEnv>){
 app.post('/api/password-reset',async c=>c.json(await redeemReset(c.env,c.req.raw,await readJson(c.req.raw,4096))));
 app.post('/api/password-code',async c=>{
  const deliver=await requestCode(c.env,c.req.raw,await readJson(c.req.raw,1024),new URL(c.req.url).origin);
  let context;try{context=c.executionCtx;}catch{/* No Worker context in direct calls. */}
  if(context)context.waitUntil(deliver());else await deliver();
  return c.json({ok:true,minutes:CODE_MINUTES});
 });
 app.post('/api/password-code/redeem',async c=>c.json(await redeemCode(c.env,c.req.raw,await readJson(c.req.raw,4096))));
}
export function passwordResetRoutes(app:Hono<AppEnv>){
 app.get('/api/password-reset/last',async c=>c.json(await lastReset(c.env,c.get('user'))));
 app.post('/api/password-reset/seen',async c=>{
  const parsed=z.object({id:z.uuid()}).strict().safeParse(await readJson(c.req.raw,1024));
  if(!parsed.success)fail('Some fields have an invalid format.',400);
  const seen=['password_resets','password_codes'].map(table=>c.env.DB.prepare(`UPDATE ${table} SET seen_at=? WHERE id=? AND user_id=? AND end_reason='used' AND seen_at IS NULL`).bind(now(),parsed.data.id,c.get('user').id));
  await c.env.DB.batch(seen);
  return c.json({ok:true});
 });
 app.get('/api/admin/password-resets',async c=>{
  if(!hasRole(c.get('user'),'admin'))fail('An administrator is required.',403);
  return c.json(await listResets(c.env,c.get('user')));
 });
 app.post('/api/admin/password-resets',async c=>c.json(await createReset(c.env,c.get('user'),await readJson(c.req.raw,1024),new URL(c.req.url).origin)));
 app.post('/api/admin/password-resets/:id/revoke',async c=>c.json(await revokeReset(c.env,c.get('user'),c.req.param('id'))));
}
