import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {encodeCardRaster} from '../src/domain/card-raster';
import {CLUB_IMPORT_LIMITS} from '../src/domain/club-archive';
import type {Evidence} from '../src/domain/types';
import {hash,site} from '../src/server/db';
import {exportBundle,restoreBundle,type ClubRecords} from '../src/server/portability';
import {FILES_PER_UNIT,receivedFiles,uploadFile} from '../src/server/restore-files';
import {purgeExpiredRestores} from '../src/server/restore-target';
import {finishRestore,stageRestore,startRestore} from '../src/server/staged-restore';
import {closeClubs,club,exportClub,importClub,importer,sign,sourceClub,uploadRequest,type Club} from './club-archive-fixture';

beforeEach(()=>{for(const level of ['info','warn','error'] as const)vi.spyOn(console,level).mockImplementation(()=>{});});
afterEach(()=>{vi.restoreAllMocks();closeClubs();});
const png=(size:number,fill=0)=>{const bytes=new Uint8Array(size).fill(fill);bytes.set([0x89,0x50,0x4e,0x47]);return bytes;};
async function setup(){
 const source=await sourceClub(),{records,contents}=await exportClub(source),target=await club('destination');
 return {source,records,contents,target,before:target.live(),job:await importer(target,records,contents)};
}
const scores=(records:{collections:Record<string,unknown[]>})=>records.collections.scores;

describe('club import with separate files',()=>{
 it('brings back every record and file, then the new club can be exported and imported again',async()=>{
  const {source,records,contents,target,job,before}=await setup();
  await job.stage();await job.sendAll();
  expect(target.live()).toEqual(before);
  target.r2.reads=[];
  expect(await job.finish()).toMatchObject({ok:true,report:{generation:2,sourceRevision:records.revision,evidenceFiles:2}});
  // Finishing trusts the hashes checked on arrival. It never reads the files again.
  expect(target.r2.reads).toEqual([]);
  expect([...target.r2.objects.keys()].sort()).toEqual(records.evidenceFiles.map(file=>job.key(file.id)).sort());

  const second=await exportClub(target);
  expect(second.contents).toEqual(contents);
  expect(scores(second.records)).toEqual(scores(records));
  expect(second.records.evidenceFiles).toEqual(records.evidenceFiles);
  const last=await club('last');
  await importClub(last,second.records,second.contents);
  const third=await exportClub(last);
  expect(third.contents).toEqual(contents);
  expect(scores(third.records)).toEqual(scores(records));
  expect(third.records.operations.map(row=>row.body)).toEqual(records.operations.map(row=>row.body));
  expect((await site(source.db)).generation).toBe(1);
 });

 it('moves more than 25 MB of scans, which the single file can’t',async()=>{
  const source=await sourceClub();
  for(let i=0;i<3;i++)await source.kept('large-'+i,png(9_500_000,i));
  await expect(exportBundle(source.env,source.user)).rejects.toMatchObject({status:413});
  const {records,contents,finish}=await exportClub(source);
  expect(records.evidenceFiles.reduce((sum,file)=>sum+file.bytes,0)).toBeGreaterThan(28_000_000);
  expect((await finish()).status).toBe(200);
  const target=await club('destination'),{job}=await importClub(target,records,contents);
  for(const file of records.evidenceFiles)expect(await hash(target.r2.objects.get(job.key(file.id))!.slice().buffer)).toBe(file.hash);
 },20_000);

 it('works through the same routes the browser uses',async()=>{
  const source=await sourceClub(),{records,contents}=await exportClub(source),target=await club('destination');
  const {site_id:siteId,generation,revision}=await site(target.db),{journal,audit,operations,checksum,...metadata}=records;
  const ok=async(response:Response)=>{expect(response.status,await response.clone().text()).toBe(200);return await response.json() as {id:string;files:string[]};};
  const {id}=await ok(await target.post('/api/restore/start',{siteId,generation,revision,checksum}));
  await ok(await target.post('/api/restore/stage',{id,index:0,pages:[{kind:'journal',rows:journal},{kind:'audit',rows:audit},{kind:'operations',rows:operations}]}));
  for(const file of records.evidenceFiles){
   const extract=(records.collections.evidence as Evidence[]).find(item=>item.id===file.id)!.extract;
   const query=new URLSearchParams({job:id,id:file.id,hash:file.hash,bytes:String(file.bytes),type:file.mimeType,...(extract?{width:String(extract.width),height:String(extract.height)}:{})});
   const headers={'Content-Type':'application/octet-stream'},body=contents.get(file.id)!.slice();
   expect((await target.request('/api/restore/file?'+query,{method:'POST',body,headers:{...headers,Origin:'https://elsewhere.example'}})).status).toBe(403);
   await ok(await target.request('/api/restore/file?'+query,{method:'POST',body,headers}));
  }
  expect((await ok(await target.request('/api/restore/files?job='+id))).files.sort()).toEqual(['cut-out','page']);
  // Until the import commits, nothing else can open the files.
  for(const path of ['/api/evidence/page/file','/api/evidence/page','/api/card-copies/page'])expect((await target.request(path)).status).toBe(404);
  await ok(await target.post('/api/restore/finish',{id,checksum,parts:1,metadata}));
  expect((await exportClub(target)).contents).toEqual(contents);
 });
});

