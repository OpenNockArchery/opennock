import {createHmac,createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {serializeSignedCookie} from 'better-call';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {vi} from 'vitest';
import rootWorker from '../src/server/index';
import {createIdentityProvider,registerIdentityClient} from '../src/server/identity-provider';
import {identityContext} from '../src/server/hosted';
import {registerWorkspaceSlot} from '../src/server/hosted-directory';
import type {WorkspaceManifest} from '../src/server/workspaces';
import type {Env} from '../src/server/db';

// The application's own entry point over real D1 transactions. All accounts are synthetic.
export const issuer='https://identity.codes.test',old='Synthetic-old-password-1!',next='Synthetic-new-password-2!';
const open:Miniflare[]=[];
export const closeAll=async()=>{await Promise.all(open.splice(0).map(mf=>mf.dispose()));};
export const cookies=(response:{headers:{getSetCookie():string[]}})=>response.headers.getSetCookie().map(value=>value.split(';')[0]).filter(value=>!value.endsWith('=')).join('; ');
export const totp=(uri:string)=>{
 const bits=[...new URL(uri).searchParams.get('secret')!.replace(/=+$/,'')].map(c=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5,'0')).join('');
 const bytes=Buffer.from((bits.match(/.{8}/g)??[]).map(b=>parseInt(b,2))),step=Buffer.alloc(8);step.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
 const mac=createHmac('sha1',bytes).update(step).digest(),at=mac[19]&15;
 return String((mac.readUInt32BE(at)&0x7fffffff)%1e6).padStart(6,'0');
};
export async function migrate(db:D1Database,folder:string){
 const files=readdirSync(new URL(`../${folder}/`,import.meta.url)).filter(name=>name.endsWith('.sql')).sort();
 for(const file of files)await db.batch(unstable_splitSqlQuery(readFileSync(new URL(`../${folder}/${file}`,import.meta.url),'utf8').replace(/^--.*$/gm,'')).map(sql=>db.prepare(sql)));
}
/** The same database seen by another isolate, which stops just before the first
 * statement that matches and waits, or fails there. */
export function paused(real:D1Database,match:RegExp,fail=false){
 let arrive=()=>{},release=()=>{},stopped=false;
 const reached=new Promise<void>(resolve=>{arrive=resolve;}),go=new Promise<void>(resolve=>{release=resolve;});
 const gate=async(sql:string)=>{if(!match.test(sql))return;if(fail)throw Error('private-synthetic-database-detail');if(!stopped){stopped=true;arrive();await go;}};
 type Wrapped={sql:string;statement:D1PreparedStatement};
 const wrap=(sql:string,statement:D1PreparedStatement):object=>({sql,statement,bind:(...values:unknown[])=>wrap(sql,statement.bind(...values)),
  first:async(column?:string)=>{await gate(sql);return column===undefined?statement.first():statement.first(column);},
  run:async()=>{await gate(sql);return statement.run();},all:async()=>{await gate(sql);return statement.all();}});
 const db={prepare:(sql:string)=>wrap(sql,real.prepare(sql)),exec:(sql:string)=>real.exec(sql),
  batch:async(list:Wrapped[])=>{for(const item of list)await gate(item.sql);return real.batch(list.map(item=>item.statement));}} as unknown as D1Database;
 return {db,reached,release:()=>release()};
}
export type Mail={url:string;to:string;subject:string;text:string;html:string};
type Options={body?:unknown;cookie?:string;ip?:string;origin?:string;headers?:Record<string,string>;env?:Partial<Env>&Record<string,unknown>;context?:boolean};

