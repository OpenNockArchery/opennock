import {createServer,type Server} from 'node:http';
import {createHash} from 'node:crypto';
import {expect,test,type Page} from '@playwright/test';
import {createOfflineWorker} from '../../scripts/build-offline.mjs';

type Build={version:string;files:Record<string,string>;worker:string};
function makeBuild(version:string):Build{
  const files:Record<string,string>={
    '/':`<!doctype html><html><body data-version="${version}"><main>${version} offline shell</main></body></html>`,
    '/icon.svg':`<svg>${version}</svg>`,
    '/manifest.webmanifest':JSON.stringify({name:`Open Nock ${version}`}),
    [`/assets/app-${version}-ABCDEF12.js`]:`globalThis.shellBuild=${JSON.stringify(version)};`,
  };
  const fingerprints=Object.fromEntries(Object.entries(files).map(([path,body])=>[path,createHash('sha256').update(body).digest('hex')]));
  const shell=Object.keys(files);
  return {version,files,worker:createOfflineWorker(version,shell,fingerprints)};
}

async function startServer():Promise<{server:Server;origin:string;setCurrent:(build:Build)=>void}>{
  const oldBuild=makeBuild('release-old');makeBuild('release-new');let current=oldBuild;
  const server=createServer((request,response)=>{
    const path=new URL(request.url??'/',`http://${request.headers.host}`).pathname;
    if(path==='/sw.js'){response.setHeader('Content-Type','text/javascript');response.end(current.worker);return;}
    if(path==='/api/private-test'){response.setHeader('Cache-Control','no-store');response.end('private');return;}
    const body=current.files[path];
    if(body===undefined){response.writeHead(404);response.end('not found');return;}
    response.setHeader('Content-Type',path.endsWith('.js')?'text/javascript':path.endsWith('.svg')?'image/svg+xml':path.endsWith('.webmanifest')?'application/manifest+json':'text/html');
    response.end(body);
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();if(!address||typeof address==='string')throw new Error('Could not bind the offline update test server.');
  // localhost is a secure context for service workers even though this ephemeral test server binds loopback.
  return {server,origin:`http://localhost:${address.port}`,setCurrent:build=>{current=build;}};
}

async function requestActivation(page:Page):Promise<boolean>{
  return page.evaluate(async()=>{
    const registration=await navigator.serviceWorker.getRegistration();
    const waiting=registration?.waiting;if(!waiting)return false;
    const channel=new MessageChannel();
    const reply=new Promise<boolean>(resolve=>{channel.port1.onmessage=event=>resolve(event.data?.type==='OPENNOCK_SHELL_ACTIVATE'&&event.data?.activated===true);});
    waiting.postMessage({type:'OPENNOCK_SHELL_ACTIVATE'},[channel.port2]);
    return reply;
  });
}

test('a verified update waits for other windows, preserves pending IndexedDB data, then reloads the sole signed-out window',async({browser})=>{
  const fixture=await startServer();
  const context=await browser.newContext();
  try{
    const page=await context.newPage();await page.goto(fixture.origin);
    await expect(page.locator('body')).toHaveAttribute('data-version','release-old');
    await page.evaluate(async()=>{
      const registration=await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      if(!registration.active)throw new Error('Initial shell did not activate.');
      await new Promise<void>((resolve,reject)=>{
        const request=indexedDB.open('offline-update-test',1);
        request.onupgradeneeded=()=>request.result.createObjectStore('outbox');
        request.onerror=()=>reject(request.error);
        request.onsuccess=()=>{const db=request.result,tx=db.transaction('outbox','readwrite');tx.objectStore('outbox').put({ciphertext:'pending-score-ciphertext'},'pending');tx.oncomplete=()=>{db.close();resolve();};tx.onerror=()=>reject(tx.error);};
      });
    });

    const second=await context.newPage();await second.goto(fixture.origin);
    await second.evaluate(()=>navigator.serviceWorker.ready);
    fixture.setCurrent(makeBuild('release-new'));
    await page.evaluate(async()=>{const registration=await navigator.serviceWorker.getRegistration();await registration?.update();});
    await expect.poll(()=>page.evaluate(async()=>{
      const registration=await navigator.serviceWorker.getRegistration();return registration?.waiting?.state??null;
    })).toBe('installed');

    expect(await requestActivation(page)).toBe(false);
    expect(await page.evaluate(async()=>{const registration=await navigator.serviceWorker.getRegistration();return registration?.waiting?.state;})).toBe('installed');
    await second.close();

    expect(await requestActivation(page)).toBe(true);
    await expect.poll(()=>page.evaluate(async()=>{const registration=await navigator.serviceWorker.getRegistration();return registration?.active?.state==='activated'&&navigator.serviceWorker.controller===registration.active;})).toBe(true);
    await context.setOffline(true);
    const oldAsset=await page.evaluate(async()=>await(await fetch('/assets/app-release-old-ABCDEF12.js')).text());
    expect(oldAsset).toContain('release-old');
    await context.setOffline(false);
    await page.reload();
    await expect(page.locator('body')).toHaveAttribute('data-version','release-new');
    const pending=await page.evaluate(()=>new Promise<unknown>((resolve,reject)=>{
      const request=indexedDB.open('offline-update-test');request.onerror=()=>reject(request.error);request.onsuccess=()=>{const db=request.result,read=db.transaction('outbox').objectStore('outbox').get('pending');read.onsuccess=()=>{resolve(read.result);db.close();};read.onerror=()=>reject(read.error);};
    }));
    expect(pending).toEqual({ciphertext:'pending-score-ciphertext'});
  }finally{
    await context.close();await new Promise<void>(resolve=>fixture.server.close(()=>resolve()));
  }
});
