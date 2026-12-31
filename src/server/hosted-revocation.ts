import {createMiddleware} from 'better-call';
import {HostedEnrollmentError} from './hosted-contract';
import type {IdentityProviderContext} from './identity-provider';
import type {Env} from './db';
import {hostedConfig,type HostedConfig} from './hosted-auth';
import {codeStillOpen,type PasswordCode} from './password-codes';

export const HOSTED_LOGOUT_RECEIPTS=16_384;
export const HOSTED_LOGOUT_PENDING_MS=24*60*60*1000;
export const HOSTED_LOGOUT_COMPLETE_MS=60*60*1000;
/** Internal orchestration value, never a browser-provided revocation command. */
export interface HostedRevocation {issuer:string;subject:string;version:number;receiptId:string;expiresAt:number;complete:boolean}
interface StoredReceipt {id:string;subject:string;version:number;expires_at:number;complete:number}
const unavailable=()=>new HostedEnrollmentError(503,'unavailable','Hosted sign-out is temporarily unavailable. Retry to finish signing out.');
const denied=()=>new HostedEnrollmentError(403,'identity-required','Sign in again to manage this account.');
export const validLogoutVersion=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0&&value<Number.MAX_SAFE_INTEGER;
function expiry(value:unknown){
 if(typeof value==='number'&&Number.isSafeInteger(value))return value;
 if(typeof value==='string'){const parsed=Date.parse(value);if(Number.isFinite(parsed)&&new Date(parsed).toISOString()===value)return parsed;}
 throw unavailable();
}
function receipt(identity:IdentityProviderContext,row:StoredReceipt,now:number):HostedRevocation {
 if(!/^[a-f0-9]{64}$/.test(row.id)||!row.subject||!validLogoutVersion(row.version)||row.version<1||!Number.isSafeInteger(row.expires_at)||row.expires_at<=now||![0,1].includes(row.complete))throw denied();
 return {issuer:identity.origin,subject:row.subject,version:row.version,receiptId:row.id,expiresAt:row.expires_at,complete:row.complete===1};
}
async function receiptKey(secret:string,token:string){
 const encoder=new TextEncoder(),key=await crypto.subtle.importKey('raw',encoder.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const bytes=await crypto.subtle.sign('HMAC',key,encoder.encode(JSON.stringify(['hosted-logout-v1',token])));
 return Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('');
}
/** First revoke the issuer, then sweep workspace fences. The old signed cookie
 * remains a narrow receipt capability during outages; it grants no session.
 * Unknown, unsigned and expired tokens cannot create or extend a receipt. */
export async function beginHostedRevocation(identity:IdentityProviderContext,request:Request):Promise<HostedRevocation>{
 try{
  if(new URL(request.url).origin!==identity.origin||request.headers.get('Origin')!==identity.origin||identity.secret.length<32)throw denied();
  const name=(new URL(identity.origin).protocol==='https:'?'__Secure-':'')+'opennock-identity.session_token';
  const token=await createMiddleware(ctx=>ctx.getSignedCookie(name,identity.secret))({headers:request.headers});
  if(typeof token!=='string'||!token||token.length>512)throw denied();
  const id=await receiptKey(identity.secret,token),now=Date.now();
  const existing=await identity.db.prepare('SELECT id,subject,version,expires_at,complete FROM hosted_logout_receipts WHERE id=?').bind(id).first<StoredReceipt>();
  if(existing)return receipt(identity,existing,now);
  const session=await identity.db.prepare('SELECT s.id,s.userId,s.expiresAt,u.hostedLogoutVersion FROM "session" s JOIN "user" u ON u.id=s.userId WHERE s.token=?').bind(token).first<{id:string;userId:string;expiresAt:unknown;hostedLogoutVersion:number}>();
  if(!session||expiry(session.expiresAt)<=now||!validLogoutVersion(session.hostedLogoutVersion)||session.hostedLogoutVersion>=Number.MAX_SAFE_INTEGER-1)throw denied();
  const expiresAt=Math.min(expiry(session.expiresAt),now+HOSTED_LOGOUT_PENDING_MS),attempt=crypto.randomUUID();
  const owned='EXISTS(SELECT 1 FROM hosted_logout_receipts WHERE id=? AND attempt_id=?)';
  const results=await identity.db.batch([
   identity.db.prepare('DELETE FROM hosted_logout_receipts WHERE id IN (SELECT id FROM hosted_logout_receipts WHERE expires_at<=? ORDER BY expires_at LIMIT 64)').bind(now),
   identity.db.prepare(`INSERT INTO hosted_logout_receipts(id,subject,version,attempt_id,expires_at)
    SELECT ?,?,?,?,? WHERE (SELECT entries FROM hosted_logout_capacity WHERE id=1)<?
    AND EXISTS(SELECT 1 FROM "session" s JOIN "user" u ON u.id=s.userId WHERE s.id=? AND s.token=? AND s.userId=? AND s.expiresAt=? AND u.hostedLogoutVersion=?)
    ON CONFLICT(id) DO NOTHING`).bind(id,session.userId,session.hostedLogoutVersion+1,attempt,expiresAt,HOSTED_LOGOUT_RECEIPTS,session.id,token,session.userId,session.expiresAt,session.hostedLogoutVersion),
   identity.db.prepare(`UPDATE "user" SET hostedLogoutVersion=hostedLogoutVersion+1 WHERE id=? AND ${owned}`).bind(session.userId,id,attempt),
   // Explicitly remove token rows before session foreign keys can become NULL.
   identity.db.prepare(`DELETE FROM "oauthAccessToken" WHERE userId=? AND ${owned}`).bind(session.userId,id,attempt),
   identity.db.prepare(`DELETE FROM "oauthRefreshToken" WHERE userId=? AND ${owned}`).bind(session.userId,id,attempt),
   identity.db.prepare(`DELETE FROM "session" WHERE userId=? AND ${owned}`).bind(session.userId,id,attempt),
   identity.db.prepare('SELECT id,subject,version,expires_at,complete FROM hosted_logout_receipts WHERE id=?').bind(id),
  ]);
  if(results.length!==7||results.some(result=>result.success!==true))throw unavailable();
  const saved=results.at(-1)!.results[0] as StoredReceipt|undefined;if(!saved)throw unavailable();
  return receipt(identity,saved,now);
 }catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}
}