describe('import access',()=>{
 it('refuses a scorer, another administrator’s upload, and an unknown one',async()=>{
  const {target,job}=await setup();
  const scorer=await target.member('scorer',['scorer']);
  for(const [path,init] of [['/api/restore/files?job='+job.id,{}],['/api/restore/file?'+new URLSearchParams(job.describe('page')),{method:'POST',body:'x'}]] as const){
   expect((await target.request(path,init,scorer.cookie)).status).toBe(403);
   expect((await target.request(path,init,'')).status).toBe(401);
  }
  target.sql.exec("DELETE FROM members WHERE user_id='scorer'");
  const other={...target.user,id:'someone-else'};
  await expect(uploadFile(target.env,other,job.describe('page'),uploadRequest(png(5)))).rejects.toMatchObject({status:409});
  await expect(receivedFiles(target.env,other,job.id)).rejects.toMatchObject({status:409});
  await expect(job.send('page',{job:crypto.randomUUID()})).rejects.toMatchObject({status:409});
  expect(target.r2.puts).toEqual([]);
 });

 it.each([
  ['the session ends','UPDATE "session" SET expiresAt=1',403],
  ['the role changes',`UPDATE members SET roles='["scorer"]'`,403],
  ['someone joins',`INSERT INTO members(user_id,roles) VALUES('new-member','["scorer"]')`,409],
  ['the site changes','UPDATE site SET revision=revision+1',409],
  ['the upload expires',"UPDATE restore_jobs SET expires_at='2000-01-01T00:00:00.000Z'",409],
 ])('stops taking files when %s, before or during one',async(_,change,status)=>{
  const {target,job,contents}=await setup();
  await job.stage();
  // This one changes while the file is being stored.
  target.r2.afterPut=()=>{target.r2.afterPut=undefined;target.sql.exec(change);};
  await expect(job.send('page')).rejects.toMatchObject({status:409});
  expect(target.sql.prepare('SELECT received FROM restore_files').all()).toEqual([{received:0}]);
  await expect(job.send('cut-out')).rejects.toMatchObject({status});
  await expect(job.finish()).rejects.toMatchObject({status});
  await expect(receivedFiles(target.env,target.user,job.id)).rejects.toMatchObject({status});
  expect(target.r2.puts).toEqual([job.key('page')]);
  expect(contents.size).toBe(2);
 });

 it('refuses a club that already has records, and leaves it alone',async()=>{
  const {records,contents}=await setup(),busy=await sourceClub('busy'),before=busy.live();
  await expect(importer(busy,records,contents)).rejects.toMatchObject({status:409,message:expect.stringContaining('empty club')});
  expect(busy.live()).toEqual(before);
 });

 it('refuses a second import once the first is in',async()=>{
  const {target,records,contents,job}=await setup();
  await job.stage();await job.sendAll();await job.finish();
  await expect(importer(target,records,contents)).rejects.toMatchObject({status:409});
  await expect(job.send('page')).rejects.toMatchObject({status:409});
  await expect(receivedFiles(target.env,target.user,job.id)).rejects.toMatchObject({status:409});
 });
});

