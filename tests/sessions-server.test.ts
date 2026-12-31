import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';
import {signOutCookie,signOutHeader} from '../src/domain/logout';
import {app} from '../src/server/index';

// One Worker over real D1 and real sign-in, shared by every test. Each test signs
// in for itself. All accounts are synthetic.
const origin='http://localhost:8787',secret='synthetic-sessions-secret'.repeat(2);
const email='owner@example.test',password='Synthetic-owner-password-1!';
const short=30*60,long=14*24*60*60,lock=signOutCookie('http:');
let mf:Miniflare,db:D1Database,owner='',siteId='',generation=0;

type Options={body?:unknown;cookie?:string;headers?:Record<string,string>;method?:string};
function call(path:string,{body,cookie,headers,method=body===undefined?'GET':'POST'}:Options={}){
 return mf.dispatchFetch(origin+path,{method,redirect:'manual',headers:{...(method==='GET'?{}:{'Content-Type':'application/json',Origin:origin}),...(cookie?{Cookie:cookie}:{}),...headers},
  ...(body===undefined?{}:{body:JSON.stringify(body)})});
}
const cookies=(response:{headers:{getSetCookie():string[]}})=>response.headers.getSetCookie().map(value=>value.split(';')[0]).filter(value=>!value.endsWith('=')).join('; ');

beforeAll(async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 const bundled=await build({entryPoints:['src/server/index.ts'],absWorkingDir:root,bundle:true,write:false,format:'esm',platform:'neutral',mainFields:['module','main'],conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],r2Buckets:['EVIDENCE'],
  bindings:{APP_ENV:'local',APP_ORIGIN:origin,BETTER_AUTH_SECRET:secret}}));
 db=await mf.getD1Database('DB') as unknown as D1Database;
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort()){
  const sql=readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8').replace(/^--.*$/gm,'');
  await db.batch(unstable_splitSqlQuery(sql).map(statement=>db.prepare(statement)));
 }
 const setup=await call('/api/setup',{body:{name:'Olive Owner',email,password}});
 expect(setup.status).toBe(200);
 owner=(await setup.json() as {user:{id:string}}).user.id;
 const state=await db.prepare('SELECT site_id,generation FROM site').first<{site_id:string;generation:number}>();
 siteId=state!.site_id;generation=state!.generation;
},60_000);
afterAll(async()=>{await mf?.dispose();});

async function signIn(){
 await db.prepare('DELETE FROM auth_admission').run();
 const response=await call('/api/login',{body:{email,password}});
 expect(response.status).toBe(200);
 const id=String((await db.prepare('SELECT id FROM "session" ORDER BY rowid DESC LIMIT 1').first())!.id);
 return {id,cookie:cookies(response)};
}
const expiry=async(id:string)=>{
 const row=await db.prepare('SELECT expiresAt FROM "session" WHERE id=?').bind(id).first<{expiresAt:string}>();
 return row?Date.parse(row.expiresAt):null;
};
const expireIn=(id:string,seconds:number)=>db.prepare('UPDATE "session" SET expiresAt=? WHERE id=?').bind(new Date(Date.now()+seconds*1000).toISOString(),id).run();
const near=(at:number|null,seconds:number)=>expect(Math.abs(at!-Date.now()-seconds*1000)).toBeLessThan(15_000);
const signedIn=async(cookie:string)=>(await (await call('/api/session',{cookie})).json() as {user:{id:string}|null}).user?.id===owner;

describe('signing out',()=>{
 it('refuses a stale sign-out marker and leaves the newer session signed in',async()=>{
  const {id,cookie}=await signIn(),stale=crypto.randomUUID();
  // No lock, a different lock, and a matching pair that is not a marker.
  for(const [held,marker] of [['',stale],['; '+lock+'='+crypto.randomUUID(),stale],['; '+lock+'=not-a-marker','not-a-marker']]){
   const reply=await call('/api/logout',{body:{},cookie:cookie+held,headers:{[signOutHeader]:marker}});
   expect(reply.status,marker+held).toBe(409);
   expect(reply.headers.getSetCookie()).toEqual([]);expect(reply.headers.get(signOutHeader)).toBeNull();
  }
  expect(await expiry(id)).not.toBeNull();
  expect(await signedIn(cookie)).toBe(true);
  expect((await call('/api/bootstrap',{cookie})).status).toBe(200);
 });

 it('blocks every private route while the lock cookie is present',async()=>{
  const {id,cookie}=await signIn(),locked=cookie+'; '+lock+'='+crypto.randomUUID();
  const open=(path:string)=>['/api/logout','/api/session','/api/ready'].includes(path)||path.startsWith('/api/public/');
  const routes=[...new Set(app.routes.filter(route=>route.path!=='/api/*'&&!open(route.path))
   .map(route=>(route.method==='ALL'?'GET':route.method)+' '+route.path.replace(/:[^/]+|\*/g,'synthetic')))];
  expect(routes.length).toBeGreaterThan(80);
  const before=await expiry(id),let_in:string[]=[];
  for(const route of routes){
   const [method,path]=route.split(' ');
   const reply=await call(path,{method,cookie:locked,...(method==='GET'?{}:{body:{}})});
   if(reply.status!==401)let_in.push(route+' '+reply.status);
   await reply.arrayBuffer();
  }
  expect(let_in).toEqual([]);
  expect(await expiry(id)).toBe(before);
  expect((await call('/api/bootstrap',{cookie:locked,headers:{'X-OpenNock-User':owner}})).status).toBe(401);
  // Only the lock changed: the same session opens the workspace without it.
  expect(await signedIn(locked)).toBe(false);expect((await call('/api/ready',{cookie:locked})).status).toBe(200);
  expect((await call('/api/bootstrap',{cookie})).status).toBe(200);
 });

 it('ends the session and echoes the marker when sign-out completes',async()=>{
  const {id,cookie}=await signIn(),other=await signIn(),marker=crypto.randomUUID();
  const reply=await call('/api/logout',{body:{},cookie:cookie+'; '+lock+'='+marker,headers:{[signOutHeader]:marker}});
  expect(reply.status).toBe(200);expect(reply.headers.get(signOutHeader)).toBe(marker);
  expect(reply.headers.getSetCookie().some(value=>/session_token=;.*Max-Age=0/i.test(value))).toBe(true);
  expect(await expiry(id)).toBeNull();
  expect((await call('/api/bootstrap',{cookie})).status).toBe(401);
  expect(await signedIn(other.cookie)).toBe(true);
  // Without a marker, sign-out still works and echoes nothing.
  const plain=await call('/api/logout',{body:{},cookie:other.cookie});
  expect(plain.status).toBe(200);expect(plain.headers.get(signOutHeader)).toBeNull();
  expect(await expiry(other.id)).toBeNull();
 });
});

