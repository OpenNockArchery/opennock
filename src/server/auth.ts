import { betterAuth } from 'better-auth';
import {APIError,createAuthMiddleware} from 'better-auth/api';
import { twoFactor, username } from 'better-auth/plugins';
import {addRoute,createRouter,findRoute} from 'rou3';
import type { Env } from './db';
import type { Role, User } from '../domain/types';
import {authIpHeaders,authRetryHeaders,consumeAuth,consumeSignIn,type AuthRule} from './auth-admission';
import {hostedAuth,hostedBinding,hostedConfig,HOSTED_SESSION_SECONDS} from './hosted-auth';

/** Better Auth already normalizes the incoming IP and pathname. Match its own
 * endpoint templates with its router; never decode a caller's path a second
 * time or persist dynamic provider/token values as separate admission keys. */
export function authRouteBuckets(endpoints:readonly unknown[]){
  const routes=createRouter<string>();
  for(const value of endpoints){
    if(!value||(typeof value!=='object'&&typeof value!=='function'))continue;
    const endpoint=value as {path?:unknown;options?:unknown};
    const options=endpoint.options&&typeof endpoint.options==='object'?endpoint.options as {metadata?:unknown}:undefined;
    const metadata=options?.metadata&&typeof options.metadata==='object'?options.metadata as {SERVER_ONLY?:unknown}:undefined;
    if(typeof endpoint.path!=='string'||!endpoint.path||metadata?.SERVER_ONLY)continue;
    addRoute(routes,'*',endpoint.path,endpoint.path);
  }
  return (key:string,rule:AuthRule)=>{
    const separator=key.indexOf('|'),source=separator<0?'no-trusted-ip':key.slice(0,separator);
    const path=separator<0?'':key.slice(separator+1),route=findRoute(routes,'*',path)?.data;
    // Venue devices share one public address. Credential guessing is bounded by
    // the independent account budgets below, not by three users per venue.
    const sourceRule=route&&(route.startsWith('/sign-in/')||route.startsWith('/two-factor/'))?{window:10,max:100}:rule;
    return route?{key:JSON.stringify([source,'route',route]),rule:sourceRule}:
      {key:JSON.stringify([source,'unknown']),rule:{window:10,max:100}};
  };
}

function authenticationOrigin(env:Env,request:Request){
  if(env.APP_ORIGIN)return env.APP_ORIGIN;
  if((env.APP_ENV??env.ENVIRONMENT)==='local')return new URL(request.url).origin;
  throw new Error('Authentication origin is not configured.');
}
/** The D1 adapter writes ISO strings even though legacy tables declare INTEGER.
 * Accept legacy millisecond integers explicitly; never compare mixed SQLite
 * storage classes or let a malformed date become an unmetered valid principal. */
