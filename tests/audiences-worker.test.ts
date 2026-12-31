import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';

it('shares materialized audience values across real Worker requests without sharing request-owned I/O',async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 const bundled=await build({stdin:{contents:`import {readAudienceResponse} from './src/server/audiences.ts';
 import {ProjectionResources} from './src/server/projection-resources.ts';
 const resources=new ProjectionResources();
 let holdLookup=false;
 export default {async fetch(request,env){
  try{
   const url=new URL(request.url);
   if(url.pathname==='/__hold'){
    holdLookup=url.searchParams.get('held')==='true';
    return new Response(null,{status:204});
   }
   if(url.pathname==='/__stats')return Response.json(resources.stats(env.DB));
   const cache={
    async match(r){
     // Hold the real cache lookup before the builder can publish a ready value.
     // Each timer stays in its originating Worker request.
     while(holdLookup)await new Promise(resolve=>setTimeout(resolve,10));
     return caches.default.match(r);
    },
    put:(r,response)=>caches.default.put(r,response),
   };
   const selected=url.searchParams.has('fresh-handle')?{...env,DB:new Proxy(env.DB,{get(target,key){const value=target[key];return typeof value==='function'?value.bind(target):value;}})}:env;
   const result=await readAudienceResponse(selected,{token:'synthetic-worker-audience'},undefined,request.headers.get('If-None-Match')??undefined,{resources,sharedCache:cache});
   return new Response(result.body,{status:result.status,headers:{ETag:result.etag,'X-Projection':result.projection}});
  }catch(error){return new Response(String(error),{status:error.status??500});}
 }};`,resolveDir:root,sourcefile:'audience-runtime.ts'},bundle:true,write:false,format:'esm',platform:'neutral',conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0].text,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],bindings:{BETTER_AUTH_SECRET:'synthetic-runtime-secret'.repeat(3),BUILD_ID:'runtime-regression'}}));
 const hold=(held:boolean)=>mf.dispatchFetch(`http://runtime.test/__hold?held=${held}`,{method:'POST'});
 const stats=async()=>await (await mf.dispatchFetch('http://runtime.test/__stats')).json() as {builds:number;waiters:number};
 let pending:ReturnType<typeof mf.dispatchFetch>[]=[];
 try{
  const db=await mf.getD1Database('DB');
  const migration=readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8').replace(/^--.*$/gm,'');
  await db.batch(migration.split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>db.prepare(sql)));
  const sample=createSampleData('runtime'),preset={...sample.presets[0],ends:2,arrowsPerEnd:1,recordPolicy:'single'};
  const event={...sample.events[0],id:'runtime-event',presetId:preset.id,presetVersion:preset.version,status:'active',recordPolicy:'single',spectatorLive:true,spectatorIdentity:'numbers',publicToken:'synthetic-worker-audience',audience:{spectatorSharing:true,venueSharing:false,participantPublished:false,spectatorPublished:false,venuePublished:false,pageSize:8,dwellSeconds:10,reducedMotion:false}};
  const round={id:event.id,eventId:event.id,name:'First round',ordinal:1,presetId:preset.id,presetVersion:preset.version,status:'open',policyDeclarations:[{id:'initial',policy:'single',kind:'initial',scope:'whole-round',actorId:'owner',effectiveAt:'2026-11-21T10:00:00.000Z'}]};
  const records=[['events',event.id,event],['presets',`${preset.id}@${preset.version}`,preset],['rounds',round.id,round]] as const;
  await db.batch(records.map(([collection,id,body])=>db.prepare('INSERT INTO aggregates(generation,collection,id,version,event_id,body) VALUES(1,?,?,1,?,?)').bind(collection,id,collection==='presets'?null:event.id,JSON.stringify(body))));
  const projections:string[]=[];
  for(let wave=0;wave<8;wave++){
   await db.prepare('UPDATE site SET revision=revision+1 WHERE id=1').run();
   expect((await hold(true)).status).toBe(204);
   const request=()=>mf.dispatchFetch('http://runtime.test/results');
   pending=[request()];
   await expect.poll(async()=>(await stats()).builds,{interval:10,timeout:1500}).toBe(1);
   pending.push(...Array.from({length:49},request));
   await expect.poll(async()=>(await stats()).waiters,{interval:10,timeout:1500}).toBeGreaterThan(0);
   expect((await hold(false)).status).toBe(204);
   const replies=await Promise.all(pending.map(async reply=>{
    const response=await reply,text=await response.text();
    expect(response.status,text).toBe(200);
    projections.push(response.headers.get('X-Projection')!);
    return {body:JSON.parse(text),etag:response.headers.get('ETag')!};
   }));
   pending=[];
   expect(new Set(replies.map(reply=>reply.etag)).size).toBe(1);expect(replies.every(reply=>reply.body.revision===wave+1)).toBe(true);
   const native=await mf.dispatchFetch('http://runtime.test/results?fresh-handle');expect(native.status).toBe(200);expect(native.headers.get('X-Projection')).toBe('edge-hit');expect((await native.json() as {revision:number}).revision).toBe(wave+1);
   const unchanged=await mf.dispatchFetch('http://runtime.test/results',{headers:{'If-None-Match':replies[0].etag}});expect(unchanged.status).toBe(304);expect(await unchanged.text()).toBe('');
  }
  expect(projections).toContain('shared');expect(projections.filter(value=>value==='built')).toHaveLength(8);
  await db.prepare("UPDATE aggregates SET body=json_set(body,'$.audience.spectatorSharing',json('false')),version=version+1 WHERE collection='events'").run();
  expect((await mf.dispatchFetch('http://runtime.test/results')).status).toBe(404);
 }finally{
  try{await hold(false);await Promise.allSettled(pending);}
  finally{await mf.dispose();}
 }
},20000);

