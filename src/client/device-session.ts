import {queueSignOut,signOutPending} from './pending-logout';
import {api,ApiFailure,post} from './api';
import {Vault} from './persistence';
import type {Bootstrap} from '../domain/types';

const storageKey='opennock.device.v1';
type Binding={remember:boolean;binding:string};
type Device=Binding&{iv:number[];wrapped:number[];account:string;expiresAt:number};
type Grant={binding:string;expiresAt:number;key:number[]};
// Offline, a device stays open for a whole shoot day. Remembered devices match the server's longer session.
const shortIdle=12*60*60_000,longIdle=14*24*60*60_000;
const active=new WeakMap<Vault,Binding&{expiresAt:number}>(),remembered=new WeakSet<Vault>();
const scope=(data:Bootstrap)=>({actor:data.user.id,siteId:data.siteId,generation:data.generation});
function request<T>(data:Bootstrap,body:object,signal:AbortSignal){
 return post<T>('/device-session',{...scope(data),...body},{signal,timeoutMs:5000});
}
async function wrappingKey(grant:Grant){
 return crypto.subtle.importKey('raw',new Uint8Array(grant.key),'AES-GCM',false,['wrapKey','unwrapKey']);
}
export function hasDeviceSession(vault:Vault){return active.has(vault);}
export function deviceSessionBinding():string|undefined{
 try{
  const stored=localStorage.getItem(storageKey);
  if(stored){
   const {binding}=JSON.parse(stored) as Device;
   if(typeof binding==='string')return binding;
  }
 }catch{/* Storage may be disabled. */}
}
export function forgetDeviceSession(){
 try{localStorage.removeItem(storageKey);}catch{/* Storage may be disabled. */}
}
// A stale response or a storage event can arrive after another tab signed in.
export function discardExpiredSession(source:Vault|string|undefined){
 const binding=typeof source==='string'?source:source&&active.get(source)?.binding;
 if(binding&&deviceSessionBinding()===binding)forgetDeviceSession();
}

async function accountTag(vault:Vault){
 const bytes=new TextEncoder().encode(JSON.stringify(scope(vault.state.bootstrap)));
 return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))));
}

// An offline restart always needs the password. Preserve the existing online
// session only when the password unlocked the same account.
export async function matchPreparedSession(vault:Vault,remember=false){
 if(remember)remembered.add(vault);
 try{
  const existing=localStorage.getItem(storageKey);
  if(!existing)return;
  const {account,binding,remember,expiresAt}=JSON.parse(existing) as Device;
  if(!signOutPending()&&account===await accountTag(vault)&&Number.isFinite(expiresAt)){
   active.set(vault,{binding,remember,expiresAt});
   return;
  }
 }catch{/* No usable online session. */}
 if(!signOutPending())queueSignOut();
 forgetDeviceSession();
}

export async function startDeviceSession(vault:Vault,password:string,remember:boolean,signal:AbortSignal){
 if(remember)remembered.add(vault);
 forgetDeviceSession();
 const grant=await request<Grant>(vault.state.bootstrap,{action:'start',remember},signal);
 const account=await accountTag(vault);
 const wrapped=await vault.wrapForSession(password,await wrappingKey(grant));
 if(signal.aborted)return;
 const {binding,expiresAt}=grant;
 active.set(vault,{binding,remember,expiresAt});
 // Only ciphertext and a session reference survive refresh. Neither can open
 // this vault without the same active server session, account and generation.
 localStorage.setItem(storageKey,JSON.stringify({...wrapped,binding,remember,account,expiresAt} satisfies Device));
}