describe('import files',()=>{
 it('refuses a changed, short, long, mislabelled or oversized file as it arrives',async()=>{
  const {target,job,contents}=await setup(),page=contents.get('page')!,changed=page.slice();
  changed[changed.length-1]^=1;
  const longer=new Uint8Array([...page,0]);
  await expect(job.send('page',{},changed)).rejects.toMatchObject({status:400});
  await expect(job.send('page',{},page.slice(1))).rejects.toMatchObject({status:400});
  await expect(job.send('page',{},longer)).rejects.toMatchObject({status:413});
  await expect(job.send('page',{type:'image/jpeg'})).rejects.toMatchObject({status:400});
  await expect(job.send('page',{type:'text/html'})).rejects.toMatchObject({status:400});
  const text=new TextEncoder().encode('<script>'),fake={hash:await hash(text.slice().buffer),bytes:String(text.length)};
  await expect(job.send('page',fake,text)).rejects.toMatchObject({status:400});
  await expect(job.send('page',{bytes:String(CLUB_IMPORT_LIMITS.fileBytes+1)})).rejects.toMatchObject({status:413});
  for(const bad of [{hash:'x'},{bytes:'0'},{bytes:'1.5'},{width:'1'},{id:''},{id:'a\nb'},{extra:'1'}] as Record<string,string>[])
   await expect(job.send('page',bad)).rejects.toMatchObject({status:400});
  expect(target.r2.puts).toEqual([]);
  expect(target.sql.prepare('SELECT count(*) n FROM restore_files').get()!.n).toBe(0);
 });

 it('checks a cut-out card is a plain image of the size it says',async()=>{
  const {target,job}=await setup();
  await expect(job.send('cut-out',{width:'2'})).rejects.toMatchObject({status:400,message:expect.stringContaining('plain image')});
  expect(target.r2.puts).toEqual([]);
  // Sent as an ordinary scan, it skips that check. Finishing notices.
  await job.stage();await job.send('page');
  const {width:_,height:__,...plain}=job.describe('cut-out');
  target.refill();
  await uploadFile(target.env,target.user,plain,uploadRequest(encodeCardRaster(new Uint8ClampedArray([190,170,150,255]),1,1)));
  await expect(job.finish()).rejects.toMatchObject({status:400,message:expect.stringContaining('doesn’t match its record')});
 });

 it('won’t replace a file that already arrived under the same ID',async()=>{
  const {target,job}=await setup(),other=png(9,3);
  await job.send('page');
  await expect(job.send('page',{hash:await hash(other.slice().buffer),bytes:'9'},other)).rejects.toMatchObject({status:409});
  // The same file again is fine. It isn't stored twice.
  await expect(job.send('page')).resolves.toEqual({id:'page',received:true});
  expect(target.r2.puts).toEqual([job.key('page')]);
 });

 it('finishes only with exactly the files the records list',async()=>{
  const {target,job,before}=await setup(),extra=png(7,1);
  await job.stage();await job.send('page');
  await expect(job.finish()).rejects.toMatchObject({status:400,message:expect.stringContaining('missing files')});
  await job.send('cut-out');
  await job.send('page',{id:'extra',hash:await hash(extra.slice().buffer),bytes:'7'},extra);
  await expect(job.finish()).rejects.toMatchObject({status:400,message:expect.stringContaining('aren’t in the export')});
  expect(target.live()).toEqual(before);
 });

 it.each<[string,(files:ClubRecords['evidenceFiles'])=>ClubRecords['evidenceFiles']]>([
  ['repeats a file',files=>[...files,files[0]!]],
  ['leaves one out',files=>files.slice(1)],
  ['adds one with no record',files=>[...files,{...files[0]!,id:'extra'}]],
  ['has a different hash',files=>files.map((file,i)=>i?file:{...file,hash:'0'.repeat(64)})],
  ['has a different size',files=>files.map((file,i)=>i?file:{...file,bytes:file.bytes+1})],
  ['has a different type',files=>files.map((file,i)=>i?file:{...file,mimeType:'image/jpeg'})],
  ['is empty',()=>[]],
  ['isn’t a list of files',()=>[null as never]],
 ])('refuses a signed export whose file list %s',async(_,change)=>{
  const source=await sourceClub(),{records,contents}=await exportClub(source),target=await club('destination'),before=target.live();
  const edited=await sign({...records,evidenceFiles:change(records.evidenceFiles)});
  const job=await importer(target,edited,contents),honest=await importer(target,records,contents).catch(()=>null);
  // Starting another export replaces the first upload, so begin the edited one again.
  expect(honest).not.toBeNull();
  const retry=await importer(target,edited,contents);
  expect(retry.id).not.toBe(job.id);
  await retry.stage();
  for(const file of records.evidenceFiles)
   await uploadFile(target.env,target.user,{...honest!.describe(file.id),job:retry.id},uploadRequest(contents.get(file.id)!));
  await expect(retry.finish()).rejects.toMatchObject({status:400});
  expect(target.live()).toEqual(before);
 });

 it('asks again for a stored file that has gone missing, then finishes',async()=>{
  const {target,job}=await setup();
  await job.stage();await job.sendAll();
  target.r2.objects.delete(job.key('page'));
  await expect(job.finish()).rejects.toMatchObject({status:409,message:expect.stringContaining('didn’t arrive')});
  expect(await receivedFiles(target.env,target.user,job.id)).toEqual({files:['cut-out']});
  await job.send('page');
  await expect(job.finish()).resolves.toMatchObject({ok:true});
 });

 it('bounds the number of files, the total size and the attempts',async()=>{
  const {target,job}=await setup();
  const limit=(column:string,value:number)=>target.sql.prepare(`UPDATE restore_jobs SET ${column}=?`).run(value);
  limit('file_count',CLUB_IMPORT_LIMITS.files);
  await expect(job.send('page')).rejects.toMatchObject({status:413});
  limit('file_count',0);limit('file_bytes',CLUB_IMPORT_LIMITS.bytes-1);
  await expect(job.send('page')).rejects.toMatchObject({status:413});
  limit('file_bytes',0);limit('file_attempts',CLUB_IMPORT_LIMITS.files*3);
  await expect(job.send('page')).rejects.toMatchObject({status:409});
  expect(target.r2.puts).toEqual([]);
 });

 it('charges one unit for a handful of files and asks a busy sender to wait',async()=>{
  const {target,job}=await setup(),send=async(i:number)=>{
   const bytes=png(6,i);
   return uploadFile(target.env,target.user,{...job.describe('page'),id:'file-'+i,hash:await hash(bytes.slice().buffer),bytes:'6'},uploadRequest(bytes));
  };
  target.refill();
  for(let i=0;i<FILES_PER_UNIT*3;i++)await send(i);
  expect(target.sql.prepare("SELECT count FROM rate_limits WHERE key LIKE '%actor%'").get()!.count).toBe(3);
  target.sql.exec('UPDATE rate_limits SET count=60');
  await expect(send(99)).rejects.toMatchObject({status:429,retryAfterSeconds:expect.any(Number)});
 });
});