function authenticationExpiry(value:unknown):number {
  if(typeof value==='number'&&Number.isSafeInteger(value)&&Number.isFinite(new Date(value).getTime()))return value;
  if(typeof value==='string'){
    const expiry=Date.parse(value);
    if(Number.isFinite(expiry)&&new Date(expiry).toISOString()===value)return expiry;
  }
  throw new Error('Invalid stored authentication expiry.');
}
export const shortSession=30*60, longSession=14*24*60*60;
export function authenticationSettings(env: Env, request: Request) {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) throw new Error('Authentication secret is not configured.');
  const origin=authenticationOrigin(env,request);
  if(!['http:','https:'].includes(new URL(origin).protocol))throw new Error('Authentication origin is invalid.');
  return {origin,hosted:hostedConfig(env)};
}
// The library offers far more, including renaming an account. Add a path only
// when a page or docs/API.md needs it.
const localPaths=new Set(['/get-session','/sign-in/email','/sign-in/username','/sign-out','/revoke-other-sessions','/two-factor/enable','/two-factor/verify-totp','/two-factor/verify-backup-code']);
// Background reads and score delivery must never renew a shared device session.
export function auth(env: Env, request: Request, allowSignup = false, renew?:typeof shortSession|typeof longSession) {
  const {origin,hosted}=authenticationSettings(env,request);
  const available=async<T>(work:()=>Promise<T>)=>{
    try{return await work();}
    catch{throw new APIError('SERVICE_UNAVAILABLE',{message:'Sign-in is temporarily unavailable. Try again shortly.'},{'Retry-After':'2'});}
  };
  const consumeAccount=async(kind:'password'|'mfa',account:string,known:boolean)=>{
    for(const [window,max,suffix] of [[10,3,'short'],[300,15,'long']] as const){
      const decision=await available(()=>consumeSignIn(env,kind,account,suffix,known,{max,window}));
      if(!decision.allowed)throw new APIError('TOO_MANY_REQUESTS',{message:'Too many attempts. Try again shortly.'},{'Retry-After':String(decision.retryAfter),'X-Retry-After':String(decision.retryAfter)});
    }
  };
  let routeBucket:ReturnType<typeof authRouteBuckets>|undefined;
  const instance=betterAuth({
    database: env.DB, secret: env.BETTER_AUTH_SECRET, baseURL: origin, basePath: '/api/auth',
    trustedOrigins: [origin],
    emailAndPassword: {enabled: !hosted, disableSignUp: !!hosted||!allowSignup, minPasswordLength: 12, maxPasswordLength: 128},
    // Admission performs read-only challenge lookups using this stored format.
    verification:{storeIdentifier:'plain'},
    session: {cookieCache: {enabled: false}, expiresIn: hosted?HOSTED_SESSION_SECONDS:renew??shortSession, freshAge: 60 * 15,disableSessionRefresh:!!hosted||!renew,...(renew?{updateAge:0}:{}),
      ...(hosted?{additionalFields:{hostedLogoutVersion:{type:'number' as const,required:false,input:false,returned:false},hostedMembershipEpoch:{type:'number' as const,required:false,input:false,returned:false},hostedGeneration:{type:'number' as const,required:false,input:false,returned:false}}}:{}),},
    ...(hosted?{databaseHooks:{session:{create:{before:async()=>false as const}}}}:{}),
    rateLimit: {enabled:true,customStorage:{consume:(key,rule)=>{
      routeBucket??=authRouteBuckets(Object.values(instance.api));
      const bucket=routeBucket(key,rule);return available(()=>consumeAuth(env,'ip',bucket.key,bucket.rule));
    }}},
    advanced: {useSecureCookies: new URL(origin).protocol === 'https:', ipAddress:{ipAddressHeaders:authIpHeaders(env)}, database: {generateId: () => crypto.randomUUID()}},
    hooks:{before:createAuthMiddleware(async context=>{
      // The library's error page repeats text from its own address.
      if(!hosted&&context.path==='/error')throw context.redirect(origin+'/');
      if(hosted){
        const allowed=['/get-session','/sign-out','/list-sessions','/revoke-session','/revoke-sessions','/revoke-other-sessions','/sign-in/social','/callback/:id'];
        if(!context.path||!allowed.includes(context.path)||(context.path==='/callback/:id'&&context.params?.id!=='opennock-hosted'))throw new APIError('FORBIDDEN',{message:'Use Open Nock sign-in for this workspace.'});
        if(context.path==='/sign-in/social'&&(context.body?.provider!=='opennock-hosted'||context.body?.idToken||context.body?.requestSignUp||context.body?.callbackURL!=='/'||context.body?.additionalData||context.body?.scopes))throw new APIError('FORBIDDEN',{message:'Use Open Nock sign-in for this workspace.'});
      }
      if(!hosted&&!allowSignup&&context.path!=='/change-password'&&!localPaths.has(context.path??''))throw new APIError('FORBIDDEN',{message:'This account action is not available.'});
      // No screen changes a password this way. A request already past its
      // password check could otherwise overwrite one just set with a link.
      if(!hosted&&context.path==='/change-password')throw new APIError('FORBIDDEN',{message:'Use “Forgot your password?” on the sign-in page.'});
      const find=(column:'email'|'username',value:string)=>available(()=>env.DB.prepare(`SELECT email FROM "user" WHERE ${column}=?`).bind(value).first<{email:string}>());
      if(context.path==='/sign-in/email'&&typeof context.body?.email==='string'&&context.body.email.length<=320){
        const email=context.body.email.trim().toLowerCase();
        await consumeAccount('password','email:'+email,!!await find('email',email));
      }else if(context.path==='/sign-in/username'&&typeof context.body?.username==='string'&&context.body.username.length<=100){
        const name=context.body.username.trim().toLowerCase();
        const row=await find('username',name);
        await consumeAccount('password',row?'email:'+row.email.trim().toLowerCase():'username:'+name,!!row);
      }
      if(context.path?.startsWith('/two-factor/')){
        const principals=new Set<string>();
        try{
          // The plugin prefers a session but can fall back to the challenge if
          // that session expires or is revoked after this read. Charge both
          // verified candidates (at most two), deduplicated by stable user ID.
          // Admission never refreshes sessions or consumes/cleans challenges.
          const token=await context.getSignedCookie(context.context.authCookies.sessionToken.name,context.context.secret);
          if(token){
            const session=await env.DB.prepare('SELECT u.id,s.expiresAt FROM "session" s JOIN "user" u ON u.id=s.userId WHERE s.token=? LIMIT 1').bind(token).first<{id:string;expiresAt:unknown}>();
            if(session&&authenticationExpiry(session.expiresAt)>=Date.now())principals.add(session.id);
          }
          const cookie=context.context.createAuthCookie('two_factor');
          const challenge=await context.getSignedCookie(cookie.name,context.context.secret);
          if(challenge&&/^2fa-[A-Za-z0-9_-]{20}$/.test(challenge)){
            const pending=await env.DB.prepare('SELECT u.id,v.expiresAt FROM (SELECT value,expiresAt FROM verification WHERE identifier=? ORDER BY createdAt DESC LIMIT 1) v JOIN "user" u ON u.id=v.value').bind(challenge).first<{id:string;expiresAt:unknown}>();
            if(pending&&authenticationExpiry(pending.expiresAt)>Date.now())principals.add(pending.id);
          }
        }catch{throw new APIError('SERVICE_UNAVAILABLE',{message:'Sign-in is temporarily unavailable. Try again shortly.'},{'Retry-After':'2'});}
        for(const principal of principals)await consumeAccount('mfa',principal,true);
        // Someone who was removed must not change how the account signs in if it's restored later.
        // The shared identity service also starts from these settings and has no member list.
        if(!hosted&&!allowSignup)for(const principal of principals)if(!await available(()=>env.DB.prepare('SELECT 1 FROM members WHERE user_id=? AND active=1').bind(principal).first()))throw new APIError('FORBIDDEN',{message:'This account has no active club invitation.'});
      }
    })},
    plugins: [username(), twoFactor({issuer: 'Open Nock'})],
    logger: {disabled: true},
  });
  return instance;
}
/** A password link can be used while an earlier sign-in is still being written.
 * That sign-in was checked against the old password, so take back whatever it
 * issued. Using a link and its audit row commit together, which makes the row
 * order a clock shared by every isolate. Sign-ins to other accounts continue. */
