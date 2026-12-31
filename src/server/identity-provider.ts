import {betterAuth,type BetterAuthPlugin} from 'better-auth';
import {APIError,createAuthMiddleware,createEmailVerificationToken,getSessionFromCtx} from 'better-auth/api';
import {jwt} from 'better-auth/plugins';
import {oauthProvider} from '@better-auth/oauth-provider';
import {z} from 'zod';
import {auth,authRouteBuckets} from './auth';
import {authRetryHeaders,consumeAuth} from './auth-admission';
import type {Env} from './db';
import {VERIFICATION_MINUTES} from './emails';

/** The operator supplies this context. No request body selects a database,
 * issuer, secret, email sender, or operator relationship. */
export interface IdentityProviderContext {
  db:D1Database;
  origin:string;
  secret:string;
  local:boolean;
  sendVerificationEmail?:(message:{to:string;url:string})=>Promise<void>;
  isOperator:(userId:string)=>Promise<boolean>;
}
const unavailable=()=>new APIError('SERVICE_UNAVAILABLE',{message:'Account sign-in is temporarily unavailable. Try again shortly.'},{'Retry-After':'2'});
const denied=()=>new APIError('FORBIDDEN',{message:'This account cannot perform that action.'});
function checkedContext(context:IdentityProviderContext){
  let url:URL;
  try{url=new URL(context.origin);}catch{throw unavailable();}
  if(url.origin!==context.origin||url.username||url.password||!(url.protocol==='https:'||context.local&&url.protocol==='http:')||
    context.secret.length<32||typeof context.isOperator!=='function')throw unavailable();
}

/** What one sign-in request started from, and what it wrote. */
interface SignInWatch {started?:{id:string;version:number}[];sessions:string[];records:string[]}
const passwordPaths=['/change-password','/set-password','/request-password-reset','/reset-password','/reset-password/:token'];

/** Each invocation owns its request I/O. Nothing here caches a live auth
 * instance, response, promise, session or authorization decision across requests. */