describe('interrupted imports',()=>{
 it('carries on from the files that already arrived',async()=>{
  const {target,records,contents,job}=await setup();
  await job.stage();await job.send('page');
  const again=await importer(target,records,contents);
  expect(again.id).toBe(job.id);
  expect(await receivedFiles(target.env,target.user,again.id)).toEqual({files:['page']});
  await again.send('cut-out');
  await expect(again.finish()).resolves.toMatchObject({ok:true});
 });

 it('recovers a lost reply to a file, including one that stopped after storage',async()=>{
  const {target,job}=await setup();
  await job.stage();
  target.r2.afterPut=()=>{target.r2.afterPut=undefined;throw Error('connection lost');};
  await expect(job.send('page')).rejects.toThrow('connection lost');
  expect(await receivedFiles(target.env,target.user,job.id)).toEqual({files:[]});
  await job.send('page');await job.send('page');await job.send('cut-out');
  await expect(job.finish()).resolves.toMatchObject({ok:true});
 });

 it('returns the same result after a lost finish, and never imports twice',async()=>{
  const {target,job}=await setup();
  await job.stage();await job.sendAll();
  target.hooks.afterActivation=()=>{target.hooks.afterActivation=undefined;throw Error('connection lost');};
  const result=await job.finish(),after=target.live();
  await expect(job.finish()).resolves.toEqual(result);
  expect(target.live()).toEqual(after);
  expect(target.r2.objects.size).toBe(2);
 });

 it('keeps the uploads when the last step fails, so it can be tried again',async()=>{
  const {target,job,before}=await setup();
  await job.stage();await job.sendAll();
  target.sql.exec("CREATE TRIGGER fail_activation BEFORE UPDATE OF generation ON site BEGIN SELECT RAISE(ABORT,'synthetic failure'); END;");
  await expect(job.finish()).rejects.toThrow('synthetic failure');
  expect(target.live()).toEqual(before);
  expect(target.r2.objects.size).toBe(2);
  target.sql.exec('DROP TRIGGER fail_activation');
  await expect(job.finish()).resolves.toMatchObject({ok:true});
 });

 it.each([
  ['a file is withdrawn','UPDATE restore_files SET received=0'],
  ['a file is added',`INSERT INTO restore_files SELECT job_id,'late',hash,bytes,mime_type,width,height,object_key||'-late',1 FROM restore_files LIMIT 1`],
  ['someone joins',`INSERT INTO members(user_id,roles) VALUES('new-member','["scorer"]')`],
 ])('imports nothing when %s at the last moment',async(_,change)=>{
  const {target,job,before}=await setup();
  await job.stage();await job.sendAll();
  target.hooks.beforeActivation=()=>{target.hooks.beforeActivation=undefined;target.sql.exec(change);};
  await expect(job.finish()).rejects.toMatchObject({status:409});
  expect(target.live()).toEqual(before);
 });
});

