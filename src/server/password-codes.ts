import {id,type Env} from './db';
import {greeting,plainEmail,type Email} from './emails';

export const CODE_MINUTES=10,CODE_ATTEMPTS=5,CODES_A_DAY=10;
// Every code that cannot be used gets this same reply. It does not say whether
// the email has an account or why the code stopped working.
export const unusableCode='That code didn’t work. Check the newest email, or ask for a new code. If you already chose a new password, sign in with it.';

export type PasswordEmail=Email;
export type PasswordMailer=(message:PasswordEmail)=>Promise<void>;
export interface PasswordCode {id:string;user_id:string;code_hash:string}

const loopback=(value:string)=>{const url=new URL(value);return url.protocol==='http:'&&['127.0.0.1','localhost'].includes(url.hostname);};
/** The operator binds IDENTITY_MAILER to the Worker that owns the sending
 * domain. Local runs may name a loopback mailbox instead; it sends nothing. */
export function passwordMailer(env:Env):PasswordMailer|null{
 const local=(env.APP_ENV??env.ENVIRONMENT)==='local',binding=env.IDENTITY_MAILER;
 const mailbox=local&&env.LOCAL_MAILBOX_URL&&loopback(env.LOCAL_MAILBOX_URL)?env.LOCAL_MAILBOX_URL:null;
 if(!binding&&!mailbox)return null;
 return async message=>{
  const init={method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(message),signal:AbortSignal.timeout(10_000)};
  const result=binding?await binding.fetch(new Request('https://identity-mailer.internal/password-code',init)):await fetch(new URL('/messages',mailbox!),init);
  await result.body?.cancel();
  if(!result.ok)throw Error('The password email was not accepted.');
 };
}

export function passwordEmail(to:string,name:string,code:string,origin:string):PasswordEmail{
 return plainEmail(to,'Your Open Nock password code',{
  before:[greeting(name),`Enter this code at ${new URL(origin).host} to choose a new password:`],
  key:{text:code,html:`<p style="margin:0 0 16px;padding:14px;background:#eef3fd;border-radius:8px;text-align:center;font-size:30px;font-weight:700;letter-spacing:6px">${code}</p>`},
  after:`It works once and expires in ${CODE_MINUTES} minutes.`,
  ignore:'If you didn’t ask for this, you can ignore this email. Your password won’t change. Never share this code with anyone, including your club.'});
}

function newCode(){
 // Drop the incomplete last range so every code is equally likely.
 const value=new Uint32Array(1);do crypto.getRandomValues(value);while(value[0]>=4_294_000_000);
 return String(value[0]%1_000_000).padStart(6,'0');
}
/** Six digits are guessable from a plain digest, so the digest needs the secret. */
async function codeHash(secret:string,codeId:string,code:string){
 const bytes=new TextEncoder(),key=await crypto.subtle.importKey('raw',bytes.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const mac=await crypto.subtle.sign('HMAC',key,bytes.encode(JSON.stringify(['opennock-password-code-v1',codeId,code])));
 return Array.from(new Uint8Array(mac),n=>n.toString(16).padStart(2,'0')).join('');
}
/** Replaces any open code. `account` is trusted SQL over `u` that must still
 * hold. The daily limit is silent: the reply was already sent, and a refusal
 * would show that the address has an account. */
export async function issueCode(db:D1Database,secret:string,userId:string,account:string):Promise<string|null>{
 const codeId=id(),code=newCode(),at=new Date(),ago=(days:number)=>new Date(at.getTime()-days*86_400_000).toISOString();
 const digest=await codeHash(secret,codeId,code),allowed='(SELECT count(*) FROM password_codes WHERE user_id=? AND created_at>?)<?',today=[userId,ago(1),CODES_A_DAY];
 const results=await db.batch([
  db.prepare(`DELETE FROM password_codes WHERE user_id=? AND created_at<? AND ended_at IS NOT NULL AND end_reason<>'used'`).bind(userId,ago(7)),
  db.prepare(`UPDATE password_codes SET ended_at=?,end_reason='replaced' WHERE user_id=? AND ended_at IS NULL AND ${allowed}`).bind(at.toISOString(),userId,...today),
  db.prepare(`INSERT INTO password_codes(id,user_id,code_hash,created_at,expires_at) SELECT ?,u.id,?,?,? FROM "user" u WHERE u.id=? AND ${account} AND ${allowed} RETURNING id`)
   .bind(codeId,digest,at.toISOString(),new Date(at.getTime()+CODE_MINUTES*60_000).toISOString(),userId,...today),
 ]);
 return results[2].results.length?code:null;
}
/** Spends one attempt before comparing, so parallel guesses cannot exceed the
 * limit. Every address costs the same one query and one digest. */
export async function matchCode(db:D1Database,secret:string,email:string,account:string,code:string):Promise<PasswordCode|null>{
 const row=await db.prepare(`UPDATE password_codes SET attempts=attempts+1 WHERE user_id=(SELECT CASE count(*) WHEN 1 THEN min(u.id) END FROM "user" u WHERE lower(u.email)=? AND ${account})
  AND ended_at IS NULL AND expires_at>? AND attempts<? RETURNING id,user_id,code_hash`).bind(email,new Date().toISOString(),CODE_ATTEMPTS).first<PasswordCode>();
 const digest=await codeHash(secret,row?.id??id(),code);
 return row&&row.code_hash===digest?row:null;
}
/** Holds while the matched code is still the open one. Pair with the write that ends it. */
export function codeStillOpen(code:PasswordCode,at:string){
 return {condition:'EXISTS(SELECT 1 FROM password_codes WHERE id=? AND code_hash=? AND ended_at IS NULL AND expires_at>?)',values:[code.id,code.code_hash,at]};
}
