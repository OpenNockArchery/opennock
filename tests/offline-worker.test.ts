import {createHash} from 'node:crypto';
import {runInNewContext} from 'node:vm';
import {afterEach,beforeAll,describe,expect,it,vi} from 'vitest';

let createOfflineWorker:(version:string,shell:string[],fingerprints:Record<string,string>)=>string;
let shellVersion:(files:[string,string][],policy:string)=>string;
beforeAll(async()=>{
  const builder=new URL('../scripts/build-offline.mjs',import.meta.url).href;
  ({createOfflineWorker,shellVersion}=await import(builder));
});
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});

const assets:Record<string,string>={
  '/':'<!doctype html><title>Original app build</title>',
  '/icon.svg':'<svg>original icon</svg>',
  '/manifest.webmanifest':'{"name":"Original app"}',
  '/assets/app-old.js':'console.log("original build");',
  '/assets/app-old.css':'body{color:black}',
};
const cacheName='opennock-shell-original';
type WorkerReply={type:string;ready:boolean;version:string;repaired?:number;error?:string};
type WorkerEvent={data?:{type:string};ports?:unknown[];source?:{id:string;type:string};waitUntil?:(work:Promise<unknown>)=>void;request?:unknown;respondWith?:(work:Promise<Response>)=>void};

function runtime(missing:string[]=[],network?:(path:string,options:RequestInit)=>Promise<Response>){
  const entries=new Map(Object.entries(assets).filter(([path])=>!missing.includes(path)).map(([path,body])=>[path,new Response(body)]));
  const cacheMaps=new Map<string,Map<string,Response>>([[cacheName,entries]]),cacheObjects=new Map<string,{match:ReturnType<typeof vi.fn>;put:ReturnType<typeof vi.fn>}>();
  function cacheFor(name:string){
    let cache=cacheObjects.get(name);if(cache)return cache;
    let map=cacheMaps.get(name);if(!map){map=new Map();cacheMaps.set(name,map);}
    cache={match:vi.fn(async(path:string)=>map!.get(path)?.clone()),put:vi.fn(async(path:string,response:Response)=>{map!.set(path,response.clone());})};cacheObjects.set(name,cache);return cache;
  }
  const cache=cacheFor(cacheName);
  const caches={has:vi.fn(async(name:string)=>cacheMaps.has(name)),open:vi.fn(async(name:string)=>cacheFor(name)),keys:vi.fn(async()=>[...cacheMaps.keys(),'opennock-shell-newer','unrelated-cache']),delete:vi.fn(async(name:string)=>cacheMaps.delete(name))};
  const fetch=vi.fn(network??(async(path:string)=>new Response(assets[path])));
  const indexedDB={open:vi.fn(),deleteDatabase:vi.fn()},skipWaiting=vi.fn(),claim=vi.fn(),source={id:'current-window',type:'window'};
  const windows=[source];const matchAll=vi.fn(async()=>windows);
  const handlers=new Map<string,(event:WorkerEvent)=>void>();
  const fingerprints=Object.fromEntries(Object.entries(assets).map(([path,body])=>[path,createHash('sha256').update(body).digest('hex')]));
  const context={
    self:{location:{origin:'https://local.test'},clients:{claim,matchAll},skipWaiting,addEventListener:(name:string,handler:(event:WorkerEvent)=>void)=>handlers.set(name,handler)},
    caches,fetch,indexedDB,AbortController,URL,Response,Uint8Array,setTimeout,clearTimeout,
    crypto:{subtle:{digest:async(_algorithm:string,bytes:ArrayBuffer)=>Uint8Array.from(createHash('sha256').update(new Uint8Array(bytes)).digest()).buffer}},
  };
  const installWorker=()=>runInNewContext(createOfflineWorker('original',Object.keys(assets),fingerprints),{...context});
  installWorker();
  async function message(type='OPENNOCK_SHELL_REPAIR'){
    const postMessage=vi.fn(),close=vi.fn();let work:Promise<unknown>|undefined;
    handlers.get('message')!({data:{type},ports:[{postMessage,close}],source,waitUntil:promise=>{work=promise;}});
    await work;
    expect(close).toHaveBeenCalledTimes(1);
    return postMessage.mock.calls[0][0] as WorkerReply;
  }
  function request(path:string,mode='same-origin'){
    let response:Promise<Response>|undefined;
    handlers.get('fetch')!({request:{url:`https://local.test${path}`,method:'GET',mode},respondWith:promise=>{response=promise;}});
    return response;
  }
  const seedPreviousCache=(name:string,files:Record<string,string>)=>{
    const map=new Map(Object.entries(files).map(([path,body])=>[path,new Response(body)]));
    const hashes=Object.fromEntries(Object.entries(files).map(([path,body])=>[path,createHash('sha256').update(body).digest('hex')]));
    map.set('/__opennock_shell_fingerprints__',new Response(JSON.stringify(hashes)));
    cacheMaps.set(name,map);return cacheFor(name);
  };
  const corruptPreviousCache=(name:string,path:string,body:string)=>cacheMaps.get(name)?.set(path,new Response(body));
  return {entries,cache,caches,fetch,indexedDB,skipWaiting,claim,message,request,handlers,windows,matchAll,restart:installWorker,seedPreviousCache,corruptPreviousCache};
}

