import {HTTPException} from 'hono/http-exception';
import {hashPassword} from 'better-auth/crypto';
import {auth,authenticationResponse,userFromId} from './auth';
import {consumeAuth} from './auth-admission';
import {hash,id,now,type Env} from './db';

export interface DemoConfig {
 id:number;account_limit:number;owner_invite_id:string;owner_user_id:string;owner_email:string;
 bootstrap_request_hash:string|null;activated_at:string|null;
}
const unavailable=()=>new HTTPException(503,{message:'The workspace is not ready. Please retry later.'});
const invalid=()=>new HTTPException(403,{message:'This owner invitation is invalid, expired or unavailable.'});

/** Env selects this deployment mode; SQL independently enforces its cap. */
export async function demoConfig(env:Env):Promise<DemoConfig|null>{
 if(env.DEMO_MODE===undefined)return null;
 if(env.DEMO_MODE!=='invite-only'||env.HOSTED_ISSUER||env.WORKSPACE_MANIFEST||env.IDENTITY_ORIGIN)throw unavailable();
 const value=await env.DB.prepare('SELECT * FROM demo_config WHERE id=1').first<DemoConfig>();
 if(!value||value.account_limit!==10||!value.owner_invite_id||!value.owner_user_id||!value.owner_email)throw unavailable();
 return value;
}
export async function demoAdmission(env:Env):Promise<void>{
 const config=await demoConfig(env);if(!config)return;
 const row=await env.DB.prepare(`SELECT (SELECT count(*) FROM "user")+
  (SELECT count(*) FROM invites WHERE claimed_by IS NULL AND (claim_id IS NOT NULL OR expires_at>?)) AS used`).bind(now()).first<{used:number}>();
 if(!row||row.used>=config.account_limit)throw new HTTPException(409,{message:'The account limit has been reached. Revoke an unused invitation before creating another.'});
}
async function requestFingerprint(env:Env,body:object){
 const encoder=new TextEncoder(),key=await crypto.subtle.importKey('raw',encoder.encode(env.BETTER_AUTH_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const bytes=await crypto.subtle.sign('HMAC',key,encoder.encode(JSON.stringify(['demo-owner-v1',body])));
 return Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('');
}

/** Maintained password hash plus one D1 transaction: no auth-only owner can be
 * stranded between account creation and application activation. A lost cookie
 * response is recovered with the same request or ordinary password sign-in. */
export async function enrollDemoOwner(env:Env,request:Request,config:DemoConfig,input:{token:string;email:string;name:string;password:string}):Promise<Response>{
 // The deployed workspace boundary validates these too. Keep the enrollment
 // primitive safe when called directly by a future operator/recovery adapter.
 if(!env.BETTER_AUTH_SECRET||env.BETTER_AUTH_SECRET.length<32||!env.APP_ORIGIN)throw unavailable();
 let origin:URL;try{origin=new URL(env.APP_ORIGIN);}catch{throw unavailable();}
 if(origin.origin!==env.APP_ORIGIN||origin.origin!==new URL(request.url).origin||origin.username||origin.password||
   (origin.protocol!=='https:'&&(env.APP_ENV??env.ENVIRONMENT)!=='local'))throw unavailable();
 const authentication=auth(env,request);await authentication.$context;
 const admission=await consumeAuth(env,'account','demo-owner-enrollment',{max:10,window:60});
 if(!admission.allowed)return Response.json({error:'Owner enrollment is busy. Retry shortly.'},{status:429,headers:{'Retry-After':String(admission.retryAfter),'Cache-Control':'no-store'}});
 if(input.email.trim().toLowerCase()!==config.owner_email||!input.name.trim()||input.token.length!==64||!/^[a-f0-9]{64}$/.test(input.token))throw invalid();
 const tokenHash=await hash(input.token),at=now();
 const invitation=await env.DB.prepare(`SELECT id FROM invites WHERE id=? AND token_hash=? AND email=?
  AND roles='["admin"]' AND expires_at>? AND (claimed_by IS NULL OR claimed_by=?)`).bind(config.owner_invite_id,tokenHash,config.owner_email,at,config.owner_user_id).first();
 if(!invitation)throw invalid();
 const fingerprint=await requestFingerprint(env,{email:config.owner_email,name:input.name,password:input.password});
 if(!config.activated_at){
  const passwordHash=await hashPassword(input.password),marker=id(),identity={id:config.owner_user_id,name:input.name,email:config.owner_email,roles:['admin']},body=JSON.stringify(identity);
  const gate='EXISTS(SELECT 1 FROM mutations WHERE id=?)';
  const statements=[
   env.DB.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,generation,?,? FROM site WHERE id=1 AND initialized=0 AND revision=0 AND setup_claim IS NULL
    AND NOT EXISTS(SELECT 1 FROM "user") AND NOT EXISTS(SELECT 1 FROM members) AND NOT EXISTS(SELECT 1 FROM aggregates)
    AND EXISTS(SELECT 1 FROM demo_config d JOIN invites i ON i.id=d.owner_invite_id WHERE d.id=1 AND d.account_limit=10 AND d.owner_user_id=? AND d.owner_email=?
     AND d.activated_at IS NULL AND d.bootstrap_request_hash IS NULL AND i.token_hash=? AND i.email=d.owner_email AND i.roles='["admin"]' AND i.claimed_by IS NULL AND i.claim_id IS NULL AND i.expires_at>?)`).bind(marker,identity.id,at,identity.id,identity.email,tokenHash,now()),
   env.DB.prepare(`INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) SELECT ?,?,?,0,?,? WHERE ${gate}`).bind(identity.id,identity.name,identity.email,at,at,marker),
   env.DB.prepare(`INSERT INTO account(id,accountId,providerId,userId,password,createdAt,updatedAt) SELECT ?,?,'credential',?,?,?,? WHERE ${gate}`).bind(id(),identity.id,identity.id,passwordHash,at,at,marker),
   env.DB.prepare(`INSERT INTO members(user_id,roles,active) SELECT ?,'["admin"]',1 WHERE ${gate}`).bind(identity.id,marker),
   env.DB.prepare(`INSERT INTO aggregates(generation,collection,id,version,body) SELECT generation,'identities',?,1,? FROM site WHERE id=1 AND ${gate}`).bind(identity.id,body,marker),
   env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,generation,'identities',?,1,?,0,? FROM site WHERE id=1 AND ${gate}`).bind(marker,identity.id,body,at,marker),
   env.DB.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,after_json) SELECT ?,?,generation,'demo-owner-enrolled',?,?,? FROM site WHERE id=1 AND ${gate}`).bind(id(),marker,identity.id,at,JSON.stringify({userId:identity.id}),marker),
   env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,generation,'_commits',?,1,?,0,? FROM site WHERE id=1 AND ${gate}`).bind(marker,marker,JSON.stringify({actorId:identity.id,kind:'demo-owner-enrolled'}),at,marker),
   env.DB.prepare(`UPDATE invites SET claimed_by=?,claim_id=NULL WHERE id=? AND ${gate}`).bind(identity.id,config.owner_invite_id,marker),
   env.DB.prepare(`UPDATE demo_config SET activated_at=?,bootstrap_request_hash=? WHERE id=1 AND ${gate}`).bind(at,fingerprint,marker),
   env.DB.prepare(`UPDATE site SET initialized=1,revision=(SELECT MAX(seq) FROM journal) WHERE id=1 AND ${gate}`).bind(marker),
  ];
  let results:D1Result[];try{results=await env.DB.batch(statements);}catch{throw unavailable();}
  if(results.length!==statements.length||results.some(result=>!result.success))throw unavailable();
 }
 const current=await demoConfig(env);
 if(!current?.activated_at||current.bootstrap_request_hash!==fingerprint||current.owner_user_id!==config.owner_user_id)throw new HTTPException(409,{message:'Owner enrollment changed or already completed. Use normal sign-in if your account was created.'});
 const user=await userFromId(env.DB,config.owner_user_id);if(!user||!user.roles.includes('admin')||user.email!==config.owner_email)throw invalid();
 const signInHeaders=new Headers(request.headers);signInHeaders.delete('Content-Length');signInHeaders.set('Content-Type','application/json');
 const response=await authenticationResponse(env,new Request(new URL('/api/auth/sign-in/email',env.APP_ORIGIN),{method:'POST',headers:signInHeaders,body:JSON.stringify({email:config.owner_email,password:input.password}),signal:request.signal}));
 if(!response.ok)return response;
 const payload=await response.clone().json() as {twoFactorRedirect?:boolean};
 if(payload.twoFactorRedirect)return response;
 const headers=new Headers({'Content-Type':'application/json','Cache-Control':'no-store'});for(const cookie of response.headers.getSetCookie())headers.append('Set-Cookie',cookie);
 return new Response(JSON.stringify({user}),{headers});
}
