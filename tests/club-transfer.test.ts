import {strToU8,zipSync} from 'fflate';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {ApiFailure,ApiTransportFailure} from '../src/client/api';
import {readZip} from '../src/client/archive';
import {clubExportFailure,clubReadme,importProblem,makeClubZip,type ClubRecords} from '../src/client/club-export';
import {patiently,sha256} from '../src/client/patient-request';
import {prepareRestore,readRestorePreview,restoreSite} from '../src/client/staged-restore';
import {site} from '../src/server/db';
import {closeClubs,club,sourceClub,type Club} from './club-archive-fixture';

const limits={files:5000,bytes:100_000_000},quiet=()=>{},signal=()=>new AbortController().signal;
type Reply=(path:string,init:RequestInit,next:()=>Promise<Response>)=>Promise<Response>;
let calls:string[],running=0;
/** Send the browser code's own requests to a real server. */
function connect(target:Club,intercept:Reply=(_path,_init,next)=>next()){
 calls=[];
 vi.stubGlobal('fetch',async(path:string,init:RequestInit)=>{
  calls.push(path.split('?')[0]!);
  const {signal:abort,...request}=init;
  abort?.throwIfAborted();
  return intercept(path,init,async()=>{running++;try{return await target.request(path,request);}finally{running--;}});
 });
}
/** Run a job on the fake clock and return how long it waited. The clock stops while the server is
 * answering. Otherwise a slow computer looks like a request that timed out. */
async function runClock(job:Promise<unknown>){
 let done=false,waited=0;
 void job.catch(quiet).finally(()=>{done=true;});
 while(!done){
  if(!running&&vi.getTimerCount()){await vi.advanceTimersByTimeAsync(500);waited+=500;}
  if(waited>200_000)throw Error('stuck');
  await new Promise(resolve=>setImmediate(resolve));
 }
 return waited;
}
beforeEach(()=>{for(const level of ['info','warn','error'] as const)vi.spyOn(console,level).mockImplementation(quiet);vi.spyOn(Math,'random').mockReturnValue(0);});
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();closeClubs();});
const count=(path:string)=>calls.filter(call=>call===path).length;
const file=(blob:Blob,name='club.zip')=>new File([blob],name);
async function exported(source:Club){connect(source);return makeClubZip(signal(),quiet);}
async function target(name='destination'){
 const fresh=await club(name),state=await site(fresh.db);
 return {...fresh,at:{siteId:state.site_id,generation:state.generation,revision:state.revision}};
}
/** Change one thing in a ZIP, as a person or a bad copy might. */
async function edit(blob:Blob,change:(files:Record<string,Uint8Array>)=>void){
 const files:Record<string,Uint8Array>={};
 for(const [path,body] of await readZip(blob,limits))files[path]=new Uint8Array(await body.arrayBuffer());
 change(files);
 return file(new Blob([zipSync(files) as BlobPart]));
}

