import {betterAuth,type BetterAuthPlugin} from 'better-auth';
import {addOAuthServerContext,createAuthMiddleware,getOAuthState} from 'better-auth/api';
import {genericOAuth} from 'better-auth/plugins';
import {decodeJwt} from 'jose';
import type {Env} from './db';
import {auth} from './auth';
import {HOSTED_PROVIDER_ID} from './hosted-contract';
import {currentHostedLogoutVersion,publishHostedLogoutVersion,validLogoutVersion} from './hosted-revocation';

export const HOSTED_SESSION_SECONDS=15*60;
interface MembershipProof {epoch:number;generation:number}
interface BindingRow {subject:string;minimumVersion:number;sessionVersion:number|null;epoch:number;generation:number;sessionEpoch:number|null;sessionGeneration:number|null}
const validMembershipEpoch=(value:unknown):value is number=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0;
const validGeneration=(value:unknown):value is number=>validMembershipEpoch(value)&&value>0;
export interface HostedConfig {issuer:string;clientId:string;clientSecret:string;workspaceId:string;workspaceName:string;origin:string;siteId:string}
/** Only operator configuration supplies these origins and client credentials. */
export function hostedConfig(env:Env):HostedConfig|null {
 const values=[env.HOSTED_ISSUER,env.HOSTED_CLIENT_ID,env.HOSTED_CLIENT_SECRET,env.HOSTED_WORKSPACE_ID,env.HOSTED_WORKSPACE_NAME];
 if(values.every(value=>value===undefined))return null;
 const local=(env.APP_ENV??env.ENVIRONMENT)==='local';
 const exactOrigin=(value:string|undefined)=>{
  if(!value)throw Error('Hosted authentication is not configured.');
  const url=new URL(value);
  if(url.origin!==value||url.username||url.password||(!local&&url.protocol!=='https:')||!['https:','http:'].includes(url.protocol))throw Error('Hosted authentication is not configured.');
  return value;
 };
 if(values.some(value=>typeof value!=='string'||!value||value.trim()!==value||value.length>2048)||!env.WORKSPACE_SITE_ID||env.WORKSPACE_SITE_ID.trim()!==env.WORKSPACE_SITE_ID)throw Error('Hosted authentication is not configured.');
 const issuer=exactOrigin(env.HOSTED_ISSUER),origin=exactOrigin(env.APP_ORIGIN);
 if(issuer===origin)throw Error('Hosted authentication is not configured.');
 return {issuer,origin,clientId:env.HOSTED_CLIENT_ID!,clientSecret:env.HOSTED_CLIENT_SECRET!,workspaceId:env.HOSTED_WORKSPACE_ID!,workspaceName:env.HOSTED_WORKSPACE_NAME!,siteId:env.WORKSPACE_SITE_ID};
}

/** No provider request here: the retained binding is local authorization, while
 * central identity revocation is bounded by the absolute session lease. */
async function bindingRow(env:Env,config:HostedConfig,userId:string,sessionId?:string):Promise<BindingRow|null> {
 return env.DB.prepare(`SELECT h.subject,COALESCE(f.minimum_version,0) AS minimumVersion,ss.hostedLogoutVersion AS sessionVersion,
 m.hosted_epoch AS epoch,s.generation,ss.hostedMembershipEpoch AS sessionEpoch,ss.hostedGeneration AS sessionGeneration FROM hosted_identities h
 LEFT JOIN hosted_logout_fences f ON f.issuer=h.issuer AND f.subject=h.subject
 LEFT JOIN "session" ss ON ss.id=? AND ss.userId=h.user_id
 JOIN "user" u ON u.id=h.user_id AND u.emailVerified=1
 JOIN members m ON m.user_id=h.user_id AND m.active=1
 JOIN account a ON a.userId=h.user_id AND a.providerId=? AND a.accountId=h.subject
 JOIN site s ON s.id=1 AND s.initialized=1 AND s.site_id=?
 WHERE h.issuer=? AND h.user_id=? AND h.device_login_identifier<>'' AND (
  EXISTS(SELECT 1 FROM hosted_enrollments e WHERE e.user_id=h.user_id AND e.workspace_id=? AND e.site_id=s.site_id AND s.generation>=e.generation)
  OR EXISTS(SELECT 1 FROM hosted_member_admissions e WHERE e.user_id=h.user_id AND e.issuer=h.issuer AND e.subject=h.subject
   AND e.workspace_id=? AND e.site_id=s.site_id AND s.generation>=e.generation)
 ) LIMIT 1`)
  .bind(sessionId??null,HOSTED_PROVIDER_ID,config.siteId,config.issuer,userId,config.workspaceId,config.workspaceId).first<BindingRow>();
}
function matchesBinding(row:BindingRow|null,subject?:string,logoutVersion?:number|null,sessionId?:string,membership?:MembershipProof):row is BindingRow {
 return !!row&&validMembershipEpoch(row.epoch)&&validGeneration(row.generation)&&
  (subject===undefined||row.subject===subject)&&(logoutVersion===undefined||validLogoutVersion(logoutVersion)&&logoutVersion>=row.minimumVersion)&&
  (sessionId===undefined||validLogoutVersion(row.sessionVersion)&&row.sessionVersion>=row.minimumVersion&&row.sessionEpoch===row.epoch&&row.sessionGeneration===row.generation)&&
  (membership===undefined||membership.epoch===row.epoch&&membership.generation===row.generation);
}
export async function hostedBinding(env:Env,config:HostedConfig,userId:string,subject?:string,logoutVersion?:number|null,sessionId?:string):Promise<boolean> {
 return matchesBinding(await bindingRow(env,config,userId,sessionId),subject,logoutVersion,sessionId);
}