export async function fixture(workspaces=0){
 const labels=['a','b'].slice(0,workspaces),mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response()}}',compatibilityDate:'2026-11-19',d1Databases:['IDENTITY',...labels]}));
 open.push(mf);
 const [db,...rest]=await Promise.all(['IDENTITY',...labels].map(async name=>{
  const value=await mf.getD1Database(name) as unknown as D1Database;await migrate(value,name==='IDENTITY'?'identity-migrations':'migrations');return value;
 }));
 const slots=labels.map((label,index)=>({db:rest[index],id:'workspace-'+label,siteId:'site-'+label,origin:`https://${label}.codes.test`,secret:`synthetic-${label}-secret`.repeat(3)}));
 const manifest:WorkspaceManifest={version:1,workspaces:slots.map((slot,index)=>({origin:slot.origin,siteId:slot.siteId,dbBinding:`DB_${index}`,evidenceBinding:`EVIDENCE_${index}`,authSecretBinding:`SECRET_${index}`,hosted:{id:slot.id,name:'Club '+index,issuer,clientId:`client-${index}`,clientSecretBinding:`CLIENT_${index}`}}))};
 const logs:string[]=[],mails:Mail[]=[],mailbox={status:204,fail:false};
 for(const level of ['log','info','warn','error','debug'] as const)vi.spyOn(console,level).mockImplementation((...values)=>{logs.push(values.map(String).join(' '));});
 const mailer={fetch:async(request:Request)=>{
  if(mailbox.fail)throw Error('private-provider-detail someone@example.test');
  const mail={url:request.url,...await request.json() as object} as Mail;if(mailbox.status<300)mails.push(mail);return new Response('private-provider-detail',{status:mailbox.status===204?200:mailbox.status});
 }} as unknown as Fetcher;
 const env={DB:db,EVIDENCE:{},BETTER_AUTH_SECRET:'synthetic-unused-secret'.repeat(3),APP_ENV:'production',APP_ORIGIN:'https://unused.codes.test',IDENTITY_ORIGIN:issuer,IDENTITY_DB:db,IDENTITY_SECRET:'synthetic-identity-secret'.repeat(3),IDENTITY_MAILER:mailer,BUILD_ID:'synthetic',
  ...(slots.length?{WORKSPACE_MANIFEST:JSON.stringify(manifest)}:{}),...Object.fromEntries(slots.flatMap((slot,index)=>[[`DB_${index}`,slot.db],[`EVIDENCE_${index}`,{get:async()=>null,put:async()=>null,delete:async()=>{}}],[`SECRET_${index}`,slot.secret],[`CLIENT_${index}`,`synthetic-client-${index}`.repeat(3)]]))} as unknown as Env;
 for(const slot of slots){
  await slot.db.prepare('UPDATE site SET site_id=? WHERE id=1').bind(slot.siteId).run();
  await registerWorkspaceSlot({db,issuer,local:false,maxOwnedWorkspaces:3},{id:slot.id,siteId:slot.siteId,origin:slot.origin,generation:1});
 }
 const context=identityContext(env)!,provider=createIdentityProvider(context),core=await provider.$context,oldHash=await core.password.hash(old);
 const seed=async(email:string,{verified=true,password=true,name='Synthetic Adult'}={})=>{
  const user=await core.internalAdapter.createUser({name,email,emailVerified:verified},{method:'test-fixture'});
  if(password)await core.internalAdapter.createAccount({userId:user.id,providerId:'credential',accountId:user.id,password:oldHash});
  return user;
 };
 /** Resolves with the reply and the work the Worker was still asked to finish. */
 const start=async(path:string,{body,cookie='',ip='192.0.2.1',origin=issuer,headers={},env:changes={},context:withContext=true}:Options={})=>{
  const pending:Promise<unknown>[]=[],execution={waitUntil:(work:Promise<unknown>)=>{pending.push(work);},passThroughOnException(){},props:{}} as unknown as ExecutionContext;
  const reply=await rootWorker.fetch(new Request(origin+path,{method:body===undefined?'GET':'POST',headers:{Accept:'application/json','cf-connecting-ip':ip,...(cookie?{Cookie:cookie}:{}),...(body===undefined?{}:{Origin:origin,'Content-Type':'application/json'}),...headers},...(body===undefined?{}:{body:typeof body==='string'?body:JSON.stringify(body)})}),{...env,...changes} as Env,withContext?execution:undefined as unknown as ExecutionContext);
  return {reply,pending};
 };
 const call=async(path:string,options:Options={})=>{const {reply,pending}=await start(path,options);await Promise.all(pending);return reply;};
 const calm=()=>db.prepare('DELETE FROM auth_admission').run();
 const count=async(sql:string,...values:unknown[])=>Number(await db.prepare(sql).bind(...values).first('n'));
 const login=async(email:string,password:string,cookie='')=>{await calm();return call('/api/auth/sign-in/email',{body:{email,password},cookie});};
 const ask=(email:string,options:Options={})=>call('/api/hosted/password-code',{...options,body:{email}});
 const redeem=(email:string,code:string,password=next,options:Options={})=>call('/api/hosted/password-code/redeem',{...options,body:{email,code,password}});
 const code=async(email:string)=>{
  await calm();const before=mails.length,reply=await ask(email);if(reply.status!==200||mails.length!==before+1)throw Error('No code was sent.');
  return mails.at(-1)!.text.match(/^\d{6}$/m)![0];
 };
 const alive=async(cookie:string)=>(await (await call('/api/hosted/session',{cookie})).json() as {user:{id:string}|null}).user?.id??null;
 const hash=(userId:string)=>db.prepare('SELECT password FROM account WHERE userId=?').bind(userId).first<string>('password');
 /** A real workspace enrollment, with a session as an earlier sign-in left it. */
 const club=async(cookie:string,slot:typeof slots[number],name='Synthetic Club')=>{
  const userId=await alive(cookie);await db.prepare('INSERT OR IGNORE INTO identity_customers(user_id,active) VALUES(?,1)').bind(userId).run();
  const made=await call('/api/hosted/workspaces',{cookie,body:{commandId:crypto.randomUUID(),name}});if(made.status!==200)throw Error(await made.text());
  if((await made.json() as {workspace:{id:string}}).workspace.id!==slot.id)throw Error('Unexpected slot.');
  return clubSession(slot,0);
 };
 const clubSession=async(slot:typeof slots[number],version:number)=>{
  const token=crypto.randomUUID(),at=new Date().toISOString();
  await slot.db.prepare('INSERT INTO session(id,token,userId,expiresAt,createdAt,updatedAt,hostedLogoutVersion,hostedMembershipEpoch,hostedGeneration) SELECT ?,?,o.user_id,?,?,?,?,m.hosted_epoch,s.generation FROM workspace_owners o JOIN members m ON m.user_id=o.user_id JOIN site s ON s.id=1')
   .bind(crypto.randomUUID(),token,new Date(Date.now()+15*60_000).toISOString(),at,at,version).run();
  return (await serializeSignedCookie('__Secure-better-auth.session_token',token,slot.secret,{httpOnly:true,secure:true,path:'/'})).split(';')[0];
 };
 const clubUser=async(slot:typeof slots[number],cookie:string)=>(await (await call('/api/session',{origin:slot.origin,cookie})).json() as {user:unknown}).user;
 // The real provider flow: an operator-registered client, consent and PKCE.
 const redirectURI='https://club.codes.test/api/auth/callback/opennock-hosted',verifier='synthetic-PKCE-verifier-that-is-long-enough-0123456789';
 const client=async()=>{
  const operator=await seed('operator@example.test');await db.prepare('INSERT INTO identity_operators(user_id,active) VALUES(?,1)').bind(operator.id).run();
  return registerIdentityClient(context,new Headers({Origin:issuer,Cookie:cookies(await login(operator.email,old))}),{name:'Synthetic Club',redirectURI});
 };
 type Client=Awaited<ReturnType<typeof client>>;
 const authorizePath=(value:Client)=>'/api/auth/oauth2/authorize?'+new URLSearchParams({client_id:value.client_id,redirect_uri:redirectURI,response_type:'code',scope:'openid profile email',state:'synthetic-state',nonce:'synthetic-nonce',code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
 const authorize=async(path:string,cookie:string)=>{
  const page=new URL((await call(path,{cookie,headers:{Accept:'text/html'}})).headers.get('Location')!,issuer);
  if(page.pathname!=='/account/consent')return page;
  const reply=await call('/api/auth/oauth2/consent',{cookie,body:{accept:true,oauth_query:page.search.slice(1)}});return new URL((await reply.json() as {url:string}).url);
 };
 const exchange=(value:Client,grant:string)=>call('/api/auth/oauth2/token',{headers:{'Content-Type':'application/x-www-form-urlencoded',Authorization:'Basic '+btoa(value.client_id+':'+value.client_secret)},body:new URLSearchParams({grant_type:'authorization_code',code:grant,redirect_uri:redirectURI,code_verifier:verifier}).toString()});
 return {mf,db,slots,env,context,core,logs,mails,mailbox,seed,start,call,calm,count,login,ask,redeem,code,alive,hash,club,clubSession,clubUser,client,authorizePath,authorize,exchange};
}
export type Fixture=Awaited<ReturnType<typeof fixture>>;
export const error=async(reply:Response)=>(await reply.json() as {error?:string;message?:string}).error;
/** Everything a caller can see, apart from the random request ID. */
export const seen=async(reply:Response)=>({status:reply.status,body:(await reply.text()).replace(/,?"requestId":"[^"]+"/,''),headers:[...reply.headers].filter(([name])=>name!=='x-request-id')});