describe('generated offline worker repair',()=>{
  it('repairs only missing assets in the active build and leaves scores, other caches and activation alone',async()=>{
    const worker=runtime(['/icon.svg']);
    expect((await worker.message('OPENNOCK_SHELL_STATUS')).ready).toBe(false);
    expect(await worker.message()).toMatchObject({ready:true,repaired:1,version:cacheName});
    expect(worker.fetch).toHaveBeenCalledTimes(1);
    expect(worker.fetch).toHaveBeenCalledWith('/icon.svg',expect.objectContaining({redirect:'error',credentials:'same-origin',cache:'reload',signal:expect.any(AbortSignal)}));
    expect(await worker.entries.get('/icon.svg')!.clone().text()).toBe(assets['/icon.svg']);
    expect((await worker.message('OPENNOCK_SHELL_STATUS')).ready).toBe(true);
    expect(worker.cache.put.mock.calls.map(([path])=>path).filter((path:string)=>path!=='/__opennock_shell_fingerprints__')).toEqual(['/icon.svg']);
    expect(worker.caches.delete).not.toHaveBeenCalled();expect(worker.indexedDB.open).not.toHaveBeenCalled();expect(worker.indexedDB.deleteDatabase).not.toHaveBeenCalled();
    expect(worker.skipWaiting).not.toHaveBeenCalled();expect(worker.claim).not.toHaveBeenCalled();
  });

  it('detects a successful but corrupted cached response and replaces it only with matching bytes',async()=>{
    const worker=runtime();worker.entries.set('/icon.svg',new Response('different bytes'));
    expect((await worker.message('OPENNOCK_SHELL_STATUS')).ready).toBe(false);
    expect(await worker.message()).toMatchObject({ready:true,repaired:1});
    expect(await worker.entries.get('/icon.svg')!.text()).toBe(assets['/icon.svg']);
    expect(worker.fetch).toHaveBeenCalledTimes(1);
  });

  it('can recreate an evicted active cache without deleting any other cache or opening the score database',async()=>{
    const worker=runtime(Object.keys(assets));worker.caches.has.mockResolvedValueOnce(false);
    expect((await worker.message('OPENNOCK_SHELL_STATUS')).ready).toBe(false);
    expect(await worker.message()).toMatchObject({ready:true,repaired:Object.keys(assets).length});
    expect(worker.cache.put.mock.calls.map(([path])=>path).filter((path:string)=>path!=='/__opennock_shell_fingerprints__')).toEqual(Object.keys(assets));
    expect(worker.caches.delete).not.toHaveBeenCalled();expect(worker.indexedDB.open).not.toHaveBeenCalled();
  });

  it('does not claim a repaired shell if cache storage rejects the verified replacement',async()=>{
    const worker=runtime(['/icon.svg']);worker.cache.put.mockRejectedValueOnce(new Error('Quota exceeded'));
    expect(await worker.message()).toMatchObject({ready:false,repaired:0});
    expect(worker.entries.has('/icon.svg')).toBe(false);expect(worker.caches.delete).not.toHaveBeenCalled();
    expect(worker.indexedDB.deleteDatabase).not.toHaveBeenCalled();
  });

  it.each([
    ['new build','<!doctype html><title>Newer app build</title>'],
    ['sign-in page','<!doctype html><title>Access sign in</title>'],
  ])('never caches a %s returned with HTTP 200 for the original document',async(_label,body)=>{
    const worker=runtime(['/'],async()=>new Response(body,{headers:{'Content-Type':'text/html'}}));
    expect(await worker.message()).toMatchObject({ready:false,error:'build-mismatch',repaired:0});
    expect(worker.entries.has('/')).toBe(false);expect(worker.cache.put).not.toHaveBeenCalled();
    expect(await worker.entries.get('/assets/app-old.js')!.text()).toBe(assets['/assets/app-old.js']);
    expect(worker.skipWaiting).not.toHaveBeenCalled();expect(worker.caches.delete).not.toHaveBeenCalled();
  });

  it('rejects redirects even when their eventual bytes match',async()=>{
    const response=new Response(assets['/']);Object.defineProperty(response,'redirected',{value:true});
    const worker=runtime(['/'],async()=>response);
    expect(await worker.message()).toMatchObject({ready:false,error:'unavailable'});
    expect(worker.cache.put).not.toHaveBeenCalled();
  });

  it.each(['headers','body'])('bounds a stalled network %s and aborts without writing an unverified response',async phase=>{
    vi.useFakeTimers();
    const response=new Response(new ReadableStream({start(){}}));
    const worker=runtime(['/'],async()=>phase==='headers'?new Promise<Response>(()=>{}):response);
    const repair=worker.message();await vi.advanceTimersByTimeAsync(0);
    expect(worker.fetch).toHaveBeenCalledTimes(1);
    const signal=worker.fetch.mock.calls[0][1].signal!;
    await vi.advanceTimersByTimeAsync(8000);
    expect(await repair).toMatchObject({ready:false,error:'timeout'});
    expect(signal.aborted).toBe(true);expect(worker.cache.put).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds the complete repair while retaining earlier verified repairs for a later retry',async()=>{
    vi.useFakeTimers();
    const worker=runtime(Object.keys(assets),async path=>{await new Promise(resolve=>setTimeout(resolve,7000));return new Response(assets[path]);});
    const repair=worker.message();await vi.advanceTimersByTimeAsync(30000);
    expect(await repair).toMatchObject({ready:false,error:'timeout',repaired:4});
    expect(worker.cache.put).toHaveBeenCalledTimes(4);
    expect(worker.fetch.mock.calls.at(-1)![1].signal!.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(7000);
    expect(worker.cache.put).toHaveBeenCalledTimes(4); // A late network response cannot write after timeout.
  });

  it('shares concurrent repair work and replies independently to each channel',async()=>{
    let release!:(response:Response)=>void;
    const worker=runtime(['/icon.svg'],()=>new Promise(resolve=>{release=resolve;}));
    const first=worker.message(),second=worker.message();
    await vi.waitFor(()=>expect(worker.fetch).toHaveBeenCalledTimes(1));
    release(new Response(assets['/icon.svg']));
    expect(await first).toMatchObject({ready:true,repaired:1});expect(await second).toMatchObject({ready:true,repaired:1});
    expect(worker.cache.put).toHaveBeenCalledTimes(2); // One verified asset plus its public fingerprint manifest.
  });

  it('does not serve a mismatched network document or intercept private API and access routes',async()=>{
    const worker=runtime(['/'],async()=>new Response('<html>Access sign in</html>'));
    await expect(worker.request('/round/selected','navigate')).rejects.toMatchObject({code:'build-mismatch'});
    expect(worker.request('/api/bootstrap')).toBeUndefined();expect(worker.request('/cdn-cgi/access/login')).toBeUndefined();
    expect(worker.request('/other-unversioned-asset')).toBeUndefined();
    expect(worker.cache.put).not.toHaveBeenCalled();
  });

  it('activates a verified update only when the requesting page is the sole open window and retains old shells',async()=>{
    const worker=runtime();
    expect(await worker.message('OPENNOCK_SHELL_ACTIVATE')).toMatchObject({type:'OPENNOCK_SHELL_ACTIVATE',activated:true});
    expect(worker.matchAll).toHaveBeenCalledWith({type:'window',includeUncontrolled:true});
    expect(worker.skipWaiting).toHaveBeenCalledTimes(1);
    let work:Promise<unknown>|undefined;
    worker.handlers.get('activate')!({waitUntil:promise=>{work=promise;}});await work;
    expect(worker.claim).not.toHaveBeenCalled();
    expect(worker.caches.delete).not.toHaveBeenCalled();
    expect(worker.indexedDB.deleteDatabase).not.toHaveBeenCalled();
  });

  it('declines update activation if another tab may have an active scoring session',async()=>{
    const worker=runtime();worker.windows.push({id:'other-window',type:'window'});
    expect(await worker.message('OPENNOCK_SHELL_ACTIVATE')).toMatchObject({activated:false});
    expect(worker.skipWaiting).not.toHaveBeenCalled();
  });

  it.each(['missing','changed'])('refuses a forced update after its cached app script is %s',async damage=>{
    const worker=runtime(),path='/assets/app-old.js';
    expect((await worker.message('OPENNOCK_SHELL_STATUS')).ready).toBe(true);
    if(damage==='missing')worker.entries.delete(path);
    else worker.entries.set(path,new Response('wrong version'));
    expect(await worker.message('OPENNOCK_SHELL_ACTIVATE')).toMatchObject({activated:false,error:'incomplete'});
    expect(worker.entries.has('/__opennock_forced_activation__')).toBe(false);
    expect(worker.skipWaiting).not.toHaveBeenCalled();
    expect(worker.fetch).not.toHaveBeenCalled();
    expect(worker.caches.delete).not.toHaveBeenCalled();
    expect(worker.indexedDB.open).not.toHaveBeenCalled();
  });

  it('preserves normal lifecycle cleanup when an update waits for old clients to close',async()=>{
    const worker=runtime();let work:Promise<unknown>|undefined;
    worker.handlers.get('activate')!({waitUntil:promise=>{work=promise;}});await work;
    expect(worker.caches.delete).toHaveBeenCalledWith('opennock-shell-newer');
    expect(worker.claim).toHaveBeenCalledTimes(1);
    expect(worker.indexedDB.open).not.toHaveBeenCalled();expect(worker.indexedDB.deleteDatabase).not.toHaveBeenCalled();
  });

  it('keeps forced activation intent in CacheStorage across a fresh worker global',async()=>{
    const worker=runtime();
    expect(await worker.message('OPENNOCK_SHELL_ACTIVATE')).toMatchObject({activated:true});
    expect(worker.entries.has('/__opennock_forced_activation__')).toBe(true);
    worker.restart(); // A new ServiceWorkerGlobalScope has no in-memory activation state.
    let work:Promise<unknown>|undefined;
    worker.handlers.get('activate')!({waitUntil:promise=>{work=promise;}});await work;
    expect(worker.claim).not.toHaveBeenCalled();expect(worker.caches.delete).not.toHaveBeenCalled();
  });

  it('serves only old fingerprinted assets from a previous verified cache',async()=>{
    const worker=runtime();
    const path='/assets/app-old-ABCDEF12.js',body='globalThis.oldShell=true;';
    worker.seedPreviousCache('opennock-shell-previous',{[path]:body,'/old-index.html':'<html>old</html>'});
    const response=await worker.request(path);
    expect(await response!.text()).toBe(body);
    expect(worker.request('/old-index.html')).toBeUndefined();
    expect(worker.request('/api/private-record')).toBeUndefined();

    worker.corruptPreviousCache('opennock-shell-previous',path,'corrupted old asset');
    const unverified=await worker.request(path);
    expect(await unverified!.text()).not.toBe('corrupted old asset');
  });
});

it('gives a changed browser policy or file its own shell',()=>{
  const files=Object.entries(assets),version=shellVersion(files,"default-src 'self'");
  expect(version).toMatch(/^[a-f0-9]{20}$/);
  expect(shellVersion(files,"default-src 'self'")).toBe(version);
  expect(shellVersion(files,"default-src 'none'")).not.toBe(version);
  expect(shellVersion([...files.slice(1),['/','changed']],"default-src 'self'")).not.toBe(version);
});
