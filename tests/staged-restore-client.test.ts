import {afterEach,describe,expect,it,vi} from 'vitest';
import * as api from '../src/client/api';
import {prepareRestore,readRestorePreview,restoreSite,type ClubArchive} from '../src/client/staged-restore';

const id='6ec39693-f9d5-4a75-afeb-03f4a6cf7633',checksum='b'.repeat(64);
const target={siteId:'fresh',generation:1,revision:2};
const result={ok:true,report:{generation:2,sourceRevision:42}};
const signal=()=>new AbortController().signal;
const rows=(count:number)=>Array.from({length:count},(_,index)=>({index}));
function archive(version:1|2|3=1):ClubArchive{
 return {schema:'opennock-site',version,siteId:'source',generation:7,revision:42,createdAt:'2026-01-01T12:00:00Z',
  collections:{events:[],entries:[],scores:[]},journal:rows(9_200),audit:rows(800),operations:[{id:'last'}],
  evidenceFiles:[{id:'file',base64:'YWJj'}],...(version===3?{evidenceFileExclusions:[{id:'missing',reason:'photo-expired'}]}:{}),checksum};
}
const file=(bundle:unknown)=>new File([JSON.stringify(bundle)],'backup.json');
const bytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value),'utf8');
afterEach(()=>vi.restoreAllMocks());

describe('local export checks',()=>{
 it('previews through 100 MB, rejects larger files before reading and never starts an upload on selection',async()=>{
  const post=vi.spyOn(api,'post'),input=file(archive(3));
  Object.defineProperty(input,'size',{value:100_000_000,configurable:true});
  expect((await readRestorePreview(input,signal())).staged).toBeDefined();
  Object.defineProperty(input,'size',{value:100_000_001});
  const read=vi.spyOn(input,'text');
  await expect(readRestorePreview(input,signal())).rejects.toThrow('100 MB');
  expect(read).not.toHaveBeenCalled();
  await expect(readRestorePreview(new File(['invalid private text'],'broken.json'),signal())).rejects.toThrow('Choose an Open Nock export file.');
  for(const change of [{schema:'other'},{version:5},{version:3},{operations:null},{checksum:'invalid'}])
   await expect(readRestorePreview(file({...archive(),...change}),signal())).rejects.toThrow('supported version');
  await expect(readRestorePreview(file({...archive(),version:4,evidenceFileExclusions:[]}),signal())).rejects.toThrow('Choose the ZIP');
  expect(post).not.toHaveBeenCalled();
 });
 it('keeps 10,000 rows on the original endpoint and passes the exact approved bundle',async()=>{
  const bundle={...archive(),operations:[]},preview=await readRestorePreview(file(bundle),signal());
  expect(preview.staged).toBeUndefined();
  const post=vi.spyOn(api,'post').mockResolvedValue(result),scope=signal();
  expect(await restoreSite(preview,target,scope,vi.fn())).toBe(2);
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/api/restore',{bundle},{signal:scope,timeoutMs:300_000});
 });
 it('counts the UTF-8 envelope, switching to staged restore at exactly 40 MB even below 10,000 rows',()=>{
  const bundle={...archive(),journal:Array(39).fill('x'.repeat(999_990)),audit:[],operations:['é']};
  const gap=40_000_000-bytes({bundle});
  bundle.operations[0]+='a'.repeat(gap-1);
  expect(prepareRestore(bundle).staged).toBeUndefined();
  bundle.operations[0]+='a';
  expect(prepareRestore(bundle).staged).toBeDefined();
 });
 it('packs escaped and multibyte records without losing brackets, commas, order or kind boundaries',()=>{
  const first={note:'🏹\n"'.repeat(180_000)},second={note:''};
  second.note='x'.repeat(1_500_000-bytes([first,second]));
  const source=archive();
  source.journal.splice(0,2,first,second);
  const {parts}=prepareRestore(source).staged!;
  expect(parts.every(part=>part.length>=1&&part.length<=3)).toBe(true);
  const pages=parts.flat();
  expect(bytes(pages[0].rows)).toBe(1_500_000);
  expect(pages.every(page=>page.rows.length>0&&page.rows.length<=800&&bytes(page.rows)<=1_500_000)).toBe(true);
  expect([...new Set(pages.map(page=>page.kind))]).toEqual(['journal','audit','operations']);
  for(const kind of ['journal','audit','operations'] as const)
   expect(pages.filter(page=>page.kind===kind).flatMap(page=>page.rows)).toEqual(source[kind]);
  second.note+='é';
  expect(prepareRestore(source).staged!.parts[0][0].rows).toEqual([first]);
 });
 it('rejects unsupported sizes before contacting the server',()=>{
  const post=vi.spyOn(api,'post'),bundle=archive();
  expect(()=>prepareRestore({...bundle,operations:Array(90_001).fill({})})).toThrow('100,000');
  expect(()=>prepareRestore({...bundle,operations:['é'.repeat(750_000)]})).toThrow('too large');
  expect(()=>prepareRestore({...bundle,operations:Array(90).fill('x'.repeat(1_000_000))})).toThrow('90 MB');
  expect(()=>prepareRestore({...bundle,evidenceFiles:Array(40).fill('x'.repeat(1_000_000))})).toThrow('40 MB');
  expect(post).not.toHaveBeenCalled();
 });
});

