import {readFileSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {getSchema} from 'better-auth/db';
import {symmetricEncrypt} from 'better-auth/crypto';
import {createLocalJWKSet,jwtVerify} from 'jose';
import {createIdentityProvider,identityProviderResponse,registerIdentityClient,type IdentityProviderContext} from '../src/server/identity-provider';
import mailer,{type MailerEnv} from '../mailer/index';
import {beginHostedRevocation} from '../src/server/hosted-revocation';

const databases:DatabaseSync[]=[];
const password='Synthetic-identity-password-123!';
const origin='https://identity.synthetic.test';
const redirectURI='https://workspace.synthetic.test/api/auth/callback/opennock-hosted';
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});

function fixture(){
  const sql=new DatabaseSync(':memory:');databases.push(sql);
  for(const file of ['0001_workspace_directory.sql','0002_identity_auth.sql','0003_hosted_revocation.sql','0004_workspace_memberships.sql'])sql.exec(readFileSync(new URL('../identity-migrations/'+file,import.meta.url),'utf8'));
  const faults={fail:false};
  class Statement{
    constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
    bind(...values:SQLInputValue[]){return new Statement(this.query,values);}
    execute(){if(faults.fail)throw Error('private identity dependency detail');const results=sql.prepare(this.query).all(...this.values);return {success:true,results,meta:{changes:Number(sql.prepare('SELECT changes() n').get()!.n),last_row_id:0}};}
    async first(column?:string){const row=this.execute().results[0];return column?row?.[column]??null:row??null;}
    async all(){return this.execute();}async run(){return this.execute();}
  }
  const db={prepare:(query:string)=>new Statement(query),async exec(query:string){sql.exec(query);return {count:1,duration:0};},async batch(statements:Statement[]){sql.exec('BEGIN');try{const result=statements.map(s=>s.execute());sql.exec('COMMIT');return result;}catch(error){sql.exec('ROLLBACK');throw error;}}} as unknown as D1Database;
  const messages:{to:string;url:string}[]=[];
  const context:IdentityProviderContext={db,origin,secret:'synthetic-identity-secret'.repeat(3),local:false,
    sendVerificationEmail:async message=>{messages.push(message);},
    isOperator:async userId=>!!sql.prepare('SELECT 1 FROM identity_operators WHERE user_id=? AND active=1').get(userId)};
  const provider=createIdentityProvider(context);
  const call=(path:string,body?:Record<string,unknown>,cookie='',headers:Record<string,string>={})=>identityProviderResponse(context,new Request(new URL(path,origin),{
    method:body?'POST':'GET',headers:{Origin:origin,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{}),...headers},...(body?{body:JSON.stringify(body)}:{})}));
  const seed=async(email='adult@example.test',operator=false)=>{
    // Explicit synthetic fixtures only. Runtime signup never asserts verification.
    const core=await provider.$context;
    const user=await core.internalAdapter.createUser({name:'Synthetic Adult',email,emailVerified:true},{method:'test-fixture'});
    await core.internalAdapter.createAccount({userId:user.id,providerId:'credential',accountId:user.id,password:await core.password.hash(password)});
    if(operator)sql.prepare('INSERT INTO identity_operators(user_id,active) VALUES(?,1)').run(user.id);
    return user;
  };
  const login=async(email:string,extra:Record<string,unknown>={})=>call('/api/auth/sign-in/email',{email,password,...extra});
  const setup=async()=>{
    const operator=await seed('operator@example.test',true),opLogin=await login(operator.email);expect(opLogin.status,await opLogin.clone().text()).toBe(200);
    const operatorCookie=cookies(opLogin),headers=new Headers({Origin:origin,Cookie:operatorCookie});
    const client=await registerIdentityClient(context,headers,{name:'Synthetic Workspace',redirectURI});
    expect(client.client_secret).toBeTruthy();
    const user=await seed(),signed=await login(user.email);expect(signed.status,await signed.clone().text()).toBe(200);
    return {client,user,cookie:cookies(signed),operator,operatorCookie,headers};
  };
  return {sql,db,context,provider,messages,faults,call,seed,login,setup};
}
function cookies(response:Response){return response.headers.getSetCookie().map(value=>value.split(';')[0]).filter(value=>value.split('=')[1]).join('; ');}
type Fixture=ReturnType<typeof fixture>;
type Client=Awaited<ReturnType<Fixture['setup']>>['client'];
const verifier='synthetic-PKCE-verifier-that-is-long-enough-0123456789';
const challenge=createHash('sha256').update(verifier).digest('base64url');
function authorization(client:Client,extra:Record<string,string>={}){
  return '/api/auth/oauth2/authorize?'+new URLSearchParams({client_id:client.client_id,redirect_uri:redirectURI,response_type:'code',scope:'openid profile email',state:'synthetic-state',nonce:'synthetic-nonce',code_challenge:challenge,code_challenge_method:'S256',...extra});
}
async function authorize(f:Fixture,client:Client,cookie:string){
  const start=await f.call(authorization(client),undefined,cookie,{Accept:'text/html'});
  expect(start.status,await start.clone().text()).toBe(302);
  const location=new URL(start.headers.get('Location')!,origin);
  if(location.pathname==='/api/auth/callback/opennock-hosted')return location;
  expect(location.pathname).toBe('/account/consent');
  const consent=await f.call('/api/auth/oauth2/consent',{accept:true,oauth_query:location.search.slice(1)},cookie);
  expect(consent.status,await consent.clone().text()).toBe(200);
  const body=await consent.json() as {url:string};return new URL(body.url);
}
function token(f:Fixture,client:Client,code:string,extra:Record<string,string>={}){
  return identityProviderResponse(f.context,new Request(origin+'/api/auth/oauth2/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded',Authorization:'Basic '+btoa(client.client_id+':'+client.client_secret)},body:new URLSearchParams({grant_type:'authorization_code',code,redirect_uri:redirectURI,code_verifier:verifier,...extra})}));
}

