import {afterEach,describe,expect,it,vi} from 'vitest';
import {DeviceStorageHealth} from '../src/client/storage-health';

afterEach(()=>vi.useRealTimers());
describe('device storage policy reporting',()=>{
  it('checks without requesting permission and reports best effort independently of quota',async()=>{
    const persist=vi.fn(async()=>true),health=new DeviceStorageHealth({persist,persisted:async()=>false,estimate:async()=>({usage:1024,quota:2048})});
    await health.refresh();
    expect(persist).not.toHaveBeenCalled();
    expect(health.snapshot()).toEqual({protection:'best-effort',requesting:false,canRequest:true,usage:1024,quota:2048});
  });
  it('invokes the browser request inside the user gesture and retains a denied result',async()=>{
    const persist=vi.fn(async()=>false),health=new DeviceStorageHealth({persist});
    const request=health.request();expect(persist).toHaveBeenCalledTimes(1);expect(health.snapshot().requesting).toBe(true);
    await request;expect(health.snapshot().protection).toBe('best-effort');expect(health.snapshot().requesting).toBe(false);
  });
  it('does not lose a successful grant when the independent quota query fails',async()=>{
    const health=new DeviceStorageHealth({persist:async()=>true,estimate:async()=>{throw Error('unavailable');}});
    await health.request();expect(health.snapshot()).toEqual({protection:'persistent',requesting:false,canRequest:true,usage:undefined,quota:undefined});
  });
  it('reports missing, throwing and rejected APIs without implying data loss or protection',async()=>{
    const absent=new DeviceStorageHealth(undefined);await absent.refresh();expect(absent.snapshot().protection).toBe('unavailable');
    const unsupported=new DeviceStorageHealth({estimate:async()=>({usage:0,quota:100})});await unsupported.refresh();expect(unsupported.snapshot().protection).toBe('unavailable');
    for(const persist of [()=>{throw Error('blocked');},async()=>{throw Error('blocked');}]){
      const health=new DeviceStorageHealth({persist});await health.request();expect(health.snapshot().protection).toBe('unknown');expect(health.snapshot().requesting).toBe(false);
    }
  });
  it('bounds a stalled permission result and ignores its late completion',async()=>{
    vi.useFakeTimers();let resolve!:(value:boolean)=>void;
    const health=new DeviceStorageHealth({persist:()=>new Promise<boolean>(done=>{resolve=done;})});
    const request=health.request();await vi.advanceTimersByTimeAsync(5000);await request;
    expect(health.snapshot().protection).toBe('unknown');expect(health.snapshot().requesting).toBe(false);
    resolve(true);await Promise.resolve();expect(health.snapshot().protection).toBe('unknown');
  });
  it('supersedes an old status read and suppresses duplicate requests while requesting',async()=>{
    let resolveOld!:(value:boolean)=>void,resolveGrant!:(value:boolean)=>void;
    const persist=vi.fn(()=>new Promise<boolean>(done=>{resolveGrant=done;}));
    const health=new DeviceStorageHealth({persisted:()=>new Promise<boolean>(done=>{resolveOld=done;}),persist});
    const old=health.refresh(),grant=health.request();await health.request();await health.refresh();expect(persist).toHaveBeenCalledTimes(1);
    resolveGrant(true);await grant;resolveOld(false);await old;expect(health.snapshot().protection).toBe('persistent');
  });
  it('filters unusable quota estimates without hiding a confirmed policy',async()=>{
    const health=new DeviceStorageHealth({persisted:async()=>true,estimate:async()=>({usage:NaN,quota:-1})});
    await health.refresh();expect(health.snapshot()).toEqual({protection:'persistent',requesting:false,canRequest:false,usage:undefined,quota:undefined});
  });
});