/** Trusted SQL over a user row `u`: a verified email and a password to change. */
export const passwordAccount=`u.emailVerified=1 AND EXISTS(SELECT 1 FROM account a WHERE a.userId=u.id AND a.providerId='credential' AND a.password IS NOT NULL)`;
/** Everything the old password earned ends with the used code, in one
 * transaction. The receipt is only written while the code is still open, and
 * every other write needs that receipt. The authenticator stays on. Null means
 * nothing changed because the code can no longer be used. A failure throws, and
 * then the caller cannot know whether it committed. */
export async function resetHostedPassword(identity:IdentityProviderContext,code:PasswordCode,password:string):Promise<HostedRevocation|'full'|null>{
 const {db}=identity,now=Date.now(),at=new Date(now).toISOString(),user=code.user_id,open=codeStillOpen(code,at);
 // A signed session cookie never holds this value, so the two cannot collide.
 const id=await receiptKey(identity.secret,'password-code:'+code.id),attempt=crypto.randomUUID();
 const owned='EXISTS(SELECT 1 FROM hosted_logout_receipts WHERE id=? AND attempt_id=?)';
 const results=await db.batch([
  db.prepare('DELETE FROM hosted_logout_receipts WHERE id IN (SELECT id FROM hosted_logout_receipts WHERE expires_at<=? ORDER BY expires_at LIMIT 64)').bind(now),
  db.prepare(`INSERT INTO hosted_logout_receipts(id,subject,version,attempt_id,expires_at)
   SELECT ?,u.id,u.hostedLogoutVersion+1,?,? FROM "user" u WHERE u.id=? AND (SELECT entries FROM hosted_logout_capacity WHERE id=1)<?
   AND ${passwordAccount} AND ${open.condition}`).bind(id,attempt,now+HOSTED_LOGOUT_PENDING_MS,user,HOSTED_LOGOUT_RECEIPTS,...open.values),
  db.prepare(`UPDATE password_codes SET ended_at=?,end_reason='used' WHERE id=? AND ended_at IS NULL AND ${owned}`).bind(at,code.id,id,attempt),
  db.prepare(`UPDATE account SET password=?,updatedAt=? WHERE userId=? AND providerId='credential' AND ${owned}`).bind(password,at,user,id,attempt),
  db.prepare(`UPDATE "user" SET hostedLogoutVersion=hostedLogoutVersion+1 WHERE id=? AND ${owned}`).bind(user,id,attempt),
  db.prepare(`DELETE FROM "oauthAccessToken" WHERE userId=? AND ${owned}`).bind(user,id,attempt),
  db.prepare(`DELETE FROM "oauthRefreshToken" WHERE userId=? AND ${owned}`).bind(user,id,attempt),
  db.prepare(`DELETE FROM "session" WHERE userId=? AND ${owned}`).bind(user,id,attempt),
  // Better Auth keeps two-factor challenges and remembered devices under the
  // user ID, and unused workspace sign-in codes as JSON naming the user.
  db.prepare(`DELETE FROM verification WHERE (value=? OR CASE WHEN json_valid(value) THEN json_extract(value,'$.userId')=? END) AND ${owned}`).bind(user,user,id,attempt),
  db.prepare('SELECT entries FROM hosted_logout_capacity WHERE id=1'),
  db.prepare('SELECT id,subject,version,expires_at,complete FROM hosted_logout_receipts WHERE id=? AND attempt_id=?').bind(id,attempt),
 ]);
 if(results.length!==11||results.some(result=>result.success!==true))throw unavailable();
 const saved=results[10].results[0] as StoredReceipt|undefined;
 if(saved)return receipt(identity,saved,now);
 return (results[9].results[0] as {entries:number}).entries>=HOSTED_LOGOUT_RECEIPTS?'full':null;
}

