import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {afterEach,expect,it,vi} from 'vitest';
import {closeAll,cookies,fixture,issuer,migrate,next,old,paused,type Mail} from './hosted-password-codes-fixture';
import {hostedConfig} from '../src/server/hosted-auth';
import {publishHostedLogoutVersion} from '../src/server/hosted-revocation';
import {resolveWorkspaceEnv} from '../src/server/workspaces';

afterEach(async()=>{vi.restoreAllMocks();await closeAll();});
const mia='mia@example.test',oz='oz@example.test';

it('ends club sessions too, and leaves another person’s club alone',async()=>{
 const f=await fixture(2),[a,b]=f.slots;await f.seed(mia);await f.seed(oz);
 const mine=await f.club(cookies(await f.login(mia,old)),a),theirs=await f.club(cookies(await f.login(oz,old)),b);expect(await f.clubUser(a,mine)).not.toBeNull();
 const reply=await f.redeem(mia,await f.code(mia));expect(await reply.json()).toEqual({ok:true,signedOut:true});
 expect(await f.clubUser(a,mine)).toBeNull();expect(await f.clubUser(b,theirs)).not.toBeNull();
 expect(await f.db.prepare('SELECT version,complete FROM hosted_logout_receipts').first()).toEqual({version:1,complete:1});
 // A club sign-in that started with the old password cannot arrive afterwards.
 await expect(f.clubSession(a,0)).rejects.toThrow();expect(await f.clubUser(a,await f.clubSession(a,1))).not.toBeNull();
},30_000);

it('is honest when a club can’t be reached, still ends the others, and closes the gap later',async()=>{
 const f=await fixture(2),[a,b]=f.slots;await f.seed(mia);const signedIn=cookies(await f.login(mia,old));
 const first=await f.club(signedIn,a,'First'),second=await f.club(signedIn,b,'Second');
 const down={env:{DB_0:paused(a.db,/hosted_logout_fences/,true).db}},code=await f.code(mia);f.logs.length=0;
 const reply=await f.redeem(mia,code,next,down);expect(reply.status).toBe(200);expect(await reply.json()).toEqual({ok:true,signedOut:false});
 expect(f.logs.filter(line=>!line.includes('identity_request'))).toEqual(['{"event":"password_code_sweep_failed"}']);
 expect(await f.alive(signedIn)).toBeNull();expect((await f.login(mia,old)).status).toBe(401);const back=cookies(await f.login(mia,next));expect(back).toContain('session_token');
 expect(await f.db.prepare('SELECT version,complete FROM hosted_logout_receipts').first()).toEqual({version:1,complete:0});
 // The unreachable club failed first, and the other was still closed.
 expect(await f.clubUser(b,second)).toBeNull();expect(await f.clubUser(a,first)).not.toBeNull();
 // Whatever is left cannot outlast its fixed 15-minute session.
 const left=await a.db.prepare('SELECT max(expiresAt) AS at FROM session').first<string>('at');expect(Date.parse(left!)-Date.now()).toBeLessThanOrEqual(15*60_000);
 // The next sign-in to that club publishes the new version, which closes it.
 const club=await resolveWorkspaceEnv(new Request(a.origin+'/api/session'),f.env),subject=await a.db.prepare('SELECT subject FROM hosted_identities').first<string>('subject');
 await publishHostedLogoutVersion(club,hostedConfig(club)!,subject!,1);expect(await f.clubUser(a,first)).toBeNull();
 // Signing out finishes every club as well.
 expect((await f.call('/api/hosted/sign-out',{cookie:back,body:{}})).status).toBe(200);
 for(const slot of f.slots)expect(await slot.db.prepare('SELECT minimum_version FROM hosted_logout_fences').first('minimum_version')).toBe(2);
},30_000);

it('works in the built Worker, with the email sent after the reply',async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url)),mails:Mail[]=[];
 const bundled=await build({entryPoints:['src/server/index.ts'],absWorkingDir:root,bundle:true,write:false,format:'esm',platform:'neutral',mainFields:['module','main'],conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 const f=await fixture();
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB','IDENTITY_DB'],r2Buckets:['EVIDENCE'],
  bindings:{APP_ENV:'production',APP_ORIGIN:'https://unused.codes.test',BETTER_AUTH_SECRET:'synthetic-unused-secret'.repeat(3),IDENTITY_ORIGIN:issuer,IDENTITY_SECRET:f.env.IDENTITY_SECRET!},
  serviceBindings:{IDENTITY_MAILER:async(request:Request)=>{mails.push({url:request.url,...await request.json() as object} as Mail);return new Response(null,{status:204});}}} as unknown as Parameters<typeof convertV4MiniflareOptions>[0]));
 try{
  const db=await mf.getD1Database('IDENTITY_DB') as unknown as D1Database;await migrate(db,'identity-migrations');
  await f.seed(mia);
  for(const table of ['user','account']){const row=(await f.db.prepare(`SELECT * FROM "${table}"`).first())!,names=Object.keys(row);await db.prepare(`INSERT INTO "${table}"(${names.map(name=>`"${name}"`).join()}) VALUES(${names.map(()=>'?').join()})`).bind(...Object.values(row)).run();}
  const post=(path:string,body:unknown)=>mf.dispatchFetch(issuer+path,{method:'POST',headers:{Origin:issuer,'Content-Type':'application/json','cf-connecting-ip':'192.0.2.1'},body:JSON.stringify(body)});
  const signIn=(password:string)=>post('/api/auth/sign-in/email',{email:mia,password});
  expect((await signIn(old)).status).toBe(200);
  const asked=await post('/api/hosted/password-code',{email:mia});expect(asked.status).toBe(200);expect(await asked.json()).toEqual({ok:true});
  await vi.waitFor(()=>expect(mails).toHaveLength(1),{timeout:5000});
  const code=mails[0].text.match(/^\d{6}$/m)![0],done=await post('/api/hosted/password-code/redeem',{email:mia,code,password:next});
  expect(done.status,await done.clone().text()).toBe(200);expect(await done.json()).toEqual({ok:true,signedOut:true});expect(done.headers.getSetCookie()).toEqual([]);
  expect((await signIn(old)).status).toBe(401);expect((await signIn(next)).status).toBe(200);expect(await db.prepare('SELECT count(*) AS n FROM session').first('n')).toBe(1);
 }finally{await mf.dispose();}
},30_000);
