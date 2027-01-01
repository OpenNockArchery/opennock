import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer,request} from 'node:http';
import {expect,type Locator,type Page} from '@playwright/test';
import {createOfflineWorker} from '../../scripts/build-offline.mjs';
import {createSampleData} from '../../src/domain/seed';
import type {Bootstrap,Grant} from '../../src/domain/types';
import {test} from '../empty-workspace';
import {owner,withMobileOwner} from '../mobile/owner-fixture';
import {submitOnlineAuthentication} from '../auth-browser';

test.use({serviceWorkers:'allow',trace:'off',screenshot:'off',video:'off',actionTimeout:16000});

// Two subsequent releases of the real app, differing only in a public HTML
// marker. The generated worker verifies every production asset on installation.
async function releases(origin:string){
 const upstream=new URL(origin);
 if(upstream.protocol!=='http:'||upstream.hostname!=='localhost'||!upstream.port)throw Error('Expected the isolated test Worker.');
 const root=new URL('../../dist/client/',import.meta.url);
 const {files}=JSON.parse(await readFile(new URL('offline-build.json',root),'utf8')) as {files:string[]};
 const html=await readFile(new URL('index.html',root),'utf8');
 const hash=(bytes:string|Buffer)=>createHash('sha256').update(bytes).digest('hex');
 const hashes:Record<string,string>={};
 for(const path of files)if(path!=='/')hashes[path]=hash(await readFile(new URL(path.slice(1),root)));
 function release(name:string){
  const body=html.replace('<html ','<html data-release="'+name+'" ');
  return {body,worker:createOfflineWorker(name,files,{...hashes,'/':hash(body)})};
 }
 const state={origin:'',offline:false,build:undefined as ReturnType<typeof release>|undefined,sessionGate:undefined as Promise<void>|undefined};
 // A loopback gateway also stops worker-initiated traffic in browsers where
 // tab routing or offline emulation alone cannot intercept it.
 const server=createServer(async(req,res)=>{
  if(state.offline){res.destroy();return;}
  const path=req.url??'/';
  if(state.build&&(path==='/'||path==='/sw.js')){
   res.writeHead(200,{'cache-control':'no-store','content-type':path==='/'?'text/html; charset=utf-8':'text/javascript'});
   res.end(path==='/'?state.build.body:state.build.worker);
   return;
  }
  if(path==='/api/session'&&state.sessionGate)await state.sessionGate;
  if(res.destroyed||state.offline){res.destroy();return;}
  const headers={...req.headers,host:upstream.host};
  if(headers.origin===state.origin)headers.origin=upstream.origin;
  const relay=request(upstream,{method:req.method,path,headers},reply=>{
   res.writeHead(reply.statusCode??502,reply.headers);
   reply.on('error',()=>res.destroy());
   reply.pipe(res);
  });
  relay.on('error',()=>res.destroy());
  res.on('close',()=>relay.destroy());
  req.pipe(relay);
 });
 await new Promise<void>((resolve,reject)=>{
  server.once('error',reject);
  server.listen(0,'127.0.0.1',resolve);
 });
 const bound=server.address();
 if(!bound||typeof bound==='string')throw Error('Missing loopback address.');
 state.origin='http://localhost:'+bound.port;
 return {state,release,close:async()=>{
  await new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();});
 }};
}

async function pending(page:Page){
 return page.evaluate(()=>new Promise<number>((resolve,reject)=>{
  const open=indexedDB.open('opennock-private-v1');
  open.onerror=()=>reject(open.error);
  open.onsuccess=()=>{
   const db=open.result,tx=db.transaction('operations','readonly'),count=tx.objectStore('operations').count();
   tx.oncomplete=()=>{db.close();resolve(count.result);};
   tx.onabort=()=>{db.close();reject(tx.error);};
  };
 }));
}

function forced(page:Page,release:string){
 return page.evaluate(async cacheName=>{
  if(!await caches.has(cacheName))throw Error('Missing release cache');
  return !!await (await caches.open(cacheName)).match('/__opennock_forced_activation__');
 },'opennock-shell-'+release);
}