describe('maintained hosted identity provider',()=>{
  it('migrates every exact installed provider field and declared unique index, separately from workspace records',()=>{
    const f=fixture(),schema=getSchema(f.provider.options);
    for(const [table,definition] of Object.entries(schema)){
      const fields=f.sql.prepare(`PRAGMA table_info("${table}")`).all().map(row=>row.name);
      expect(fields).toEqual(['id',...Object.keys(definition.fields)]);
      for(const index of definition.indexes??[])expect(f.sql.prepare(`PRAGMA index_info("${index.name}")`).all().map(row=>row.name)).toEqual(index.columns);
    }
    expect(f.sql.prepare("SELECT name FROM sqlite_master WHERE name IN ('aggregates','site','members')").all()).toEqual([]);
  });
  it('publishes only the exact configured issuer, code grant and protected PKCE endpoints',async()=>{
    const f=fixture(),response=await f.call('/.well-known/openid-configuration');expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({issuer:origin,authorization_endpoint:origin+'/api/auth/oauth2/authorize',token_endpoint:origin+'/api/auth/oauth2/token',jwks_uri:origin+'/api/auth/jwks',grant_types_supported:['authorization_code'],code_challenge_methods_supported:['S256'],scopes_supported:['openid','profile','email']});
    expect((await f.call('/api/auth/token')).status).toBe(404);
    const wrong=await identityProviderResponse(f.context,new Request('https://other.synthetic.test/.well-known/openid-configuration'));expect(wrong.status).toBe(404);
    expect(()=>createIdentityProvider({...f.context,origin:origin+'/api/auth'})).toThrow();
    expect(createIdentityProvider({...f.context,sendVerificationEmail:undefined}).options.emailAndPassword?.disableSignUp).toBe(true);
  });
  it('requires real email verification before password sign-in, and does not create a session during signup or verification',async()=>{
    const f=fixture(),email='unverified@example.test';
    const signup=await f.call('/api/auth/sign-up/email',{name:'Synthetic Unverified',email,password,emailVerified:true,callbackURL:origin+'/account/sign-in'});expect(signup.status,await signup.clone().text()).toBe(200);
    expect(f.sql.prepare('SELECT emailVerified FROM "user"').get()!.emailVerified).toBe(0);expect(f.sql.prepare('SELECT COUNT(*) n FROM session').get()!.n).toBe(0);
    expect((await f.login(email)).status).toBe(403);expect(f.messages).toHaveLength(1);
    // The mailer accepts the real link and sends it unchanged.
    const send=vi.fn(async(_message:{text:string})=>({messageId:'synthetic'}));vi.spyOn(console,'log').mockImplementation(()=>{});
    const mailed=await mailer.fetch(new Request('https://identity-mailer.internal/verification',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(f.messages[0])}),{EMAIL:{send},SENDER_ADDRESS:'no-reply@mail.synthetic.test',SENDER_NAME:'Open Nock',ACCOUNT_ORIGIN:origin} as unknown as MailerEnv);
    expect(mailed.status).toBe(202);expect(send.mock.calls[0][0].text).toContain(f.messages[0].url);
    const verified=await f.call(f.messages[0].url);expect([200,302]).toContain(verified.status);
    expect(f.sql.prepare('SELECT emailVerified FROM "user"').get()!.emailVerified).toBe(1);expect(f.sql.prepare('SELECT COUNT(*) n FROM session').get()!.n).toBe(0);
    const login=await f.login(email);expect(login.status).toBe(200);expect(cookies(login)).toContain('opennock-identity.session_token');expect(login.headers.has('set-auth-jwt')).toBe(false);
  });
  it('issues a signature-verified ID token only after exact callback, PKCE and consent, and rejects code reuse',async()=>{
    const f=fixture(),{client,user,cookie}=await f.setup(),callback=await authorize(f,client,cookie);
    expect(callback.origin+callback.pathname).toBe(redirectURI);expect(callback.searchParams.get('state')).toBe('synthetic-state');expect(callback.searchParams.get('iss')).toBe(origin);
    const code=callback.searchParams.get('code')!,response=await token(f,client,code);expect(response.status,await response.clone().text()).toBe(200);
    const tokens=await response.json() as {id_token:string;access_token:string;refresh_token?:string};expect(tokens.refresh_token).toBeUndefined();
    const keys=await (await f.call('/api/auth/jwks')).json() as Parameters<typeof createLocalJWKSet>[0];
    const claims=(await jwtVerify(tokens.id_token,createLocalJWKSet(keys),{issuer:origin,audience:client.client_id})).payload;
    expect(claims).toMatchObject({sub:user.id,email:user.email,email_verified:true,nonce:'synthetic-nonce',opennock_logout_version:0});
    expect((await f.call('/api/auth/oauth2/userinfo',undefined,'',{Authorization:'Bearer '+tokens.access_token})).status).toBe(200);
    expect((await token(f,client,code)).status).toBe(400);
    expect(f.sql.prepare('SELECT clientSecret FROM oauthClient').get()!.clientSecret).not.toBe(client.client_secret);
    expect(JSON.stringify(f.sql.prepare('SELECT * FROM oauthAccessToken').all())).not.toContain(tokens.access_token);
  });
  it('rejects incorrect PKCE, callback and client without consuming the valid authorization code',async()=>{
    const f=fixture(),{client,cookie,headers}=await f.setup(),other=await registerIdentityClient(f.context,headers,{name:'Other',redirectURI:'https://other.synthetic.test/api/auth/callback/opennock-hosted'});
    const code=(await authorize(f,client,cookie)).searchParams.get('code')!;
    for(const change of [{code_verifier:'incorrect-verifier-that-is-still-long-enough-0123456789'},{redirect_uri:redirectURI+'?changed=true'}] as Record<string,string>[])expect((await token(f,client,code,change)).status).toBe(400);
    expect((await token(f,other,code)).status).toBe(400);
    expect((await token(f,client,code)).status).toBe(200);
    for(const change of [{redirect_uri:'https://attacker.test/callback'},{code_challenge_method:'plain'},{scope:'profile email'}] as Record<string,string>[]){
      const denied=await f.call(authorization(client,change),undefined,cookie,{Accept:'text/html'});expect([400,302]).toContain(denied.status);expect(denied.headers.get('Location')??'').not.toContain('https://attacker.test');
      if(denied.status===302)expect(new URL(denied.headers.get('Location')!).searchParams.has('code')).toBe(false);
    }
  });
  it('revokes issued access and pre-issued codes while a fresh sign-in receives the newer signed logout version',async()=>{
    const f=fixture(),{client,user,cookie}=await f.setup();
    const firstCode=(await authorize(f,client,cookie)).searchParams.get('code')!,issued=await token(f,client,firstCode);expect(issued.status).toBe(200);
    const oldTokens=await issued.json() as {access_token:string},pendingCode=(await authorize(f,client,cookie)).searchParams.get('code')!;
    expect(f.sql.prepare('SELECT COUNT(*) n FROM oauthAccessToken WHERE userId=?').get(user.id)!.n).toBe(1);
    const revocation=await beginHostedRevocation(f.context,new Request(origin+'/api/hosted/sign-out',{method:'POST',headers:{Origin:origin,Cookie:cookie}}));expect(revocation.version).toBe(1);
    expect(f.sql.prepare('SELECT COUNT(*) n FROM oauthAccessToken WHERE userId=?').get(user.id)!.n).toBe(0);
    expect((await f.call('/api/auth/oauth2/userinfo',undefined,'',{Authorization:'Bearer '+oldTokens.access_token})).status).toBe(401);
    expect((await token(f,client,pendingCode)).status).toBe(400);
    const fresh=await f.login(user.email);expect(fresh.status).toBe(200);
    const response=await token(f,client,(await authorize(f,client,cookies(fresh))).searchParams.get('code')!);expect(response.status,await response.clone().text()).toBe(200);
    const tokens=await response.json() as {id_token:string},keys=await (await f.call('/api/auth/jwks')).json() as Parameters<typeof createLocalJWKSet>[0];
    expect((await jwtVerify(tokens.id_token,createLocalJWKSet(keys),{issuer:origin,audience:client.client_id})).payload).toMatchObject({sub:user.id,opennock_logout_version:1});
    expect(await beginHostedRevocation(f.context,new Request(origin+'/api/hosted/sign-out',{method:'POST',headers:{Origin:origin,Cookie:cookie}}))).toEqual(revocation);
    expect(f.sql.prepare('SELECT COUNT(*) n FROM session WHERE userId=?').get(user.id)!.n).toBe(1);
  });
  it('keeps client registration server-only and denies customer-managed privilege or redirect changes',async()=>{
    const f=fixture(),{cookie,client,headers,user}=await f.setup();
    await expect(registerIdentityClient(f.context,new Headers({Origin:origin,Cookie:cookie}),{name:'Forbidden',redirectURI})).rejects.toThrow();
    for(const path of ['/api/auth/oauth2/create-client','/api/auth/oauth2/update-client','/api/auth/admin/oauth2/create-client'])expect((await f.call(path,{client_id:client.client_id,redirect_uris:['https://attacker.test']},cookie)).status).toBe(404);
    expect((await f.call('/api/auth/oauth2/register',{redirect_uris:['https://attacker.test']},cookie)).status).not.toBe(200);
    await expect(registerIdentityClient(f.context,headers,{name:'Invalid',redirectURI:redirectURI+'?different=true'})).rejects.toThrow();
    f.sql.prepare('UPDATE "user" SET emailVerified=0 WHERE id=?').run(user.id);
    expect((await f.call(authorization(client),undefined,cookie)).status).toBe(403);
  });
  it('does not authorize an MFA challenge until a valid factor produces the actual issuer session',async()=>{
    const f=fixture(),{client,user}=await f.setup();
    await f.context.db.prepare('DELETE FROM session WHERE userId=?').bind(user.id).run();
    const core=await f.provider.$context,backup='synthetic-backup-code';
    await core.adapter.create({model:'twoFactor',data:{secret:await symmetricEncrypt({key:core.secretConfig,data:'synthetic-totp-secret'}),backupCodes:await symmetricEncrypt({key:core.secretConfig,data:JSON.stringify([backup])}),userId:user.id,verified:true}});
    await core.internalAdapter.updateUser(user.id,{twoFactorEnabled:true});
    const start=await f.call(authorization(client),undefined,'',{Accept:'text/html'});expect(start.status).toBe(302);const page=new URL(start.headers.get('Location')!,origin);expect(page.pathname).toBe('/account/sign-in');
    const oauth_query=page.search.slice(1),passwordStep=await f.login(user.email,{oauth_query});expect(passwordStep.status,await passwordStep.clone().text()).toBe(200);expect(await passwordStep.clone().json()).toMatchObject({twoFactorRedirect:true});
    const challengeCookie=cookies(passwordStep);expect(challengeCookie).toContain('opennock-identity.two_factor');expect(f.sql.prepare('SELECT COUNT(*) n FROM session WHERE userId=?').get(user.id)!.n).toBe(0);
    const blocked=await f.call(authorization(client),undefined,challengeCookie,{Accept:'text/html'});expect(new URL(blocked.headers.get('Location')!,origin).pathname).toBe('/account/sign-in');
    const factor=await f.call('/api/auth/two-factor/verify-backup-code',{code:backup,oauth_query},challengeCookie);expect(factor.status,await factor.clone().text()).toBe(200);expect(cookies(factor)).toContain('opennock-identity.session_token');
    const callback=await authorize(f,client,cookies(factor));expect((await token(f,client,callback.searchParams.get('code')!)).status).toBe(200);
  });
  it('retains account admission across factory recreation and sanitizes dependency failures',async()=>{
    const f=fixture(),user=await f.seed();
    for(let attempt=0;attempt<3;attempt++)expect((await f.call('/api/auth/sign-in/email',{email:user.email,password:'incorrect-password-123'})).status).toBe(401);
    const denied=await f.login(user.email);expect(denied.status).toBe(429);expect(denied.headers.get('Retry-After')).toBe('10');
    f.faults.fail=true;const failed=await f.call('/api/auth/sign-in/email',{email:'other@example.test',password});expect(failed.status).toBe(503);expect(await failed.text()).not.toContain('private identity');
    expect(failed.headers.get('Retry-After')).toBe('2');
  });
  it('rejects changed signed consent state/nonce and expires unused authorization codes',async()=>{
    const f=fixture(),{client,cookie}=await f.setup();
    const start=await f.call(authorization(client),undefined,cookie,{Accept:'text/html'}),page=new URL(start.headers.get('Location')!,origin);
    for(const key of ['state','nonce','redirect_uri','client_id']){
      const query=new URLSearchParams(page.search);query.set(key,'changed-untrusted-value');
      const denied=await f.call('/api/auth/oauth2/consent',{accept:true,oauth_query:query.toString()},cookie);expect(denied.status).toBe(400);
    }
    expect((await f.call('/api/auth/oauth2/consent',{accept:true,scope:'profile',oauth_query:page.search.slice(1)},cookie)).status).toBe(400);
    const code=(await authorize(f,client,cookie)).searchParams.get('code')!;
    vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(Date.now()+61_000);
    expect((await token(f,client,code)).status).toBe(400);
  });
  it('keeps verified sign-in and discovery available without an email sender, while disabling signup',async()=>{
    const f=fixture(),user=await f.seed(),context={...f.context,sendVerificationEmail:undefined};
    const login=await identityProviderResponse(context,new Request(origin+'/api/auth/sign-in/email',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({email:user.email,password})}));expect(login.status).toBe(200);
    expect((await identityProviderResponse(context,new Request(origin+'/.well-known/openid-configuration'))).status).toBe(200);
    const denied=await identityProviderResponse(context,new Request(origin+'/api/auth/sign-up/email',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({name:'Denied',email:'disabled@example.test',password})}));expect(denied.status).toBe(400);
    expect(f.sql.prepare('SELECT COUNT(*) n FROM "user"').get()!.n).toBe(1);
  });
  it('admits fifty distinct keeper sign-ins and token exchanges behind one shared source address',async()=>{
    const f=fixture(),{client}=await f.setup(),core=await f.provider.$context,hash=await core.password.hash(password);
    for(let index=0;index<50;index++){
      const email=`keeper-${index}@example.test`,user=await core.internalAdapter.createUser({name:'Synthetic Keeper',email,emailVerified:true},{method:'test-fixture'});
      await core.internalAdapter.createAccount({userId:user.id,providerId:'credential',accountId:user.id,password:hash});
      const login=await f.login(email);expect(login.status,`keeper ${index}`).toBe(200);
      const callback=await authorize(f,client,cookies(login));expect((await token(f,client,callback.searchParams.get('code')!)).status,`exchange ${index}`).toBe(200);
    }
    expect(f.sql.prepare('SELECT COUNT(*) n FROM oauthAccessToken').get()!.n).toBe(50);
    for(const row of f.sql.prepare('SELECT key FROM auth_admission').all())expect(row.key).toMatch(/^[a-f0-9]{64}$/);
  },20_000);
});