describe('cleaning up',()=>{
 const age=(target:Club)=>target.sql.exec("UPDATE restore_discards SET discarded_at='2020-01-01T00:00:00.000Z'");
 it('deletes the files of an expired upload, after any running request has ended',async()=>{
  const {target,job}=await setup();
  await job.sendAll();
  await purgeExpiredRestores(target.env);
  expect(target.r2.objects.size).toBe(2);
  target.sql.exec("UPDATE restore_jobs SET expires_at='2020-01-01T00:00:00.000Z'");
  await purgeExpiredRestores(target.env);
  expect(target.r2.objects.size).toBe(2);
  age(target);
  await purgeExpiredRestores(target.env);
  expect(target.r2.objects.size).toBe(0);
  expect(target.sql.prepare('SELECT count(*) n FROM restore_discards').get()!.n).toBe(0);
 });

 it('deletes a file that was stored after its upload had already been cleaned up',async()=>{
  const {target,job}=await setup();
  const put=target.r2.put.bind(target.r2);
  vi.spyOn(target.r2,'put').mockImplementationOnce(async(...args:Parameters<typeof put>)=>{
   target.sql.exec("UPDATE restore_jobs SET expires_at='2020-01-01T00:00:00.000Z'");
   await purgeExpiredRestores(target.env);age(target);await purgeExpiredRestores(target.env);
   expect(target.sql.prepare('SELECT count(*) n FROM restore_discards').get()!.n).toBe(0);
   return put(...args);
  });
  await expect(job.sendAll()).rejects.toMatchObject({status:409});
  expect(target.r2.objects.size).toBe(1);
  age(target);await purgeExpiredRestores(target.env);
  expect(target.r2.objects.size).toBe(0);
 });

 it('also deletes files left behind when a different export is chosen',async()=>{
  const {target,records,contents,job}=await setup();
  await job.sendAll();
  const next=await importer(target,await sign({...records,createdAt:'2026-01-01T00:00:00.000Z'}),contents);
  await next.stage();await next.sendAll();
  age(target);
  await purgeExpiredRestores(target.env);
  expect([...target.r2.objects.keys()].sort()).toEqual([next.key('cut-out'),next.key('page')]);
  await expect(next.finish()).resolves.toMatchObject({ok:true});
 });

 it('never deletes a file the club now uses, even if it was queued',async()=>{
  const {target,job}=await setup();
  await job.stage();await job.sendAll();await job.finish();
  target.sql.exec("UPDATE restore_jobs SET expires_at='2020-01-01T00:00:00.000Z'");
  target.sql.prepare('INSERT INTO restore_discards VALUES(?,?,?)').run(job.key('page'),job.id,'2020-01-01T00:00:00.000Z');
  await purgeExpiredRestores(target.env);
  expect(target.sql.prepare('SELECT count(*) n FROM restore_jobs').get()!.n).toBe(0);
  expect(target.r2.objects.size).toBe(2);
  expect((await exportClub(target)).contents.size).toBe(2);
 });

 it('keeps the list when storage can’t be reached',async()=>{
  const {target,job}=await setup();
  await job.sendAll();
  target.sql.exec('DELETE FROM restore_jobs');age(target);
  const remove=vi.spyOn(target.r2,'delete').mockRejectedValueOnce(Error('storage is down'));
  await expect(purgeExpiredRestores(target.env)).rejects.toThrow('storage is down');
  expect(target.sql.prepare('SELECT count(*) n FROM restore_discards').get()!.n).toBe(2);
  await purgeExpiredRestores(target.env);
  expect(remove).toHaveBeenCalledTimes(2);
  expect(target.r2.objects.size).toBe(0);
 });
});

