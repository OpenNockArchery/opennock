import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {expect,it} from 'vitest';

// The other export tests use stand-ins. This runs the same code on the local Worker, D1 and R2.
it('exports a club that stays in use, and stops for a hidden record, on a real local Worker',async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 const bundled=await build({stdin:{contents:`
  import {startClubExport,readClubFile,finishClubExport} from './src/server/club-export.ts';
  const user={id:'owner',name:'Owner',email:'',roles:['admin']};
  export default {async fetch(request,env){
   const url=new URL(request.url),ticket=url.searchParams.get('ticket');
   try{
    if(url.pathname==='/start')return Response.json(await startClubExport(env,user));
    if(url.pathname==='/file')return await readClubFile(env,user,ticket,url.searchParams.get('id'));
    return Response.json(await finishClubExport(env,user,{ticket}));
   }catch(error){return new Response(error.message,{status:error.status??500});}
  }};`,resolveDir:root,sourcefile:'club-export-entry.ts'},bundle:true,write:false,format:'esm',platform:'node',target:'es2022',external:['cloudflare:*'],conditions:['workerd','worker']});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0]!.text,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],
  d1Databases:['DB'],r2Buckets:['EVIDENCE'],bindings:{BETTER_AUTH_SECRET:'synthetic-runtime-secret'.repeat(3),APP_ENV:'local',APP_ORIGIN:'http://runtime.test'}}));
 try{
  const db=await mf.getD1Database('DB'),bucket=await mf.getR2Bucket('EVIDENCE');
  for(const name of ['0001_initial.sql','0002_operation_journal.sql','0017_archer_profiles.sql','0020_staged_restore.sql','0024_club_archives.sql']){
   const source=readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8').replace(/^\s*--.*$/gm,''),trigger=/CREATE TRIGGER[\s\S]*?END;/g,triggers=source.match(trigger)??[];
   const plain=source.replace(trigger,'').split(';').map(value=>value.trim()).filter(Boolean);
   await db.batch([...plain,...triggers].map(sql=>db.prepare(sql)));
  }
  await db.prepare("INSERT INTO members(user_id,roles) VALUES('owner','[\"admin\"]')").run();
  const save=async(collection:string,id:string,body:object)=>{
   const text=JSON.stringify(body),mutation=crypto.randomUUID(),at=new Date().toISOString();
   await db.batch([
    db.prepare("INSERT INTO mutations(id,generation,actor_id,at) VALUES(?,1,'owner',?)").bind(mutation,at),
    db.prepare('INSERT OR REPLACE INTO aggregates(generation,collection,id,version,body) VALUES(1,?,?,1,?)').bind(collection,id,text),
    db.prepare('INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,at) VALUES(?,1,?,?,1,?,?)').bind(mutation,collection,id,text,at),
    db.prepare('UPDATE site SET revision=(SELECT MAX(seq) FROM journal)'),
   ]);
  };
  const event={id:'event',name:'Shoot',date:'2026-12-01',recordPolicy:'single'},scan=crypto.getRandomValues(new Uint8Array(60_000));
  await save('events',event.id,event);
  for(const id of ['one','two']){
   await bucket.put('files/'+id,scan);
   await save('evidence',id,{id,name:id+'.png',eventId:event.id,entryId:null,kind:'scorecard',slot:'A',hash:'a'.repeat(64),bytes:scan.byteLength,mimeType:'image/png',objectKey:'files/'+id});
  }
  const ask=async(path:string)=>mf.dispatchFetch('http://runtime.test'+path);
  const start=async()=>{
   const response=await ask('/start'),text=await response.text();
   expect(response.status,text).toBe(200);
   return JSON.parse(text) as {ticket:string;records:{createdAt:string;evidenceFiles:{id:string}[]}};
  };
  const {ticket,records}=await start();
  expect(records.evidenceFiles.map(file=>file.id)).toEqual(['one','two']);
  for(const id of ['one','two']){
   await save('announcements','news-'+id,{id});
   const file=await ask(`/file?ticket=${ticket}&id=${id}`);
   expect(file.status).toBe(200);
   expect(new Uint8Array(await file.arrayBuffer())).toEqual(scan);
   if(id==='one')expect((await ask('/finish?ticket='+ticket)).status).toBe(400);
  }
  const finished=await ask('/finish?ticket='+ticket);
  expect(finished.status,await finished.text()).toBe(200);
  expect(await db.prepare('SELECT last_export_at FROM site').first('last_export_at')).toBe(records.createdAt);

  const next=await start(),grant={userId:'owner',keeperId:'owner',eventId:event.id,expiresAt:'2099-01-01T00:00:00Z',revoked:false};
  await save('grants','single',grant);
  expect((await ask(`/file?ticket=${next.ticket}&id=one`)).status).toBe(200);
  await save('rounds','pair',{id:'pair',eventId:event.id,policyDeclarations:[{policy:'double'},{policy:'single'}]});
  await save('grants','hidden',{...grant,roundId:'pair'});
  for(const path of [`/file?ticket=${next.ticket}&id=two`,'/finish?ticket='+next.ticket,'/start'])expect((await ask(path)).status,path).toBeGreaterThanOrEqual(400);
  expect((await ask(`/file?ticket=${next.ticket}&id=two`)).status).toBe(403);
  expect(await db.prepare('SELECT COUNT(*) AS n FROM club_export_files').first('n')).toBe(3);
 }finally{await mf.dispose();}
},60_000);
