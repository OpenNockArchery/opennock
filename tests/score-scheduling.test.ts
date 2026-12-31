import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {scheduleUpload} from '../src/server/score-scheduling';

beforeEach(()=>vi.useFakeTimers());
afterEach(()=>vi.useRealTimers());

function fixture(){
  const db={} as D1Database;
  const active=new Set<number>();
  const starts:number[]=[];
  const releases=new Map<number,()=>void>();
  const start=(id:number,count=40,signal=new AbortController().signal)=>scheduleUpload(db,count,signal,async()=>{
    starts.push(id);
    active.add(id);
    await new Promise<void>(resolve=>releases.set(id,resolve));
    active.delete(id);
    return id;
  });
  const release=(...ids:number[])=>ids.forEach(id=>releases.get(id)!());
  return {db,starts,active,start,release};
}

describe('schedule grouped score uploads',()=>{
  it('keeps bursts in arrival order and lets small batches, single arrows and other workspaces through',async()=>{
    const a=fixture(),b=fixture();
    const jobs=[a.start(1),a.start(2),a.start(3),a.start(4),a.start(5),a.start(6,1),b.start(7),a.start(8,4)];
    expect(a.starts).toEqual([1,2,3,6,8]);
    expect(b.starts).toEqual([7]);
    a.release(1,6,8);
    await vi.advanceTimersByTimeAsync(150);
    expect(a.starts).toEqual([1,2,3,6,8,4]);
    a.release(2);
    await vi.advanceTimersByTimeAsync(150);
    expect(a.starts).toEqual([1,2,3,6,8,4,5]);
    a.release(3,4,5);
    b.release(7);
    await expect(Promise.all(jobs)).resolves.toEqual([1,2,3,4,5,6,7,8]);
    expect(a.active.size+b.active.size).toBe(0);
  });

  it('does not start an aborted upload and releases its place for the next request',async()=>{
    const a=fixture(),controller=new AbortController();
    const jobs=[a.start(1),a.start(2),a.start(3)];
    const stopped=expect(a.start(4,40,controller.signal)).rejects.toMatchObject({name:'AbortError'});
    jobs.push(a.start(5));
    controller.abort();
    await vi.advanceTimersByTimeAsync(100);
    await stopped;
    expect(a.starts).toEqual([1,2,3]);
    a.release(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(a.starts).toEqual([1,2,3,5]);
    a.release(2,3,5);
    await Promise.all(jobs);
  });

  it('limits its own delay even if earlier requests never finish and forgets abandoned places',async()=>{
    const a=fixture(),jobs=[a.start(1),a.start(2),a.start(3),a.start(4)];
    await vi.advanceTimersByTimeAsync(5_999);
    expect(a.starts).toEqual([1,2,3]);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.starts).toEqual([1,2,3,4]);
    await vi.advanceTimersByTimeAsync(6_001);
    jobs.push(a.start(5),a.start(6));
    expect(a.starts).toEqual([1,2,3,4,5,6]);
    a.release(1,2,3,4,5,6);
    await Promise.all(jobs);
  });

  it('frees a place after a failed write and propagates the failure',async()=>{
    const a=fixture(),jobs=[a.start(1),a.start(2)];
    await expect(scheduleUpload(a.db,40,new AbortController().signal,async()=>{throw Error('Interrupted');})).rejects.toThrow('Interrupted');
    jobs.push(a.start(3));
    expect(a.starts).toEqual([1,2,3]);
    a.release(1,2,3);
    await Promise.all(jobs);
  });
});
