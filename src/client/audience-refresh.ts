import {canDeferViewerRead,validPreparation,waitForPreparation} from './viewer-request';
import {nextViewerDelay} from '../domain/viewer-timing';
import {ApiFailure,parseRetryAfter,ServerCooldown} from './api';

export interface AudienceWatermark {generation:number;revision:number;accessVersion:number}
export function newerAudience(current:AudienceWatermark|null,next:AudienceWatermark):boolean {
  return !current||next.generation>current.generation||next.generation===current.generation&&next.revision>=current.revision&&next.accessVersion>=current.accessVersion;
}
export type AudienceResponse<T>=({status:200;value:T;etag:string|null}|{status:304;etag:string|null})&{accessTag?:string|null};
/** Conditional responses deliberately bypass JSON parsing; credentials and account checks still apply. */
export async function loadAudience<T extends AudienceWatermark>(path:string,signal:AbortSignal,etag:string|null,accountId?:string,siteId?:string,accessTag?:string|null):Promise<AudienceResponse<T>> {
  const headers=new Headers();
  if(accountId)headers.set('X-OpenNock-User',accountId);
  if(siteId)headers.set('X-OpenNock-Site',siteId);
  if(etag)headers.set('If-None-Match',etag);
  if(accessTag)headers.set('X-OpenNock-Audience-Access',accessTag);
  const url=path.startsWith('/api/')?path:`/api${path.startsWith('/')?'':'/'}${path}`;
  let response:Response;
  for(let attempt=0;;attempt++){
    const defer=url.startsWith('/api/public/')&&canDeferViewerRead(etag,accessTag,attempt);
    if(defer)headers.set('Prefer','respond-async');else headers.delete('Prefer');
    response=await fetch(url,{signal,headers,credentials:'same-origin',redirect:'error',cache:'no-store'});
    if(response.status!==202)break;
    // A pending response is never an acknowledgement or a fresh check.
    if(!defer||!validPreparation(response,accessTag)||await response.text()!==''){
      const error=new ApiFailure('Unable to confirm access to these results.',502);
      error.clearAudience=true;
      throw error;
    }
    await waitForPreparation(attempt,signal);
  }
  const responseTag=response.headers.get('X-OpenNock-Audience-Access');
  if(!response.redirected&&response.status===304)return {status:304,etag:response.headers.get('ETag'),accessTag:responseTag};
  const retryAfterMs=parseRetryAfter(response.headers.get('Retry-After'),response.status);
  const failure=(message:string,status:number,requestId?:string)=>{
    const error=new ApiFailure(message,status,requestId,retryAfterMs);
    const confirmedPolicy=!!accessTag&&/^[a-f0-9]{64}$/.test(accessTag)&&responseTag===accessTag;
    if(response.headers.get('X-OpenNock-Projection-Reset')==='1'||[429,503].includes(response.status)&&!confirmedPolicy)error.clearAudience=true;
    return error;
  };
  if(response.redirected||!/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type')??'')){
    throw failure('The server did not return an application response. Sign in again when online; pending device work is retained.',response.status||502);
  }
  let payload:{error?:string;requestId?:string};
  try{payload=await response.json();}catch{
    throw failure('The server response was incomplete. Pending device work is retained for retry.',502,response.headers.get('X-Request-ID')??undefined);
  }
  if(!response.ok)throw failure(payload?.error||`Request failed (${response.status}).`,response.status,payload?.requestId);
  return {status:200,value:payload as T,etag:response.headers.get('ETag'),accessTag:responseTag};
}
type Options<T extends AudienceWatermark>={load:(signal:AbortSignal,etag:string|null,accessTag:string|null)=>Promise<AudienceResponse<T>>;receive:(value:T)=>void;checked?:()=>void;failed:(error:unknown,clear:boolean)=>void;checking?:(value:boolean)=>void;intervalMs?:number;timeoutMs?:number;random?:()=>number};
/** One request at a time, with an abort boundary for a changed audience or hidden page. */
export class AudienceRefresh<T extends AudienceWatermark> {
  private stopped=false;private active=true;private busy=false;private failures=0;private current:T|null=null;private etag:string|null=null;private accessTag:string|null=null;private timer:ReturnType<typeof setTimeout>|undefined;private timeout:ReturnType<typeof setTimeout>|undefined;private controller:AbortController|undefined;private cooldown:ServerCooldown;
  constructor(private options:Options<T>){this.cooldown=new ServerCooldown(options.random);}
  start(){void this.run();}
  stop(){this.stopped=true;clearTimeout(this.timer);clearTimeout(this.timeout);this.controller?.abort();this.current=null;this.etag=null;this.accessTag=null;this.cooldown.clear();}
  setActive(active:boolean){this.active=active;clearTimeout(this.timer);if(!active)this.controller?.abort();else if(!this.busy)void this.run();}
  refresh(force=false){clearTimeout(this.timer);if(!this.busy)void this.run(force);}
  private async run(force=false){
    if(this.stopped||(!this.active&&!force)||this.busy)return;
    const remaining=this.cooldown.remaining();
    if(remaining>0){clearTimeout(this.timer);this.timer=setTimeout(()=>void this.run(force),remaining);return;}
    this.busy=true;const started=Date.now(),controller=new AbortController();this.controller=controller;this.options.checking?.(true);
    this.timeout=setTimeout(()=>controller.abort(new Error('The results request timed out.')),this.options.timeoutMs??10000);
    try {
      const validator=this.current?this.etag:null;
      const response=await this.options.load(controller.signal,validator,this.current?this.accessTag:null);
      if(this.stopped)return;
      if(response.status===304&&this.accessTag&&response.accessTag!==this.accessTag){
        const error=new ApiFailure('The results access policy changed. Refreshing the permitted view.',502);error.clearAudience=true;throw error;
      }
      if(this.stopped||(!this.active&&!force)||controller.signal.aborted)return;
      if(response.status===304){
        if(!this.current||!validator||this.etag!==validator||response.etag!==validator){
          this.etag=null;
          throw new ApiFailure('The results response did not match the retained results. Retrying a full refresh.',502);
        }
        this.accessTag=response.accessTag??null;
        this.options.checked?.();
      }else if(newerAudience(this.current,response.value)){
        this.current=response.value;this.etag=response.etag;this.accessTag=response.accessTag??null;
        this.options.receive(response.value);this.options.checked?.();
      }
      this.failures=0;
    }catch(error){
      if(this.stopped)return;
      this.cooldown.failed(error);
      const status=typeof error==='object'&&error&&'status'in error?Number(error.status):0;
      const clear=[401,403,404,409].includes(status)||error instanceof ApiFailure&&error.clearAudience===true;
      if(clear){this.current=null;this.etag=null;this.accessTag=null;}
      if(!this.active&&!force){if(clear)this.options.failed(error,true);return;}
      this.failures++;
      this.options.failed(error,clear);
    }finally{
      clearTimeout(this.timeout);this.timeout=undefined;this.busy=false;this.controller=undefined;
      if(!this.stopped)this.options.checking?.(false);
      if(!this.stopped&&this.active){
        const interval=this.options.intervalMs??1000;
        const delay=this.failures?Math.min(15000,interval*2**Math.min(this.failures,4))*(.9+(this.options.random??Math.random)()*.2):nextViewerDelay(Date.now()-started,interval);
        this.timer=setTimeout(()=>void this.run(),Math.max(delay,this.cooldown.remaining()));
      }
    }
  }
}