describe('older exports',()=>{
 it('still imports a single file, whole or in parts',async()=>{
  const source=await sourceClub(),bundle=await exportBundle(source.env,source.user);
  const whole=await club('whole');
  expect(await restoreBundle(whole.env,whole.user,bundle)).toMatchObject({ok:true});
  const parts=await club('parts'),{env,user,db}=parts,{site_id:siteId,generation,revision}=await site(db);
  const {journal,audit,operations,checksum,...metadata}=bundle;
  const {id}=await startRestore(env,user,{siteId,generation,revision,checksum});
  await stageRestore(env,user,{id,index:0,pages:[{kind:'journal',rows:journal},{kind:'audit',rows:audit},{kind:'operations',rows:operations}]});
  expect(await finishRestore(env,user,{id,checksum,parts:1,metadata})).toMatchObject({ok:true});
  for(const target of [whole,parts]){
   const again=await exportClub(target);
   expect(again.contents.size).toBe(2);
   expect(scores(again.records)).toEqual(scores(bundle));
  }
 });

 it('doesn’t mix uploaded files into a single file, or take the new format without its files',async()=>{
  const source=await sourceClub(),{records,contents}=await exportClub(source),bundle=await exportBundle(source.env,source.user);
  const target=await club('destination'),before=target.live();
  await expect(restoreBundle(target.env,target.user,records)).rejects.toMatchObject({status:400,message:expect.stringContaining('Import a club')});
  const job=await importer(target,bundle as unknown as ClubRecords,contents);
  await job.stage();
  const honest=records.evidenceFiles[0]!;
  await job.send(honest.id,{hash:honest.hash,bytes:String(honest.bytes),type:honest.mimeType});
  await expect(job.finish()).rejects.toMatchObject({status:400});
  expect(target.live()).toEqual(before);
 });
});