async function waiting(page:Page){
 // Ask the actual waiting worker to verify its cache. A controller switch or
 // a page reload during this check is a failure, even if the scores survived.
 const version=await page.evaluate(async()=>{
  const registration=await navigator.serviceWorker.ready,worker=registration.waiting;
  if(!worker)return null;
  const channel=new MessageChannel();
  const reply=await new Promise<string|null>(resolve=>{
   const timer=setTimeout(()=>resolve(null),5000);
   channel.port1.onmessage=({data})=>{clearTimeout(timer);resolve(data.ready?data.version:null);};
   worker.postMessage({type:'OPENNOCK_SHELL_STATUS'},[channel.port2]);
  });
  channel.port1.close();
  return worker.state==='installed'&&registration.waiting===worker?reply:null;
 });
 expect(version).toBe('opennock-shell-next');
}

test('a waiting update preserves real offline scoring through unlock and the last window closing',async({page,context,emptyOrigin,hasTouch})=>{
 const {state,release,close}=await releases(emptyOrigin);
 const network=async(online:boolean)=>{state.offline=!online;await context.setOffline(!online);};
 const press=(control:Locator)=>hasTouch?control.tap():control.click();
 try{
  await withMobileOwner(emptyOrigin,async client=>{
   const read=async()=>{
    const response=await client.get('/api/bootstrap');
    expect(response.status()).toBe(200);
    return await response.json() as Bootstrap;
   };
   const {user}=await read(),sample=createSampleData(crypto.randomUUID());
   const [event]=sample.events,[entry]=sample.entries;
   const grant:Grant={id:crypto.randomUUID(),eventId:event.id,userId:user.id,keeperId:user.id,keeperName:user.name,
    slot:'A',mode:'digital',actions:['score'],entryIds:[entry.id],expiresAt:new Date(Date.now()+86400000).toISOString(),revoked:false};
   const setup={presets:sample.presets[0],events:{...event,status:'active'},lanes:sample.lanes[0],
    groups:{...sample.groups[0],entryIds:[],name:'Group 1'},people:sample.people[0],entries:entry,grants:grant};
   for(const [collection,item] of Object.entries(setup)){
    const response=await client.post('/api/admin/'+collection,{headers:{Origin:emptyOrigin},data:{item}});
    expect(response.status(),collection).toBe(200);
   }
   const password=()=>page.getByLabel('Password',{exact:true});
   const marks=()=>page.getByLabel('Current end marks').getByRole('button');
   const status=()=>page.getByRole('status',{name:'Current end save status'});
   const signOut=()=>press(page.getByRole('button',{name:'Lock and sign out'}));
   async function signIn(){
    await page.getByLabel('Email',{exact:true}).fill(owner.email);
    await password().fill(owner.password);
    await submitOnlineAuthentication(page,'Sign in',false,hasTouch);
    const open=page.getByRole('button',{name:/^(Open|Resume) scoring$/}),heading=page.locator('.score-card h2');
    await expect(open.or(heading)).toBeVisible();
    if(await open.isVisible())await press(open);
    await expect(heading).toHaveText(entry.name);
   }
   async function arrow(symbol:string,sorted:string[]){
    await press(page.getByRole('group',{name:'Arrow value keypad'}).getByRole('button',{name:symbol,exact:true}));
    await expect(marks()).toHaveText(sorted);
    await expect(status()).toContainText('Saved on this device');
    expect(await pending(page)).toBe(sorted.length);
   }
   // Firefox can reload the signed-out page before update() resolves.
   // Trigger the check here and verify the actual worker and release below.
   const checkUpdate=()=>page.evaluate(async()=>{
    const registration=await navigator.serviceWorker.ready;
    void registration.update();
   });
   await page.goto(state.origin);
   await signIn();
   await press(page.locator('.connection'));
   const shell=page.getByRole('status',{name:'Offline preparation'});
   await expect(shell).toContainText('Ready to work offline');
   state.build=release('next');
   // A check already under way can finish with the old build, so ask again.
   await expect(async()=>{await checkUpdate();await expect(shell).toContainText('An update is waiting',{timeout:1000});}).toPass({timeout:20000});
   await waiting(page);
   await press(page.getByRole('button',{name:'Close device status'}));

   await network(false);
   await arrow('9',['9']);
   await page.reload();
   await expect(password()).toBeVisible();
   await expect(page.getByText(entry.name,{exact:true})).toHaveCount(0);
   await waiting(page);
   await signIn();
   await expect(marks()).toHaveText(['9']);
   await arrow('7',['7','9']);
   await signOut();
   await expect(password()).toBeVisible();
   // Model the connectivity event that a browser can miss after waking.
   // The device must finish signing out before the usual 30-second retry.
   await page.evaluate(()=>window.addEventListener('online',e=>e.stopImmediatePropagation(),{capture:true,once:true}));
   const logout=page.waitForResponse(res=>res.url()===state.origin+'/api/logout'&&res.ok(),{timeout:10000});
   await network(true);
   await logout;
   await expect.poll(()=>page.evaluate(()=>localStorage.getItem('opennock.lock.v1')===null)).toBe(true);
   expect((await page.request.get(state.origin+'/api/bootstrap')).status()).toBe(401);

   // A cold, signed-out page still holds someone’s queued scores. Delay
   // session discovery to exercise both the opening screen and the login.
   let resume!:()=>void;
   state.sessionGate=new Promise<void>(resolve=>{resume=resolve;});
   try{
    await page.reload();
    await expect(page.getByText('Opening Open Nock…')).toBeVisible();
    await waiting(page);
   }finally{resume();state.sessionGate=undefined;}
   await expect(password()).toBeVisible();
   expect(await pending(page)).toBe(2);
   await waiting(page);
   expect((await read()).scores).toEqual([]);

   // With no window left, activation belongs to the browser. Reopen the
   // actual updated shell without a network or a server session.
   await network(false);
   await page.close();
   page=await context.newPage();
   await page.goto(state.origin);
   await expect(page.locator('html')).toHaveAttribute('data-release','next');
   await expect(password()).toBeVisible();
   expect(await forced(page,'next')).toBe(false);
   await page.getByLabel('Email',{exact:true}).fill(owner.email);
   await password().fill('Incorrect synthetic local password');
   await press(page.getByRole('button',{name:'Sign in',exact:true}));
   await expect(page.getByRole('alert')).toContainText(/password/i);
   await expect(page.getByText(entry.name,{exact:true})).toHaveCount(0);
   await expect(page.locator('.topbar')).toHaveCount(0);
   expect(await pending(page)).toBe(2);
   await signIn();
   await expect(marks()).toHaveText(['7','9']);
   await arrow('10',['7','9','10']);
   expect((await read()).scores).toEqual([]);
   await network(true);
   await page.reload();
   await signIn();
   await expect(status()).toContainText('Received by server',{timeout:20000});
   expect(await pending(page)).toBe(0);
   const {scores}=await read();
   expect(scores).toHaveLength(1);
   expect(scores[0]).toMatchObject({revision:3,end:1,keeperId:user.id,actorId:user.id,entryId:entry.id});
   expect(scores[0].marks.map(mark=>mark.symbol)).toEqual(['9','7','10']);

   // Positive control. A sole untouched signed-out page with empty queues
   // can apply another verified update and refresh without user intervention.
   await signOut();
   await expect(password()).toBeVisible();
   await page.reload();
   await expect(password()).toBeVisible();
   state.build=release('synced');
   await checkUpdate();
   await expect(page.locator('html')).toHaveAttribute('data-release','synced');
   await expect(password()).toBeVisible();
   expect(await forced(page,'synced')).toBe(true);
   expect((await read()).scores).toEqual(scores);
  });
 }finally{
  await close();
 }
});