it('bounds two real Worker workspaces independently, including followers, ready values and an actual HTTP client disconnect',async()=>{
 const root=fileURLToPath(new URL('../',import.meta.url));
 const bundled=await build({stdin:{contents:`import {readAudienceResponse} from './src/server/audiences.ts';
 import {ProjectionResources} from './src/server/projection-resources.ts';
 const resources=new ProjectionResources({builds:4,workspaceBuilds:1,waiters:3,workspaceWaiters:2});
 // These test-only controls share plain data. Each timer and all D1 I/O stay in
 // the originating request; no promise, Response or stream crosses requests.
 const holds={A:{match:false,put:false},B:{match:false,put:false}};
 const counts={A:{matches:0,puts:0,aborts:0,completed:0},B:{matches:0,puts:0,aborts:0,completed:0}};
 const snapshot=env=>({global:resources.stats(),A:resources.stats(env.DB_A),B:resources.stats(env.DB_B),counts});
 async function delay(scope,phase){
  const until=Date.now()+5000;
  while(holds[scope][phase]){
   if(Date.now()>until)throw new Error('Synthetic cache hold was not released.');
   await new Promise(resolve=>setTimeout(resolve,10));
  }
 }
 export default {async fetch(request,env){
  const url=new URL(request.url);
  if(url.pathname==='/__stats')return Response.json(snapshot(env));
  if(url.pathname==='/__hold'){
   const {scope,phase,held}=await request.json();holds[scope][phase]=held;
   return Response.json(snapshot(env));
  }
  const scope=url.pathname==='/A'?'A':'B',db=scope==='A'?env.DB_A:env.DB_B;
  const abort=()=>counts[scope].aborts++;request.signal.addEventListener('abort',abort,{once:true});
  try{
   const cache={async match(){counts[scope].matches++;await delay(scope,'match');return undefined;},async put(){counts[scope].puts++;await delay(scope,'put');}};
   const result=await readAudienceResponse({...env,DB:db},{token:'synthetic-shared-token',round:url.searchParams.get('round')??undefined},undefined,request.headers.get('If-None-Match')??undefined,{resources,sharedCache:cache,signal:request.signal});
   return new Response(result.body,{status:result.status,headers:{ETag:result.etag,'X-Projection':result.projection}});
  }catch(error){
   return new Response(error.message??String(error),{status:error.status??500,headers:error.retryAfterSeconds?{'Retry-After':String(error.retryAfterSeconds),'X-Pressure':error.reason}:undefined});
  }finally{counts[scope].completed++;request.signal.removeEventListener('abort',abort);}
 }};`,resolveDir:root,sourcefile:'audience-fairness-runtime.ts'},bundle:true,write:false,format:'esm',platform:'neutral',conditions:['workerd','worker','browser'],external:['node:*','cloudflare:*'],target:'es2022'});
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundled.outputFiles[0].text,host:'127.0.0.1',port:0,compatibilityDate:'2026-11-19',compatibilityFlags:['nodejs_compat'],d1Databases:['DB_A','DB_B'],bindings:{BETTER_AUTH_SECRET:'synthetic-fairness-secret'.repeat(3),BUILD_ID:'fairness-regression'}}));
 type Resources={entries:number;bytes:number;builds:number;waiters:number};
 type Snapshot={global:Resources;A:Resources;B:Resources;counts:Record<'A'|'B',{matches:number;puts:number;aborts:number;completed:number}>};
 const pending:Promise<unknown>[]=[];
 try{
  const migration=readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8').replace(/^--.*$/gm,'');
  for(const scope of ['A','B'] as const){
   const db=await mf.getD1Database(`DB_${scope}`);
   await db.batch(migration.split(';').map(sql=>sql.trim()).filter(Boolean).map(sql=>db.prepare(sql)));
   const sample=createSampleData('fairness'),preset={...sample.presets[0],ends:2,arrowsPerEnd:1,recordPolicy:'single'};
   const event={...sample.events[0],id:'shared-event-id',name:`Synthetic workspace ${scope}`,presetId:preset.id,presetVersion:preset.version,status:'active',recordPolicy:'single',spectatorLive:true,spectatorIdentity:'numbers',publicToken:'synthetic-shared-token',audience:{spectatorSharing:true,venueSharing:false,participantPublished:false,spectatorPublished:false,venuePublished:false,pageSize:8,dwellSeconds:10,reducedMotion:false}};
   const rounds=Array.from({length:7},(_,index)=>({id:`round-${index+1}`,eventId:event.id,name:`Round ${index+1}`,ordinal:index+1,presetId:preset.id,presetVersion:preset.version,status:'open',policyDeclarations:[{id:'initial',policy:'single',kind:'initial',scope:'whole-round',actorId:'owner',effectiveAt:'2026-11-21T10:00:00.000Z'}]}));
   const records:[string,string,unknown][]=[['events',event.id,event],['presets',`${preset.id}@${preset.version}`,preset],...rounds.map(round=>['rounds',round.id,round] as [string,string,unknown])];
   await db.batch(records.map(([collection,id,body])=>db.prepare('INSERT INTO aggregates(generation,collection,id,version,event_id,body) VALUES(1,?,?,1,?,?)').bind(collection,id,collection==='presets'?null:event.id,JSON.stringify(body))));
  }
  const origin=(await mf.ready).origin;
  const stats=async()=>await (await fetch(`${origin}/__stats`)).json() as Snapshot;
  const hold=async(scope:'A'|'B',phase:'match'|'put',held:boolean)=>{const response=await fetch(`${origin}/__hold`,{method:'POST',body:JSON.stringify({scope,phase,held})});expect(response.status).toBe(200);await response.text();};
  const get=(scope:'A'|'B',round:number,headers?:Record<string,string>)=>fetch(`${origin}/${scope}?round=round-${round}`,{headers});
  const start=(scope:'A'|'B',round:number)=>{const request=get(scope,round);pending.push(request);return request;};
  const successful=async(response:Response,scope:'A'|'B',projection:string)=>{
   const text=await response.text();expect(response.status,text).toBe(200);expect(response.headers.get('X-Projection')).toBe(projection);
   expect(JSON.parse(text)).toMatchObject({generation:1,revision:0,event:{name:`Synthetic workspace ${scope}`}});
   return response.headers.get('ETag')!;
  };
  const busy=async(response:Response,reason:string)=>{expect(response.status,await response.text()).toBe(503);expect(response.headers.get('Retry-After')).toBe('2');expect(response.headers.get('X-Pressure')).toBe(reason);};
  const aTag=await successful(await get('A',1),'A','built'),bTag=await successful(await get('B',1),'B','built');
  expect(aTag).not.toBe(bTag);

  await hold('A','match',true);
  const owner=start('A',2);
  await expect.poll(async()=>(await stats()).A.builds,{interval:10,timeout:1500}).toBe(1);
  // A's occupied workspace permit must not consume B's allowance, even with
  // the same event, round and public-token strings in both physical databases.
  await successful(await get('B',2),'B','built');await successful(await get('B',2),'B','hit');
  await busy(await get('A',3),'workspace-builds');
  const unchanged=await get('A',1,{'If-None-Match':aTag});expect(unchanged.status).toBe(304);expect(await unchanged.text()).toBe('');
  await successful(await get('A',1),'A','hit');
  const followers=[start('A',2),start('A',2)];
  await expect.poll(async()=>(await stats()).A.waiters,{interval:10,timeout:1000}).toBe(2);
  await busy(await get('A',2),'workspace-waiters');
  expect(await stats()).toMatchObject({global:{builds:1,waiters:2},A:{builds:1,waiters:2},B:{builds:0,waiters:0}});
  await hold('A','match',false);
  await successful(await owner,'A','built');
  for(const follower of followers)await successful(await follower,'A','shared');
  expect(await stats()).toMatchObject({global:{builds:0,waiters:0},A:{builds:0,waiters:0}});
  await successful(await get('A',3),'A','built');

  // A materialized value may be served while its originating request still
  // owns a delayed optional cache write; the builder permit must stay occupied.
  await hold('A','put',true);
  const publishedOwner=start('A',4);
  await expect.poll(async()=>(await stats()).counts.A.puts,{interval:10,timeout:1500}).toBe(4);
  expect((await stats()).A.builds).toBe(1);
  const publishedTag=await successful(await get('A',4),'A','hit');
  const publishedUnchanged=await get('A',4,{'If-None-Match':publishedTag});expect(publishedUnchanged.status).toBe(304);expect(await publishedUnchanged.text()).toBe('');
  await busy(await get('A',5),'workspace-builds');
  await successful(await get('B',1),'B','hit');
  const bUnchanged=await get('B',1,{'If-None-Match':bTag});expect(bUnchanged.status).toBe(304);expect(await bUnchanged.text()).toBe('');
  expect((await stats()).A.builds).toBe(1);
  await hold('A','put',false);await successful(await publishedOwner,'A','built');
  await successful(await get('A',5),'A','built');

  // This is a real HTTP client abort, not a test-created Worker signal. Local
  // Workerd may not expose transport disconnects through Request.signal; the
  // diagnostic below reports that limitation instead of claiming cancellation.
  await hold('A','match',true);
  const beforeAbort=await stats(),controller=new AbortController();
  const disconnected=fetch(`${origin}/A?round=round-6`,{signal:controller.signal}).then(()=>({aborted:false}),error=>({aborted:error instanceof Error&&error.name==='AbortError'}));pending.push(disconnected);
  await expect.poll(async()=>(await stats()).counts.A.matches,{interval:10,timeout:1500}).toBe(beforeAbort.counts.A.matches+1);
  expect((await stats()).A.builds).toBe(1);controller.abort();expect(await disconnected).toEqual({aborted:true});
  const duringAbort=await stats();
  expect(duringAbort.A.builds).toBe(1);
  await busy(await get('A',7),'workspace-builds');await successful(await get('B',2),'B','hit');
  await hold('A','match',false);
  await expect.poll(async()=>(await stats()).global.builds,{interval:10,timeout:2000}).toBe(0);
  const afterAbort=await stats();expect(afterAbort.global.waiters).toBe(0);
  console.info(`Actual audience HTTP client abort: Worker Request.signal observed=${afterAbort.counts.A.aborts>beforeAbort.counts.A.aborts}; builder released after its request-owned cache work settled.`);
  await successful(await get('A',7),'A','built');
  expect(await stats()).toMatchObject({global:{builds:0,waiters:0},A:{builds:0,waiters:0},B:{builds:0,waiters:0}});
 }finally{
  // Release test-local holds even when an assertion fails, then let originating
  // requests settle before destroying the isolated runtime and its two D1s.
  const origin=(await mf.ready).origin;
  await Promise.allSettled((['A','B'] as const).flatMap(scope=>(['match','put'] as const).map(phase=>fetch(`${origin}/__hold`,{method:'POST',body:JSON.stringify({scope,phase,held:false})}).then(response=>response.text()))));
  await Promise.allSettled(pending);await mf.dispose();
 }
},20000);
