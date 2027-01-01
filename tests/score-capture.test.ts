import 'fake-indexeddb/auto';
import {describe,expect,it,vi} from 'vitest';
import {Vault} from '../src/client/persistence';
import {ScoreCaptureQueue,CaptureRecoveryRegistry,type CaptureIntent} from '../src/client/score-capture';
import {createSampleData} from '../src/domain/seed';
import {scoreRecordKey,type Bootstrap,type ScoreEnd} from '../src/domain/types';

async function fixture(){
  const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),siteId:id,generation:1,revision:0,user:{id,email:`${id}@example.test`,name:'Keeper',roles:['scorer']}};
  const entry=data.entries[0],context={siteId:id,generation:1,deviceId:'device',grantId:'grant',eventId:entry.eventId,entryId:entry.id,keeperId:id,keeperName:'Keeper',actorId:id,slot:'A' as const,end:1,source:'digital' as const,laneVisitId:'original-visit'};
  const key=scoreRecordKey(context),initial:ScoreEnd={id:key,eventId:context.eventId,entryId:entry.id,keeperId:id,keeperName:'Keeper',slot:'A',end:1,marks:[],revision:0,lastOperationId:'',orderKnown:false,outOfOrder:false,source:'digital',actorId:id,clientAt:'',receivedAt:''};
  const vault=await Vault.unlock(data.user.email,'test-only-long-password',data),outstanding=vi.fn(),saved=vi.fn(),queue=new ScoreCaptureQueue(vault,outstanding,saved);
  const intent=(symbol:string):CaptureIntent=>({context,initial,scope:'Original archer · End 1 · Record A',description:`Add ${symbol}`,edit:vi.fn(score=>({...score,marks:[...score.marks,{id:`arrow-${symbol}`,symbol}]}))});
  return {data,vault,queue,outstanding,saved,intent,key,initial,context};
}
function failWrites(){
  const original=IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,value:unknown,key?:IDBValidKey){if(this.name==='operations')throw new DOMException('Device storage is full','QuotaExceededError');return original.call(this,value,key);});
}