/** Construct only for the authorization redirect/callback. Ordinary session and
 * scoring reads use auth(), which has no discovery or provider dependency. */
export function hostedAuth(env:Env,request:Request){
 const config=hostedConfig(env);if(!config)throw Error('Hosted authentication is not configured.');
 const base=auth(env,request).options;
 // One factory per request: fresh proof must never be reused by another login.
 let proof:({userId:string;subject:string;version:number}&MembershipProof)|undefined;
 // Better Auth persists this server-only context in its verified OAuth state.
 // No browser-supplied additionalData or token issuance time can stand in for
 // the local authority that existed when this sign-in actually began.
 const membershipContext:BetterAuthPlugin={id:'opennock-membership-context',hooks:{before:[{
  matcher:context=>context.path==='/sign-in/social',handler:createAuthMiddleware(async()=>{
   const state=await env.DB.prepare('SELECT s.generation,c.epoch FROM site s JOIN hosted_membership_clock c ON c.id=1 WHERE s.id=1 AND s.site_id=? AND s.initialized=1').bind(config.siteId).first<{generation:number;epoch:number}>();
   if(!state||!validGeneration(state.generation)||!validMembershipEpoch(state.epoch))throw Error('Workspace sign-in is unavailable.');
   await addOAuthServerContext({opennockWorkspace:{version:1,workspaceId:config.workspaceId,siteId:config.siteId,generation:state.generation,membershipClock:state.epoch}});
  }),
 }]}};
 return betterAuth({...base,
  onAPIError:{throw:true,errorURL:config.origin+'/'},
  account:{accountLinking:{enabled:false,disableImplicitLinking:true},updateAccountOnSignIn:false,storeAccountCookie:false},
  user:{validateUserInfo:async({user,source})=>{
   proof=undefined;
   const profile=source.method==='oauth'?source.oauth?.profile:undefined;
   if(source.action!=='sign-in'||source.method!=='oauth'||source.oauth?.providerId!==HOSTED_PROVIDER_ID||typeof user.id!=='string'||!profile||profile.iss!==config.issuer||typeof profile.sub!=='string'||!profile.sub||profile.sub.length>500||profile.email_verified!==true||typeof profile.email!=='string'||!profile.email.includes('@'))return {error:'workspace_access_denied',errorDescription:'This account cannot access this workspace.'};
   const context=(await getOAuthState())?.serverContext?.opennockWorkspace;
   const started=context&&typeof context==='object'&&!Array.isArray(context)?context as Record<string,unknown>:null;
   const row=await bindingRow(env,config,user.id);
   if(!matchesBinding(row,profile.sub))return {error:'workspace_access_denied',errorDescription:'This account cannot access this workspace.'};
   if(!started||started.version!==1||started.workspaceId!==config.workspaceId||started.siteId!==config.siteId||started.generation!==row.generation||!validMembershipEpoch(started.membershipClock)||row.epoch>started.membershipClock)return {error:'workspace_membership_changed',errorDescription:'Workspace permissions changed. Start sign-in again.'};
   if(!validLogoutVersion(profile.opennock_logout_version)||await currentHostedLogoutVersion(env,config,profile.sub)!==profile.opennock_logout_version)return {error:'workspace_session_revoked',errorDescription:'Sign in again to access this workspace.'};
   await publishHostedLogoutVersion(env,config,profile.sub,profile.opennock_logout_version);
   proof={userId:user.id,subject:profile.sub,version:profile.opennock_logout_version,epoch:row.epoch,generation:row.generation};
  }},
  databaseHooks:{session:{create:{before:async session=>{
   if(!proof||proof.userId!==session.userId||!matchesBinding(await bindingRow(env,config,proof.userId),proof.subject,proof.version,undefined,proof))return false;
   const {version,epoch,generation}=proof;proof=undefined;return {data:{...session,hostedLogoutVersion:version,hostedMembershipEpoch:epoch,hostedGeneration:generation}};
  }}}},
  plugins:[membershipContext,genericOAuth({config:[{
   providerId:HOSTED_PROVIDER_ID,name:'Open Nock',clientId:config.clientId,clientSecret:config.clientSecret,
   discoveryUrl:config.issuer+'/.well-known/openid-configuration',discoveryHeaders:{Accept:'application/json'},
   authorizationUrl:config.issuer+'/api/auth/oauth2/authorize',tokenUrl:config.issuer+'/api/auth/oauth2/token',userInfoUrl:config.issuer+'/api/auth/oauth2/userinfo',
   redirectURI:config.origin+'/api/auth/callback/'+HOSTED_PROVIDER_ID,tokenEndpointAuth:{method:'client_secret_basic'},
   scopes:['openid','profile','email'],pkce:true,requireIdTokenVerification:true,disableSignUp:true,disableImplicitSignUp:true,overrideUserInfo:false,requireEmailVerification:true,disableProviderLogout:true,
   // Core verifies signature, audience, issuer and nonce before this callback.
   // Require an ID token; never fall back to an unbound access-token profile.
   getUserInfo:async tokens=>{
    if(!tokens.idToken)return null;
    const claims=decodeJwt(tokens.idToken);
    if(claims.iss!==config.issuer||typeof claims.sub!=='string'||typeof claims.email!=='string'||claims.email_verified!==true)return null;
    return {...claims,id:claims.sub,email:claims.email,emailVerified:true,name:typeof claims.name==='string'?claims.name:''};
   },
  }]})],
 });
}
