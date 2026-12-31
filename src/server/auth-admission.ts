import {isValidIP,normalizeIP} from '@better-auth/core/utils/ip';
import type {Env} from './db';

export const AUTH_BUCKET_LIMIT = 4096;
/** Anyone can make up addresses for account emails, and each gets a counter.
 * Those counters may use half the table, so sign-in always has the rest. */
export const EMAIL_BUCKET_LIMIT = AUTH_BUCKET_LIMIT/2;
/** Sign-in attempts for addresses without an account share these counters, so made-up
 * addresses can never fill the table. Real accounts keep their own counter. Both
 * kinds are few enough to be admitted even when the table is full, so a full
 * table never tells which addresses have an account. */
export const UNKNOWN_ACCOUNT_BUCKETS = 512;
const PRUNE_LIMIT = 64;
export interface AuthRule {window:number;max:number}
export interface AuthDecision {allowed:boolean;retryAfter:number|null;full?:true}

/** No raw address, account identifier or endpoint is persisted in these counters. */
type Namespace='ip'|'account'|'unknown-account';
async function bucketKey(env:Env,namespace:Namespace,value:string):Promise<string> {
  const encoder=new TextEncoder();
  const key=await crypto.subtle.importKey('raw',encoder.encode(env.BETTER_AUTH_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const signature=await crypto.subtle.sign('HMAC',key,encoder.encode(JSON.stringify(['auth-admission-v1',namespace,value])));
  return Array.from(new Uint8Array(signature),byte=>byte.toString(16).padStart(2,'0')).join('');
}

export async function consumeSignIn(env:Env,kind:string,account:string,suffix:string,known:boolean,rule:AuthRule):Promise<AuthDecision> {
  if(known)return consumeAuth(env,'account',JSON.stringify([kind,account,suffix]),rule,Infinity);
  const bucket=Number.parseInt((await bucketKey(env,'unknown-account',account)).slice(0,8),16)%UNKNOWN_ACCOUNT_BUCKETS;
  return consumeAuth(env,'unknown-account',JSON.stringify([kind,bucket,suffix]),rule,Infinity);
}

/** D1 serializes this transaction across isolates. Denials neither increment the
 * counter nor extend its expiry. Matches Better Auth's accepted-request idle
 * window, rather than claiming to implement a sliding-window history. */
export async function consumeAuth(env:Env,namespace:Namespace,value:string,rule:AuthRule,limit=AUTH_BUCKET_LIMIT):Promise<AuthDecision> {
  if(!Number.isSafeInteger(rule.max)||rule.max<1||!Number.isSafeInteger(rule.window)||rule.window<1)throw Error('Invalid authentication admission rule.');
  const key=await bucketKey(env,namespace,value),now=Date.now(),expires=now+rule.window*1000;
  const results=await env.DB.batch([
    env.DB.prepare('DELETE FROM auth_admission WHERE key IN (SELECT key FROM auth_admission WHERE expires_at<=? ORDER BY expires_at LIMIT ?)').bind(now,PRUNE_LIMIT),
    env.DB.prepare(`INSERT INTO auth_admission(key,count,expires_at)
      SELECT ?,1,? WHERE EXISTS(SELECT 1 FROM auth_admission WHERE key=?)
        OR (SELECT COUNT(*) FROM auth_admission)<?
      ON CONFLICT(key) DO UPDATE SET count=CASE WHEN auth_admission.expires_at<=? THEN 1 ELSE auth_admission.count+1 END,expires_at=MAX(auth_admission.expires_at,excluded.expires_at)
      WHERE auth_admission.expires_at<=? OR auth_admission.count<? RETURNING count`)
      .bind(key,expires,key,Math.min(limit,Number.MAX_SAFE_INTEGER),now,now,rule.max),
    env.DB.prepare('SELECT expires_at FROM auth_admission WHERE key=?').bind(key),
  ]);
  if(results.some(result=>!result.success))throw Error('Authentication admission is unavailable.');
  if(results[1].results.length)return {allowed:true,retryAfter:null};
  const row=results[2].results[0] as {expires_at:number}|undefined;
  // Saturation fails closed for new keys; existing keys keep their own allowance.
  return row?{allowed:false,retryAfter:Math.max(1,Math.ceil((row.expires_at-now)/1000))}:{allowed:false,retryAfter:rule.window,full:true};
}

/** Local clients cannot assert their IP through a header. The hosted setting
 * assumes direct Cloudflare ingress; upstream same-zone Workers are trusted. */
export function authIpHeaders(env:Env):string[] {
  return (env.APP_ENV??env.ENVIRONMENT)==='local'?[]:['cf-connecting-ip'];
}

export function authRetryHeaders(response:Response):Response {
  if(response.status!==429||response.headers.has('Retry-After'))return response;
  const retry=response.headers.get('X-Retry-After');
  if(retry&&/^\d+$/.test(retry)){
    const headers=new Headers(response.headers);headers.set('Retry-After',retry);
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
  }
  return response;
}
/** One home or phone network can use any address in its IPv6 /64. */
export function requestSource(env:Env,request:Request):string {
  const header=authIpHeaders(env)[0],value=header&&request.headers.get(header);
  if(!value)return 'no-trusted-ip';
  return isValidIP(value)?normalizeIP(value,{ipv6Subnet:64}):value;
}