/** Called only after resolving a trusted catalog reservation to its binding. */
export async function applyHostedRevocation(env:Env,value:HostedRevocation):Promise<void>{
 try{
  const config=hostedConfig(env);if(!config||value.issuer!==config.issuer||!value.subject||!validLogoutVersion(value.version))throw unavailable();
  const results=await env.DB.batch([
   env.DB.prepare(`INSERT INTO hosted_logout_fences(issuer,subject,minimum_version) VALUES(?,?,?)
    ON CONFLICT(issuer,subject) DO UPDATE SET minimum_version=MAX(minimum_version,excluded.minimum_version)`).bind(value.issuer,value.subject,value.version),
   env.DB.prepare(`DELETE FROM "session" WHERE userId IN(SELECT user_id FROM hosted_identities WHERE issuer=? AND subject=?)
    AND (hostedLogoutVersion IS NULL OR hostedLogoutVersion<(SELECT minimum_version FROM hosted_logout_fences WHERE issuer=? AND subject=?))`).bind(value.issuer,value.subject,value.issuer,value.subject),
  ]);
  if(results.length!==2||results.some(result=>result.success!==true))throw unavailable();
 }catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}
}
export async function completeHostedRevocation(identity:IdentityProviderContext,value:HostedRevocation):Promise<void>{
 try{
  if(value.issuer!==identity.origin)throw unavailable();
  const now=Date.now(),result=await identity.db.prepare(`UPDATE hosted_logout_receipts SET complete=1,expires_at=MIN(expires_at,?)
   WHERE id=? AND subject=? AND version=? AND expires_at>? RETURNING id`).bind(now+HOSTED_LOGOUT_COMPLETE_MS,value.receiptId,value.subject,value.version,now).all();
  if(result.success!==true||result.results.length!==1)throw unavailable();
 }catch(error){if(error instanceof HostedEnrollmentError)throw error;throw unavailable();}
}

/** Only an OAuth callback reads the trusted identity DB. Find the local binding
 * first, so a concurrent logout either sweeps that reservation or this read sees
 * its newer version. The workspace INSERT trigger closes the later race. */
export async function currentHostedLogoutVersion(env:Env,config:HostedConfig,subject:string):Promise<number|null>{
 if(env.IDENTITY_ORIGIN!==config.issuer||!env.IDENTITY_DB)throw unavailable();
 try{
  const row=await env.IDENTITY_DB.prepare('SELECT hostedLogoutVersion FROM "user" WHERE id=?').bind(subject).first<{hostedLogoutVersion:number}>();
  if(!row)return null;if(!validLogoutVersion(row.hostedLogoutVersion))throw unavailable();return row.hostedLogoutVersion;
 }catch{throw unavailable();}
}
export async function publishHostedLogoutVersion(env:Env,config:HostedConfig,subject:string,version:number){
 if(!validLogoutVersion(version))throw unavailable();
 const result=await env.DB.prepare(`INSERT INTO hosted_logout_fences(issuer,subject,minimum_version) VALUES(?,?,?)
  ON CONFLICT(issuer,subject) DO UPDATE SET minimum_version=MAX(minimum_version,excluded.minimum_version)`).bind(config.issuer,subject,version).run();
 if(result.success!==true)throw unavailable();
}
