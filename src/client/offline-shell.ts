import {useSyncExternalStore} from 'react';

export type ShellState = {status:'preparing'|'repairing'|'ready'|'update-ready'|'unavailable'|'failed';message:string;canRepair:boolean};
let state:ShellState={status:'preparing',message:'Getting ready to work offline…',canRepair:false};
const listeners=new Set<()=>void>();
const subscribe=(listener:()=>void)=>{listeners.add(listener);return()=>listeners.delete(listener);};
const snapshot=()=>state;
function update(next:ShellState){if(next.status===state.status&&next.message===state.message&&next.canRepair===state.canRepair)return;state=next;for(const listener of listeners)listener();}
export function useOfflineShell(){return useSyncExternalStore(subscribe,snapshot);}
let registration:ServiceWorkerRegistration|null=null;
let revision=0;
let repairInFlight:Promise<boolean>|null=null;
let activationRequested=false;
let incompleteUpdate:ServiceWorker|null=null;
type ShellReply={ready:boolean;version:string;error?:string};

function messageWorker(worker:ServiceWorker,type:'OPENNOCK_SHELL_STATUS'|'OPENNOCK_SHELL_REPAIR',timeoutMs:number):Promise<ShellReply|null>{
  return new Promise(resolve=>{
    const channel=new MessageChannel();let settled=false;
    const finish=(reply:ShellReply|null)=>{
      if(settled)return;settled=true;clearTimeout(timer);
      channel.port1.onmessage=null;channel.port1.onmessageerror=null;
      channel.port1.close();channel.port2.close();resolve(reply);
    };
    const timer=setTimeout(()=>finish(null),timeoutMs);
    channel.port1.onmessage=event=>{
      const reply=event.data;
      finish(reply?.type===type&&typeof reply.ready==='boolean'&&typeof reply.version==='string'&&reply.version.startsWith('opennock-shell-')?reply:null);
    };
    channel.port1.onmessageerror=()=>finish(null);
    try{worker.postMessage({type},[channel.port2]);}catch{finish(null);}
  });
}

function activeWorker(){
  // Repair the build controlling this page, never a waiting update.
  return navigator.serviceWorker.controller??registration?.active??null;
}
type ActivationReply='accepted'|'deferred'|'incomplete';
function requestSafeActivation(worker:ServiceWorker):Promise<ActivationReply>{
  return new Promise(resolve=>{
    const channel=new MessageChannel();let settled=false;
    const finish=(result:ActivationReply)=>{if(settled)return;settled=true;clearTimeout(timer);channel.port1.onmessage=null;channel.port1.onmessageerror=null;channel.port1.close();channel.port2.close();resolve(result);};
    const timer=setTimeout(()=>finish('deferred'),5000);
    channel.port1.onmessage=({data})=>{
      if(data?.type!=='OPENNOCK_SHELL_ACTIVATE')return finish('deferred');
      if(data.activated===false&&data.error==='incomplete')return finish('incomplete');
      finish(data.activated===true?'accepted':'deferred');
    };
    channel.port1.onmessageerror=()=>finish('deferred');
    try{worker.postMessage({type:'OPENNOCK_SHELL_ACTIVATE'},[channel.port2]);}catch{finish('deferred');}
  });
}
function waitForActivation(worker:ServiceWorker,timeoutMs=10000):Promise<boolean>{
  return new Promise(resolve=>{
    if(worker.state==='activated'){resolve(true);return;}
    let settled=false;
    const finish=(activated:boolean)=>{if(settled)return;settled=true;clearTimeout(timer);worker.removeEventListener('statechange',changed);resolve(activated);};
    const changed=()=>{if(worker.state==='activated')finish(true);else if(worker.state==='redundant')finish(false);};
    const timer=setTimeout(()=>finish(false),timeoutMs);
    worker.addEventListener('statechange',changed);changed();
  });
}
function showReady(){
  const waiting=registration?.waiting;
  if(waiting&&waiting===incompleteUpdate)update({status:'failed',message:'The update didn’t finish. Keep this page open until your scores are sent, then reopen it while online.',canRepair:false});
  else if(waiting?.state==='installed')update({status:'update-ready',message:'Ready to work offline. An update is waiting. Send your scores before you reopen the app.',canRepair:false});
  else update({status:'ready',message:'Ready to work offline. You’ll need your password to sign in.',canRepair:false});
}
async function refresh(){
  if(repairInFlight)return;
  const ticket=++revision,active=activeWorker();
  if(active?.state==='activated'){
    const reply=await messageWorker(active,'OPENNOCK_SHELL_STATUS',3000).catch(()=>null);
    if(ticket!==revision||activeWorker()!==active||active.state!=='activated')return;
    if(!reply?.ready){update({status:'failed',message:'This app may not open offline. Keep this page open, go online, then repair it. Your saved scores aren’t affected.',canRepair:true});return;}
    showReady();
  }else if(active?.state==='activating'||registration?.installing||registration?.waiting?.state==='installed')update({status:'preparing',message:'Getting ready to work offline…',canRepair:false});
  else update({status:'failed',message:'This app may not open offline yet. Keep this page open and go online to finish.',canRepair:false});
}