describe('open-page score save recovery',()=>{
  it('pauses rapid taps behind a failed transaction and retries every original intent in order',async()=>{
    const f=await fixture(),failure=failWrites(),first=f.intent('9');
    try{
      f.queue.enqueue(first);f.queue.enqueue(f.intent('8'));f.queue.enqueue(f.intent('10'));
      expect(f.outstanding).toHaveBeenCalledExactlyOnceWith(true);
      await vi.waitFor(()=>expect(f.queue.snapshot().error).toBe('Device storage is full'));
      expect(f.queue.snapshot().items.map(item=>item.description)).toEqual(['Add 9','Add 8','Add 10']);
      expect(f.queue.snapshot().items[0].prepared?.marks).toEqual([{id:'arrow-9',symbol:'9'}]);
      expect(f.vault.state.records[f.key]).toBeUndefined();expect(f.vault.state.outbox).toEqual([]);expect(f.saved).not.toHaveBeenCalled();
      failure.mockRestore();
      // Live selection and source objects must not retarget the retained attempts.
      f.context.laneVisitId='later-visit';f.context.end=2;
      await f.queue.retry();
      expect(first.edit).toHaveBeenCalledTimes(1);
      expect(f.vault.state.records[f.key].score.marks).toEqual([{id:'arrow-9',symbol:'9'},{id:'arrow-8',symbol:'8'},{id:'arrow-10',symbol:'10'}]);
      expect(f.vault.state.records[f.key].score.revision).toBe(3);
      expect(f.vault.state.outbox.map(item=>[item.operation.baseRevision,item.operation.end,item.operation.laneVisitId])).toEqual([[0,1,'original-visit'],[1,1,'original-visit'],[2,1,'original-visit']]);
      expect(f.vault.state.outbox[1].operation.predecessorId).toBe(f.vault.state.outbox[0].operation.id);
      expect(f.vault.state.outbox[2].operation.predecessorId).toBe(f.vault.state.outbox[1].operation.id);
      expect(f.outstanding.mock.calls).toEqual([[true],[false]]);expect(f.saved).toHaveBeenCalledTimes(3);expect(f.queue.snapshot().outstanding).toBe(false);
    }finally{failure.mockRestore();await f.vault.lock();}
  });
  it('keeps an unresolved correction visible when the head changes, and discard preserves the newer durable record',async()=>{
    const f=await fixture();
    await f.vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'stable-arrow',symbol:'9'}]}));
    const failure=failWrites();
    try{
      f.queue.enqueue({...f.intent('8'),description:'Replace arrow 1 with 8',edit:score=>({...score,marks:score.marks.map(mark=>({...mark,symbol:'8'}))})});
      await vi.waitFor(()=>expect(f.queue.snapshot().error).toBeTruthy());failure.mockRestore();
      const newer=await f.vault.capture(f.context,f.initial,score=>({...score,marks:score.marks.map(mark=>({...mark,symbol:'10'}))}));
      await f.queue.retry();
      expect(f.queue.snapshot().error).toContain('score changed');
      expect(f.queue.snapshot().items[0].prepared?.marks).toEqual([{id:'stable-arrow',symbol:'8'}]);
      expect(f.vault.state.records[f.key].score).toEqual(newer);expect(f.vault.state.outbox).toHaveLength(2);
      expect(f.queue.discard()).toBe(true);expect(f.queue.snapshot().outstanding).toBe(false);
      expect(f.vault.state.records[f.key].score).toEqual(newer);expect(f.vault.state.outbox).toHaveLength(2);
    }finally{failure.mockRestore();await f.vault.lock();}
  });
  it('retains order changes and Undo through failure without changing stable arrow identity',async()=>{
    const f=await fixture();
    await f.vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'original-arrow',symbol:'8'}]}));
    let failure=failWrites();
    try{
      f.queue.enqueue({...f.intent('8'),description:'Declare shooting order known',kind:'order',edit:score=>({...score,orderKnown:true})});
      await vi.waitFor(()=>expect(f.queue.snapshot().error).toBeTruthy());failure.mockRestore();await f.queue.retry();
      expect(f.vault.state.records[f.key].score.orderKnown).toBe(true);
      failure=failWrites();
      f.queue.enqueue({...f.intent('8'),description:'Undo latest local change',kind:'undo',edit:score=>score});
      await vi.waitFor(()=>expect(f.queue.snapshot().error).toBeTruthy());
      expect(f.queue.snapshot().items[0].prepared).toEqual({marks:[{id:'original-arrow',symbol:'8'}],orderKnown:false,outOfOrder:false});
      failure.mockRestore();await f.queue.retry();
      expect(f.vault.state.records[f.key].score).toMatchObject({marks:[{id:'original-arrow',symbol:'8'}],orderKnown:false,revision:3});
    }finally{failure.mockRestore();await f.vault.lock();}
  });
  it('retries stable-ID deletion and sequence edits exactly, then Undo restores their prior IDs and order',async()=>{
    const f=await fixture();let failure:ReturnType<typeof failWrites>|undefined;
    try{
      const originalMarks=[{id:'same-9-a',symbol:'9'},{id:'same-9-b',symbol:'9'},{id:'arrow-8',symbol:'8'}];
      const original=await f.vault.capture(f.context,f.initial,score=>({...score,marks:originalMarks,orderKnown:true,outOfOrder:true}));
      await f.vault.receipt([{operationId:original.lastOperationId,status:'received',revision:1,receivedAt:'2026-11-22T08:00:00Z'}]);
      const deleteIntent:CaptureIntent={...f.intent('9'),description:'Delete the selected duplicate-valued mark',kind:'delete',edit:vi.fn((score:ScoreEnd)=>({...score,marks:score.marks.filter(mark=>mark.id!=='same-9-b')}))};
      failure=failWrites();f.queue.enqueue(deleteIntent);
      await vi.waitFor(()=>expect(f.queue.snapshot().error).toBe('Device storage is full'));
      expect(f.queue.snapshot().items[0].prepared?.marks).toEqual([originalMarks[0],originalMarks[2]]);
      expect(f.vault.state.records[f.key].score.marks).toEqual(originalMarks);expect(f.vault.state.outbox).toEqual([]);expect(f.saved).not.toHaveBeenCalled();expect(deleteIntent.edit).toHaveBeenCalledTimes(1);
      failure.mockRestore();failure=undefined;await f.queue.retry();
      const deleted=f.vault.state.outbox[0].operation;
      expect(deleted).toMatchObject({kind:'delete',predecessorId:original.lastOperationId,baseRevision:1,marks:[originalMarks[0],originalMarks[2]]});expect(f.vault.state.outbox).toHaveLength(1);
      expect(f.vault.state.records[f.key].score).toMatchObject({marks:deleted.marks,source:'digital',keeperId:f.context.keeperId,laneVisitId:'original-visit',orderKnown:true,outOfOrder:true,revision:2});expect(deleteIntent.edit).toHaveBeenCalledTimes(1);expect(f.saved).toHaveBeenCalledTimes(1);
      await f.vault.receipt([{operationId:deleted.id,status:'received',revision:2,receivedAt:'2026-11-22T08:00:01Z'}]);

      const sequenceIntent:CaptureIntent={...f.intent('9'),description:'Reorder the retained arrows',kind:'sequence',edit:vi.fn((score:ScoreEnd)=>({...score,marks:[score.marks[1],score.marks[0]]}))};
      failure=failWrites();f.queue.enqueue(sequenceIntent);
      await vi.waitFor(()=>expect(f.queue.snapshot().error).toBe('Device storage is full'));
      expect(f.queue.snapshot().items[0].prepared?.marks).toEqual([originalMarks[2],originalMarks[0]]);expect(f.vault.state.records[f.key].score.marks).toEqual([originalMarks[0],originalMarks[2]]);expect(f.vault.state.outbox).toEqual([]);expect(sequenceIntent.edit).toHaveBeenCalledTimes(1);
      failure.mockRestore();failure=undefined;await f.queue.retry();
      const reordered=f.vault.state.outbox[0].operation;
      expect(reordered).toMatchObject({kind:'sequence',predecessorId:deleted.id,baseRevision:2,marks:[originalMarks[2],originalMarks[0]]});expect(f.vault.state.outbox).toHaveLength(1);
      expect(f.vault.state.records[f.key].score).toMatchObject({marks:reordered.marks,source:'digital',keeperId:f.context.keeperId,laneVisitId:'original-visit',orderKnown:true,outOfOrder:true,revision:3});expect(sequenceIntent.edit).toHaveBeenCalledTimes(1);expect(f.saved).toHaveBeenCalledTimes(2);
      await f.vault.receipt([{operationId:reordered.id,status:'received',revision:3,receivedAt:'2026-11-22T08:00:02Z'}]);

      f.queue.enqueue({...f.intent('9'),description:'Undo sequence',kind:'undo',edit:score=>score});
      await vi.waitFor(()=>expect(f.queue.snapshot().outstanding).toBe(false));
      const undoSequence=f.vault.state.outbox[0].operation;
      expect(undoSequence).toMatchObject({kind:'undo',predecessorId:reordered.id,baseRevision:3,marks:[originalMarks[0],originalMarks[2]]});expect(f.vault.state.records[f.key].score).toMatchObject({marks:[originalMarks[0],originalMarks[2]],orderKnown:true,outOfOrder:true,revision:4});
      await f.vault.receipt([{operationId:undoSequence.id,status:'received',revision:4,receivedAt:'2026-11-22T08:00:03Z'}]);
      f.queue.enqueue({...f.intent('9'),description:'Undo deletion',kind:'undo',edit:score=>score});
      await vi.waitFor(()=>expect(f.queue.snapshot().outstanding).toBe(false));
      const undoDelete=f.vault.state.outbox[0].operation;
      expect(undoDelete).toMatchObject({kind:'undo',predecessorId:undoSequence.id,baseRevision:4,marks:originalMarks});expect(f.vault.state.records[f.key].score).toMatchObject({marks:originalMarks,source:'digital',keeperId:f.context.keeperId,laneVisitId:'original-visit',orderKnown:true,outOfOrder:true,revision:5});expect(f.vault.state.outbox).toHaveLength(1);
    }finally{failure?.mockRestore();await f.vault.lock();}
  });
  it('does not discard an in-flight transaction and treats a receipt-only update as the same predecessor',async()=>{
    const f=await fixture();
    const first=await f.vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'original-arrow',symbol:'9'}]}));
    const failure=failWrites();
    try{
      f.queue.enqueue(f.intent('8'));expect(f.queue.discard()).toBe(false);
      await vi.waitFor(()=>expect(f.queue.snapshot().error).toBeTruthy());failure.mockRestore();
      await f.vault.receipt([{operationId:first.lastOperationId,status:'received',revision:1,receivedAt:'2026-11-22T08:00:00Z'}]);
      await f.queue.retry();
      expect(f.queue.snapshot().error).toBeNull();
      expect(f.vault.state.records[f.key].score.marks.map(mark=>mark.symbol)).toEqual(['9','8']);
      expect(f.vault.state.outbox).toHaveLength(1);expect(f.vault.state.outbox[0].operation.predecessorId).toBe(first.lastOperationId);
    }finally{failure.mockRestore();await f.vault.lock();}
  });
  it('retains the failed context when a restore or authority change makes retry unavailable',async()=>{
    const f=await fixture(),failure=failWrites();
    try{
      f.queue.enqueue(f.intent('9'));await vi.waitFor(()=>expect(f.queue.snapshot().error).toBeTruthy());failure.mockRestore();
      await f.vault.refresh({...f.data,generation:2,revision:1});await f.queue.retry();
      expect(f.queue.snapshot().error).toContain('account or site changed');expect(f.vault.state.outbox).toEqual([]);
      expect(f.queue.snapshot().items[0]).toMatchObject({description:'Add 9',scope:'Original archer · End 1 · Record A'});
      expect(f.queue.discard()).toBe(true);
      f.queue.enqueue({...f.intent('8'),validate:()=>{throw new Error('Original assignment removed');}});
      await vi.waitFor(()=>expect(f.queue.snapshot().error).toBe('Original assignment removed'));
      expect(f.queue.snapshot().outstanding).toBe(true);expect(f.vault.state.outbox).toEqual([]);expect(f.queue.discard()).toBe(true);
    }finally{failure.mockRestore();await f.vault.lock();}
  });
  it('rejects retry when a remote head appeared while the first local save was failing',async()=>{
    const f=await fixture(),failure=failWrites();
    try{
      f.queue.enqueue(f.intent('9'));await vi.waitFor(()=>expect(f.queue.snapshot().error).toBeTruthy());failure.mockRestore();
      const received={...f.initial,revision:1,lastOperationId:'another-device',marks:[{id:'remote-arrow',symbol:'10'}],receivedAt:'2026-11-22T08:00:00Z'};
      await f.vault.refresh({...f.data,revision:1,scores:[received]});await f.queue.retry();
      expect(f.queue.snapshot().error).toContain('score changed');
      expect(f.vault.state.records[f.key]).toBeUndefined();expect(f.vault.state.outbox).toEqual([]);
      expect(f.queue.snapshot().items[0].prepared?.marks).toEqual([{id:'arrow-9',symbol:'9'}]);
      expect(f.queue.discard()).toBe(true);expect(f.vault.state.bootstrap.scores).toEqual([received]);
    }finally{failure.mockRestore();await f.vault.lock();}
  });
  it('retains and pauses an in-flight tap for a changed displayed record until explicit retry',async()=>{
    const f=await fixture();
    try{
      f.queue.enqueue(f.intent('9'));
      const context={...f.context,entryId:'other-entry',end:2},key=scoreRecordKey(context);
      f.queue.enqueue({...f.intent('8'),context,initial:{...f.initial,id:key,entryId:'other-entry',end:2},scope:'Other archer · End 2 · Record A'});
      await vi.waitFor(()=>expect(f.queue.snapshot().saving).toBe(false));
      expect(f.queue.snapshot().error).toContain('archer or end changed while saving');
      expect(f.vault.state.records[f.key].score.marks.map(mark=>mark.symbol)).toEqual(['9']);
      expect(f.vault.state.records[key]).toBeUndefined();
      expect(f.queue.snapshot().items).toMatchObject([{description:'Add 8',scope:'Other archer · End 2 · Record A'}]);
      expect(f.queue.snapshot().recordKey).toBe(key);expect(f.outstanding.mock.calls).toEqual([[true]]);
      await f.queue.retry();
      expect(f.vault.state.records[key].score).toMatchObject({entryId:'other-entry',end:2,marks:[{id:'arrow-8',symbol:'8'}],revision:1});
      expect(f.outstanding.mock.calls).toEqual([[true],[false]]);
    }finally{await f.vault.lock();}
  });
  it('retains a tap arriving before disabled controls render after an earlier failure',async()=>{
    const f=await fixture(),failure=failWrites();
    try{
      f.queue.enqueue(f.intent('9'));await vi.waitFor(()=>expect(f.queue.snapshot().error).toBeTruthy());
      f.queue.enqueue(f.intent('8'));
      expect(f.queue.snapshot().items.map(item=>item.description)).toEqual(['Add 9','Add 8']);
      expect(f.vault.state.outbox).toEqual([]);failure.mockRestore();await f.queue.retry();
      expect(f.vault.state.records[f.key].score.marks.map(mark=>mark.symbol)).toEqual(['9','8']);
    }finally{failure.mockRestore();await f.vault.lock();}
  });
  it.each(['revoked','closed'])('checks %s authority inside the serialized capture after an already queued refresh',async(change)=>{
    const f=await fixture();
    try{
      const active={...f.data,revision:1,grants:[{id:'grant',userId:f.data.user.id,keeperId:f.context.keeperId,keeperName:'Keeper',eventId:f.context.eventId,entryIds:[f.context.entryId],slot:'A' as const,expiresAt:'2099-01-01T00:00:00Z',revoked:false}]};
      await f.vault.refresh(active);
      const current={...active,revision:2,grants:active.grants.map(grant=>({...grant,revoked:change==='revoked'})),events:active.events.map(event=>({...event,status:change==='closed'?'closed' as const:event.status}))};
      const refresh=f.vault.refresh(current),intent=f.intent('9');
      f.queue.enqueue({...intent,validate:()=>{if(f.vault.state.bootstrap.grants[0].revoked||f.vault.state.bootstrap.events[0].status==='closed')throw new Error('Capture authority changed');}});
      await refresh;await vi.waitFor(()=>expect(f.queue.snapshot().error).toBe('Capture authority changed'));
      expect(intent.edit).not.toHaveBeenCalled();expect(f.vault.state.records[f.key]).toBeUndefined();expect(f.vault.state.outbox).toEqual([]);
      expect(f.queue.snapshot().items).toMatchObject([{description:'Add 9'}]);expect(f.queue.discard()).toBe(true);
    }finally{await f.vault.lock();}
  });
});


