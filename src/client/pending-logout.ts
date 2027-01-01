import {signOutCookie,signOutHeader} from '../domain/logout';

const storageKey='opennock.lock.v1';
let fallback:string|undefined;
let attempt:Promise<void>|undefined;

function markerCookie(){
 try{
  const prefix=signOutCookie(location.protocol)+'=';
  return document.cookie.split(';').map(item=>item.trim()).find(item=>item.startsWith(prefix))?.slice(prefix.length)||undefined;
 }catch{return;}
}
function writeMarker(value:string){
 try{
  const secure=location.protocol==='https:'?'; Secure':'';
  document.cookie=signOutCookie(location.protocol)+'='+value+'; Path=/; SameSite=Lax; Max-Age='+(value?2592000:0)+secure;
 }catch{/* Storage below still prevents an automatic sign-in. */}
}
function pending(){
 try{return markerCookie()||localStorage.getItem(storageKey)||fallback;}
 catch{return markerCookie()||fallback;}
}

/** Lock the session for this browser immediately. The HttpOnly session can
 * only be ended by the server. Keep retrying if the page closes or goes away. */
export function queueSignOut(){
 const id=crypto.randomUUID();
 writeMarker(id);
 try{localStorage.setItem(storageKey,id);}
 catch{if(!markerCookie())fallback=id;}
}

export function signOutPending(){return !!pending();}

async function flush(){
 const id=pending();
 if(!id)return;
 // Recreate the fail-closed marker if the browser discarded only the cookie.
 if(!markerCookie())writeMarker(id);
 const bound=markerCookie()===id;
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),3000);
 try{
  // Do not send a prepared keeper's identity. The outstanding browser cookie
  // can belong to the previous person on this device.
  const response=await fetch('/api/logout',{method:'POST',credentials:'same-origin',cache:'no-store',
   redirect:'error',signal:controller.signal,headers:{'Content-Type':'application/json',...(bound?{[signOutHeader]:id}:{})},body:'{}'});
  if(!response.ok||bound&&response.headers.get(signOutHeader)!==id)throw Error('Still signing out. Check your connection and try again.');
  if(markerCookie()===id)writeMarker('');
  try{if(localStorage.getItem(storageKey)===id)localStorage.removeItem(storageKey);}catch{/* In-memory lock only. */}
  if(fallback===id)fallback=undefined;
 }finally{clearTimeout(timer);}
}

// Serialize retries across tabs. A queued retry checks the marker again, so
// it cannot sign out an account that has since signed in successfully.
export async function finishSignOut(){
 if(!pending())return;
 if(!attempt){
  attempt=(navigator.locks?navigator.locks.request(storageKey,flush):flush()).finally(()=>{attempt=undefined;});
 }
 await attempt;
 if(pending())throw Error('Still signing out. Check your connection and try again.');
}
