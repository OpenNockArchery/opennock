import {describe,expect,it} from 'vitest';
import {ProjectionResources,defaultProjectionLimits,type ProjectionLimits} from '../src/server/projection-resources';

const value=(body:string)=>({body,bytes:new TextEncoder().encode(body).byteLength,source:'built' as const});
const limits=(overrides:Partial<ProjectionLimits>={})=>({entries:16,bytes:4096,workspaceEntries:8,workspaceBytes:2048,valueBytes:1024,builds:4,workspaceBuilds:1,waiters:8,workspaceWaiters:4,...overrides});
function start(pool:ProjectionResources,workspace:object,key:string){
  const lease=pool.acquire(workspace,key);
  if(lease.kind!=='build')throw new Error(`Expected a build slot, received ${lease.kind}`);
  return lease;
}
function retain(pool:ProjectionResources,workspace:object,key:string,body:string){
  const result=value(body);start(pool,workspace,key).finish(result);return result;
}
function follow(pool:ProjectionResources,workspace:object,key:string){
  const lease=pool.acquire(workspace,key);
  if(lease.kind!=='wait')throw new Error(`Expected a wait slot, received ${lease.kind}`);
  return lease;
}

describe('bounded projection resources across workspaces',()=>{
  it('declares both isolate-wide and workspace budgets, including bounded active work',()=>{
    expect(defaultProjectionLimits).toEqual({entries:128,bytes:16*1024*1024,workspaceEntries:32,workspaceBytes:8*1024*1024,valueBytes:2*1024*1024+256,builds:4,workspaceBuilds:1,waiters:128,workspaceWaiters:64});
  });

  it('keeps colliding cache keys and active builds separate for distinct workspace objects',()=>{
    const pool=new ProjectionResources(limits()),a={},b={};
    const aBuild=start(pool,a,'same'),bBuild=start(pool,b,'same');
    const aWait=follow(pool,a,'same'),bWait=follow(pool,b,'same');
    aBuild.finish(value('A private projection'));
    expect(aWait.done()).toBe(true);expect(bWait.done()).toBe(false);
    expect(pool.get(a,'same')?.body).toBe('A private projection');expect(pool.get(b,'same')).toBeUndefined();
    bBuild.finish(value('B private projection'));
    expect(pool.get(b,'same')?.body).toBe('B private projection');expect(pool.get(a,'same')?.body).toBe('A private projection');
    aWait.release();bWait.release();expect(pool.stats()).toMatchObject({entries:2,builds:0,waiters:0});
  });

  it('charges retained strings and keys as UTF-16 independently of supplied UTF-8 metadata',()=>{
    const pool=new ProjectionResources(limits()),workspace={},key='🔑',body='弓😀é';
    const expected=2*(key.length+body.length);
    expect(expected).not.toBe(new TextEncoder().encode(key+body).byteLength);
    start(pool,workspace,key).finish({...value(body),bytes:0});
    expect(pool.stats(workspace)).toMatchObject({entries:1,bytes:expected});
    expect(pool.stats()).toMatchObject({entries:1,bytes:expected});
    expect(pool.get(workspace,key)?.body).toBe(body);
  });

  it('evicts the least recently read local value without spending another workspace’s allocation',()=>{
    const pool=new ProjectionResources(limits({workspaceEntries:2})),a={},b={};
    retain(pool,a,'one','1');retain(pool,a,'two','2');retain(pool,b,'other','B');
    expect(pool.get(a,'one')?.body).toBe('1');retain(pool,a,'three','3');
    expect(pool.get(a,'two')).toBeUndefined();expect(pool.get(a,'one')?.body).toBe('1');expect(pool.get(a,'three')?.body).toBe('3');
    expect(pool.get(b,'other')?.body).toBe('B');expect(pool.stats(a).entries).toBe(2);expect(pool.stats().entries).toBe(3);
  });

  it('enforces the global LRU entry limit across workspace boundaries',()=>{
    const pool=new ProjectionResources(limits({entries:2})),a={},b={},c={};
    retain(pool,a,'one','A');retain(pool,b,'two','B');pool.get(a,'one');retain(pool,c,'three','C');
    expect(pool.get(b,'two')).toBeUndefined();expect(pool.stats(b)).toMatchObject({entries:0,bytes:0});
    expect(pool.get(a,'one')?.body).toBe('A');expect(pool.get(c,'three')?.body).toBe('C');
    expect(pool.stats().entries).toBe(2);
  });

  it('applies the workspace byte bound before one club can evict another club’s retained result',()=>{
    const pool=new ProjectionResources(limits({workspaceBytes:12})),a={},b={};
    retain(pool,b,'b','BBB');retain(pool,a,'x','AAA');retain(pool,a,'y','YYY');
    expect(pool.get(a,'x')).toBeUndefined();expect(pool.get(a,'y')?.body).toBe('YYY');expect(pool.get(b,'b')?.body).toBe('BBB');
    expect(pool.stats(a)).toMatchObject({entries:1,bytes:8});expect(pool.stats().bytes).toBe(16);
  });

  it('enforces the global byte bound even when each workspace fits its individual allowance',()=>{
    const pool=new ProjectionResources(limits({bytes:12,workspaceBytes:12})),a={},b={};
    retain(pool,a,'x','AAA');retain(pool,b,'y','BBB');
    expect(pool.get(a,'x')).toBeUndefined();expect(pool.get(b,'y')?.body).toBe('BBB');
    expect(pool.stats()).toMatchObject({entries:1,bytes:8});expect(pool.stats(a).bytes).toBe(0);
  });

  it('keeps active build identity through ready-cache churn and preserves follower completion',()=>{
    const pool=new ProjectionResources(limits({entries:1,workspaceEntries:1,workspaceBuilds:2})),workspace={};
    const running=start(pool,workspace,'pending'),first=follow(pool,workspace,'pending');
    for(let index=0;index<40;index++)retain(pool,workspace,`ready-${index}`,'small');
    const second=follow(pool,workspace,'pending');
    expect(first.done()).toBe(false);expect(second.done()).toBe(false);expect(pool.stats()).toMatchObject({entries:1,builds:1,waiters:2});
    running.finish(value('original builder result'));
    expect(first.done()).toBe(true);expect(second.done()).toBe(true);expect(pool.get(workspace,'pending')?.body).toBe('original builder result');
    first.release();second.release();expect(pool.stats()).toMatchObject({entries:1,builds:0,waiters:0});
  });

  it('admits another workspace while a noisy workspace has exhausted its own build allowance',()=>{
    const pool=new ProjectionResources(limits({builds:2,workspaceBuilds:1})),a={},b={},c={};
    const first=start(pool,a,'slow');
    expect(pool.acquire(a,'another')).toEqual({kind:'busy',reason:'workspace-builds'});
    const second=start(pool,b,'healthy');
    expect(pool.acquire(c,'third')).toEqual({kind:'busy',reason:'isolate-builds'});
    expect(pool.stats()).toMatchObject({builds:2});
    first.finish();const third=start(pool,c,'third');second.finish();third.finish();
    expect(pool.stats()).toMatchObject({entries:0,bytes:0,builds:0,waiters:0});
  });

  it('bounds followers locally without consuming another workspace’s follower allocation',()=>{
    const pool=new ProjectionResources(limits({workspaceWaiters:2,waiters:6})),a={},b={};
    const aBuild=start(pool,a,'slow'),bBuild=start(pool,b,'healthy');
    const first=follow(pool,a,'slow'),second=follow(pool,a,'slow');
    expect(pool.acquire(a,'slow')).toEqual({kind:'busy',reason:'workspace-waiters'});
    const other=follow(pool,b,'healthy');expect(pool.stats(a).waiters).toBe(2);expect(pool.stats(b).waiters).toBe(1);
    first.release();first.release();const replacement=follow(pool,a,'slow');
    aBuild.finish();bBuild.finish();second.release();replacement.release();other.release();
    expect(pool.stats()).toMatchObject({builds:0,waiters:0});
  });

  it('enforces the global follower bound across otherwise permitted workspaces',()=>{
    const pool=new ProjectionResources(limits({workspaceWaiters:3,waiters:3})),a={},b={};
    const aBuild=start(pool,a,'a'),bBuild=start(pool,b,'b');
    const first=follow(pool,a,'a'),second=follow(pool,a,'a'),third=follow(pool,b,'b');
    expect(pool.acquire(b,'b')).toEqual({kind:'busy',reason:'isolate-waiters'});
    expect(pool.stats().waiters).toBe(3);
    first.release();const replacement=follow(pool,b,'b');
    aBuild.finish();bBuild.finish();second.release();third.release();replacement.release();
    expect(pool.stats()).toMatchObject({builds:0,waiters:0});
  });

  it('finishes and releases idempotently without replacing a received value or underflowing counters',()=>{
    const pool=new ProjectionResources(limits()),workspace={},builder=start(pool,workspace,'key'),waiter=follow(pool,workspace,'key');
    builder.finish(value('first'));const retained=pool.stats().bytes;
    builder.finish(value('late replacement'));builder.finish();
    expect(pool.get(workspace,'key')?.body).toBe('first');expect(pool.stats().bytes).toBe(retained);
    waiter.release();waiter.release();expect(pool.stats()).toMatchObject({builds:0,waiters:0});
  });

  it('allows a new build after failed work and cleans up failed followers through finally',()=>{
    const pool=new ProjectionResources(limits()),workspace={},builder=start(pool,workspace,'key'),waiter=follow(pool,workspace,'key');
    expect(()=>{try{throw new Error('Upstream failed');}finally{builder.finish();}}).toThrow('Upstream failed');
    expect(waiter.done()).toBe(true);expect(pool.get(workspace,'key')).toBeUndefined();
    expect(()=>{try{throw new Error('Caller cancelled');}finally{waiter.release();}}).toThrow('Caller cancelled');
    expect(pool.stats()).toMatchObject({entries:0,bytes:0,builds:0,waiters:0});
    retain(pool,workspace,'key','retry');expect(pool.get(workspace,'key')?.body).toBe('retry');
  });

  it('completes oversized builds without retaining their payload for followers',()=>{
    const pool=new ProjectionResources(limits({valueBytes:8})),workspace={};
    retain(pool,workspace,'a','123');expect(pool.stats().bytes).toBe(8); // Exact boundary, including key.
    const builder=start(pool,workspace,'b'),waiter=follow(pool,workspace,'b');
    builder.finish(value('1234'));expect(waiter.done()).toBe(true);expect(pool.get(workspace,'b')).toBeUndefined();
    waiter.release();expect(pool.stats()).toMatchObject({entries:1,bytes:8,builds:0,waiters:0});
    start(pool,workspace,'b').finish();expect(pool.stats().builds).toBe(0);
  });

  it('requires a new build when a completed follower’s result has already been evicted',()=>{
    const pool=new ProjectionResources(limits({entries:1,workspaceEntries:1})),workspace={};
    const builder=start(pool,workspace,'first'),waiter=follow(pool,workspace,'first');builder.finish(value('first result'));
    retain(pool,workspace,'next','replacement');
    expect(waiter.done()).toBe(true);expect(pool.get(workspace,'first')).toBeUndefined();
    start(pool,workspace,'first').finish();
    waiter.release();expect(pool.stats()).toMatchObject({entries:1,builds:0,waiters:0});
  });

  it('keeps retained values bounded and releases counters across hundreds of short-lived scopes',()=>{
    const pool=new ProjectionResources(limits({entries:5,workspaceEntries:1}));
    const scopes=Array.from({length:400},()=>({}));
    for(const [index,workspace] of scopes.entries()){
      const builder=start(pool,workspace,'same-key'),waiter=follow(pool,workspace,'same-key');
      builder.finish(index%2?value(`result-${index}`):undefined);waiter.release();
      expect(pool.stats().entries).toBeLessThanOrEqual(5);expect(pool.stats().bytes).toBeLessThanOrEqual(4096);
      expect(pool.stats()).toMatchObject({builds:0,waiters:0});
    }
    for(const workspace of scopes.slice(0,-10))expect(pool.stats(workspace)).toMatchObject({entries:0,bytes:0,builds:0,waiters:0});
    expect(pool.stats().entries).toBe(5);
  });
});
