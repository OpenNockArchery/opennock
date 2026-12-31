import {afterEach,expect,it,vi} from 'vitest';
import {ApiFailure} from '../src/client/api';
import {PDFDocument,StandardFonts} from 'pdf-lib';
import {AudienceRefresh,loadAudience,newerAudience,type AudienceResponse,type AudienceWatermark} from '../src/client/audience-refresh';
import {startRotation,reconcileRotation,advanceRotation} from '../src/client/audience-rotation';
import {audienceUrl,layoutHandoutTitle,spectatorHandout,wrapHandoutText} from '../src/client/audience-handout';
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
const stamp=(revision:number):AudienceWatermark=>({generation:1,revision,accessVersion:1});
const received=(revision:number,etag=`"revision-${revision}"`):AudienceResponse<AudienceWatermark>=>({status:200,value:stamp(revision),etag});
function deferred<T>(){let resolve!:(value:T)=>void;let reject!:(reason:unknown)=>void;const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};}
const activeTag='a'.repeat(64),viewEtag='"'+'b'.repeat(64)+'"';
const pendingHeaders={'Preference-Applied':'respond-async','X-OpenNock-Projection':'preparing','X-OpenNock-Audience-Access':activeTag,'Cache-Control':'no-store'};
const pendingView=()=>new Response(null,{status:202,headers:pendingHeaders});
const currentView=()=>new Response(JSON.stringify(stamp(4)),{headers:{'Content-Type':'application/json',ETag:viewEtag,'X-OpenNock-Audience-Access':activeTag}});
it('keeps checking a pending public update inside the same deadline and only accepts a completed view',async()=>{
 vi.useFakeTimers();
 const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),calls:{prefer:string|null;etag:string|null;tag:string|null;signal?:AbortSignal|null}[]=[];
 vi.stubGlobal('fetch',vi.fn(async(_url:string,init:RequestInit)=>{
  const headers=new Headers(init.headers);
  calls.push({prefer:headers.get('Prefer'),etag:headers.get('If-None-Match'),tag:headers.get('X-OpenNock-Audience-Access'),signal:init.signal});
  if(calls.length===1)return currentView();
  if(calls.length<=3)return pendingView();
  return new Response(JSON.stringify(stamp(5)),{headers:{'Content-Type':'application/json',ETag:'"'+'c'.repeat(64)+'"','X-OpenNock-Audience-Access':activeTag}});
 }));
 const refresh=new AudienceRefresh({load:(signal,etag,tag)=>loadAudience('/api/public/token',signal,etag,undefined,undefined,tag),receive,checked,failed,intervalMs:2000});
 refresh.start();await vi.advanceTimersByTimeAsync(2150);
 expect(calls).toHaveLength(2);expect(receive).toHaveBeenCalledTimes(1);expect(checked).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(1450);
 expect(calls.map(c=>c.prefer)).toEqual([null,'respond-async','respond-async',null]);
 for(const call of calls.slice(1)){
  expect(call.signal).toBe(calls[1].signal);expect(call.etag).toBe(viewEtag);expect(call.tag).toBe(activeTag);
 }
 expect(receive).toHaveBeenLastCalledWith(stamp(5));expect(checked).toHaveBeenCalledTimes(2);expect(failed).not.toHaveBeenCalled();
 refresh.stop();
});
it('does not retry or signal a fresh view while the display is hidden',async()=>{
 vi.useFakeTimers();
 const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),fetcher=vi.fn().mockResolvedValueOnce(currentView()).mockImplementation(pendingView);
 vi.stubGlobal('fetch',fetcher);
 const refresh=new AudienceRefresh({load:(signal,etag,tag)=>loadAudience('/api/public/token',signal,etag,undefined,undefined,tag),receive,checked,failed});
 refresh.start();await vi.advanceTimersByTimeAsync(1100);expect(fetcher).toHaveBeenCalledTimes(2);
 refresh.setActive(false);await vi.advanceTimersByTimeAsync(11000);
 expect(fetcher).toHaveBeenCalledTimes(2);expect(checked).toHaveBeenCalledTimes(1);expect(failed).not.toHaveBeenCalled();
 expect(vi.getTimerCount()).toBe(0);refresh.stop();
});
it.each(['policy change','reset','etag','body','unrequested','no previous view','third deferral'])('clears an invalid pending response after %s',async kind=>{
 vi.useFakeTimers();
 const headers=new Headers(pendingHeaders);
 if(kind==='policy change')headers.set('X-OpenNock-Audience-Access','d'.repeat(64));
 if(kind==='reset')headers.set('X-OpenNock-Projection-Reset','1');
 if(kind==='etag')headers.set('ETag',viewEtag);
 const fetcher=vi.fn(async()=>new Response(kind==='body'?'unexpected':null,{status:202,headers}));
 vi.stubGlobal('fetch',fetcher);
 const response=loadAudience(kind==='unrequested'?'/api/standings':'/api/public/token',new AbortController().signal,kind==='no previous view'?null:viewEtag,undefined,undefined,activeTag);
 const check=expect(response).rejects.toMatchObject({status:502,clearAudience:true});
 await vi.advanceTimersByTimeAsync(1600);await check;
 expect(fetcher).toHaveBeenCalledTimes(kind==='third deferral'?3:1);
});
it('clears a revoked view while following a pending update',async()=>{
 vi.useFakeTimers();
 const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),fetcher=vi.fn().mockResolvedValueOnce(currentView()).mockResolvedValueOnce(pendingView())
  .mockResolvedValueOnce(new Response('{"error":"Unavailable"}',{status:404,headers:{'Content-Type':'application/json'}}));
 vi.stubGlobal('fetch',fetcher);
 const refresh=new AudienceRefresh({load:(signal,etag,tag)=>loadAudience('/api/public/token',signal,etag,undefined,undefined,tag),receive,checked,failed});
 refresh.start();await vi.advanceTimersByTimeAsync(1700);
 expect(fetcher).toHaveBeenCalledTimes(3);expect(checked).toHaveBeenCalledTimes(1);expect(failed).toHaveBeenCalledWith(expect.objectContaining({status:404}),true);
 refresh.stop();
});
it('retains a same-policy 503 view and sends its access tag with the retained validator after cooldown',async()=>{
 vi.useFakeTimers();const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),requests:(string|null)[][]=[],tag='a'.repeat(64);let calls=0;
 vi.stubGlobal('fetch',vi.fn(async()=>{calls++;return calls===1?new Response(JSON.stringify(stamp(4)),{headers:{'Content-Type':'application/json',ETag:'"revision-4"','X-OpenNock-Audience-Access':tag}}):calls===2?new Response('{"error":"Busy"}',{status:503,headers:{'Content-Type':'application/json','Retry-After':'2','X-OpenNock-Audience-Access':tag}}):new Response(null,{status:304,headers:{ETag:'"revision-4"','X-OpenNock-Audience-Access':tag}});}));
 const refresh=new AudienceRefresh({load:async(signal,etag,accessTag)=>{requests.push([etag,accessTag]);return loadAudience('/api/public/token',signal,etag,undefined,undefined,accessTag);},receive,checked,failed,random:()=>0});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({status:503}),false);expect(receive).toHaveBeenCalledTimes(1);
 refresh.refresh(true);await vi.advanceTimersByTimeAsync(1999);expect(requests).toHaveLength(2);await vi.advanceTimersByTimeAsync(1);
 expect(requests).toEqual([[null,null],['"revision-4"',tag],['"revision-4"',tag]]);expect(checked).toHaveBeenCalledTimes(2);expect(receive).toHaveBeenCalledTimes(1);refresh.stop();
});
it('clears an unmarked generic 503 through the real loader and reports only the plain server error',async()=>{
 vi.useFakeTimers();const tag='a'.repeat(64),failed=vi.fn(),receive=vi.fn(),requests:(string|null)[][]=[];let calls=0;
 const fetch=vi.fn(async()=>++calls===1?new Response(JSON.stringify({...stamp(4),identity:'Private Archer Name'}),{headers:{'Content-Type':'application/json',ETag:'"revision-4"','X-OpenNock-Audience-Access':tag}}):calls===2?new Response('{"error":"Results temporarily unavailable"}',{status:503,headers:{'Content-Type':'application/json','Retry-After':'2'}}):new Response(JSON.stringify(stamp(5)),{headers:{'Content-Type':'application/json',ETag:'"revision-5"','X-OpenNock-Audience-Access':'b'.repeat(64)}}));vi.stubGlobal('fetch',fetch);
 const refresh=new AudienceRefresh({load:(signal,etag,accessTag)=>{requests.push([etag,accessTag]);return loadAudience('/api/public/token',signal,etag,undefined,undefined,accessTag);},receive,failed,random:()=>0});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);
 expect(receive).toHaveBeenCalledTimes(1);expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({message:'Results temporarily unavailable',clearAudience:true,retryAfterMs:2000}),true);
 expect(JSON.stringify(failed.mock.calls)).not.toContain('Private Archer Name');expect(failed.mock.calls[0][0].message).not.toContain('Private Archer Name');
 refresh.refresh(true);await vi.advanceTimersByTimeAsync(2000);expect(requests.at(-1)).toEqual([null,null]);refresh.stop();
});
it.each([429,503])('requires a fresh matching valid policy tag even when HTTP %i has an incomplete or non-JSON body',async status=>{
 const signal=new AbortController().signal,valid='a'.repeat(64);
 for(const body of ['json','malformed','html'])for(const [retained,returned] of [[valid,null],[valid,'b'.repeat(64)],[valid,'gibberish'],['gibberish','gibberish'],[null,valid]] as const){
  const headers=new Headers({'Content-Type':body==='html'?'text/html':'application/json','Retry-After':'2'});if(returned)headers.set('X-OpenNock-Audience-Access',returned);
  vi.stubGlobal('fetch',vi.fn(async()=>new Response(body==='json'?'{"error":"Busy"}':body==='malformed'?'{':'<html>Busy</html>',{status,headers})));
  await expect(loadAudience('/api/public/token',signal,'"retained"',undefined,undefined,retained)).rejects.toMatchObject({clearAudience:true,retryAfterMs:2000});
 }
});
it.each(['identity changed','live viewing disabled'])('clears cached rows and both validators on a 503 policy reset: %s',async reason=>{
 vi.useFakeTimers();const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),requests:(string|null)[][]=[];let calls=0;
 const reset=new ApiFailure(reason,503,'policy-reset',2000);reset.clearAudience=true;
 const refresh=new AudienceRefresh({load:async(_signal,etag,tag)=>{requests.push([etag,tag]);if(++calls===1)return {...received(4),accessTag:'names-live'};if(calls===2)throw reset;return {...received(5),accessTag:'new-policy'};},receive,checked,failed,random:()=>0});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);expect(failed).toHaveBeenLastCalledWith(reset,true);expect(checked).toHaveBeenCalledTimes(1);
 refresh.refresh(true);await vi.advanceTimersByTimeAsync(1999);expect(requests).toHaveLength(2);await vi.advanceTimersByTimeAsync(1);
 expect(requests).toEqual([[null,null],['"revision-4"','names-live'],[null,null]]);expect(receive).toHaveBeenLastCalledWith(stamp(5));refresh.stop();
});
it('applies a policy reset received during a hide race before resuming the cooldown',async()=>{
 vi.useFakeTimers();const pending=deferred<AudienceResponse<AudienceWatermark>>(),failed=vi.fn(),requests:(string|null)[][]=[];let calls=0;
 const refresh=new AudienceRefresh({load:async(_signal,etag,tag)=>{requests.push([etag,tag]);if(++calls===1)return {...received(4),accessTag:'names-live'};if(calls===2)return pending.promise;return {...received(5),accessTag:'numbers-live'};},receive:vi.fn(),failed,random:()=>0});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);refresh.setActive(false);
 const reset=new ApiFailure('Policy changed',503,undefined,2000);reset.clearAudience=true;pending.reject(reset);await vi.advanceTimersByTimeAsync(0);
 expect(failed).toHaveBeenCalledWith(reset,true);refresh.setActive(true);await vi.advanceTimersByTimeAsync(1999);expect(requests).toHaveLength(2);await vi.advanceTimersByTimeAsync(1);
 expect(requests.at(-1)).toEqual([null,null]);refresh.stop();
});
it.each(['different-policy',null])('fails closed when a conditional response changes or omits a retained access tag: %s',async tag=>{
 vi.useFakeTimers();const failed=vi.fn(),checked=vi.fn(),requests:(string|null)[][]=[];let calls=0;
 const refresh=new AudienceRefresh({load:async(_signal,etag,accessTag)=>{requests.push([etag,accessTag]);if(++calls===1)return {...received(4),accessTag:'policy-a'};if(calls===2)return {status:304 as const,etag:'"revision-4"',accessTag:tag};return {...received(5),accessTag:'policy-b'};},receive:vi.fn(),checked,failed,random:()=>0});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);expect(failed).toHaveBeenCalledWith(expect.objectContaining({clearAudience:true}),true);expect(checked).toHaveBeenCalledTimes(1);
 refresh.refresh();await vi.advanceTimersByTimeAsync(0);expect(requests.at(-1)).toEqual([null,null]);refresh.stop();
});
it('does not replace the accepted access tag with an older projection',async()=>{
 vi.useFakeTimers();const requests:(string|null)[][]=[],failed=vi.fn();let calls=0;
 const refresh=new AudienceRefresh({load:async(_signal,etag,tag)=>{requests.push([etag,tag]);if(++calls===1)return {...received(4),accessTag:'policy-a'};if(calls===2)return {...received(3),accessTag:'older-policy'};return {status:304 as const,etag:'"revision-4"',accessTag:'policy-a'};},receive:vi.fn(),failed});
 refresh.start();await vi.advanceTimersByTimeAsync(2000);expect(requests).toEqual([[null,null],['"revision-4"','policy-a'],['"revision-4"','policy-a']]);expect(failed).not.toHaveBeenCalled();refresh.stop();
});
it('honors server cooldown across manual, forced and visibility refreshes while retaining results and the matching validator',async()=>{
 vi.useFakeTimers();const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),validators:(string|null)[]=[];let calls=0;
 const refresh=new AudienceRefresh({load:async(_signal,etag)=>{validators.push(etag);if(++calls===1)return received(4);if(calls===2)throw new ApiFailure('Busy',503,'busy-request',5000);return {status:304 as const,etag:'"revision-4"'};},receive,checked,failed,random:()=>.5});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);expect(calls).toBe(2);expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({status:503}),false);
 expect(receive).toHaveBeenCalledExactlyOnceWith(stamp(4));expect(checked).toHaveBeenCalledTimes(1);
 for(let i=0;i<5;i++){refresh.refresh();refresh.refresh(true);refresh.setActive(false);refresh.setActive(true);await vi.advanceTimersByTimeAsync(1000);expect(calls).toBe(2);}
 await vi.advanceTimersByTimeAsync(249);expect(calls).toBe(2);await vi.advanceTimersByTimeAsync(1);
 expect(calls).toBe(3);expect(validators).toEqual([null,'"revision-4"','"revision-4"']);expect(checked).toHaveBeenCalledTimes(2);expect(receive).toHaveBeenCalledTimes(1);refresh.stop();expect(vi.getTimerCount()).toBe(0);
});
it('preserves a cooldown received during a hide race and cancels a pending cooldown on stop',async()=>{
 vi.useFakeTimers();const pending=deferred<AudienceResponse<AudienceWatermark>>(),load=vi.fn(()=>pending.promise),failed=vi.fn();
 const refresh=new AudienceRefresh({load,receive:vi.fn(),failed,random:()=>0});refresh.start();refresh.setActive(false);
 pending.reject(new ApiFailure('Busy',503,undefined,5000));await vi.advanceTimersByTimeAsync(0);expect(failed).not.toHaveBeenCalled();
 refresh.setActive(true);refresh.refresh(true);await vi.advanceTimersByTimeAsync(4999);expect(load).toHaveBeenCalledTimes(1);
 refresh.stop();await vi.advanceTimersByTimeAsync(100000);expect(load).toHaveBeenCalledTimes(1);expect(vi.getTimerCount()).toBe(0);
});
it('defers an explicit offline probe until cooldown expiry without resuming automatic polling',async()=>{
 vi.useFakeTimers();const load=vi.fn().mockRejectedValueOnce(new ApiFailure('Limited',429,undefined,2000)).mockResolvedValueOnce(received(3)),receive=vi.fn();
 const refresh=new AudienceRefresh({load,receive,failed:vi.fn(),random:()=>0});refresh.setActive(false);refresh.refresh(true);await vi.advanceTimersByTimeAsync(0);
 refresh.refresh(true);await vi.advanceTimersByTimeAsync(1999);expect(load).toHaveBeenCalledTimes(1);await vi.advanceTimersByTimeAsync(1);expect(load).toHaveBeenCalledTimes(2);
 expect(receive).toHaveBeenCalledWith(stamp(3));await vi.advanceTimersByTimeAsync(30000);expect(load).toHaveBeenCalledTimes(2);refresh.stop();expect(vi.getTimerCount()).toBe(0);
});
it('loads retry metadata without replacing application error semantics or parsing 304 bodies',async()=>{
 vi.useFakeTimers();vi.setSystemTime('2026-11-22T08:00:00Z');
 const fetch=vi.fn().mockResolvedValueOnce(new Response('{"error":"Busy","requestId":"request-busy"}',{status:503,headers:{'Content-Type':'application/json','Retry-After':new Date(Date.now()+5000).toUTCString()}})).mockResolvedValueOnce(new Response('{"error":"Denied"}',{status:403,headers:{'Content-Type':'application/json','Retry-After':'120'}}));vi.stubGlobal('fetch',fetch);
 const signal=new AbortController().signal;
 await expect(loadAudience('/api/public/token',signal,'"retained"')).rejects.toMatchObject({message:'Busy',requestId:'request-busy',status:503,retryAfterMs:5000});
 await expect(loadAudience('/api/public/token',signal,'"retained"')).rejects.toMatchObject({message:'Denied',status:403,retryAfterMs:undefined});
});
it('keeps staggered refresh times when slow requests finish together',async()=>{
 vi.useFakeTimers();
 const started=Date.now(),pending=deferred<AudienceResponse<AudienceWatermark>>();
 const times:number[][]=[[],[]],failure=vi.fn();
 const viewers=times.map(requests=>new AudienceRefresh({
  load:async(_signal,etag)=>{
   requests.push(Date.now()-started);
   if(requests.length===1)return pending.promise;
   return {status:304 as const,etag};
  },receive:vi.fn(),failed:failure,
 }));
 viewers[0].start();await vi.advanceTimersByTimeAsync(250);viewers[1].start();
 await vi.advanceTimersByTimeAsync(2300);
 expect(times).toEqual([[0],[250]]);
 pending.resolve(received(1));
 await vi.advanceTimersByTimeAsync(449);
 expect(times).toEqual([[0],[250]]);
 await vi.advanceTimersByTimeAsync(1251);
 expect(times).toEqual([[0,3000,4000],[250,3250,4250]]);
 expect(failure).not.toHaveBeenCalled();
 viewers.forEach(viewer=>viewer.stop());expect(vi.getTimerCount()).toBe(0);
});
it('allows only one audience request and ignores a response from a disposed scope',async()=>{
 vi.useFakeTimers();const pending=deferred<AudienceResponse<AudienceWatermark>>(),load=vi.fn(()=>pending.promise),receive=vi.fn(),failed=vi.fn();const refresh=new AudienceRefresh({load,receive,failed});
 refresh.start();refresh.refresh();await vi.advanceTimersByTimeAsync(5000);expect(load).toHaveBeenCalledTimes(1);
 refresh.stop();expect(vi.getTimerCount()).toBe(0);expect(load).toHaveBeenCalledWith(expect.any(AbortSignal),null,null);pending.resolve(received(1));await Promise.resolve();expect(receive).not.toHaveBeenCalled();expect(failed).not.toHaveBeenCalled();
});
it('rejects older received projections, pauses hidden polling, and clears denied views',async()=>{
 vi.useFakeTimers();const receive=vi.fn(),failed=vi.fn();let calls=0;
 const refresh=new AudienceRefresh({load:async()=>{calls++;if(calls===1)return received(4);if(calls===2)return received(3);throw Object.assign(new Error('Sharing revoked'),{status:404});},receive,failed,random:()=>.5});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);expect(calls).toBe(2);expect(receive).toHaveBeenCalledTimes(1);expect(receive).toHaveBeenCalledWith(stamp(4));
 refresh.setActive(false);await vi.advanceTimersByTimeAsync(10000);expect(calls).toBe(2);refresh.setActive(true);await vi.advanceTimersByTimeAsync(0);expect(failed).toHaveBeenCalledWith(expect.objectContaining({status:404}),true);refresh.stop();
 expect(newerAudience(stamp(4),{generation:0,revision:99,accessVersion:99})).toBe(false);
 expect(newerAudience(stamp(4),{generation:2,revision:0,accessVersion:0})).toBe(true);
});
it('retains the last permitted response after a transient failure and backs off',async()=>{
 vi.useFakeTimers();const failed=vi.fn();let calls=0;
 const refresh=new AudienceRefresh({load:async()=>{calls++;throw new Error('Offline');},receive:vi.fn(),failed,random:()=>.5});refresh.start();await vi.advanceTimersByTimeAsync(0);expect(failed).toHaveBeenCalledWith(expect.any(Error),false);await vi.advanceTimersByTimeAsync(1999);expect(calls).toBe(1);await vi.advanceTimersByTimeAsync(1);expect(calls).toBe(2);refresh.stop();
});
it('keeps a validator paired with the accepted projection and checks unchanged results without replacing rows',async()=>{
 vi.useFakeTimers();const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),validators:(string|null)[]=[];let calls=0;
 const refresh=new AudienceRefresh({load:async(_signal,etag)=>{validators.push(etag);calls++;if(calls===1)return received(4);if(calls===2)return received(3);return {status:304 as const,etag:'"revision-4"'};},receive,checked,failed});
 refresh.start();await vi.advanceTimersByTimeAsync(2000);
 expect(validators).toEqual([null,'"revision-4"','"revision-4"']);expect(receive).toHaveBeenCalledExactlyOnceWith(stamp(4));expect(checked).toHaveBeenCalledTimes(2);expect(failed).not.toHaveBeenCalled();refresh.stop();
});
it.each([401,403,404,409])('clears the validator and retained projection after denied status %i',async status=>{
 vi.useFakeTimers();const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),validators:(string|null)[]=[];let calls=0;
 const refresh=new AudienceRefresh({load:async(_signal,etag)=>{validators.push(etag);calls++;if(calls===1)return received(4);if(calls===2)throw Object.assign(new Error('Access ended'),{status});if(calls===3)return {status:304 as const,etag:'"revision-4"'};return received(5);},receive,checked,failed,random:()=>.5});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({status}),true);
 await vi.advanceTimersByTimeAsync(2000);expect(validators).toEqual([null,'"revision-4"',null]);expect(checked).toHaveBeenCalledTimes(1);expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({status:502}),false);
 refresh.refresh();await vi.advanceTimersByTimeAsync(0);expect(validators.at(-1)).toBeNull();expect(receive).toHaveBeenLastCalledWith(stamp(5));expect(checked).toHaveBeenCalledTimes(2);refresh.stop();
});
it('requires the matching validator on 304 and preserves freshness across a transient failure',async()=>{
 vi.useFakeTimers();const receive=vi.fn(),checked=vi.fn(),failed=vi.fn(),validators:(string|null)[]=[];let calls=0;
 const refresh=new AudienceRefresh({load:async(_signal,etag)=>{validators.push(etag);calls++;if(calls===1)return received(4);if(calls===2)throw new Error('Offline');if(calls===3)return {status:304 as const,etag:'"revision-4"'};if(calls===4)return {status:304 as const,etag:'"different"'};return received(5);},receive,checked,failed,random:()=>.5});
 refresh.start();await vi.advanceTimersByTimeAsync(1000);expect(checked).toHaveBeenCalledTimes(1);expect(failed).toHaveBeenLastCalledWith(expect.any(Error),false);
 await vi.advanceTimersByTimeAsync(2000);expect(checked).toHaveBeenCalledTimes(2);expect(receive).toHaveBeenCalledTimes(1);
 await vi.advanceTimersByTimeAsync(1000);expect(checked).toHaveBeenCalledTimes(2);expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({status:502}),false);
 refresh.refresh();await vi.advanceTimersByTimeAsync(0);expect(validators).toEqual([null,'"revision-4"','"revision-4"','"revision-4"',null]);expect(receive).toHaveBeenLastCalledWith(stamp(5));refresh.stop();
});
it('accepts current identity and restore projections while rejecting an older access version',async()=>{
 vi.useFakeTimers();const receive=vi.fn(),validators:(string|null)[]=[];let calls=0;
 const projections=[{...stamp(4),accessVersion:2,identity:'numbers'},{...stamp(5),identity:'names'},{generation:2,revision:0,accessVersion:0,identity:'names'}];
 const refresh=new AudienceRefresh({load:async(_signal,etag)=>{validators.push(etag);const value=projections[calls++];return {status:200 as const,value,etag:`"state-${calls}"`};},receive,failed:vi.fn()});
 refresh.start();await vi.advanceTimersByTimeAsync(2000);expect(validators).toEqual([null,'"state-1"','"state-1"']);expect(receive.mock.calls.map(([value])=>value)).toEqual([projections[0],projections[2]]);refresh.stop();
});
it('starts a new scope without a validator and ignores an old in-flight conditional response after disposal',async()=>{
 vi.useFakeTimers();const pending=deferred<AudienceResponse<AudienceWatermark>>(),oldReceive=vi.fn(),oldChecked=vi.fn(),newReceive=vi.fn(),oldValidators:(string|null)[]=[],newValidators:(string|null)[]=[];let calls=0;
 const oldScope=new AudienceRefresh({load:async(_signal,etag)=>{oldValidators.push(etag);return ++calls===1?received(1):pending.promise;},receive:oldReceive,checked:oldChecked,failed:vi.fn()});
 oldScope.start();await vi.advanceTimersByTimeAsync(1000);oldScope.stop();
 const nextScope=new AudienceRefresh({load:async(_signal,etag)=>{newValidators.push(etag);return received(2);},receive:newReceive,failed:vi.fn()});nextScope.start();await vi.advanceTimersByTimeAsync(0);
 pending.resolve({status:304,etag:'"revision-1"'});await Promise.resolve();expect(oldValidators).toEqual([null,'"revision-1"']);expect(newValidators).toEqual([null]);expect(oldChecked).toHaveBeenCalledTimes(1);expect(newReceive).toHaveBeenCalledExactlyOnceWith(stamp(2));nextScope.stop();
});
it('sends exact conditional, access-policy and account headers and handles an empty 304 before JSON parsing',async()=>{
 const response=new Response(null,{status:304,headers:{ETag:'"opaque-etag"','X-OpenNock-Audience-Access':'opaque-policy'}}),json=vi.spyOn(response,'json'),fetch=vi.fn(async()=>response);vi.stubGlobal('fetch',fetch);
 const signal=new AbortController().signal;
 await expect(loadAudience('/api/events/event/results?round=round-key',signal,'"opaque-etag"','account-a','workspace-a','opaque-policy')).resolves.toEqual({status:304,etag:'"opaque-etag"',accessTag:'opaque-policy'});
 expect(json).not.toHaveBeenCalled();const [path,options]=fetch.mock.calls[0] as unknown as [string,RequestInit];expect(path).toBe('/api/events/event/results?round=round-key');expect(options).toMatchObject({signal,credentials:'same-origin',redirect:'error',cache:'no-store'});expect(new Headers(options.headers).get('If-None-Match')).toBe('"opaque-etag"');expect(new Headers(options.headers).get('X-OpenNock-User')).toBe('account-a');expect(new Headers(options.headers).get('X-OpenNock-Site')).toBe('workspace-a');
 expect(new Headers(options.headers).get('X-OpenNock-Audience-Access')).toBe('opaque-policy');
 await loadAudience('/api/public/token?audience=venue',signal,null);const next=fetch.mock.calls[1] as unknown as [string,RequestInit];expect(new Headers(next[1].headers).has('If-None-Match')).toBe(false);expect(new Headers(next[1].headers).has('X-OpenNock-User')).toBe(false);expect(new Headers(next[1].headers).has('X-OpenNock-Audience-Access')).toBe(false);
});
it.each(['json','malformed','html'])('keeps the explicit projection reset and cooldown when a 503 body is %s',async body=>{
 const response=new Response(body==='json'?'{"error":"Busy"}':body==='malformed'?'{':'<html>Busy</html>',{status:503,headers:{'Content-Type':body==='html'?'text/html':'application/json','Retry-After':'2','X-OpenNock-Projection-Reset':'1','X-OpenNock-Audience-Access':'new-policy'}});
 vi.stubGlobal('fetch',vi.fn(async()=>response));
 await expect(loadAudience('/api/public/token',new AbortController().signal,'"old"',undefined,undefined,'old-policy')).rejects.toMatchObject({clearAudience:true,retryAfterMs:2000});
});
it('retains application error and incomplete-response handling for conditional requests',async()=>{
 const fetch=vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({error:'Sharing revoked',requestId:'request-a'}),{status:403,headers:{'Content-Type':'application/json'}})).mockResolvedValueOnce(new Response('{',{status:200,headers:{'Content-Type':'application/json','X-Request-ID':'request-b'}})).mockResolvedValueOnce(new Response('<html>Sign in</html>',{status:200,headers:{'Content-Type':'text/html'}}));vi.stubGlobal('fetch',fetch);const signal=new AbortController().signal;
 await expect(loadAudience('/api/public/token',signal,'"retained"')).rejects.toMatchObject({message:'Sharing revoked',status:403,requestId:'request-a'});
 await expect(loadAudience('/api/public/token',signal,'"retained"')).rejects.toMatchObject({status:502,requestId:'request-b'});
 await expect(loadAudience('/api/public/token',signal,null)).rejects.toMatchObject({message:expect.stringContaining('did not return an application response')});
});
it('freezes every division page through rank changes, removes denied rows immediately, and admits new rows next cycle',()=>{
 const rows=[...Array.from({length:5},(_,i)=>({key:'junior-'+i,divisionKey:'Junior'})),...Array.from({length:3},(_,i)=>({key:'senior-'+i,divisionKey:'Senior'})),{key:'unknown',divisionKey:null}];
 let rotation=startRotation(rows,4);expect(rotation.pages.map(page=>page.rowKeys)).toEqual([['junior-0','junior-1','junior-2','junior-3'],['junior-4'],['senior-0','senior-1','senior-2'],['unknown']]);
 const changed=[{key:'new',divisionKey:'Junior'},rows[4],...rows.slice(0,4),...rows.slice(5)].filter(row=>row.key!=='junior-2');
 rotation=reconcileRotation(rotation,changed);expect(rotation.pages[0].rowKeys).toEqual(['junior-0','junior-1','junior-3']);expect(rotation.pages.flatMap(page=>page.rowKeys)).not.toContain('new');
 rotation=advanceRotation(rotation,changed,4);expect(rotation.pages[rotation.index].rowKeys).toEqual(['junior-4']);
 rotation=advanceRotation(rotation,changed,4);expect(rotation.pages[rotation.index].divisionKey).toBe('Senior');
 rotation=advanceRotation(rotation,changed,4);expect(rotation.pages[rotation.index].rowKeys).toEqual(['unknown']);
 rotation=advanceRotation(rotation,changed,4);expect(rotation.cycle).toBe(2);expect(rotation.pages[0].rowKeys).toEqual(['new','junior-4','junior-0','junior-1']);
 const moved=changed.map(row=>row.key==='junior-1'?{...row,divisionKey:'Senior'}:row);expect(reconcileRotation(rotation,moved).pages[0].rowKeys).not.toContain('junior-1');
});
it('wraps handout paragraphs at word boundaries while retaining every character of long links',async()=>{
 const pdf=await PDFDocument.create(),font=await pdf.embedFont(StandardFonts.Helvetica),measure=(text:string)=>font.widthOfTextAtSize(text,12);
 const paragraph='The organizer controls which results and identities appear. When live viewing is off, this link shows event information and any permitted published results.';
 const lines=wrapHandoutText(paragraph,measure);
 expect(lines).toHaveLength(2);expect(lines[0]).toMatch(/this link$/);expect(lines[1]).toMatch(/^shows event/);expect(lines.flatMap(line=>line.split(' '))).toEqual(paragraph.split(' '));
 const url=audienceUrl('https://open.example.test','opaque-spectator-token-that-must-remain-exact','spectator'),urlLines=wrapHandoutText(url,measure,100);
 expect(urlLines.length).toBeGreaterThan(1);expect(urlLines.join('')).toBe(url);for(const line of urlLines)expect(measure(line)).toBeLessThanOrEqual(100);
});
it('builds event-level separate audience URLs and a one-page handout with bounded Unicode title layout',async()=>{
 const spectator=audienceUrl('https://open.example.test','opaque-spectator','spectator'),venue=audienceUrl('https://open.example.test','opaque-venue','venue');
 expect(new URL(spectator).searchParams.get('round')).toBeNull();expect(spectator).not.toBe(venue);
 const name='弓道クラブの大会🏹'.repeat(20),layout=layoutHandoutTitle(name,(text,size)=>Array.from(text).length*size);
 expect(layout.lines.join('')).toBe(name);expect(layout.height).toBeLessThanOrEqual(112);for(const line of layout.lines)expect(Array.from(line).length*layout.size).toBeLessThanOrEqual(499);
 const pixel='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6hVQAAAAASUVORK5CYII=';
 const result=await spectatorHandout({name,date:'2026-11-24',status:'active',url:spectator,titleImage:{url:pixel,height:layout.height}}),pdf=await PDFDocument.load(result.bytes);
 expect(pdf.getPageCount()).toBe(1);expect(pdf.getTitle()).toBe(`${name} spectator handout`);expect(result.qr).toMatch(/^data:image\/png;base64,/);expect(pdf.getPage(0).getHeight()).toBeCloseTo(841.89);
});

it('allows one explicit probe while offline without resuming automatic polling',async()=>{
 vi.useFakeTimers();const load=vi.fn(async()=>received(3)),receive=vi.fn();
 const refresh=new AudienceRefresh({load,receive,failed:vi.fn()});refresh.setActive(false);refresh.refresh(true);await vi.advanceTimersByTimeAsync(0);
 expect(load).toHaveBeenCalledTimes(1);expect(receive).toHaveBeenCalledWith(stamp(3));await vi.advanceTimersByTimeAsync(30000);expect(load).toHaveBeenCalledTimes(1);refresh.stop();
});
