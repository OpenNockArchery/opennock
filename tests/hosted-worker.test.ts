import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_splitSqlQuery} from 'wrangler';
import {expect,it} from 'vitest';
import type {DirectoryReservation} from '../src/server/hosted-contract';

it('resumes hosted enrollment across real Worker requests and isolated D1 transactions without duplicating owners',async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 // This bundled test-only router supplies fixed, synthetic server identities.
 // It is not exported by the application or an identity-verification endpoint.
 const bundled=await build({stdin:{contents:`
 import {registerWorkspaceSlot,provisionWorkspace} from './src/server/hosted-directory.ts';
 import {enrollHostedOwner} from './src/server/hosted-enrollment.ts';
 const actor={issuer:'https://identity.example.test',subject:'synthetic-owner',name:'Synthetic Owner',email:'synthetic@example.test',emailVerified:true};
 export default {async fetch(request,env){
  const ctx={db:env.DIRECTORY,issuer:actor.issuer,local:false,maxOwnedWorkspaces:2};
  try{
   if(new URL(request.url).pathname==='/register'){
    for(const id of ['A','B'])await registerWorkspaceSlot(ctx,{id,origin:'https://'+id.toLowerCase()+'.example.test',siteId:'site-'+id,generation:1});
    return Response.json({ok:true});
   }
   const body=await request.json();
   const result=await provisionWorkspace(ctx,actor,{commandId:body.commandId,name:body.name},async reservation=>{
    const db=reservation.workspaceId==='A'?env.WORKSPACE_A:reservation.workspaceId==='B'?env.WORKSPACE_B:null;
    if(!db)throw new Error('Unregistered synthetic workspace');
    const receipt=await enrollHostedOwner(db,reservation);
    if(body.loseWorkspaceResponse)throw new Error('Synthetic response loss after workspace commit');
    return receipt;
   });
   return Response.json(result);
  }catch(error){return Response.json({reason:error.reason??'unavailable'},{status:error.status??503});}
 }};`,resolveDir:root,sourcefile:'hosted-enrollment-runtime.ts'},bundle:true,write:false,format:'esm',platform:'neutral',conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DIRECTORY','WORKSPACE_A','WORKSPACE_B']}));
 try{
  const directory=await mf.getD1Database('DIRECTORY'),a=await mf.getD1Database('WORKSPACE_A'),b=await mf.getD1Database('WORKSPACE_B');
  const migrate=async(db:typeof directory,path:string)=>{
   const sql=readFileSync(new URL(path,import.meta.url),'utf8').replace(/^--.*$/gm,'');
   await db.batch(unstable_splitSqlQuery(sql).map(value=>db.prepare(value)));
  };
  await migrate(directory,'../identity-migrations/0001_workspace_directory.sql');
  await migrate(directory,'../identity-migrations/0004_workspace_memberships.sql');
  await migrate(directory,'../identity-migrations/0005_workspace_ownership.sql');
  for(const [id,db] of [['A',a],['B',b]] as const){
   for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(name=>name.endsWith('.sql')).sort())await migrate(db,`../migrations/${name}`);
   await db.prepare('UPDATE site SET site_id=? WHERE id=1').bind('site-'+id).run();
  }
  expect((await mf.dispatchFetch('https://runtime.test/register')).status).toBe(200);
  const count=async(db:typeof directory,table:string)=>Number((await db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).first())?.n);
  const create=(commandId:string,extra:Record<string,unknown>={})=>mf.dispatchFetch('https://runtime.test/enroll',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({commandId,name:'Synthetic workspace',...extra})});
  const first=crypto.randomUUID();
  // A fault in the final workspace statement must roll back its whole batch.
  // Its separate directory reservation remains durable and can be resumed.
  await a.prepare("CREATE TRIGGER fail_enrollment BEFORE INSERT ON hosted_enrollments BEGIN SELECT RAISE(ABORT,'synthetic workspace failure'); END").run();
  const failed=await create(first);expect(failed.status).toBe(503);expect(await failed.json()).toEqual({reason:'unavailable'});
  expect(await count(directory,'directory_enrollments')).toBe(1);
  expect(await directory.prepare("SELECT state FROM directory_workspaces WHERE id='A'").first('state')).toBe('reserved');
  for(const table of ['user','account','members','workspace_owners','hosted_identities','hosted_enrollments','mutations','audit','journal','aggregates'])expect(await count(a,table),table).toBe(0);
  expect(await a.prepare('SELECT initialized,revision FROM site WHERE id=1').first()).toEqual({initialized:0,revision:0});
  await a.prepare('DROP TRIGGER fail_enrollment').run();

  const lost=await create(first,{loseWorkspaceResponse:true});expect(lost.status).toBe(503);
  const committed=await a.prepare('SELECT receipt FROM hosted_enrollments').first<string>('receipt');expect(committed).toBeTruthy();
  expect(await directory.prepare("SELECT state FROM directory_workspaces WHERE id='A'").first('state')).toBe('reserved');
  const replies=await Promise.all(Array.from({length:12},()=>create(first)));
  const records=await Promise.all(replies.map(async response=>{expect(response.status).toBe(200);return await response.json() as DirectoryReservation;}));
  expect(new Set(records.map(record=>JSON.stringify(record))).size).toBe(1);
  const active=records[0];expect(active.status).toBe('active');expect(active.receipt).toEqual(JSON.parse(committed!));
  expect(active.reservation.workspaceId).toBe('A');expect(active.reservation.siteId).toBe('site-A');expect(active.receipt?.revision).toBe(2);
  for(const table of ['user','account','members','workspace_owners','hosted_identities','hosted_enrollments','mutations','audit','aggregates'])expect(await count(a,table),table).toBe(1);
  expect(await count(a,'journal')).toBe(2);expect(await count(b,'user')).toBe(0);

  // A separate D1 activation failure cannot undo B's committed ownership. Retry
  // must use the exact original receipt and finish the original reservation.
  await directory.prepare("CREATE TRIGGER fail_activation BEFORE UPDATE OF state ON directory_workspaces WHEN NEW.state='active' AND NEW.id='B' BEGIN SELECT RAISE(ABORT,'synthetic directory failure'); END").run();
  const second=crypto.randomUUID();expect((await create(second)).status).toBe(503);
  const bReceipt=await b.prepare('SELECT receipt FROM hosted_enrollments').first<string>('receipt');expect(bReceipt).toBeTruthy();
  expect(await directory.prepare("SELECT receipt FROM directory_enrollments WHERE workspace_id='B'").first('receipt')).toBeNull();
  await directory.prepare('DROP TRIGGER fail_activation').run();
  const secondResponse=await create(second);expect(secondResponse.status).toBe(200);
  const secondRecord=await secondResponse.json() as DirectoryReservation;expect(secondRecord.receipt).toEqual(JSON.parse(bReceipt!));
  expect(secondRecord.reservation).toMatchObject({workspaceId:'B',siteId:'site-B',subject:active.reservation.subject,issuer:active.reservation.issuer});
  expect(secondRecord.reservation.userId).not.toBe(active.reservation.userId);
  expect(await count(directory,'directory_enrollments')).toBe(2);expect(await count(b,'audit')).toBe(1);
  expect((await create(first,{name:'Changed workspace'})).status).toBe(409);

  // Historical completion is not a membership grant and cannot resurrect it.
  await a.prepare('UPDATE members SET active=0 WHERE user_id=?').bind(active.reservation.userId).run();
  const replay=await create(first);expect(replay.status).toBe(200);expect(await replay.json()).toEqual(active);
  expect(await a.prepare('SELECT active FROM members').first('active')).toBe(0);expect(await count(a,'audit')).toBe(1);
 }finally{await mf.dispose();}
},20000);