describe('same-document failed-intent recovery after locking',()=>{
  it('keeps a boolean document departure guard across locked and other-account views until every unsaved queue is resolved',async()=>{
    const a=await fixture(),b=await fixture(),registry=new CaptureRecoveryRegistry(),qa=registry.acquire(a.vault),failure=failWrites();
    expect(registry.hasOutstanding()).toBe(false);
    try{
      qa.enqueue(a.intent('9'));expect(registry.hasOutstanding()).toBe(true);
      await vi.waitFor(()=>expect(qa.snapshot().error).toBeTruthy());await registry.release(a.vault);await a.vault.lock();
      expect(registry.hasOutstanding()).toBe(true);
      const qb=registry.acquire(b.vault);expect(qb.snapshot().items).toEqual([]);expect(registry.hasOutstanding()).toBe(true);
      qb.enqueue(b.intent('8'));await vi.waitFor(()=>expect(qb.snapshot().error).toBeTruthy());
      await registry.release(b.vault);await b.vault.lock();failure.mockRestore();
      const reopenedA=await Vault.unlock(a.data.user.email,'test-only-long-password');
      try{await registry.acquire(reopenedA).retry();expect(registry.hasOutstanding()).toBe(true);}
      finally{await registry.release(reopenedA);await reopenedA.lock();}
      const reopenedB=await Vault.unlock(b.data.user.email,'test-only-long-password');
      try{expect(registry.acquire(reopenedB).discard()).toBe(true);expect(registry.hasOutstanding()).toBe(false);}
      finally{await registry.release(reopenedB);await reopenedB.lock();}
      expect(registry.hasOutstanding()).toBe(false);
    }finally{failure.mockRestore();await a.vault.lock();await b.vault.lock();}
  });
  it('keeps original unsaved actions through lock while clearing the old key and never exposes them to another account',async()=>{
    const f=await fixture(),registry=new CaptureRecoveryRegistry(),queue=registry.acquire(f.vault),failure=failWrites(),saved=vi.fn();queue.connect(()=>{},saved);
    try{
      queue.enqueue(f.intent('9'));queue.enqueue(f.intent('8'));await vi.waitFor(()=>expect(queue.snapshot().error).toBeTruthy());
      const otherSite={state:{...f.vault.state,bootstrap:{...f.data,siteId:'another-workspace'}},capture:f.vault.capture.bind(f.vault)};
      expect(registry.acquire(otherSite).snapshot().items).toEqual([]);expect(()=>queue.attach(otherSite)).toThrow('another account or club');await registry.release(otherSite);
      f.vault.suspend();await registry.release(f.vault);await f.vault.lock();
      expect(f.vault.state).toBeNull();expect((f.vault as unknown as {key:unknown}).key).toBeNull();expect(saved).not.toHaveBeenCalled();
      expect(()=>queue.enqueue(f.intent('10'))).toThrow('Unlock');await queue.retry();expect(queue.snapshot().items).toHaveLength(2);
      const other=await fixture();try{const isolated=registry.acquire(other.vault);expect(isolated.snapshot().items).toEqual([]);expect(()=>queue.attach(other.vault)).toThrow('another account or club');}finally{await registry.release(other.vault);await other.vault.lock();}
      failure.mockRestore();await expect(Vault.unlock(f.data.user.email,'incorrect-password')).rejects.toThrow();
      const reopened=await Vault.unlock(f.data.user.email,'test-only-long-password');try{
        const retained=registry.acquire(reopened);expect(retained).toBe(queue);expect(retained.snapshot()).toMatchObject({outstanding:true,saving:false,recovered:true});expect(reopened.state.outbox).toEqual([]);
        const current=vi.fn(),currentSaved=vi.fn();retained.connect(current,currentSaved);expect(current).toHaveBeenCalledWith(true);
        await Promise.resolve();expect(reopened.state.outbox).toEqual([]);expect(currentSaved).not.toHaveBeenCalled();
        await retained.retry();expect(reopened.state.records[f.key].score.marks.map(mark=>mark.symbol)).toEqual(['9','8']);expect(reopened.state.outbox).toHaveLength(2);expect(retained.snapshot()).toMatchObject({outstanding:false,recovered:false});expect(saved).not.toHaveBeenCalled();expect(currentSaved).toHaveBeenCalledTimes(2);
      }finally{await registry.release(reopened);await reopened.lock();}
    }finally{failure.mockRestore();}
  });
  it('settles an accepted transaction once and preserves only its uncommitted successor when the page locks',async()=>{
    const f=await fixture(),registry=new CaptureRecoveryRegistry(),queue=registry.acquire(f.vault),saved=vi.fn();queue.connect(()=>{},saved);
    const capture=f.vault.capture.bind(f.vault);let release!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve;});let first=true;
    vi.spyOn(f.vault,'capture').mockImplementation(async(...args)=>{const result=await capture(...args);if(first){first=false;await barrier;}return result;});
    queue.enqueue(f.intent('9'));queue.enqueue(f.intent('8'));await vi.waitFor(()=>expect(f.vault.state.outbox).toHaveLength(1));
    f.vault.suspend();let detached=false;const locking=registry.release(f.vault).then(()=>{detached=true;});await Promise.resolve();expect(detached).toBe(false);release();await locking;await f.vault.lock();
    expect(saved).not.toHaveBeenCalled();expect(queue.snapshot().items.map(item=>item.description)).toEqual(['Add 8']);
    const reopened=await Vault.unlock(f.data.user.email,'test-only-long-password');try{
      const retained=registry.acquire(reopened),firstOperation=reopened.state.outbox[0].operation;expect(reopened.state.outbox).toHaveLength(1);expect(retained.snapshot().recovered).toBe(true);
      await retained.retry();expect(reopened.state.outbox).toHaveLength(2);expect(reopened.state.outbox[0].operation).toEqual(firstOperation);expect(reopened.state.outbox[1].operation.predecessorId).toBe(firstOperation.id);expect(reopened.state.records[f.key].score.marks.map(mark=>mark.symbol)).toEqual(['9','8']);
    }finally{await registry.release(reopened);await reopened.lock();}
  });
  it.each(['generation','remote-head','authority'] as const)('requires review instead of replay over changed %s after unlocking',async change=>{
    const f=await fixture(),registry=new CaptureRecoveryRegistry(),queue=registry.acquire(f.vault),failure=failWrites();let validated:Vault|undefined;
    queue.enqueue({...f.intent('9'),validate:current=>{validated=current as Vault;if(current.state.bootstrap.revision===42)throw Error('Original assignment removed');}});
    await vi.waitFor(()=>expect(queue.snapshot().error).toBeTruthy());f.vault.suspend();await registry.release(f.vault);await f.vault.lock();failure.mockRestore();
    const received={...f.initial,revision:1,lastOperationId:'different-device-operation',marks:[{id:'other-arrow',symbol:'10'}],receivedAt:new Date().toISOString()};
    const next={...f.data,generation:change==='generation'?2:1,revision:change==='authority'?42:1,scores:change==='remote-head'?[received]:[]};
    const reopened=await Vault.unlock(f.data.user.email,'test-only-long-password',next);try{
      const retained=registry.acquire(reopened);expect(reopened.state.outbox).toEqual([]);await retained.retry();expect(validated).toBe(reopened);expect(retained.snapshot().outstanding).toBe(true);expect(retained.snapshot().error).toContain(change==='generation'?'account or site changed':change==='remote-head'?'score changed':'Original assignment removed');expect(retained.snapshot().items[0]).toMatchObject({description:'Add 9',scope:'Original archer · End 1 · Record A'});expect(reopened.state.outbox).toEqual([]);
      expect(retained.discard()).toBe(true);expect(reopened.state.bootstrap).toEqual(next);expect(reopened.state.outbox).toEqual([]);
    }finally{await registry.release(reopened);await reopened.lock();}
  });
  it('never treats the memory registry as persistent recovery after the document is lost',async()=>{
    const f=await fixture(),registry=new CaptureRecoveryRegistry(),queue=registry.acquire(f.vault),failure=failWrites();queue.enqueue(f.intent('9'));await vi.waitFor(()=>expect(queue.snapshot().error).toBeTruthy());f.vault.suspend();await registry.release(f.vault);await f.vault.lock();failure.mockRestore();
    const reopened=await Vault.unlock(f.data.user.email,'test-only-long-password');try{const newDocument=new CaptureRecoveryRegistry();expect(newDocument.acquire(reopened).snapshot().items).toEqual([]);expect(reopened.state.outbox).toEqual([]);expect(queue.snapshot().outstanding).toBe(true);}finally{await reopened.lock();}
  });
});