describe('confirmed import',()=>{
 it.each([1,2,3] as const)('sends v%i history once and finishes with only the original metadata',async version=>{
  const source=archive(version),preview=prepareRestore(source),scope=signal(),progress=vi.fn();
  const {journal,audit,operations,checksum,...metadata}=source;
  const post=vi.spyOn(api,'post').mockImplementation(async(path,body)=>{
   if(path==='/api/restore/start')return {id,next:0};
   if(path==='/api/restore/stage')return {id,next:(body as {index:number}).index+1};
   return result;
  });
  await expect(restoreSite(preview,target,scope,progress)).resolves.toBe(2);
  const {parts}=preview.staged!;
  expect(post.mock.calls[0]).toEqual(['/api/restore/start',{...target,checksum},{signal:scope,timeoutMs:120_000}]);
  expect(post.mock.calls.slice(1,-1)).toEqual(parts.map((pages,index)=>
   ['/api/restore/stage',{id,index,pages},{signal:scope,timeoutMs:120_000}]));
  expect(post.mock.calls.at(-1)).toEqual(['/api/restore/finish',{id,parts:parts.length,checksum,metadata},{signal:scope,timeoutMs:300_000}]);
  expect(progress).toHaveBeenCalledWith('Uploading part 1 of 5…');
  expect(progress).toHaveBeenLastCalledWith('Importing…');
 });
 it('stops on a lost acknowledgement and resumes from the server’s part index on a new confirmation',async()=>{
  const source=archive(),preview=prepareRestore(source),post=vi.spyOn(api,'post')
   .mockResolvedValueOnce({id,next:0}).mockRejectedValueOnce(new api.ApiTransportFailure('network'));
  await expect(restoreSite(preview,target,signal(),vi.fn())).rejects.toThrow('Choose the same file');
  expect(post).toHaveBeenCalledTimes(2);
  post.mockResolvedValueOnce({id,next:1});
  for(let next=2;next<=preview.staged!.parts.length;next++)post.mockResolvedValueOnce({id,next});
  post.mockResolvedValueOnce(result);
  const resumed=await readRestorePreview(file(source),signal()),progress=vi.fn();
  await expect(restoreSite(resumed,target,signal(),progress)).resolves.toBe(2);
  expect(post.mock.calls[2][0]).toBe('/api/restore/start');
  expect(post.mock.calls.slice(3,-1).map(([,body])=>(body as {index:number}).index)).toEqual([1,2,3,4]);
  expect(progress).toHaveBeenNthCalledWith(2,'Uploading part 2 of 5…');
 });
 it('rejects invalid jobs, mismatched acknowledgements or skipped parts without finishing',async()=>{
  const preview=prepareRestore(archive()),post=vi.spyOn(api,'post');
  for(const response of [null,{id:'malformed',next:0},{id,next:'0'},{id,next:-1},{id,next:1.5},{id,next:6}]){
   post.mockReset().mockResolvedValueOnce(response);
   await expect(restoreSite(preview,target,signal(),vi.fn())).rejects.toThrow('Import interrupted');
   expect(post).toHaveBeenCalledTimes(1);
  }
  for(const ack of [null,{id:'another',next:1},{id,next:0},{id,next:2}]){
   post.mockReset().mockResolvedValueOnce({id,next:0}).mockResolvedValueOnce(ack);
   await expect(restoreSite(preview,target,signal(),vi.fn())).rejects.toThrow('Import interrupted');
   expect(post).toHaveBeenCalledTimes(2);
  }
 });
 it('honors cancellation and preserves access failures so the panel can clear private data',async()=>{
  const preview=prepareRestore(archive()),controller=new AbortController();
  const post=vi.spyOn(api,'post').mockResolvedValueOnce({id,next:0})
   .mockImplementationOnce(async()=>{controller.abort();return {id,next:1};});
  await expect(restoreSite(preview,target,controller.signal,vi.fn())).rejects.toMatchObject({name:'AbortError'});
  expect(post).toHaveBeenCalledTimes(2);
  for(const status of [401,403,409]){
   const denied=new api.ApiFailure('Access changed',status);
   post.mockReset().mockResolvedValueOnce({id,next:0}).mockRejectedValueOnce(denied);
   await expect(restoreSite(preview,target,signal(),vi.fn())).rejects.toBe(denied);
   expect(post).toHaveBeenCalledTimes(2);
  }
 });
 it('requires a matching final reply, even when the server already has every part',async()=>{
  const preview=prepareRestore(archive()),post=vi.spyOn(api,'post');
  for(const response of [null,{ok:true},{ok:false,report:{generation:2}},{ok:true,report:{generation:1}},{ok:true,report:{generation:2,sourceRevision:43}},new api.ApiTransportFailure('timeout')]){
   post.mockReset().mockResolvedValueOnce({id,next:preview.staged!.parts.length});
   if(response instanceof Error)post.mockRejectedValueOnce(response);else post.mockResolvedValueOnce(response);
   await expect(restoreSite(preview,target,signal(),vi.fn())).rejects.toThrow('Couldn’t confirm the import');
   expect(post.mock.calls.map(([path])=>path)).toEqual(['/api/restore/start','/api/restore/finish']);
  }
 });
});