/** Explicitly repair only the current build's public cached assets; no score data is changed. */
export function repairOfflineShell():Promise<boolean>{
  if(repairInFlight)return repairInFlight;
  if(!registration||!('serviceWorker' in navigator))return Promise.resolve(false);
  const worker=activeWorker();
  if(worker?.state!=='activated')return Promise.resolve(false);
  const ticket=++revision;
  update({status:'repairing',message:'Repairing the offline app…',canRepair:true});
  repairInFlight=(async()=>{
    const reply=await messageWorker(worker,'OPENNOCK_SHELL_REPAIR',35000);
    if(ticket!==revision||activeWorker()!==worker||worker.state!=='activated')return false;
    if(reply?.ready){showReady();return true;}
    const message=reply?.error==='build-mismatch'
      ? 'This version of the app is out of date. Keep this page open until your scores are sent. Then close every Open Nock window and open it again.'
      : 'The repair didn’t work. Keep this page open, check your connection and try again.';
    update({status:'failed',message,canRepair:true});return false;
  })().catch(()=>{if(ticket===revision)update({status:'failed',message:'The repair didn’t work. Keep this page open, check your connection and try again.',canRepair:true});return false;})
    .finally(()=>{repairInFlight=null;if(activeWorker()!==worker||worker.state!=='activated')void refresh();});
  return repairInFlight;
}

/** Call at a signed-out boundary. The worker refuses if another window is open; stillSafe can cancel late. */
export async function activateOfflineUpdateWhenSafe(stillSafe:()=>boolean=()=>true):Promise<boolean>{
  const waiting=registration?.waiting;
  if(!waiting||waiting.state!=='installed'||activationRequested||!navigator.onLine||!stillSafe())return false;
  activationRequested=true;
  update({status:'preparing',message:'Updating the app…',canRepair:false});
  const result=await requestSafeActivation(waiting);
  if(result!=='accepted'){
    if(result==='incomplete')incompleteUpdate=waiting;
    activationRequested=false;showReady();return false;
  }
  const activated=await waitForActivation(waiting);
  if(!activated||!navigator.onLine||!stillSafe()){activationRequested=false;showReady();return false;}
  // Reload only this page, after it explicitly requested activation at a safe app boundary.
  activationRequested=false;
  window.location.reload();
  return true;
}

/** The service worker activates only after every versioned asset has been verified. */
export async function prepareOfflineShell(){
  if(!import.meta.env.PROD){update({status:'unavailable',message:'Offline reopening requires the built local app. Live development mode does not prepare an offline shell.',canRepair:false});return;}
  if(!('serviceWorker' in navigator)||!window.isSecureContext){update({status:'unavailable',message:'This browser can’t open the app offline.',canRepair:false});return;}
  try{
    registration=await navigator.serviceWorker.register('/sw.js');
    const watched=new WeakSet<ServiceWorker>();
    const watch=()=>{
      for(const worker of [registration?.installing,registration?.waiting,registration?.active])if(worker&&!watched.has(worker)){watched.add(worker);worker.addEventListener('statechange',()=>void refresh());}
      void refresh();
    };
    registration.addEventListener('updatefound',watch);
    navigator.serviceWorker.addEventListener('controllerchange',()=>{
      watch();
    });
    const checkForUpdate=()=>{if(document.visibilityState==='visible'&&navigator.onLine)void registration?.update().catch(()=>{});watch();};
    document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible')checkForUpdate();});
    window.addEventListener('online',checkForUpdate);
    void registration.update().catch(()=>{});
    watch();
  }catch{update({status:'failed',message:'This app may not open offline. Go online and reopen it first. Your saved scores aren’t affected.',canRepair:false});}
}