export function createIdentityProvider(context:IdentityProviderContext,watch?:SignInWatch){
  checkedContext(context);
  // Reuse the audited source/account admission and both-candidate MFA guard.
  // Those options use only these bindings; evidence storage is never accessed.
  const env={DB:context.db,BETTER_AUTH_SECRET:context.secret,APP_ORIGIN:context.origin,APP_ENV:context.local?'local':'production'} as Env;
  const base=auth(env,new Request(context.origin),true).options;
  const boundary:BetterAuthPlugin={id:'opennock-identity-boundary',hooks:{before:[{
    matcher:ctx=>['/oauth2/authorize','/oauth2/consent','/oauth2/continue'].includes(ctx.path??''),
    handler:createAuthMiddleware(async ctx=>{
      if(ctx.path==='/oauth2/authorize'){
        const scope=ctx.query?.scope??ctx.body?.scope;
        // The library's requireOpenId would redirect instead. This is an admission rule;
        // the maintained provider still validates client, redirect and scopes.
        if(typeof scope!=='string'||!scope.split(' ').includes('openid'))throw new APIError('BAD_REQUEST',{error:'invalid_scope',error_description:'The openid scope is required.'});
      }
      if(ctx.path==='/oauth2/consent'&&ctx.body?.scope!==undefined&&(typeof ctx.body.scope!=='string'||!ctx.body.scope.split(' ').includes('openid')))throw new APIError('BAD_REQUEST',{error:'invalid_scope',error_description:'The openid scope is required.'});
      const session=await getSessionFromCtx(ctx);
      if(session&&!session.user.emailVerified)throw denied();
    }),
  },{
    // An emailed code is the only way to change a password here. A request past
    // its own password check could otherwise overwrite the one just chosen.
    matcher:ctx=>passwordPaths.includes(ctx.path??''),
    handler:createAuthMiddleware(async()=>{throw new APIError('FORBIDDEN',{message:'Use “Forgot your password?” at sign-in.'});}),
  },{
    // Read the version before the password or challenge is checked.
    matcher:ctx=>!!watch&&(ctx.path?.startsWith('/sign-in/')||ctx.path?.startsWith('/two-factor/')||false),
    handler:createAuthMiddleware(async ctx=>{
      let who:string,values:string[];
      if(ctx.path==='/sign-in/email'){who='email=?';values=[String(ctx.body?.email??'').toLowerCase()];}
      else if(ctx.path==='/sign-in/username'){who='username=?';values=[String(ctx.body?.username??'').toLowerCase()];}
      else{
        who='id IN (SELECT userId FROM "session" WHERE token=? UNION SELECT value FROM verification WHERE identifier=?)';
        const cookies=[ctx.context.authCookies.sessionToken.name,ctx.context.createAuthCookie('two_factor').name];
        values=await Promise.all(cookies.map(async name=>await ctx.getSignedCookie(name,ctx.context.secret)||''));
      }
      try{watch!.started=(await context.db.prepare(`SELECT id,hostedLogoutVersion AS version FROM "user" WHERE ${who}`).bind(...values).all<{id:string;version:number}>()).results;}
      catch{throw unavailable();}
    }),
  }]}};
  let routeBucket:ReturnType<typeof authRouteBuckets>|undefined;
  const instance=betterAuth({
    ...base,
    // No page turns the authenticator off or replaces its recovery codes, so a
    // stolen session and password can't either. /api/hosted/confirmation resends.
    disabledPaths:['/two-factor/disable','/two-factor/generate-backup-codes','/send-verification-email','/token','/link-social','/unlink-account','/oauth2/create-client','/oauth2/update-client','/oauth2/delete-client','/oauth2/client/rotate-secret','/oauth2/client/rotate-keys'],
    emailAndPassword:{...base.emailAndPassword,enabled:true,disableSignUp:!context.sendVerificationEmail,requireEmailVerification:true},
    emailVerification:{sendOnSignUp:true,sendOnSignIn:false,autoSignInAfterVerification:false,expiresIn:VERIFICATION_MINUTES*60,
      sendVerificationEmail:async({user,url})=>{if(!context.sendVerificationEmail)throw unavailable();await context.sendVerificationEmail({to:user.email,url});}},
    databaseHooks:{session:{create:{after:async row=>{watch?.sessions.push(row.id);}}},verification:{create:{after:async row=>{watch?.records.push(row.id);}}}},
    account:{accountLinking:{enabled:false,disableImplicitLinking:true},encryptOAuthTokens:true},
    user:{additionalFields:{hostedLogoutVersion:{type:'number',required:true,defaultValue:0,input:false,returned:false}}},
    advanced:{...base.advanced,cookiePrefix:'opennock-identity'},
    rateLimit:{enabled:true,customStorage:{consume:async(key,rule)=>{
      routeBucket??=authRouteBuckets(Object.values(instance.api));
      const bucket=routeBucket(key,rule);
      try{return await consumeAuth(env,'ip',bucket.key,bucket.rule);}catch{throw unavailable();}
    }}},
    plugins:[...base.plugins,jwt({disableSettingJwtHeader:true,jwt:{issuer:context.origin}}),boundary,oauthProvider({
      loginPage:'/account/sign-in',consentPage:'/account/consent',
      scopes:['openid','profile','email'],grantTypes:['authorization_code'],
      codeExpiresIn:60,idTokenExpiresIn:300,accessTokenExpiresIn:300,
      // The default keeps profile claims in UserInfo. Include only the
      // consented fields here so the workspace validates one signed assertion.
      customIdTokenClaims:({user,scopes})=>({
        // The maintained code grant reads this user snapshot before checking
        // its issuer session. Atomic logout changes the version and removes
        // those sessions, so an in-flight assertion retains the old version.
        opennock_logout_version:user.hostedLogoutVersion,
        ...(scopes.includes('email')?{email:user.email,email_verified:user.emailVerified===true}:{}),
        ...(scopes.includes('profile')?{name:user.name}:{}),
      }),
      allowDynamicClientRegistration:false,allowUnauthenticatedClientRegistration:false,
      allowClientKeyRotation:false,
      // No customer-managed client or resource privileges. Operator registration
      // below uses a fresh verified session and the same callback guard.
      clientPrivileges:async({user,session,action})=>action==='create'&&!!user?.emailVerified&&!!session&&Date.now()-session.createdAt.getTime()<900_000&&await context.isOperator(user.id),
      resourcePrivileges:()=>false,
      allowInsecureRedirectUri:url=>context.local&&url.protocol==='http:',
      rateLimit:{authorize:{window:10,max:100},token:{window:10,max:100},userinfo:{window:10,max:100}},
    })],
  });
  return instance;
}
/** The same link sign-up sends, always returning to this service's sign-in page. */
export async function confirmationLink(context:IdentityProviderContext,user:{id:string;email:string}){
  const auth=await createIdentityProvider(context).$context;
  const token=await createEmailVerificationToken(auth.secret,user.email,undefined,VERIFICATION_MINUTES*60,{userId:user.id});
  return `${auth.baseURL}/verify-email?`+new URLSearchParams({token,callbackURL:context.origin+'/account/sign-in'});
}

