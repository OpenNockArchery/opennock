export class ApiFailure extends Error {
  clearAudience?:boolean;
  constructor(message: string, public status: number, public requestId?: string, public retryAfterMs?: number) { super(message); }
}
// Account sign-in protection can require a five-minute quiet period.
const maxRetryAfterMs=300_000;
/** Only an overload/rate-limit response may establish a server cooldown. */
export function parseRetryAfter(value:string|null,status:number,now=Date.now()):number|undefined {
  if(value===null||![429,503].includes(status))return;
  const text=value.trim();
  if(/^\d+$/.test(text))return Math.min(maxRetryAfterMs,Number(text)*1000);
  // HTTP-date, including the two obsolete wire forms accepted by HTTP clients.
  if(!/^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT|(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-[A-Z][a-z]{2}-\d{2} \d{2}:\d{2}:\d{2} GMT|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.test(text))return;
  const date=Date.parse(text.endsWith(' GMT')?text:`${text} GMT`);
  if(!Number.isFinite(date))return;
  const parsed=new Date(date),canonical=parsed.toUTCString(),[weekday,day,month,year,time]=canonical.split(' ');
  const oldDate=`${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][parsed.getUTCDay()]}, ${day}-${month}-${year.slice(-2)} ${time} GMT`;
  const asctime=`${weekday.slice(0,3)} ${month} ${String(parsed.getUTCDate()).padStart(2,' ')} ${time} ${year}`;
  // Date.parse normalizes some impossible dates; a wire-form round trip does not.
  if(![canonical,oldDate,asctime].includes(text))return;
  return Math.max(0,Math.min(maxRetryAfterMs,date-now));
}
/** Separate from local backoff: focus, visibility and manual retry cannot reset it. */
export class ServerCooldown {
  private until=0;
  constructor(private random:()=>number=Math.random){}
  remaining(){return Math.max(0,this.until-Date.now());}
  failed(error:unknown){
    if(!(error instanceof ApiFailure)||error.retryAfterMs===undefined||!Number.isFinite(error.retryAfterMs)||error.retryAfterMs<0)return;
    const duration=Math.min(maxRetryAfterMs,error.retryAfterMs);
    this.until=Math.max(this.until,Date.now()+duration+Math.max(0,Math.min(1,this.random()))*500);
  }
  clear(){this.until=0;}
}
/** Workspace delivery keeps the exact outbox; this only gates when to try it. */
export class SyncRetryGate {
  private ordinaryUntil=0;
  private failures=0;
  private server:ServerCooldown;
  constructor(private random:()=>number=Math.random){this.server=new ServerCooldown(random);}
  allows(online:boolean,force=false){return this.server.remaining()===0&&(force||online&&Date.now()>=this.ordinaryUntil);}
  failed(error:unknown){
    this.server.failed(error);this.failures=Math.min(6,this.failures+1);
    const auth=error instanceof ApiFailure&&[401,403].includes(error.status);
    this.ordinaryUntil=Date.now()+(auth?30000:Math.min(30000,1000*2**(this.failures-1)))+this.random()*500;
  }
  succeeded(){this.ordinaryUntil=0;this.failures=0;}
}
/** The request has no trustworthy receipt. Retain its exact command for retry. */
export class ApiTransportFailure extends Error {
  constructor(public kind:'timeout'|'network'|'cancelled') {
    super(kind==='timeout'?'The server request timed out. Pending device work is retained for retry.':kind==='cancelled'?'The server request was interrupted. Pending device work is retained.':'The server could not be reached. Pending device work is retained for retry.');
    this.name='ApiTransportFailure';
  }
}
/** A bare "Internal error" from a proxy or runtime tells nobody what to do next. */
export function failureText(payload:{error?:string;message?:string}|null|undefined,status:number){
  const text=payload?.error||payload?.message||`Request failed (${status}).`;
  return status>=500&&/^internal (server )?error\.?$/i.test(text.trim())?'Something went wrong on the server. Try again shortly.':text;
}
export type ApiRequestOptions=RequestInit&{timeoutMs?:number};
let requestIdentity:string|null=null;
let requestSite:string|null=null;
export function setRequestIdentity(userId:string|null,siteId:string|null=null){requestIdentity=userId;requestSite=userId?siteId:null;}
async function send<T>(path: string, options: ApiRequestOptions, bytes: boolean): Promise<T> {
  const {timeoutMs,signal:callerSignal,...requestOptions}=options;
  const duration=timeoutMs??(typeof FormData!=='undefined'&&options.body instanceof FormData?120_000:20_000);
  if(!Number.isFinite(duration)||duration<=0||duration>2_147_483_647)throw new RangeError('Request timeout must be a positive, bounded duration.');
  const headers=new Headers(options.headers);
  if(requestIdentity)headers.set('X-OpenNock-User',requestIdentity);
  if(requestSite)headers.set('X-OpenNock-Site',requestSite);
  if(typeof options.body==='string'&&!headers.has('Content-Type'))headers.set('Content-Type','application/json');
  const controller=new AbortController();let interruption:ApiTransportFailure|undefined,interrupt!:(error:ApiTransportFailure)=>void;
  const interrupted=new Promise<never>((_resolve,reject)=>{interrupt=reject;});
  const cancel=(kind:ApiTransportFailure['kind'])=>{if(interruption)return;interruption=new ApiTransportFailure(kind);controller.abort(interruption);interrupt(interruption);};
  const callerCancelled=()=>cancel('cancelled');
  const timer=setTimeout(()=>cancel('timeout'),duration);
  if(callerSignal?.aborted)callerCancelled();else callerSignal?.addEventListener('abort',callerCancelled,{once:true});
  try{
    if(interruption)return await interrupted;
    const request=async()=>{
      const response=await fetch(path.startsWith('/api/') ? path : `/api${path.startsWith('/') ? '' : '/'}${path}`, {
        ...requestOptions, credentials:'same-origin', redirect:'error', headers, signal:controller.signal,
      });
      const retryAfterMs=parseRetryAfter(response.headers.get('Retry-After'),response.status);
      if(bytes&&response.ok&&!response.redirected&&response.headers.get('Content-Type')==='application/octet-stream')return await response.arrayBuffer() as T;
      if(response.redirected||!/^application\/json(?:\s*;|$)/i.test(response.headers.get('Content-Type')??'')){
        throw new ApiFailure('The server did not return an application response. Sign in again when online; pending device work is retained.',response.status||502,undefined,retryAfterMs);
      }
      let payload:{error?:string;message?:string;requestId?:string};
      try{payload=await response.json();}catch(error){
        if(!(error instanceof SyntaxError))throw error;
        throw new ApiFailure('The server response was incomplete. Pending device work is retained for retry.',502,response.headers.get('X-Request-ID')??undefined,retryAfterMs);
      }
      if(!response.ok)throw new ApiFailure(failureText(payload,response.status),response.status,payload?.requestId??response.headers.get('X-Request-ID')??undefined,retryAfterMs);
      if(bytes)throw new ApiFailure('The server did not return a file.',502,response.headers.get('X-Request-ID')??undefined);
      return payload as T;
    };
    // Bound both headers and the body, even if a transport adapter ignores abort.
    return await Promise.race([request(),interrupted]);
  }catch(error){
    if(interruption)throw interruption;
    if(error instanceof ApiFailure)throw error;
    throw new ApiTransportFailure('network');
  }finally{
    clearTimeout(timer);callerSignal?.removeEventListener('abort',callerCancelled);
  }
}
export const api = <T>(path: string, options: ApiRequestOptions = {}): Promise<T> => send<T>(path, options, false);
/** One file. Refusals are still JSON, so they fail the same way as api(). */
export const apiBytes = (path: string, options: ApiRequestOptions = {}): Promise<ArrayBuffer> => send<ArrayBuffer>(path, options, true);
export const post = <T>(path: string, body: unknown, options:ApiRequestOptions={}): Promise<T> => api<T>(path, {...options,method: 'POST', body: JSON.stringify(body)});

export function checkedReceipts(payload:unknown,operations:ScoreOperation[]):OperationReceipt[]{
  const receipts=(payload as {receipts?:unknown}|null)?.receipts;
  const pending=new Map(operations.map(op=>[op.id,op])),seen=new Set<string>();
  const invalid=()=>new ApiFailure('The server receipt was incomplete or did not match the submitted work. Pending device work is retained for retry.',502);
  if(!Array.isArray(receipts)||!receipts.length||receipts.length>operations.length)throw invalid();
  for(const value of receipts){
    if(!value||typeof value!=='object'||typeof value.operationId!=='string'||!pending.has(value.operationId)||seen.has(value.operationId))throw invalid();
    seen.add(value.operationId);
    if(value.conflictingRevision!==undefined&&(value.status!=='conflict'||!Number.isSafeInteger(value.conflictingRevision)||value.conflictingRevision<1))throw invalid();
    if(value.retry!==undefined&&(value.status!=='blocked'||!['concurrent-change','predecessor-pending','declaration-pending'].includes(value.retry)))throw invalid();
    if(value.status==='received'||value.status==='duplicate'){
      if(value.revision!==pending.get(value.operationId)!.baseRevision+1||typeof value.receivedAt!=='string'||!Number.isFinite(Date.parse(value.receivedAt)))throw invalid();
    }else if(['conflict','blocked','rejected'].includes(value.status)){
      if(typeof value.reason!=='string'||!value.reason.trim())throw invalid();
    }else throw invalid();
  }
  return receipts as OperationReceipt[];
}
import type {OperationReceipt,ScoreOperation} from '../domain/types';