describe('device session',()=>{
 const device=(cookie:string,action:string,remember:boolean,extra:object={})=>
  call('/api/device-session',{cookie,body:{action,actor:owner,siteId,generation,remember,...extra}});
 type Started={binding:string;expiresAt:number;key:number[]};
 const start=async(cookie:string,remember:boolean,action='start',extra:object={})=>{
  const reply=await device(cookie,action,remember,extra);
  expect(reply.status).toBe(200);
  return await reply.json() as Started;
 };

 it('refuses the wrong actor, site, generation or binding',async()=>{
  const first=await signIn(),second=await signIn();
  const {binding,key}=await start(first.cookie,false);
  expect(key).toHaveLength(32);
  const resumed=await start(first.cookie,false,'resume',{binding});
  expect([resumed.binding,resumed.key]).toEqual([binding,key]);
  const long=await start(first.cookie,true),other=await start(second.cookie,false);
  for(const value of [long,other]){expect(value.binding).not.toBe(binding);expect(value.key).not.toEqual(key);}
  for(const action of ['start','resume','activity','check'])
   for(const wrong of [{actor:'someone-else'},{siteId:'another-site'},{generation:generation+1}]){
    const reply=await device(first.cookie,action,false,{binding,...wrong});
    expect(reply.status,action+' '+JSON.stringify(wrong)).toBe(401);expect(reply.headers.getSetCookie()).toEqual([]);
   }
  for(const action of ['resume','activity','check']){
   // Missing, invented, from another session and from the other session length.
   for(const extra of [{},{binding:'synthetic'},{binding:other.binding},{binding:long.binding}])
    expect((await device(first.cookie,action,false,extra)).status,action+' '+JSON.stringify(extra)).toBe(401);
   expect((await device(first.cookie,action,true,{binding})).status,action).toBe(401);
  }
  expect((await device('','start',false)).status).toBe(401);
  expect((await device(first.cookie,'start',false,{extra:true})).status).toBe(400);
 });

 for(const [remember,length] of [[false,short],[true,long]] as const)it('renews a '+(remember?'14-day':'30-minute')+' session on activity, never on a check',async()=>{
  const {id,cookie}=await signIn();
  const started=await start(cookie,remember),{binding}=started;
  near(started.expiresAt,length);near(await expiry(id),length);
  await expireIn(id,600);
  const before=await expiry(id);
  const checked=await device(cookie,'check',remember,{binding});
  expect(checked.status).toBe(200);expect(await checked.json()).toEqual({expiresAt:before});
  expect(checked.headers.getSetCookie()).toEqual([]);
  for(const path of ['/api/session','/api/bootstrap','/api/changes?after=0']){
   const reply=await call(path,{cookie});
   expect(reply.status,path).toBe(200);expect(reply.headers.getSetCookie(),path).toEqual([]);
  }
  expect(await expiry(id)).toBe(before);
  const active=await device(cookie,'activity',remember,{binding});
  expect(active.status).toBe(200);
  const reply=await active.json() as {expiresAt:number};
  expect(Object.keys(reply)).toEqual(['expiresAt']);near(reply.expiresAt,length);near(await expiry(id),length);
  expect(active.headers.get('Cache-Control')).toContain('no-store');
  const set=active.headers.getSetCookie().find(value=>value.includes('session_token='))!;
  expect(set).toContain('HttpOnly');expect(set).toContain('Max-Age='+length);
  await expireIn(id,600);
  near((await start(cookie,remember,'resume',{binding})).expiresAt,length);
 });

 it('refuses a revoked or expired session',async()=>{
  for(const end of [(id:string)=>db.prepare('DELETE FROM "session" WHERE id=?').bind(id).run(),(id:string)=>expireIn(id,-1)]){
   const {id,cookie}=await signIn(),{binding}=await start(cookie,false);
   await end(id);
   for(const action of ['start','resume','activity','check'])expect((await device(cookie,action,false,{binding})).status,action).toBe(401);
   expect((await call('/api/bootstrap',{cookie})).status).toBe(401);
  }
 });
});