describe('exporting a club',()=>{
 it('saves everything in one ZIP, with the scans as ordinary files',async()=>{
  const source=await sourceClub(),steps:string[]=[];
  connect(source);
  const {name,blob,problem}=await makeClubZip(signal(),text=>steps.push(text));
  expect(name).toMatch(/^Open Nock club export \d{4}-\d\d-\d\d\.zip$/);expect(problem).toBeNull();
  const files=await readZip(blob,limits),records=JSON.parse(await files.get('open-nock-club.json')!.text()) as ClubRecords;
  expect([...files.keys()]).toEqual(['README.txt','spreadsheets/archers.csv','spreadsheets/events.csv','spreadsheets/scores.csv','spreadsheets/results.csv','open-nock-club.json',...records.evidenceFiles.map(item=>item.path)]);
  for(const item of records.evidenceFiles){
   expect(item).toEqual({id:expect.any(String),hash:expect.stringMatching(/^[0-9a-f]{64}$/),bytes:expect.any(Number),mimeType:'image/png',path:expect.stringMatching(/^scans\/.+\.png$/)});
   const body=await files.get(item.path)!.arrayBuffer();
   expect(body.byteLength).toBe(item.bytes);expect(await sha256(body)).toBe(item.hash);
  }
  const scores=await files.get('spreadsheets/scores.csv')!.text();
  expect(scores).toContain(source.entry.name);
  expect(steps).toEqual(['Collecting records…','Adding file 1 of 2…','Adding file 2 of 2…','Finishing…']);
  expect(await source.lastExport()).toBeTruthy();
  const readme=await files.get('README.txt')!.text();
  for(const text of ['private','Private practice','Passwords','haven’t been sent','new, empty Open Nock club','M is a miss'])expect(readme).toContain(text);
  expect(readme).not.toMatch(/demo|restore|backup/i);
 });

 it('finishes while people keep scoring, with only the earlier scores in the ZIP',async()=>{
  const source=await sourceClub();let end=2;
  connect(source,async(path,_init,next)=>{
   if(path.startsWith('/api/export/file')||path==='/api/export/finish')await source.score(end++);
   return next();
  });
  const {blob}=await makeClubZip(signal(),quiet);
  expect(end).toBe(5);expect(count('/api/export/start')).toBe(1);
  const files=await readZip(blob,limits),records=JSON.parse(await files.get('open-nock-club.json')!.text()) as ClubRecords;
  expect((records.collections.scores as {end:number}[]).map(score=>score.end)).toEqual([1]);
  expect(await source.lastExport()).toBe(records.createdAt);
  // The earlier snapshot is still a complete club that can be imported.
  const fresh=await target();connect(fresh);
  await restoreSite(await readRestorePreview(file(blob),signal(),quiet),fresh.at,signal(),quiet);
  expect(await fresh.db.prepare("SELECT COUNT(*) AS n FROM aggregates WHERE generation=2 AND collection='scores' AND deleted=0").first('n')).toBe(1);
 });

 it.each<[string,(source:Awaited<ReturnType<typeof sourceClub>>)=>unknown,string]>([
  ['the club is replaced',source=>source.sql.exec('UPDATE site SET generation=generation+1'),'This club was replaced during the export, so it stopped. No file was saved. Try again.'],
  ['this person starts keeping a hidden score',source=>source.keepHidden(),'You’re scoring in a round with two records, so you can’t export the club right now. No file was saved.'],
  ['this person is no longer an administrator',source=>source.sql.exec(`UPDATE members SET roles='["scorer"]' WHERE user_id='source-owner'`),'An administrator is required. No file was saved.'],
 ])('stops without a file when %s, and isn’t recorded',async(_,change,message)=>{
  const source=await sourceClub();
  connect(source,async(path,_init,next)=>{
   if(path.startsWith('/api/export/file')&&count('/api/export/file')===2)await change(source);
   return next();
  });
  expect(clubExportFailure(await makeClubZip(signal(),quiet).catch(problem=>problem))).toBe(message);
  expect(count('/api/export/start')).toBe(1);expect(count('/api/export/file')).toBe(2);expect(count('/api/export/finish')).toBe(0);
  expect(await source.lastExport()).toBeNull();
 });

 it('starts once more when a photo is deleted, and never lists a file it doesn’t have',async()=>{
  const source=await sourceClub(),deletion={id:'cleanup',requestedAt:'2026-12-01T00:00:00.000Z',deletedAt:'2026-12-01T00:00:01.000Z'};
  const photo=(id:string,byte:number)=>source.kept(id,new Uint8Array([0x89,0x50,0x4e,0x47,byte]),{kind:'photo',slot:null});
  await photo('photo-one',1);
  const two=await photo('photo-two',2),order:string[]=[];
  connect(source,async(path,_init,next)=>{
   const id=new URL(path,'https://x').searchParams.get('id');
   if(id)order.push(id);
   if(order.length===2&&id==='photo-two'){source.r2.objects.delete(two.objectKey);await source.change(id,{deletion});}
   return next();
  });
  const {blob}=await makeClubZip(signal(),quiet);
  // Photos are the only files that can be deleted, so they're collected first.
  expect(order.slice(0,3)).toEqual(['photo-one','photo-two','photo-one']);
  expect(count('/api/export/start')).toBe(2);expect(count('/api/export/finish')).toBe(1);
  const files=await readZip(blob,limits),records=JSON.parse(await files.get('open-nock-club.json')!.text()) as ClubRecords;
  expect(records.evidenceFiles.map(item=>item.id).sort()).toEqual(['cut-out','page','photo-one']);
  expect(records.evidenceFileExclusions).toEqual([{id:'photo-two',reason:'photo-expired',deletedAt:deletion.deletedAt}]);
  expect([...files.keys()].filter(path=>path.startsWith('scans/')).sort()).toEqual(records.evidenceFiles.map(item=>item.path).sort());
 });

 it('stops after a second deleted photo, with a clear reason',async()=>{
  const source=await sourceClub();
  for(const id of ['photo-one','photo-two'])await source.kept(id,new Uint8Array([0x89,0x50,0x4e,0x47,id.length]),{kind:'photo',slot:null});
  connect(source,async(path,_init,next)=>{
   const id=new URL(path,'https://x').searchParams.get('id');
   if(id?.startsWith('photo'))await source.change(id,{deletion:{id,requestedAt:'2026-12-01T00:00:00.000Z',deletedAt:'2026-12-01T00:00:01.000Z'}});
   return next();
  });
  expect(clubExportFailure(await makeClubZip(signal(),quiet).catch(problem=>problem))).toBe('Old photos are being deleted under your photo rules, so the export stopped. No file was saved. Try again in a few minutes.');
  expect(count('/api/export/start')).toBe(2);expect(count('/api/export/finish')).toBe(0);
  expect(await source.lastExport()).toBeNull();
 });

 it.each([
  ['changed',(bytes:Uint8Array)=>{bytes[bytes.length-1]!^=1;return bytes;}],
  ['cut short',(bytes:Uint8Array)=>bytes.slice(1)],
 ])('stops when a file arrives %s',async(_,damage)=>{
  const source=await sourceClub();
  connect(source,async(path,_init,next)=>{
   const response=await next();
   if(!path.startsWith('/api/export/file'))return response;
   return new Response(damage(new Uint8Array(await response.arrayBuffer())) as BodyInit,{headers:{'Content-Type':'application/octet-stream'}});
  });
  const error=await makeClubZip(signal(),quiet).catch(problem=>problem);
  expect(clubExportFailure(error)).toContain('damaged');
  expect(count('/api/export/finish')).toBe(0);expect(await source.lastExport()).toBeNull();
 });

 it('stops when a file is missing on the server',async()=>{
  const source=await sourceClub();source.r2.objects.clear();
  connect(source);
  expect(clubExportFailure(await makeClubZip(signal(),quiet).catch(problem=>problem))).toBe('A file is missing or damaged, so the export stopped. No file was saved.');
 });

 it('waits when the server is busy, then carries on, and survives lost replies',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  const source=await sourceClub(),steps:string[]=[],failures=['busy','lost','full'];let finishes=0;
  connect(source,async(path,_init,next)=>{
   if(path.startsWith('/api/export/file')){
    const failure=failures.shift();
    if(failure==='busy')return Response.json({error:'Busy'},{status:429,headers:{'Retry-After':'40'}});
    if(failure==='full')return Response.json({error:'Busy'},{status:503});
    if(failure==='lost'){await next();throw new TypeError('network');}
   }
   if(path==='/api/export/finish'&&!finishes++){await next();throw new TypeError('network');}
   return next();
  });
  const start=Date.now(),job=makeClubZip(signal(),text=>steps.push(text)),waited=await runClock(job);
  expect((await job).blob.size).toBeGreaterThan(0);
  expect(waited).toBeGreaterThanOrEqual(40_000);
  expect(steps).toContain('Waiting for the server…');
  expect(steps.filter(step=>step==='Adding file 1 of 2…').length).toBeGreaterThan(1);
  expect(finishes).toBe(2);expect(start).toBeGreaterThan(0);
 });

 it('stops at once when cancelled, even while waiting',async()=>{
  const source=await sourceClub(),cancel=new AbortController();
  connect(source,async(path,_init,next)=>path.startsWith('/api/export/file')?Response.json({error:'Busy'},{status:429,headers:{'Retry-After':'60'}}):next());
  const job=makeClubZip(cancel.signal,text=>{if(text.startsWith('Waiting'))cancel.abort();});
  await expect(job).rejects.toMatchObject({name:'AbortError'});
  expect(count('/api/export/file')).toBe(1);expect(count('/api/export/finish')).toBe(0);
 });

 it('says in the ZIP when it’s too big to import again',async()=>{
  const source=await sourceClub();connect(source);
  const {records}=await (await source.post('/api/export/start',{})).json() as {records:ClubRecords};
  expect(importProblem(records)).toBeNull();
  const huge={...records,evidenceFiles:Array.from({length:101},(_,i)=>({...records.evidenceFiles[0]!,id:'f'+i,bytes:10_000_000}))};
  expect(importProblem(huge)).toContain('1 GB');expect(clubReadme(huge)).toContain('can’t be imported');
  expect(importProblem({...records,journal:Array(100_001).fill({})})).toContain('history');
 });

 it('explains each failure plainly and says no file was saved',()=>{
  for(const error of [new ApiFailure('Administrator access is required.',403),new ApiFailure('Busy',429),new ApiFailure('This export has ended. Start it again.',410),new ApiFailure('x',409),new ApiTransportFailure('network'),new TypeError('private detail')]){
   const text=clubExportFailure(error);
   expect(text).toContain('No file was saved');expect(text).not.toContain('private detail');
  }
 });
});

