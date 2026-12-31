import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {expect,it} from 'vitest';

it('admits only the provisioned demo owner, bootstraps atomically, and enforces invitation capacity in D1',async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 const bundled=await build({entryPoints:['src/server/index.ts'],absWorkingDir:root,bundle:true,write:false,format:'esm',platform:'neutral',mainFields:['module','main'],conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],r2Buckets:['EVIDENCE'],bindings:{APP_ENV:'production',APP_ORIGIN:'https://demo.example.test',DEMO_MODE:'invite-only',BETTER_AUTH_SECRET:'synthetic-demo-secret-for-miniflare-tests-0123456789',BUILD_ID:'demo-worker-test'}}));
 try{
  const db=await mf.getD1Database('DB');
  for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort()){
   const sql=readFileSync(new URL(`../migrations/${file}`,import.meta.url),'utf8').replace(/^--.*$/gm,'');
   await db.batch(unstable_splitSqlQuery(sql).map(statement=>db.prepare(statement)));
  }
  const ownerId=randomUUID(),ownerInviteId=randomUUID(),ownerEmail='owner@example.test',ownerToken=randomBytes(32).toString('hex');
  await db.prepare('INSERT INTO demo_config(id,account_limit,owner_invite_id,owner_user_id,owner_email,bootstrap_request_hash,activated_at) VALUES(1,10,?,?,?,NULL,NULL)').bind(ownerInviteId,ownerId,ownerEmail).run();
  await db.prepare('INSERT INTO invites(id,token_hash,email,name,roles,expires_at,created_by) VALUES(?,?,?,?,?,?,?)').bind(ownerInviteId,createHash('sha256').update(ownerToken).digest('hex'),ownerEmail,'Synthetic Owner','["admin"]',new Date(Date.now()+86400000).toISOString(),'demo-provisioner').run();
  const origin='https://demo.example.test';
  const request=(path:string,body?:unknown,headers:Record<string,string>={})=>mf.dispatchFetch(origin+path,{method:body===undefined?'GET':'POST',headers:body===undefined?headers:{'Content-Type':'application/json',Origin:origin,...headers},body:body===undefined?undefined:JSON.stringify(body)});
  const count=async(table:string)=>Number((await db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first<{n:number}>())?.n);
  const ownerBody={token:ownerToken,email:ownerEmail,name:'Synthetic Owner',password:'Synthetic-owner-password-42!'};

  const session=await request('/api/session');expect(session.status).toBe(200);expect(await session.json()).toMatchObject({user:null,initialized:false,setupAllowed:false,demo:{accountLimit:10}});
  expect((await request('/api/setup',{name:'Attacker',email:'attacker@example.test',password:'Synthetic-password-42!'})).status).toBe(403);
  expect((await request('/api/auth/sign-up/email',{name:'Attacker',email:'attacker@example.test',password:'Synthetic-password-42!'})).status).toBe(403);
  expect((await request('/api/bootstrap')).status).toBe(401);expect((await request('/api/operations',{operations:[]})).status).toBe(401);
  expect((await request('/api/paper-cards',{})).status).toBe(401);
  expect((await request('/api/paper-cards/private-card')).status).toBe(401);
  expect((await request('/api/evidence',{kind:'score',filename:'synthetic.txt',mediaType:'text/plain',bytes:1,sha256:'0'.repeat(64)})).status).toBe(401);
  expect(await count('user')).toBe(0);expect(await count('operations')).toBe(0);
  expect((await request('/api/invites/accept',{...ownerBody,email:'other@example.test'})).status).toBe(403);
  expect((await mf.dispatchFetch(origin+'/api/invites/accept',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://attacker.example.test'},body:JSON.stringify(ownerBody)})).status).toBe(403);
  await db.prepare('UPDATE invites SET expires_at=? WHERE id=?').bind(new Date(Date.now()-60000).toISOString(),ownerInviteId).run();
  expect((await request('/api/invites/accept',ownerBody)).status).toBe(403);
  await db.prepare('UPDATE invites SET expires_at=? WHERE id=?').bind(new Date(Date.now()+86400000).toISOString(),ownerInviteId).run();

  // A failure halfway through the owner transaction must leave no auth identity,
  // membership, activation, or initialization behind.
  await db.prepare("CREATE TRIGGER demo_test_fail_member BEFORE INSERT ON members BEGIN SELECT RAISE(ABORT,'synthetic member failure'); END").run();
  const failed=await request('/api/invites/accept',ownerBody);expect(failed.status).toBe(503);
  expect(await count('user')).toBe(0);expect(await count('account')).toBe(0);expect(await count('members')).toBe(0);expect(await count('audit')).toBe(0);
  expect(await db.prepare('SELECT initialized,revision FROM site WHERE id=1').first()).toEqual({initialized:0,revision:0});
  expect(await db.prepare('SELECT activated_at,bootstrap_request_hash FROM demo_config WHERE id=1').first()).toEqual({activated_at:null,bootstrap_request_hash:null});
  await db.prepare('DROP TRIGGER demo_test_fail_member').run();

  const concurrent=await Promise.all(Array.from({length:2},()=>request('/api/invites/accept',ownerBody)));
  const successful=concurrent.filter(response=>response.status===200);expect(successful.length).toBeGreaterThan(0);
  const receipts=await Promise.all(successful.map(response=>response.json() as Promise<{user:{id:string;email:string;name:string}}>));
  expect(receipts.every(receipt=>receipt.user.id===ownerId&&receipt.user.email===ownerEmail&&receipt.user.name==='Synthetic Owner')).toBe(true);
  expect(await count('user')).toBe(1);expect(await count('account')).toBe(1);expect(await count('members')).toBe(1);expect(await count('audit')).toBe(1);
  const cookie=successful[0].headers.getSetCookie().find(value=>value.includes('session_token='));expect(cookie).toBeTruthy();expect(cookie).toMatch(/HttpOnly/i);expect(cookie).toMatch(/Secure/i);
  const repeat=await request('/api/invites/accept',ownerBody);expect(repeat.status).toBe(200);expect((await repeat.json() as {user:{id:string}}).user.id).toBe(ownerId);expect(await count('audit')).toBe(1);
  expect((await request('/api/invites/accept',ownerBody)).status).toBe(429);
  await db.prepare('DELETE FROM auth_admission').run();
  expect((await request('/api/invites/accept',{...ownerBody,name:'Changed Owner'})).status).toBe(409);
  expect((await request('/api/setup',{name:'Second',email:'second@example.test',password:'Synthetic-password-42!'})).status).toBe(403);
  expect(await count('user')).toBe(1);

  // Invite creation runs through the real admin endpoint and the database trigger
  // serializes concurrent reservations against the ten-account ceiling.
  const ownerCookie=cookie!.split(';')[0];
  const missingCard=await request('/api/paper-cards/private-card',undefined,{Cookie:ownerCookie});
  expect(missingCard.status).toBe(404);expect(missingCard.headers.get('Cache-Control')).toBe('no-store');
  expect((await request('/api/admin/paperCards',{item:{id:'bypass'}},{Cookie:ownerCookie})).status).toBe(404);
  // Read each response immediately and keep the matching applicant. Concurrent
  // reservations can succeed in any order, including nonconsecutive indexes.
  const created=await Promise.all(Array.from({length:12},async(_,index)=>{
   const email=`member${index}@example.test`,name=`Synthetic Member ${index}`;
   const response=await request('/api/admin/invites',{email,name,roles:['scorer']},{Cookie:ownerCookie});
   const body=await response.json() as {token?:string};
   if(response.status===409){expect(body.token===undefined).toBe(true);return null;}
   expect(response.status).toBe(200);
   if(!body.token)throw Error('Invitation did not return a token.');
   return {email,name,token:body.token};
  }));
  const invitationValues=created.filter(value=>value!==null);
  expect(invitationValues.length).toBe(9);
  const reservations=await db.prepare("SELECT COUNT(*) AS n FROM invites WHERE claimed_by IS NULL AND (claim_id IS NOT NULL OR expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now'))").first<{n:number}>();expect(Number(reservations?.n)).toBeLessThanOrEqual(9);
  const revokedHash=createHash('sha256').update(invitationValues[0].token).digest('hex');
  const revoked=await db.prepare('SELECT id FROM invites WHERE token_hash=?').bind(revokedHash).first<{id:string}>();expect(revoked).toBeTruthy();
  expect((await request(`/api/admin/invites/${revoked!.id}/revoke`,{}, {Cookie:ownerCookie})).status).toBe(200);
  const replacement=await request('/api/admin/invites',{email:'replacement@example.test',name:'Synthetic Replacement',roles:['scorer']},{Cookie:ownerCookie});expect(replacement.status).toBe(200);
  invitationValues[0]={email:'replacement@example.test',name:'Synthetic Replacement',token:((await replacement.json()) as {token:string}).token};
  const enrollmentInputs=await Promise.all(invitationValues.map(async(value,index)=>{
   const response=await request('/api/invites/accept',{...value,password:'Synthetic-member-password-42!'});
   expect(response.status,`invite ${index} should enroll`).toBe(200);return response.json();
  }));
  expect(enrollmentInputs).toHaveLength(9);expect(await count('user')).toBe(10);expect(await count('members')).toBe(10);
  expect((await request('/api/admin/invites',{email:'eleventh@example.test',name:'Eleventh',roles:['scorer']},{Cookie:ownerCookie})).status).toBe(409);
  await expect(db.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').bind(randomUUID(),'Eleventh','eleventh@example.test',0,Date.now(),Date.now()).run()).rejects.toThrow();
  expect((await request('/api/export')).status).toBe(401);
  expect(await count('user')).toBe(10);
 }finally{await mf.dispose();}
},60000);
