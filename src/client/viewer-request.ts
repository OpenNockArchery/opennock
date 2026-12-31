/** Only a repeat public read can let the Worker finish preparing the next
 * version. After two deferrals fall back to the regular bounded request. */
export function canDeferViewerRead(etag:string|null,tag:string|null|undefined,attempt:number){
 return attempt<2&&!!etag&&/^"[a-f0-9]{64}"$/.test(etag)&&!!tag&&/^[a-f0-9]{64}$/.test(tag);
}

export function validPreparation(response:Response,tag:string|null|undefined){
 return response.status===202&&!response.redirected&&response.headers.get('Preference-Applied')==='respond-async'
  &&response.headers.get('X-OpenNock-Projection')==='preparing'
  &&!!tag&&response.headers.get('X-OpenNock-Audience-Access')===tag
  &&!response.headers.has('ETag')&&!response.headers.has('X-OpenNock-Projection-Reset');
}

// Spread follow-ups after a burst without replacing the original timeout.
export function preparationDelay(attempt:number){
 return (attempt===0?200:450)+Math.floor(Math.random()*450);
}
export function waitForPreparation(attempt:number,signal:AbortSignal){
 signal.throwIfAborted();
 return new Promise<void>((resolve,reject)=>{
  const stop=()=>{clearTimeout(timer);reject(signal.reason);};
  const timer=setTimeout(()=>{signal.removeEventListener('abort',stop);resolve();},preparationDelay(attempt));
  signal.addEventListener('abort',stop,{once:true});
 });
}