describe('importing a club',()=>{
 it('brings a ZIP into a new club, then into another',async()=>{
  const source=await sourceClub(),{blob}=await exported(source),fresh=await target();
  const preview=await readRestorePreview(file(blob),signal());
  expect(preview.files).toHaveLength(2);
  const steps:string[]=[];
  connect(fresh);
  await expect(restoreSite(preview,fresh.at,signal(),text=>steps.push(text))).resolves.toBe(2);
  expect(steps).toEqual(['Preparing upload…','Uploading part 1 of 1…','Uploading file 1 of 2…','Uploading file 2 of 2…','Importing…']);
  const again=await exported(fresh),last=await target('last'),next=await readRestorePreview(file(again.blob),signal());
  connect(last);
  await expect(restoreSite(next,last.at,signal(),quiet)).resolves.toBe(2);
  const scores=(files:Map<string,Blob>)=>files.get('spreadsheets/scores.csv')!.text();
  const final=await exported(last);
  expect(await scores(await readZip(final.blob,limits))).toBe(await scores(await readZip(blob,limits)));
 });

 it('carries on after an interruption without sending a file twice',async()=>{
  const {blob}=await exported(await sourceClub()),fresh=await target(),preview=await readRestorePreview(file(blob),signal()),stop=new AbortController();
  connect(fresh,async(path,_init,next)=>{
   if(path.startsWith('/api/restore/file?')&&count('/api/restore/file')===2)stop.abort();
   return next();
  });
  await expect(restoreSite(preview,fresh.at,stop.signal,quiet)).rejects.toMatchObject({name:'AbortError'});
  // Wait for the request that was already on its way.
  await vi.waitFor(()=>expect(fresh.r2.objects.size).toBe(2));
  await vi.waitFor(()=>expect(fresh.sql.prepare('SELECT count(*) n FROM restore_files WHERE received=1').get()!.n).toBe(2));
  fresh.sql.exec("UPDATE restore_files SET received=0 WHERE id='cut-out'");
  const steps:string[]=[];
  connect(fresh);
  const resumed=await readRestorePreview(file(blob),signal());
  await expect(restoreSite(resumed,fresh.at,signal(),text=>steps.push(text))).resolves.toBe(2);
  expect(count('/api/restore/file')).toBe(1);expect(count('/api/restore/stage')).toBe(0);
  expect(steps.filter(step=>step.startsWith('Uploading'))).toHaveLength(1);
 });

 it('recovers a lost reply at every step',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  const {blob}=await exported(await sourceClub()),fresh=await target(),preview=await readRestorePreview(file(blob),signal()),lost=new Set<string>();
  connect(fresh,async(path,_init,next)=>{
   const response=await next();
   if(!lost.has(path)){lost.add(path);throw new TypeError('network');}
   return response;
  });
  const job=restoreSite(preview,fresh.at,signal(),quiet);
  await runClock(job);
  await expect(job).resolves.toBe(2);
  expect(lost.size).toBe(6);
  expect((await site(fresh.db)).generation).toBe(2);
 });

 it('refuses a damaged, incomplete or unrelated ZIP before sending anything',async()=>{
  const {blob}=await exported(await sourceClub());
  connect(await target());
  const json='open-nock-club.json',scan=(files:Record<string,Uint8Array>)=>Object.keys(files).find(path=>path.startsWith('scans/'))!;
  const cases:[string,(files:Record<string,Uint8Array>)=>void][]=[
   ['isn’t a club export',files=>{delete files[json];}],
   ['one archer’s scores',files=>{delete files[json];files['open-nock-archer.json']=strToU8('{}');}],
   ['Choose the original',files=>{files['My club/'+json]=files[json]!;delete files[json];}],
   ['missing from this ZIP',files=>{delete files[scan(files)];}],
   ['damaged or was changed',files=>{const path=scan(files);files[path]=files[path]!.slice(1);}],
   ['records in this ZIP are damaged',files=>{files[json]=strToU8(new TextDecoder().decode(files[json]).replace('"symbol":"10"','"symbol":"X"'));}],
   ['Choose an Open Nock export file',files=>{files[json]=strToU8('{');}],
   ['supported version',files=>{files[json]=strToU8('{"version":9}');}],
  ];
  for(const [message,change] of cases)await expect(readRestorePreview(await edit(blob,change),signal()),message).rejects.toThrow(message);
  await expect(readRestorePreview(file(blob.slice(0,blob.size/2)),signal())).rejects.toThrow('damaged');
  expect(calls).toEqual([]);
 });

 it('refuses more than an import can hold before opening the files',async()=>{
  const {blob}=await exported(await sourceClub()),big=file(blob);
  Object.defineProperty(big,'size',{value:1_400_000_000});
  await expect(readRestorePreview(big,signal())).rejects.toThrow('1 GB');
 });

 it('still imports an older JSON export with its files inside',async()=>{
  const source=await sourceClub(),fresh=await target();
  source.refill();
  const old=file(await (await source.request('/api/export')).blob(),'old.json'),preview=await readRestorePreview(old,signal());
  expect(preview.files).toBeUndefined();expect(preview.bundle.version).toBe(1);
  connect(fresh);
  await expect(restoreSite(preview,fresh.at,signal(),quiet)).resolves.toBe(2);
  expect(calls).toEqual(['/api/restore']);
  expect(fresh.r2.objects.size).toBe(2);
 });

 it('always sends the new format in parts, however small',async()=>{
  const {blob}=await exported(await sourceClub()),{bundle}=await readRestorePreview(file(blob),signal());
  expect(prepareRestore(bundle).staged?.parts).toHaveLength(1);
 });
});

describe('repeating a request',()=>{
 it('gives up after a few lost connections and never repeats a refusal',async()=>{
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
  const lost=vi.fn(async()=>{throw new ApiTransportFailure('network');}),failed=patiently(lost,signal()).catch(error=>error);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(await failed).toBeInstanceOf(ApiTransportFailure);expect(lost).toHaveBeenCalledTimes(5);
  for(const status of [400,401,403,404,409,500]){
   const refused=vi.fn(async()=>{throw new ApiFailure('No',status);});
   await expect(patiently(refused,signal())).rejects.toMatchObject({status});expect(refused).toHaveBeenCalledTimes(1);
  }
 });
});
