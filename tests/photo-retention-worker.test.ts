import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';

it('runs scheduled photo and private practice expiry with real local Worker, D1 triggers and R2 deletion',async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 const bundled=await build({stdin:{contents:`import {scheduledPhotoRetention} from './src/server/photo-retention.ts'; export default {scheduled:scheduledPhotoRetention,fetch(){return new Response('Unexpected request',{status:404});}};`,resolveDir:root,sourcefile:'photo-retention-runtime.ts'},bundle:true,write:false,format:'esm',platform:'neutral',conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,unsafeTriggerHandlers:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],r2Buckets:['EVIDENCE'],bindings:{BETTER_AUTH_SECRET:'synthetic-runtime-secret'.repeat(3),APP_ENV:'local',APP_ORIGIN:'http://runtime.test'}}));
 try{
  const db=await mf.getD1Database('DB'),bucket=await mf.getR2Bucket('EVIDENCE');
  for(const name of ['0001_initial.sql','0002_operation_journal.sql','0015_photo_retention.sql','0016_quick_practice.sql','0018_shoot_join.sql','0020_staged_restore.sql','0024_club_archives.sql']){
   const source=readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8').replace(/^--.*$/gm,''),triggers=source.match(/CREATE TRIGGER[\s\S]*?END;/g)??[];
   const plain=source.replace(/CREATE TRIGGER[\s\S]*?END;/g,'').split(';').map(value=>value.trim()).filter(Boolean);
   await db.batch([...plain,...triggers].map(sql=>db.prepare(sql)));
  }
  const state=await db.prepare('SELECT site_id FROM site').first<{site_id:string}>(),sample=createSampleData('runtime-photo'),event=sample.events[0],entry=sample.entries[0],preset=sample.presets[0];
  const round={id:event.id,eventId:event.id,name:'Closed session',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'closed',closedAt:'2020-01-01T00:00:00.000Z',policyDeclarations:[{id:'policy',policy:'single',kind:'initial',effectiveAt:'2020-01-01T00:00:00.000Z',actorId:'owner',scope:'whole-round'}]};
  const objectKey=`${state!.site_id}/1/photo`,photo={id:'photo',eventId:event.id,roundId:round.id,entryId:entry.id,slot:null,kind:'photo',name:'Synthetic target',mimeType:'image/png',bytes:3,hash:'a'.repeat(64),pageCount:0,pages:[],createdAt:'2020-01-01T00:00:00.000Z',expiresAt:null,hold:false,keep:false,jobStatus:'complete',actorId:'owner',photoContext:{kind:'end',entryId:entry.id,end:1},objectKey};
  const records=[['events',event.id,event],['presets',`${preset.id}@${preset.version}`,preset],['rounds',round.id,round],['entries',entry.id,entry],['evidence',photo.id,photo]] as const;
  await db.batch(records.map(([collection,id,body])=>db.prepare('INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,body) VALUES(1,?,?,1,?,?,?)').bind(collection,id,collection==='presets'?null:event.id,collection==='evidence'?entry.id:null,JSON.stringify(body))));
  await bucket.put(objectKey,new Uint8Array([1,2,3]));
  // Cross the purge batch limit. One already-claimed card must outlive its
  // temporary source, while unused links vanish with their expired practices.
  const expired=Date.now()-1000,live=Date.now()+86_400_000;
  const practice=(id:string,expires:number)=>db.prepare("INSERT INTO quick_practices VALUES(1,'keeper',?,?,?,1,1,'{}')").bind(id,expires,expired);
  const link=(id:string)=>db.prepare("INSERT INTO quick_links VALUES(1,'keeper',?,'A3F7',?)").bind(id,'digest-'+id);
  await db.batch([...Array.from({length:51},(_,i)=>practice('old-'+i,expired)),practice('current',live)]);
  await db.batch([...Array.from({length:51},(_,i)=>link('old-'+i)),link('current'),
   db.prepare("INSERT INTO personal_practice_cards VALUES(1,'keeper','old-0','A3F7','recipient',NULL,?,'retained','{}')").bind(expired)]);
  const shoot=(id:string,expires:number)=>db.prepare("INSERT INTO shoot_join_sessions VALUES(?, ?, 1, ?, 'practice', ?)").bind(id,state!.site_id,id,expires);
  await db.batch([shoot('expired',Date.now()-60000),shoot('active',Date.now()+60000),
   db.prepare("INSERT INTO shoot_join_requests VALUES('expired','former',NULL,NULL),('active','current',NULL,NULL)")]);
  const upload=(id:string,expiresAt:number,receipt:string|null)=>db.prepare(
   'INSERT INTO restore_jobs(id,site_id,generation,revision,actor_id,checksum,expires_at,receipt) VALUES(?,?,1,1,?,?,?,?)')
   .bind(id,state!.site_id,'owner','digest',new Date(expiresAt).toISOString(),receipt);
  await db.batch([upload('expired-upload',expired,null),upload('recent-receipt',live,'{}'),
   db.prepare("INSERT INTO restore_pages VALUES('expired-upload',0,0,'audit','digest','[]')")]);
  // An abandoned import leaves its private files behind. They wait out any request
  // still writing them. A committed import shares its ID with its mutation.
  const stored=(job:string,received:number)=>db.prepare('INSERT INTO restore_files(job_id,id,hash,bytes,mime_type,object_key,received) VALUES(?,?,?,3,?,?,?)')
   .bind(job,'scan','a'.repeat(64),'image/png',`${state!.site_id}/2/${job}/scan`,received);
  const discard=(job:string)=>db.prepare("INSERT INTO restore_discards VALUES(?,?,'2020-01-01T00:00:00.000Z')").bind(`${state!.site_id}/2/${job}/scan`,job);
  await db.batch([stored('expired-upload',1),stored('recent-receipt',1),discard('abandoned'),discard('committed'),
   db.prepare("INSERT INTO mutations(id,generation,actor_id,at) VALUES('committed',2,'owner','2020-01-01T00:00:00.000Z')")]);
  const importKeys=['abandoned','committed','expired-upload','recent-receipt'].map(job=>`${state!.site_id}/2/${job}/scan`);
  for(const key of importKeys)await bucket.put(key,new Uint8Array([1,2,3]));
  const kept=async()=>(await bucket.list({prefix:`${state!.site_id}/2/`})).objects.map(object=>object.key);
  const endpoint=new URL('/cdn-cgi/local/scheduled?format=json',await mf.ready);
  const response=await fetch(endpoint),text=await response.text();expect(response.status,text).toBe(200);
  expect((await db.prepare('SELECT id FROM restore_jobs').all()).results).toEqual([{id:'recent-receipt'}]);
  expect((await db.prepare('SELECT count(*) AS n FROM restore_pages').first())?.n).toBe(0);
  expect(await kept()).toEqual(importKeys.slice(1));
  expect((await db.prepare('SELECT object_key,job_id FROM restore_discards').all()).results).toEqual([{object_key:importKeys[2],job_id:'expired-upload'}]);
  await db.prepare("UPDATE restore_discards SET discarded_at='2020-01-01T00:00:00.000Z'").run();
  await db.prepare("DELETE FROM restore_jobs WHERE id='recent-receipt'").run();
  expect((await db.prepare('SELECT count(*) AS n FROM restore_discards').first())?.n).toBe(1);
  expect((await db.prepare('SELECT digest FROM shoot_join_sessions').all()).results).toEqual([{digest:'active'}]);
  expect((await db.prepare('SELECT binding FROM shoot_join_requests').all()).results).toEqual([{binding:'current'}]);
  expect((await db.prepare('SELECT count(*) AS n FROM quick_practices').first())?.n).toBe(2);
  for(let i=0;i<2;i++){
   const next=await fetch(endpoint);expect(next.status,await next.text()).toBe(200);
   expect(await kept()).toEqual([importKeys[1],importKeys[3]]);
   expect((await db.prepare('SELECT id FROM quick_practices').all()).results).toEqual([{id:'current'}]);
   expect((await db.prepare('SELECT practice FROM quick_links').all()).results).toEqual([{practice:'current'}]);
   expect((await db.prepare('SELECT id,recipient FROM personal_practice_cards').all()).results).toEqual([{id:'retained',recipient:'recipient'}]);
  }
  const retained=await db.prepare("SELECT body FROM aggregates WHERE collection='evidence' AND id='photo'").first<{body:string}>();
  expect(JSON.parse(retained!.body).deletion?.deletedAt).toBeTruthy();expect(await bucket.head(objectKey)).toBeNull();
  expect((await db.prepare("SELECT kind FROM audit WHERE kind LIKE 'photo-%' ORDER BY rowid").all()).results).toEqual([{kind:'photo-expiry-requested'},{kind:'photo-expired'}]);
  await expect(db.prepare("UPDATE aggregates SET body=json_set(body,'$.keep',json('true')) WHERE collection='evidence' AND id='photo'").run()).rejects.toThrow(/Photo deletion cannot be reversed/);
 }finally{await mf.dispose();}
},20000);
