import {readdir,readFile,writeFile,rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// The plugin can copy environment-specific development secrets beside any named Worker.
// Only generated output is traversed; secrets remain in the private source environment.
async function removeDevelopmentSecrets(directory){
  for(const entry of await readdir(directory,{withFileTypes:true})){
    const path=join(directory,entry.name);
    if(entry.isDirectory())await removeDevelopmentSecrets(path);
    else if(/^\.(?:dev\.vars|env)(?:\.|$)/.test(entry.name))await rm(path,{force:true});
  }
}
async function assets(root,dir){
  const result=[];
  for(const entry of await readdir(join(root,dir),{withFileTypes:true})){
    const path=join(dir,entry.name);
    if(entry.isDirectory())result.push(...await assets(root,path));
    else if(!path.endsWith('.map'))result.push('/'+path);
  }
  return result;
}
export function createOfflineWorker(version,shell,fingerprints){
return `const CACHE=${JSON.stringify('opennock-shell-'+version)};
const SHELL=${JSON.stringify(shell)};
const FINGERPRINTS=${JSON.stringify(fingerprints)};
const FORCED_ACTIVATION_KEY='/__opennock_forced_activation__';
const FINGERPRINTS_KEY='/__opennock_shell_fingerprints__';
const ASSET_TIMEOUT=8000,REPAIR_TIMEOUT=30000;
const failure=code=>Object.assign(new Error(code),{code});
async function verified(response,path){
  if(!response||!response.ok||response.redirected||response.type==='opaque'||response.type==='opaqueredirect')throw failure('unavailable');
  const bytes=await response.clone().arrayBuffer();
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
  if(hash!==FINGERPRINTS[path])throw failure('build-mismatch');
  return response;
}
async function fetchVerified(path,parentSignal){
  const controller=new AbortController();let rejectDeadline;
  const deadline=new Promise((_,reject)=>{rejectDeadline=reject;});
  const abort=()=>{controller.abort();rejectDeadline(failure('timeout'));};
  const timer=setTimeout(abort,ASSET_TIMEOUT);
  parentSignal?.addEventListener('abort',abort,{once:true});
  if(parentSignal?.aborted)abort();
  try{
    return await Promise.race([deadline,(async()=>{
      // A captive portal, Access redirect or a newer app must never become this build's shell.
      const response=await fetch(path,{redirect:'error',credentials:'same-origin',cache:'reload',signal:controller.signal});
      await verified(response,path);
      if(controller.signal.aborted)throw failure('timeout');
      return response;
    })()]);
  }finally{clearTimeout(timer);parentSignal?.removeEventListener('abort',abort);}
}
async function completeShell(){
  if(!await caches.has(CACHE))return false;
  const cache=await caches.open(CACHE);
  try{await Promise.all(SHELL.map(async path=>verified(await cache.match(path),path)));return true;}
  catch{return false;}
}
async function previousVerifiedAsset(path){
  if(!/^\\/assets\\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9]+$/.test(path))return undefined;
  const keys=await caches.keys();
  for(const key of keys){
    if(!key.startsWith('opennock-shell-')||key===CACHE)continue;
    const cache=await caches.open(key);
    const manifestResponse=await cache.match(FINGERPRINTS_KEY);
    if(!manifestResponse)continue;
    let manifest;
    try{manifest=await manifestResponse.json();}catch{continue;}
    const expected=manifest?.[path];
    if(typeof expected!=='string'||! /^[a-f0-9]{64}$/.test(expected))continue;
    const response=await cache.match(path);
    try{if(response&&await verifiedAgainst(response,expected))return response;}catch{}
  }
  return undefined;
}
async function verifiedAgainst(response,expected){
  if(!response||!response.ok||response.redirected||response.type==='opaque'||response.type==='opaqueredirect')return false;
  const bytes=await response.clone().arrayBuffer();
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
  return hash===expected;
}
let repairInFlight;
function repairShell(){
  if(repairInFlight)return repairInFlight;
  const controller=new AbortController();let rejectDeadline,repaired=0;
  const deadline=new Promise((_,reject)=>{rejectDeadline=reject;});
  const timer=setTimeout(()=>{controller.abort();rejectDeadline(failure('timeout'));},REPAIR_TIMEOUT);
  const work=(async()=>{
    const cache=await caches.open(CACHE);
    for(const path of SHELL){
      if(controller.signal.aborted)throw failure('timeout');
      try{await verified(await cache.match(path),path);continue;}catch{}
      const response=await fetchVerified(path,controller.signal);
      if(controller.signal.aborted)throw failure('timeout');
      await cache.put(path,response);repaired++;
    }
    if(controller.signal.aborted)throw failure('timeout');
    if(!await completeShell())throw failure('storage');
    await cache.put(FINGERPRINTS_KEY,new Response(JSON.stringify(FINGERPRINTS),{headers:{'Content-Type':'application/json'}}));
    return {ready:true,repaired};
  })();
  repairInFlight=Promise.race([work,deadline])
    .catch(error=>({ready:false,repaired,error:['timeout','build-mismatch','unavailable'].includes(error?.code)?error.code:'unavailable'}))
    .finally(()=>{clearTimeout(timer);repairInFlight=undefined;});
  return repairInFlight;
}
self.addEventListener('install',event=>{
  event.waitUntil(repairShell().then(result=>{if(!result.ready)throw failure(result.error||'unavailable');}));
});
self.addEventListener('activate',event=>{
  event.waitUntil((async()=>{
    const cache=await caches.open(CACHE);
    if(await cache.match(FORCED_ACTIVATION_KEY)){
      // The explicit requester reloads after activation. Other tabs keep their old controller and shell.
      return;
    }
    // With no forced request, activation follows the browser's all-clients-closed lifecycle.
    const keys=await caches.keys();
    await Promise.all(keys.filter(key=>key.startsWith('opennock-shell-')&&key!==CACHE).map(key=>caches.delete(key)));
    await self.clients.claim();
  })());
});
self.addEventListener('message',event=>{
  const type=event.data?.type;
  if(type==='OPENNOCK_SHELL_ACTIVATE'&&event.ports[0]){
    const reply=(activated,error)=>{try{event.ports[0].postMessage({type,activated,...(error?{error}:{})});}finally{event.ports[0].close();}};
    event.waitUntil((async()=>{
      // Cache eviction or corruption can happen after installation. Recheck
      // the bytes, then count the windows after the potentially long read.
      if(!await completeShell().catch(()=>false))return reply(false,'incomplete');
      const windows=await self.clients.matchAll({type:'window',includeUncontrolled:true});
      const safe=windows.length===1&&windows[0].id===event.source?.id&&event.source?.type==='window';
      if(safe){
        const cache=await caches.open(CACHE);
        await cache.put(FORCED_ACTIVATION_KEY,new Response('forced',{headers:{'Content-Type':'text/plain'}}));
        await self.skipWaiting();
      }
      reply(safe);
    })().catch(()=>reply(false)));
    return;
  }
  if(!['OPENNOCK_SHELL_STATUS','OPENNOCK_SHELL_REPAIR'].includes(type)||!event.ports[0])return;
  const reply=result=>{try{event.ports[0].postMessage({type,...result,version:CACHE});}finally{event.ports[0].close();}};
  event.waitUntil((async()=>{
    reply(type==='OPENNOCK_SHELL_REPAIR'?await repairShell():{ready:await completeShell()});
  })().catch(()=>{try{reply({ready:false,error:'unavailable'});}catch{}}));
});
self.addEventListener('fetch',event=>{
  const request=event.request,url=new URL(request.url);
  if(request.method!=='GET'||url.origin!==self.location.origin||url.pathname.startsWith('/api/')||url.pathname.startsWith('/cdn-cgi/')||url.pathname.startsWith('/licenses/'))return;
  if(request.mode==='navigate'){
    // A running installed shell and its cached chunks stay at the same build.
    event.respondWith(caches.open(CACHE).then(cache=>cache.match('/')).then(cached=>cached||fetchVerified('/')));
    return;
  }
  if(SHELL.includes(url.pathname)){
    event.respondWith(caches.open(CACHE).then(cache=>cache.match(url.pathname)).then(cached=>cached||fetchVerified(url.pathname)));
    return;
  }
  if(/^\\/assets\\/[A-Za-z0-9._-]+-[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9]+$/.test(url.pathname))event.respondWith(previousVerifiedAsset(url.pathname).then(cached=>cached||fetch(request)));
});
`;
}

/** Installed shells keep their stored headers, so the policy counts as content. */
export function shellVersion(files,policy){
  const digest=createHash('sha256').update(policy);
  for(const [file,bytes] of files)digest.update(file).update(bytes);
  return digest.digest('hex').slice(0,20);
}

async function buildOffline(){
  const root=fileURLToPath(new URL('../dist/client/',import.meta.url));
  await removeDevelopmentSecrets(fileURLToPath(new URL('../dist/',import.meta.url)));
  const files=['/index.html','/icon.svg','/manifest.webmanifest',...await assets(root,'assets')].sort();
  const policy=await readFile(new URL('../src/server/content-security-policy.json',import.meta.url));
  const contents=[],fingerprints={};
  for(const file of files){
    const bytes=await readFile(join(root,file));
    contents.push([file,bytes]);
    fingerprints[file==='/index.html'?'/':file]=createHash('sha256').update(bytes).digest('hex');
  }
  const version=shellVersion(contents,policy),shell=files.map(file=>file==='/index.html'?'/':file);
  await writeFile(join(root,'sw.js'),createOfflineWorker(version,shell,fingerprints));
  await writeFile(join(root,'offline-build.json'),JSON.stringify({version,files:shell},null,2)+'\n');
  console.log(`Offline shell ${version}: ${shell.length} static assets. Private API responses are never cached.`);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))await buildOffline();