export async function resumeDeviceSession(userId:string,signal:AbortSignal){
 const stored=localStorage.getItem(storageKey);
 if(!stored||!navigator.onLine||signOutPending())return;
 const {wrapped,iv,binding,remember}=JSON.parse(stored) as Device;
 if(!Array.isArray(wrapped)||wrapped.length!==48||!Array.isArray(iv)||iv.length!==12||typeof binding!=='string'||typeof remember!=='boolean')return;
 const data=await api<Bootstrap>('/bootstrap',{signal,timeoutMs:5000});
 if(data.user.id!==userId||data.auth?.mode==='hosted')return;
 const grant=await request<Grant>(data,{action:'resume',binding,remember},signal);
 if(grant.binding!==binding)return;
 const key=await crypto.subtle.unwrapKey('raw',new Uint8Array(wrapped),await wrappingKey(grant),
  {name:'AES-GCM',iv:new Uint8Array(iv)},{name:'AES-GCM'},false,['encrypt','decrypt']);
 if(signal.aborted||signOutPending()||localStorage.getItem(storageKey)!==stored)return;
 const vault=await Vault.unlock(data.user.email,key,data,{mode:'existing'});
 if(signal.aborted||signOutPending()||localStorage.getItem(storageKey)!==stored){await vault.lock();return;}
 active.set(vault,{binding,remember,expiresAt:grant.expiresAt});
 return vault;
}

// Input renews the session at most once per minute. Passive checks can detect
// expiry or revocation, but never extend a session on an unattended device.
// Without a session, or without a server to ask, time since the last input decides.
export function watchDeviceSession(vault:Vault,lock:()=>void){
 const session=active.get(vault),controller=new AbortController(),{signal}=controller;
 const idle=(session?session.remember:remembered.has(vault))?longIdle:shortIdle;
 let nextActivity=0,busy=false,usedAt=Date.now(),timer:number,idleTimer:number;
 function stop(){
  controller.abort();
  window.clearTimeout(timer);
  window.clearTimeout(idleTimer);
 }
 function expire(){
  if(signal.aborted)return;
  stop();
  lock();
 }
 function rest(unreachable=!navigator.onLine){
  if(signal.aborted)return;
  window.clearTimeout(idleTimer);
  const left=usedAt+idle-Date.now();
  if(left>0)idleTimer=window.setTimeout(()=>rest(),left);
  else if(!session||unreachable){
   // Keep the shared session. Another tab may still be in use.
   active.delete(vault);
   expire();
  }
 }
 function schedule(bound:{expiresAt:number}){
  window.clearTimeout(timer);
  timer=window.setTimeout(()=>void update(false),Math.max(1000,bound.expiresAt-Date.now()+500));
 }
 async function update(renew:boolean){
  if(!session||busy||signal.aborted||!navigator.onLine||renew&&Date.now()<nextActivity)return;
  busy=true;
  if(renew)nextActivity=Date.now()+60_000;
  try{
   const {remember,binding}=session;
   const grant=await request<{expiresAt:number}>(vault.state.bootstrap,{action:renew?'activity':'check',remember,binding},signal);
   if(signal.aborted)return;
   session.expiresAt=grant.expiresAt;
   schedule(session);
  }catch(e){
   if(signal.aborted)return;
   if(e instanceof ApiFailure&&(e.status===401||e.status===403))expire();
   else{
    if(Date.now()>=session.expiresAt)timer=window.setTimeout(()=>void update(false),30_000);
    rest(true);
   }
  }finally{busy=false;}
 }
 const input=(event:Event)=>{
  if(!event.isTrusted||document.hidden)return;
  // A sleeping device runs no timers, so the first touch can come too late.
  rest();
  if(signal.aborted)return;
  usedAt=Date.now();
  void update(true);
 };
 const check=()=>{if(!document.hidden){rest();void update(false);}};
 async function changed(value:string|null){
  if(session){
   try{if(value&&JSON.parse(value).binding===session.binding)return;}catch{/* lock below */}
  }else{
   if(!value)return;
   try{if((JSON.parse(value) as Device).account===await accountTag(vault))return;}catch{/* lock below */}
  }
  expire();
 }
 for(const type of ['pointerdown','keydown','wheel','click','input'])window.addEventListener(type,input,{capture:true,passive:true,signal});
 window.addEventListener('online',check,{signal});
 window.addEventListener('offline',()=>rest(),{signal});
 document.addEventListener('visibilitychange',check,{signal});
 window.addEventListener('storage',e=>{if(e.key===null||e.key===storageKey)void changed(e.newValue);},{signal});
 if(session)schedule(session);
 rest();
 return stop;
}