/** A password code can be used while an earlier sign-in is still being written.
 * That sign-in was checked against the old password. The reset raises the
 * account's logout version, so if it moved, take back all this request wrote.
 * A reset that commits after this read deletes the same rows itself. */
async function withdrawAfterReset(context:IdentityProviderContext,watch:SignInWatch,response:Response):Promise<Response>{
  if(!watch.started||!watch.sessions.length&&!watch.records.length)return response;
  const now=await context.db.prepare('SELECT id,hostedLogoutVersion AS version FROM "user" WHERE id IN (SELECT value FROM json_each(?))')
    .bind(JSON.stringify(watch.started.map(user=>user.id))).all<{id:string;version:number}>();
  if(watch.started.length&&watch.started.every(user=>now.results.some(row=>row.id===user.id&&row.version===user.version)))return response;
  await context.db.batch([
    context.db.prepare('DELETE FROM "session" WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(watch.sessions)),
    context.db.prepare('DELETE FROM verification WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(watch.records)),
  ]);
  return Response.json({message:'Your account changed while you were signing in. Sign in again.'},{status:401});
}

/** Protocol requests retain their form encoding. The hosting router must bound
 * bodies and route only this exact operator-configured identity origin here. */
export async function identityProviderResponse(context:IdentityProviderContext,request:Request):Promise<Response>{
  try{
    if(new URL(request.url).origin!==context.origin)return Response.json({error:'This account service is not available.'},{status:404,headers:{'Cache-Control':'no-store'}});
    const watch:SignInWatch={sessions:[],records:[]};
    const response=authRetryHeaders(await withdrawAfterReset(context,watch,await createIdentityProvider(context,watch).handler(request)));
    if(response.status>=500)throw unavailable();
    const headers=new Headers(response.headers);headers.set('Cache-Control','no-store');headers.set('X-Content-Type-Options','nosniff');
    return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
  }catch{return Response.json({error:'Account sign-in is temporarily unavailable. Try again shortly.'},{status:503,headers:{'Retry-After':'2','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});}
}

const clientInput=z.object({name:z.string().trim().min(1).max(100),redirectURI:z.string().max(600)}).strict();
/** Server-only operator action. Persist the returned one-time secret securely;
 * it must never enter a browser response, portable export or operational log. */
export async function registerIdentityClient(context:IdentityProviderContext,headers:Headers,input:{name:string;redirectURI:string}){
  checkedContext(context);
  const parsed=clientInput.safeParse(input);if(!parsed.success)throw new APIError('BAD_REQUEST',{message:'The workspace client is invalid.'});
  let callback:URL;
  try{callback=new URL(parsed.data.redirectURI);}catch{throw new APIError('BAD_REQUEST',{message:'The workspace callback is invalid.'});}
  if(callback.href!==parsed.data.redirectURI||callback.username||callback.password||callback.search||callback.hash||callback.origin===context.origin||
    callback.pathname!=='/api/auth/callback/opennock-hosted'||!(callback.protocol==='https:'||context.local&&callback.protocol==='http:'))throw new APIError('BAD_REQUEST',{message:'The workspace callback is invalid.'});
  if(headers.get('Origin')!==context.origin)throw denied();
  const instance=createIdentityProvider(context),session=await instance.api.getSession({headers,query:{disableCookieCache:true}});
  if(!session?.user.emailVerified||Date.now()-session.session.createdAt.getTime()>=900_000||!await context.isOperator(session.user.id))throw denied();
  return instance.api.adminCreateOAuthClient({headers,body:{client_name:parsed.data.name,redirect_uris:[callback.href],
    application_type:'web',token_endpoint_auth_method:'client_secret_basic',scope:'openid profile email',
    grant_types:['authorization_code'],response_types:['code'],require_pkce:true,skip_consent:false,subject_type:'public'}});
}
