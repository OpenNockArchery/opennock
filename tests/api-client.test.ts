import {afterEach,describe,expect,it,vi} from 'vitest';
import {api,ApiFailure,ApiTransportFailure,checkedReceipts,post,setRequestIdentity,parseRetryAfter,SyncRetryGate,ServerCooldown} from '../src/client/api';
import type {ScoreOperation} from '../src/domain/types';

afterEach(()=>{setRequestIdentity(null);vi.restoreAllMocks();vi.unstubAllGlobals();vi.useRealTimers();});
describe('server-requested retry cooldown',()=>{
  it('parses bounded delta seconds and HTTP dates only for 429/503',()=>{
    const now=Date.UTC(2026,10,22,8,0,0);
    for(const status of [429,503]){
      expect(parseRetryAfter('2',status,now)).toBe(2000);
      expect(parseRetryAfter('0',status,now)).toBe(0);
      expect(parseRetryAfter('999999999999999999999999999999999',status,now)).toBe(300000);
      expect(parseRetryAfter(new Date(now+15000).toUTCString(),status,now)).toBe(15000);
      expect(parseRetryAfter('Sunday, 22-Nov-26 08:00:15 GMT',status,now)).toBe(15000);
      expect(parseRetryAfter('Sun Nov 22 08:00:15 2026',status,now)).toBe(15000);
      expect(parseRetryAfter(new Date(now-1000).toUTCString(),status,now)).toBe(0);
      expect(parseRetryAfter(new Date(now+300000).toUTCString(),status,now)).toBe(300000);
      for(const value of [null,'','tomorrow','-2','1.5','2, 3','Infinity','Sun, 22 Invalid 2026 08:00:00 GMT','Tue, 31 Feb 2026 08:00:00 GMT','Mon, 22 Nov 2026 08:00:00 GMT'])expect(parseRetryAfter(value,status,now)).toBeUndefined();
    }
    for(const status of [200,304,400,401,403,409,500,502])expect(parseRetryAfter('120',status,now)).toBeUndefined();
    expect(new ApiFailure('Legacy',409,'request-id')).toMatchObject({message:'Legacy',status:409,requestId:'request-id',retryAfterMs:undefined});
  });
  it.each([429,503])('retains the application error, request ID and retry metadata on HTTP %s',async status=>{
    vi.useFakeTimers();vi.setSystemTime('2026-11-22T08:00:00Z');
    vi.stubGlobal('fetch',vi.fn(async()=>new Response('{"error":"Busy; retry shortly","requestId":"request-busy"}',{status,headers:{'Content-Type':'application/json','Retry-After':'2'}})));
    await expect(api('/changes')).rejects.toMatchObject({message:'Busy; retry shortly',status,requestId:'request-busy',retryAfterMs:2000});
    expect(vi.getTimerCount()).toBe(0);
  });
  it('does not lose a valid cooldown when a 503 has HTML or malformed JSON',async()=>{
    const fetch=vi.fn().mockResolvedValueOnce(new Response('<html>Busy</html>',{status:503,headers:{'Content-Type':'text/html','Retry-After':'2'}})).mockResolvedValueOnce(new Response('{',{status:503,headers:{'Content-Type':'application/json','Retry-After':'3'}}));vi.stubGlobal('fetch',fetch);
    await expect(api('/changes')).rejects.toMatchObject({status:503,retryAfterMs:2000,message:expect.stringContaining('Couldn’t reach Open Nock')});
    await expect(api('/changes')).rejects.toMatchObject({status:502,retryAfterMs:3000,message:expect.stringContaining('incomplete')});
  });
  it('keeps the authentication message and full account cooldown with a header request ID',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({message:'Too many attempts. Try again shortly.'},{status:429,headers:{'Retry-After':'300','X-Request-ID':'auth-request'}})));
    await expect(post('/login',{})).rejects.toMatchObject({message:'Too many attempts. Try again shortly.',status:429,retryAfterMs:300000,requestId:'auth-request'});
    const now=Date.now(),time=vi.spyOn(Date,'now').mockReturnValue(now),gate=new ServerCooldown(()=>0);
    gate.failed(new ApiFailure('Wait',429,undefined,300000));time.mockReturnValue(now+120000);expect(gate.remaining()).toBe(180000);
    time.mockReturnValue(now+300000);expect(gate.remaining()).toBe(0);
  });
  it('lets force override ordinary/offline backoff but never a server deadline or its positive jitter',async()=>{
    vi.useFakeTimers();const gate=new SyncRetryGate(()=>.5);
    expect(gate.allows(false)).toBe(false);expect(gate.allows(false,true)).toBe(true);
    gate.failed(new ApiTransportFailure('network'));
    expect(gate.allows(true)).toBe(false);expect(gate.allows(true,true)).toBe(true);
    gate.failed(new ApiFailure('Busy',503,undefined,2000));
    for(let i=0;i<4;i++){expect(gate.allows(true,true)).toBe(false);expect(gate.allows(false,true)).toBe(false);await vi.advanceTimersByTimeAsync(500);}
    expect(gate.allows(true,true)).toBe(false);await vi.advanceTimersByTimeAsync(249);expect(gate.allows(true,true)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);expect(gate.allows(false,true)).toBe(true);
    gate.succeeded();expect(gate.allows(true)).toBe(true);expect(gate.allows(false)).toBe(false);
  });
  it('does not shorten an existing cooldown or erase it when local retry state resets',async()=>{
    vi.useFakeTimers();const gate=new SyncRetryGate(()=>0),cooldown=new ServerCooldown(()=>0);
    gate.failed(new ApiFailure('Busy',503,undefined,10000));gate.succeeded();
    cooldown.failed(new ApiFailure('Busy',503,undefined,10000));await vi.advanceTimersByTimeAsync(1000);
    gate.failed(new ApiFailure('Busy',503,undefined,2000));cooldown.failed(new ApiFailure('Busy',503,undefined,2000));
    expect(cooldown.remaining()).toBe(9000);await vi.advanceTimersByTimeAsync(8999);expect(gate.allows(true,true)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);expect(gate.allows(true,true)).toBe(true);expect(cooldown.remaining()).toBe(0);
    cooldown.failed(new ApiFailure('Busy',503,undefined,2000));cooldown.clear();expect(cooldown.remaining()).toBe(0);
  });
  it('retries the same queued command only after the server cooldown, including repeated manual probes',async()=>{
    vi.useFakeTimers();const gate=new SyncRetryGate(()=>0),operations=[{id:'exact-command',baseRevision:4,predecessorId:'previous',marks:[{id:'arrow',symbol:'9'}]}];
    const serialized=JSON.stringify({operations}),fetch=vi.fn().mockResolvedValueOnce(new Response('{"error":"Busy"}',{status:503,headers:{'Content-Type':'application/json','Retry-After':'2'}})).mockResolvedValueOnce(new Response('{"ok":true}',{headers:{'Content-Type':'application/json'}}));vi.stubGlobal('fetch',fetch);
    const attempt=async(force=false)=>{if(!gate.allows(false,force))return;try{await post('/operations',{operations});gate.succeeded();}catch(error){gate.failed(error);}};
    await attempt(true);await attempt(true);await vi.advanceTimersByTimeAsync(1999);await attempt(true);expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);await attempt(true);expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.map(call=>call[1].body)).toEqual([serialized,serialized]);expect(JSON.stringify({operations})).toBe(serialized);
  });
});
describe('private API transport',()=>{
  it('binds requests to the unlocked account so a changed cookie cannot switch the acting member',async()=>{
    const fetch=vi.fn().mockImplementation(()=>Promise.resolve(new Response('{}',{headers:{'Content-Type':'application/json'}})));
    vi.stubGlobal('fetch',fetch);
    setRequestIdentity('device-owner','workspace-a');
    await post('/operations',{operations:[]});
    expect(new Headers(fetch.mock.calls[0][1].headers).get('X-OpenNock-User')).toBe('device-owner');
    expect(new Headers(fetch.mock.calls[0][1].headers).get('X-OpenNock-Site')).toBe('workspace-a');
    setRequestIdentity(null);
    await post('/login',{});
    expect(new Headers(fetch.mock.calls[1][1].headers).has('X-OpenNock-User')).toBe(false);
    expect(new Headers(fetch.mock.calls[1][1].headers).has('X-OpenNock-Site')).toBe(false);
  });
  it('does not treat an Access login HTML page as a successful API response',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('<html>Sign in</html>',{status:200,headers:{'Content-Type':'text/html'}})));
    await expect(post('/operations',{operations:[]})).rejects.toBeInstanceOf(ApiFailure);
  });
  it('does not follow redirects and keeps credential scope at the same origin',async()=>{
    const fetch=vi.fn().mockResolvedValue(new Response('{"ok":true}',{headers:{'Content-Type':'application/json; charset=utf-8'}}));
    vi.stubGlobal('fetch',fetch);
    await expect(api('/ready',{redirect:'follow',credentials:'include'})).resolves.toEqual({ok:true});
    expect(fetch.mock.calls[0][1]).toMatchObject({redirect:'error',credentials:'same-origin'});
  });
  it('rejects malformed JSON without treating it as an empty receipt',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('{"receipts":',{headers:{'Content-Type':'application/json'}})));
    await expect(post('/operations',{operations:[]})).rejects.toThrow('reply was incomplete');
  });
  it('preserves structured authorization errors and request correlation',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('{"error":"Sign in is required.","requestId":"request-1"}',{status:401,headers:{'Content-Type':'application/json'}})));
    await expect(api('/bootstrap')).rejects.toMatchObject({status:401,requestId:'request-1',message:'Sign in is required.'});
  });
  it('bounds missing response headers at twenty seconds without retrying or depending on transport abort',async()=>{
    vi.useFakeTimers();let signal:AbortSignal|undefined;
    const fetch=vi.fn((_path:string,options:RequestInit)=>{signal=options.signal!;return new Promise<Response>(()=>{});});vi.stubGlobal('fetch',fetch);
    const request=api('/session'),failure=expect(request).rejects.toMatchObject({name:'ApiTransportFailure',kind:'timeout'});
    await vi.advanceTimersByTimeAsync(19_999);expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);await failure;
    expect(signal?.aborted).toBe(true);expect(fetch).toHaveBeenCalledTimes(1);expect(vi.getTimerCount()).toBe(0);
  });
  it('uses one deadline across headers and a stalled JSON body',async()=>{
    vi.useFakeTimers();let headers!:(response:Response)=>void;
    const response=new Response(new ReadableStream({start(){}}),{headers:{'Content-Type':'application/json'}}),json=vi.spyOn(response,'json');
    vi.stubGlobal('fetch',vi.fn(()=>new Promise<Response>(resolve=>{headers=resolve;})));
    const request=api('/bootstrap',{timeoutMs:1000}),failure=expect(request).rejects.toMatchObject({kind:'timeout'});
    await vi.advanceTimersByTimeAsync(900);headers(response);await vi.advanceTimersByTimeAsync(0);expect(json).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);await failure;expect(vi.getTimerCount()).toBe(0);
  });
  it('allows two minutes for FormData without assigning a JSON content type',async()=>{
    vi.useFakeTimers();const form=new FormData();form.append('file',new Blob(['synthetic paper']),'paper.pdf');
    const fetch=vi.fn(()=>new Promise<Response>(()=>{}));vi.stubGlobal('fetch',fetch);
    const request=api('/evidence',{method:'POST',body:form}),failure=expect(request).rejects.toMatchObject({kind:'timeout'});
    const options=fetch.mock.calls[0] as unknown as [string,RequestInit];expect(options[1].body).toBe(form);expect(new Headers(options[1].headers).has('Content-Type')).toBe(false);
    await vi.advanceTimersByTimeAsync(119_999);expect(options[1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);await failure;expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each(['headers','body'] as const)('composes caller cancellation during %s and removes its listener and deadline',async phase=>{
    vi.useFakeTimers();const caller=new AbortController(),add=vi.spyOn(caller.signal,'addEventListener'),remove=vi.spyOn(caller.signal,'removeEventListener');
    let inner:AbortSignal|undefined;
    const response=new Response(new ReadableStream({start(){}}),{headers:{'Content-Type':'application/json'}});
    const fetch=vi.fn((_path:string,options:RequestInit)=>{inner=options.signal!;return phase==='headers'?new Promise<Response>(()=>{}):Promise.resolve(response);});vi.stubGlobal('fetch',fetch);
    const request=api('/operations',{signal:caller.signal}),failure=expect(request).rejects.toMatchObject({kind:'cancelled'});
    await vi.advanceTimersByTimeAsync(0);expect(inner).not.toBe(caller.signal);caller.abort();await failure;
    expect(inner?.aborted).toBe(true);expect(remove).toHaveBeenCalledWith('abort',add.mock.calls[0][1]);expect(vi.getTimerCount()).toBe(0);expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not dispatch an already cancelled request',async()=>{
    vi.useFakeTimers();const caller=new AbortController();caller.abort();const fetch=vi.fn();vi.stubGlobal('fetch',fetch);
    await expect(api('/bootstrap',{signal:caller.signal})).rejects.toMatchObject({kind:'cancelled'});
    expect(fetch).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
  });
  it.each([200,401])('cleans up after HTTP %s without a later abort or authorization fallback',async status=>{
    vi.useFakeTimers();const caller=new AbortController(),add=vi.spyOn(caller.signal,'addEventListener'),remove=vi.spyOn(caller.signal,'removeEventListener');let signal:AbortSignal|undefined;
    const fetch=vi.fn((_path:string,options:RequestInit)=>{signal=options.signal!;return Promise.resolve(new Response(status===200?'{"ok":true}':'{"error":"Sign in required"}',{status,headers:{'Content-Type':'application/json'}}));});vi.stubGlobal('fetch',fetch);
    if(status===200)await expect(api('/ready',{signal:caller.signal})).resolves.toEqual({ok:true});
    else await expect(api('/ready',{signal:caller.signal})).rejects.toBeInstanceOf(ApiFailure);
    expect(remove).toHaveBeenCalledWith('abort',add.mock.calls[0][1]);expect(vi.getTimerCount()).toBe(0);
    caller.abort();await vi.advanceTimersByTimeAsync(120_000);expect(signal?.aborted).toBe(false);expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each(['headers','body'] as const)('identifies a disconnected %s as uncertain transport without retry',async phase=>{
    vi.useFakeTimers();const response=new Response('{}',{headers:{'Content-Type':'application/json'}});vi.spyOn(response,'json').mockRejectedValue(new TypeError('connection lost'));
    const fetch=vi.fn(()=>phase==='headers'?Promise.reject(new TypeError('connection lost')):Promise.resolve(response));vi.stubGlobal('fetch',fetch);
    const request=api('/bootstrap');await expect(request).rejects.toBeInstanceOf(ApiTransportFailure);await expect(request).rejects.toMatchObject({kind:'network'});
    expect(fetch).toHaveBeenCalledTimes(1);expect(vi.getTimerCount()).toBe(0);
  });
  it('does not leak timeoutMs into fetch options and honors an explicit upload deadline',async()=>{
    vi.useFakeTimers();const fetch=vi.fn(()=>new Promise<Response>(()=>{}));vi.stubGlobal('fetch',fetch);
    const request=api('/evidence',{method:'POST',body:new FormData(),timeoutMs:50}),failure=expect(request).rejects.toMatchObject({kind:'timeout'});
    expect((fetch.mock.calls[0] as unknown as [string,RequestInit])[1]).not.toHaveProperty('timeoutMs');
    await vi.advanceTimersByTimeAsync(50);await failure;
  });
});

describe('receipt validation before queue removal',()=>{
  const operations=[{id:'operation-1',baseRevision:4}] as ScoreOperation[];
  const receipt={operationId:'operation-1',status:'received',revision:5,receivedAt:'2026-11-21T22:00:00.000Z'};
  it('requires the exact operation, next revision, durable timestamp and one receipt per operation',()=>{
    for(const value of [{...receipt,revision:4},{...receipt,receivedAt:undefined},{...receipt,operationId:'other'}, {...receipt,status:'success'}])expect(()=>checkedReceipts({receipts:[value]},operations)).toThrow(ApiFailure);
    expect(()=>checkedReceipts({receipts:[receipt,receipt]},operations)).toThrow(ApiFailure);
    expect(()=>checkedReceipts({receipts:[]},operations)).toThrow(ApiFailure);
    expect(checkedReceipts({receipts:[receipt]},operations)).toEqual([receipt]);
  });
  it('keeps explicit conflict/rejection reasons while rejecting malformed status objects',()=>{
    const conflict={operationId:'operation-1',status:'conflict',reason:'Another version exists.'};
    expect(checkedReceipts({receipts:[conflict]},operations)).toEqual([conflict]);
    expect(()=>checkedReceipts({receipts:[{...conflict,reason:''}]},operations)).toThrow(ApiFailure);
    expect(()=>checkedReceipts({receipts:[{...conflict,retry:'concurrent-change'}]},operations)).toThrow(ApiFailure);
    expect(()=>checkedReceipts({receipts:[{...conflict,status:'blocked',retry:'ignore-permission'}]},operations)).toThrow(ApiFailure);
    expect(checkedReceipts({receipts:[{...conflict,status:'blocked',retry:'concurrent-change'}]},operations)[0].retry).toBe('concurrent-change');
  });
});