async function withdrawAfterReset(env:Env,instance:ReturnType<typeof auth>,response:Response,since:number):Promise<Response> {
  const used="SELECT actor_id FROM audit WHERE rowid>? AND kind='password-reset-used'";
  if(!await env.DB.prepare(used+' LIMIT 1').bind(since).first())return response;
  const context=await instance.$context,session=context.authCookies.sessionToken.name;
  const factors=['two_factor','trust_device'].map(name=>context.createAuthCookie(name).name);
  const sessions:string[]=[],records:string[]=[];
  for(const cookie of response.headers.getSetCookie()){
    const pair=cookie.split(';')[0],at=pair.indexOf('='),name=pair.slice(0,at),signed=decodeURIComponent(pair.slice(at+1));
    // Signed as value.signature. A remembered device is proof!record.
    const value=signed.slice(0,signed.lastIndexOf('.'));
    if(!value)continue;
    if(name===session)sessions.push(value);
    else if(factors.includes(name))records.push(value.slice(value.lastIndexOf('!')+1));
  }
  if(!sessions.length&&!records.length)return response;
  const results=await env.DB.batch<{found:number}>([
    ...sessions.map(token=>env.DB.prepare(`DELETE FROM "session" WHERE token=? AND userId IN (${used})`).bind(token,since)),
    ...records.map(record=>env.DB.prepare(`DELETE FROM verification WHERE identifier=? AND value IN (${used})`).bind(record,since)),
    ...sessions.map(token=>env.DB.prepare('SELECT EXISTS(SELECT 1 FROM "session" WHERE token=?) AS found').bind(token)),
    ...records.map(record=>env.DB.prepare('SELECT EXISTS(SELECT 1 FROM verification WHERE identifier=?) AS found').bind(record)),
  ]);
  if(results.slice(sessions.length+records.length).every(result=>result.results[0]?.found===1))return response;
  return Response.json({message:'Your password changed. Sign in again.'},{status:401});
}
/** Sanitize dependency failures before they leave the authentication boundary. */
export async function authenticationResponse(env:Env,request:Request):Promise<Response> {
  try{
    const hosted=hostedConfig(env),callback=new URL(request.url).pathname==='/api/auth/callback/opennock-hosted';
    if(hosted||request.method!=='POST')return authRetryHeaders(await (callback&&hosted?hostedAuth(env,request):auth(env,request)).handler(request));
    const since=await env.DB.prepare('SELECT coalesce(max(rowid),0) AS n FROM audit').first<{n:number}>(),instance=auth(env,request);
    return authRetryHeaders(await withdrawAfterReset(env,instance,await instance.handler(request),since!.n));
  }
  catch{return Response.json({error:'Sign-in is temporarily unavailable. Try again shortly.'},{status:503,headers:{'Retry-After':'2'}});}
}
/** Selects the account's own archer profile. Needs "user" u in the query. */
export const ownPerson = `(SELECT p.person_id FROM archer_profiles p JOIN site s ON s.id=1 AND s.generation=p.generation WHERE p.user_id=u.id) AS personId`;
export type AccountRow = {id: string; name: string; email: string; roles: string; personId: string | null};
/** Keep the session and profile IDs out of anything that serializes the user. */
export function accountUser({personId, ...row}: AccountRow, sessionId?: string): User {
  const user: User = {...row, roles: JSON.parse(row.roles) as Role[]};
  if (personId) Object.defineProperty(user, 'personId', {value: personId, enumerable: false});
  if (sessionId) Object.defineProperty(user, 'sessionId', {value: sessionId, enumerable: false});
  return user;
}
export async function userFromId(db: D1Database, userId: string): Promise<User | null> {
  const row = await db.prepare(`SELECT u.id,u.name,u.email,m.roles,${ownPerson} FROM "user" u JOIN members m ON m.user_id=u.id WHERE u.id=? AND m.active=1`).bind(userId).first<AccountRow>();
  return row ? accountUser(row) : null;
}
export async function currentUser(env: Env, request: Request): Promise<User | null> {
  const session = await auth(env, request).api.getSession({headers: request.headers, query: {disableCookieCache: true}});
  const user = session?.user ? await userFromId(env.DB, session.user.id) : null;
  const hosted=hostedConfig(env);
  if(user&&hosted&&!await hostedBinding(env,hosted,user.id,undefined,undefined,session?.session.id))return null;
  if (user && session) Object.defineProperty(user,'sessionId',{value:session.session.id,enumerable:false});
  return user;
}
export function hasRole(user: User, ...roles: Role[]) { return user.roles.some(role => roles.includes(role)); }
export function sameOrigin(request: Request, env: Env): boolean {
  const expected = authenticationOrigin(env,request);
  return request.headers.get('Origin') === expected;
}
