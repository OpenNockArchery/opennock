import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';

vi.mock('react',()=>({useSyncExternalStore:(_subscribe:unknown,snapshot:()=>unknown)=>snapshot()}));

type Reply={type:string;ready?:boolean;version?:string;error?:string;activated?:boolean};
type Port={postMessage:(message:Reply)=>void};
class Channel {
  static instances:Channel[]=[];
  port1:{onmessage:((event:{data:unknown})=>void)|null;onmessageerror:(()=>void)|null;close:ReturnType<typeof vi.fn>}={onmessage:null,onmessageerror:null,close:vi.fn()};
  port2={postMessage:(data:unknown)=>this.port1.onmessage?.({data}),close:vi.fn()};
  constructor(){Channel.instances.push(this);}
}

beforeEach(()=>{vi.resetModules();vi.useFakeTimers();vi.stubEnv('PROD',true);Channel.instances=[];vi.stubGlobal('MessageChannel',Channel);});
afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();vi.unstubAllEnvs();vi.restoreAllMocks();});

async function setup(options:{statusReply?:boolean;statusSilent?:boolean;activationReply?:boolean;delayedActivation?:boolean}={}){
  let repairPort:Port|undefined;
  const worker={state:'activated',addEventListener:vi.fn(),postMessage:vi.fn((message:{type:string},ports:Port[])=>{
    if(message.type==='OPENNOCK_SHELL_REPAIR')repairPort=ports[0];
    else if(!options.statusSilent)ports[0].postMessage({type:message.type,ready:options.statusReply??false,version:'opennock-shell-original'});
  })};
  let waitingState='installed';const waitingListeners=new Set<()=>void>();
  const activateWaiting=()=>{waitingState='activated';for(const listener of waitingListeners)listener();};
  const waiting={get state(){return waitingState;},postMessage:vi.fn((message:{type:string},ports:Port[])=>{if(options.activationReply&&!options.delayedActivation)activateWaiting();ports[0].postMessage({type:message.type,activated:options.activationReply??false});}),addEventListener:vi.fn((type:string,listener:()=>void)=>{if(type==='statechange')waitingListeners.add(listener);}),removeEventListener:vi.fn((type:string,listener:()=>void)=>{if(type==='statechange')waitingListeners.delete(listener);})};
  const registration={active:worker,waiting,installing:null,addEventListener:vi.fn(),update:vi.fn(async()=>{})};
  const swListeners=new Map<string,()=>void>(),documentListeners=new Map<string,()=>void>(),windowListeners=new Map<string,()=>void>();
  const serviceWorker={controller:worker,register:vi.fn(async()=>registration),addEventListener:vi.fn((type:string,fn:()=>void)=>swListeners.set(type,fn))};
  const reload=vi.fn();vi.stubGlobal('navigator',{serviceWorker,onLine:true});vi.stubGlobal('window',{isSecureContext:true,location:{reload},addEventListener:vi.fn((type:string,fn:()=>void)=>windowListeners.set(type,fn))});
  vi.stubGlobal('document',{visibilityState:'visible',addEventListener:vi.fn((type:string,fn:()=>void)=>documentListeners.set(type,fn))});
  const shell=await import('../src/client/offline-shell');
  await shell.prepareOfflineShell();await Promise.resolve();
  return {shell,worker,waiting,registration,serviceWorker,swListeners,documentListeners,windowListeners,reload,activateWaiting,reply:(reply:Partial<Reply>={})=>repairPort!.postMessage({type:'OPENNOCK_SHELL_REPAIR',ready:true,version:'opennock-shell-original',...reply})};
}

