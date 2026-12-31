import {ApiFailure,ApiTransportFailure} from './api';

export function pause(ms:number,signal:AbortSignal){
 return new Promise<void>((resolve,reject)=>{
  const stop=()=>{clearTimeout(timer);reject(signal.reason);};
  const timer=setTimeout(()=>{signal.removeEventListener('abort',stop);resolve();},ms);
  if(signal.aborted)stop();else signal.addEventListener('abort',stop,{once:true});
 });
}

/** Repeat one request that is safe to repeat. A busy server says how long to
 * wait. A lost connection gets a few quick tries. Anything else is an answer. */
export async function patiently<T>(request:()=>Promise<T>,signal:AbortSignal,waiting:(busy:boolean)=>void=()=>{},lostTries=4):Promise<T>{
 for(let busy=0,lost=0;;){
  signal.throwIfAborted();
  let delay;
  try{
   const result=await request();
   if(busy||lost)waiting(false);
   return result;
  }catch(error){
   signal.throwIfAborted();
   if(error instanceof ApiFailure&&[429,503].includes(error.status)&&busy<30)delay=Math.max(1000,error.retryAfterMs??Math.min(30_000,2000*2**busy)),busy++;
   else if(error instanceof ApiTransportFailure&&lost<lostTries)delay=1000*2**lost++;
   else throw error;
  }
  waiting(true);
  await pause(delay+Math.random()*250,signal);
 }
}

export async function sha256(bytes:BufferSource){
 return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