describe('explicit offline shell repair client',()=>{
  it('repairs the current worker once and leaves waiting update activation to the normal lifecycle',async()=>{
    const fixture=await setup();
    expect(fixture.shell.useOfflineShell()).toMatchObject({status:'failed',canRepair:true});
    const first=fixture.shell.repairOfflineShell(),second=fixture.shell.repairOfflineShell();
    expect(second).toBe(first);expect(fixture.shell.useOfflineShell()).toMatchObject({status:'repairing',canRepair:true});
    expect(fixture.worker.postMessage.mock.calls.map(([message])=>message.type)).toEqual(['OPENNOCK_SHELL_STATUS','OPENNOCK_SHELL_REPAIR']);
    fixture.reply();expect(await first).toBe(true);
    expect(fixture.shell.useOfflineShell()).toMatchObject({status:'update-ready',canRepair:false});
    expect(fixture.waiting.postMessage).not.toHaveBeenCalled();expect(fixture.serviceWorker.register).toHaveBeenCalledTimes(1);
    for(const channel of Channel.instances){expect(channel.port1.close).toHaveBeenCalledTimes(1);expect(channel.port2.close).toHaveBeenCalledTimes(1);}
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds an unanswered status channel and exposes repair without claiming readiness',async()=>{
    const fixture=await setup({statusSilent:true});
    await vi.advanceTimersByTimeAsync(3000);
    expect(fixture.shell.useOfflineShell()).toMatchObject({status:'failed',canRepair:true});
    expect(Channel.instances[0].port1.close).toHaveBeenCalledTimes(1);expect(Channel.instances[0].port2.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds an unanswered repair, closes its ports and ignores a later ready message',async()=>{
    const fixture=await setup(),repair=fixture.shell.repairOfflineShell();
    await vi.advanceTimersByTimeAsync(34999);expect(fixture.shell.useOfflineShell().status).toBe('repairing');
    await vi.advanceTimersByTimeAsync(1);expect(await repair).toBe(false);
    expect(fixture.shell.useOfflineShell()).toMatchObject({status:'failed',canRepair:true});
    fixture.reply();expect(fixture.shell.useOfflineShell().status).toBe('failed');
    expect(Channel.instances.at(-1)!.port1.close).toHaveBeenCalledTimes(1);expect(Channel.instances.at(-1)!.port2.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows a build mismatch honestly and preserves the option to retry without selecting an update',async()=>{
    const fixture=await setup(),repair=fixture.shell.repairOfflineShell();
    fixture.reply({ready:false,error:'build-mismatch'});expect(await repair).toBe(false);
    expect(fixture.shell.useOfflineShell()).toMatchObject({status:'failed',canRepair:true});
    expect(fixture.shell.useOfflineShell().message).toContain('until your scores are sent');
    expect(fixture.shell.useOfflineShell().message).toContain('This version of the app is out of date');
    expect(fixture.waiting.postMessage).not.toHaveBeenCalled();
  });

  it('rejects a malformed reply and can issue a fresh explicit repair afterward',async()=>{
    const fixture=await setup(),first=fixture.shell.repairOfflineShell();
    fixture.reply({type:'OPENNOCK_SHELL_STATUS'});expect(await first).toBe(false);
    const second=fixture.shell.repairOfflineShell();fixture.reply();expect(await second).toBe(true);
    expect(fixture.worker.postMessage.mock.calls.filter(([message])=>message.type==='OPENNOCK_SHELL_REPAIR')).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not let a superseded worker claim readiness for the new controller',async()=>{
    const fixture=await setup(),repair=fixture.shell.repairOfflineShell();
    const next={state:'activated',addEventListener:vi.fn(),postMessage:vi.fn((message:{type:string},ports:Port[])=>ports[0].postMessage({type:message.type,ready:false,version:'opennock-shell-newer'}))};
    fixture.serviceWorker.controller=next;fixture.registration.active=next;
    fixture.reply();expect(await repair).toBe(false);await Promise.resolve();
    expect(fixture.shell.useOfflineShell()).toMatchObject({status:'failed',canRepair:true});
    expect(next.postMessage).toHaveBeenCalledWith({type:'OPENNOCK_SHELL_STATUS'},expect.any(Array));
  });

  it('handles postMessage failure without leaking the repair deadline',async()=>{
    const fixture=await setup();fixture.worker.postMessage.mockImplementation(()=>{throw new Error('Worker unavailable');});
    expect(await fixture.shell.repairOfflineShell()).toBe(false);
    expect(fixture.shell.useOfflineShell()).toMatchObject({status:'failed',canRepair:true});
    expect(vi.getTimerCount()).toBe(0);
  });

  it('checks for a newer shell on first load, focus and reconnection, then reloads only after requested activation',async()=>{
    const fixture=await setup({activationReply:true});
    expect(fixture.registration.update).toHaveBeenCalledTimes(1);
    fixture.documentListeners.get('visibilitychange')!();fixture.windowListeners.get('online')!();
    expect(fixture.registration.update).toHaveBeenCalledTimes(3);
    expect(await fixture.shell.activateOfflineUpdateWhenSafe()).toBe(true);
    expect(fixture.waiting.postMessage).toHaveBeenCalledWith({type:'OPENNOCK_SHELL_ACTIVATE'},expect.any(Array));
    expect(fixture.reload).toHaveBeenCalledTimes(1);
    fixture.swListeners.get('controllerchange')!();
    expect(fixture.reload).toHaveBeenCalledTimes(1);
  });

  it('keeps a waiting update pending when the worker declines unsafe activation',async()=>{
    const fixture=await setup();
    expect(await fixture.shell.activateOfflineUpdateWhenSafe()).toBe(false);
    expect(fixture.reload).not.toHaveBeenCalled();
    expect(fixture.shell.useOfflineShell().status).toBe('update-ready');
  });

  it('retains the incomplete update warning when the controlling shell reports ready',async()=>{
    const fixture=await setup({statusReply:true});
    fixture.waiting.postMessage.mockImplementationOnce(({type},ports)=>ports[0].postMessage({type,activated:false,error:'incomplete'}));
    expect(await fixture.shell.activateOfflineUpdateWhenSafe()).toBe(false);
    expect(fixture.reload).not.toHaveBeenCalled();
    fixture.windowListeners.get('online')!();
    await Promise.resolve();await Promise.resolve();
    expect(fixture.shell.useOfflineShell()).toMatchObject({status:'failed',canRepair:false,message:expect.stringContaining('update didn’t finish')});
  });

  it('avoids forced activation on an offline restart and reload if connectivity drops during activation',async()=>{
    const fixture=await setup({statusReply:true,activationReply:true,delayedActivation:true});
    vi.stubGlobal('navigator',{serviceWorker:fixture.serviceWorker,onLine:false});
    expect(await fixture.shell.activateOfflineUpdateWhenSafe()).toBe(false);
    expect(fixture.waiting.postMessage).not.toHaveBeenCalled();
    vi.stubGlobal('navigator',{serviceWorker:fixture.serviceWorker,onLine:true});
    const activation=fixture.shell.activateOfflineUpdateWhenSafe();
    await Promise.resolve();
    vi.stubGlobal('navigator',{serviceWorker:fixture.serviceWorker,onLine:false});
    fixture.activateWaiting();
    expect(await activation).toBe(false);
    expect(fixture.reload).not.toHaveBeenCalled();
  });

  it('checks safety before requesting activation and again before reloading',async()=>{
    const fixture=await setup({activationReply:true});
    const canceledBefore=await fixture.shell.activateOfflineUpdateWhenSafe(()=>false);
    expect(canceledBefore).toBe(false);expect(fixture.waiting.postMessage).not.toHaveBeenCalled();
    let checks=0;
    const canceledAfter=await fixture.shell.activateOfflineUpdateWhenSafe(()=>++checks===1);
    expect(canceledAfter).toBe(false);expect(fixture.waiting.postMessage).toHaveBeenCalledTimes(1);
    expect(fixture.reload).not.toHaveBeenCalled();
  });

  it('waits for the worker activated state before reloading and times out safely',async()=>{
    const fixture=await setup({activationReply:true,delayedActivation:true});
    const activation=fixture.shell.activateOfflineUpdateWhenSafe();
    await Promise.resolve();await Promise.resolve();
    expect(fixture.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9999);expect(fixture.reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);expect(await activation).toBe(false);
    expect(fixture.reload).not.toHaveBeenCalled();expect(vi.getTimerCount()).toBe(0);
  });
});
