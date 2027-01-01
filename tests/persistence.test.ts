import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it,vi} from 'vitest';
import {Vault} from '../src/client/persistence';
import {changedScore,acceptCurrentScore,savedBranches} from '../src/client/changed-score';
import {changedRecordReasons} from '../src/domain/score-rejections';
import {acceptReviewedScore,reviewedScore} from '../src/client/pending-work';
import {createSampleData} from '../src/domain/seed';
import {scoreKey,scoreRecordKey,type Bootstrap,type ScoreEnd,type Round} from '../src/domain/types';

function fixture(){
  const userId=crypto.randomUUID(),data:Bootstrap={...createSampleData(userId),siteId:userId,generation:1,revision:0,user:{id:userId,email:`${userId}@example.test`,name:'Private adult name',roles:['scorer']}};
  const entry=data.entries[0],keeperId=userId,key=scoreKey(entry.id,keeperId,1);
  const initial:ScoreEnd={id:key,eventId:entry.eventId,entryId:entry.id,keeperId,keeperName:'Private adult name',slot:'A',end:1,marks:[],revision:0,lastOperationId:'',orderKnown:false,outOfOrder:false,source:'digital',actorId:userId,clientAt:'',receivedAt:''};
  const context={siteId:userId,generation:1,deviceId:'test-device',grantId:'grant',eventId:entry.eventId,entryId:entry.id,keeperId,keeperName:initial.keeperName,actorId:userId,slot:'A' as const,end:1,source:'digital' as const};
  return {data,initial,context,key,password:'test-only-long-password'};
}
describe('encrypted durable score vault',()=>{
  it('retains exact transient retries and dependent commands across restart without issuing a receipt',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'first',symbol:'8'}]}));
    await vault.capture(f.context,f.initial,s=>({...s,marks:[...s.marks,{id:'second',symbol:'9'}]}));
    const commands=vault.state.outbox.map(q=>JSON.stringify(q.operation));
    await vault.receipt(vault.state.outbox.map((q,i)=>({operationId:q.operation.id,status:'blocked',retry:i?'predecessor-pending':'concurrent-change',reason:'Retry the same command.'})));
    expect(vault.state.outbox.map(q=>q.status)).toEqual(['pending','pending']);
    expect(vault.state.records[f.key].status).toBe('saved');
    expect(vault.state.records[f.key].score.receivedAt).toBe('');
    await vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(reopened.state.outbox.map(q=>JSON.stringify(q.operation))).toEqual(commands);
    expect(reopened.state.outbox.map(q=>q.status)).toEqual(['pending','pending']);
    await reopened.receipt(reopened.state.outbox.map(q=>({operationId:q.operation.id,status:'received',revision:q.operation.baseRevision+1,receivedAt:'2026-11-22T08:00:00Z'})));
    expect(reopened.state.outbox).toHaveLength(0);await reopened.lock();
  });
  it('does not reopen a conflict or its blocked descendant on a delayed transient response',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'first',symbol:'8'}]}));
    await vault.capture(f.context,f.initial,s=>({...s,marks:[...s.marks,{id:'second',symbol:'9'}]}));
    const [first,second]=vault.state.outbox.map(q=>q.operation);
    await vault.receipt([{operationId:first.id,status:'conflict',reason:'Review required'}]);
    await vault.receipt([first,second].map(q=>({operationId:q.id,status:'blocked',retry:'concurrent-change',reason:'Earlier transient response'})));
    expect(vault.state.outbox.map(q=>q.status)).toEqual(['conflict','blocked']);await vault.lock();
  });
  it('keeps the first captured visit through movement, edits, Undo and an encrypted restart',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture({...f.context,laneVisitId:'original-visit'},f.initial,s=>({...s,marks:[{id:'retained-arrow',symbol:'9'}]}));
    await vault.capture({...f.context,laneVisitId:'later-visit'},f.initial,s=>({...s,marks:[...s.marks,{id:'second-arrow',symbol:'8'}]}));
    await vault.capture({...f.context,laneVisitId:'later-visit'},f.initial,s=>s,'undo');
    const original=vault.state.outbox.map(item=>JSON.stringify(item.operation));
    expect(vault.state.outbox.every(item=>item.operation.laneVisitId==='original-visit')).toBe(true);
    expect(vault.state.records[f.key].score.laneVisitId).toBe('original-visit');
    await vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(reopened.state.outbox.map(item=>JSON.stringify(item.operation))).toEqual(original);
    expect(reopened.state.records[f.key].score.marks).toEqual([{id:'retained-arrow',symbol:'9'}]);
    await reopened.lock();
  });
  it('rejects another account or site without changing the vault or queued work',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),db=await openDB('opennock-private-v1');
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'retained',symbol:'9'}]}));
    const before=vault.state,header=await db.get('vaults',f.data.user.id),otherUser={...f.data.user,id:crypto.randomUUID(),email:'other@example.test'};
    await expect(vault.refresh({...f.data,user:otherUser})).rejects.toThrow(/account|site|identity/i);
    await expect(vault.refresh({...f.data,siteId:crypto.randomUUID()})).rejects.toThrow(/account|site|identity/i);
    expect(vault.state).toBe(before);
    expect(await db.get('vaults',f.data.user.id)).toEqual(header);
    expect(vault.state.outbox).toHaveLength(1);
    expect(vault.state.records[f.key].score.marks).toEqual([{id:'retained',symbol:'9'}]);
    await vault.refresh({...f.data,revision:f.data.revision+1});
    await vault.lock();
    const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(reopened.state.bootstrap.user.id).toBe(f.data.user.id);
    expect(reopened.state.bootstrap.siteId).toBe(f.data.siteId);
    expect(reopened.state.bootstrap.revision).toBe(f.data.revision+1);
    expect(reopened.state.outbox).toHaveLength(1);
    expect(reopened.state.records[f.key].score.marks).toEqual([{id:'retained',symbol:'9'}]);
    await reopened.lock();db.close();
  });
  it('persists rapid changes in order with record and outbox together, and unlocks after a restart',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    const calls=Array.from({length:24},(_,i)=>vault.capture(f.context,f.initial,score=>({...score,marks:[...score.marks,{id:`arrow-${i}`,symbol:String(i%10)}]})));
    await Promise.all(calls);
    expect(vault.state.records[f.key].score.marks).toHaveLength(24);
    const ops=vault.state.outbox.map(item=>item.operation);
    expect(ops.map(op=>op.baseRevision)).toEqual(Array.from({length:24},(_,i)=>i));
    expect(ops.map(op=>op.predecessorId)).toEqual([null,...ops.slice(0,-1).map(op=>op.id)]);
    await vault.lock();
    const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(reopened.state.records[f.key].score.marks).toHaveLength(24);
    expect(reopened.state.outbox).toHaveLength(24);
    const db=await openDB('opennock-private-v1'),stored=await db.get('vaults',f.data.user.id);
    const plaintext=JSON.stringify(stored);
    expect(plaintext).not.toContain('Private adult name');
    expect(plaintext).not.toContain('arrow-0');
    expect(plaintext).not.toContain(f.password);
    expect(stored.cipher.data.byteLength).toBeGreaterThan(0);
    await expect(Vault.unlock(f.data.user.email,'incorrect-password')).rejects.toThrow('doesn’t open the work saved');
    await reopened.lock();
  });
  it('never lets an earlier receipt mark a later local edit received',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'one',symbol:'10'}]}));
    const first=vault.state.outbox[0].operation;
    await vault.capture(f.context,f.initial,s=>({...s,marks:[...s.marks,{id:'two',symbol:'9'}]}));
    const second=vault.state.outbox[1].operation;
    await vault.receipt([{operationId:first.id,status:'received',revision:1,receivedAt:'2026-11-21T10:00:00Z'}]);
    expect(vault.state.records[f.key].status).toBe('saved');
    expect(vault.state.records[f.key].score.receivedAt).toBe('');
    expect(vault.state.outbox).toHaveLength(1);
    await vault.receipt([{operationId:second.id,status:'duplicate',revision:2,receivedAt:'2026-11-21T10:00:01Z'}]);
    expect(vault.state.records[f.key].status).toBe('received');
    expect(vault.state.outbox).toHaveLength(0);
    await vault.lock();
  });
  it('undo restores marks and the order exception, and retains stable mark identities',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'original',symbol:'9'}]}));
    await vault.capture(f.context,f.initial,s=>({...s,marks:s.marks.map(m=>({...m,symbol:'10'}))}));
    await vault.capture(f.context,f.initial,s=>({...s,outOfOrder:true}),'order');
    await vault.capture(f.context,f.initial,s=>s,'undo');
    expect(vault.state.records[f.key].score.outOfOrder).toBe(false);
    expect(vault.state.records[f.key].score.marks).toEqual([{id:'original',symbol:'10'}]);
    await vault.capture(f.context,f.initial,s=>s,'undo');
    expect(vault.state.records[f.key].score.marks).toEqual([{id:'original',symbol:'9'}]);
    await vault.capture(f.context,f.initial,s=>s,'undo');
    expect(vault.state.records[f.key].score.marks).toEqual([]);
    await expect(vault.capture(f.context,f.initial,s=>s,'undo')).rejects.toThrow('nothing to undo');
    await vault.lock();
  });
  it('rejects a stale tab without altering its in-memory receipt or overwriting committed storage',async()=>{
    const f=fixture(),first=await Vault.unlock(f.data.user.email,f.password,f.data),second=await Vault.unlock(f.data.user.email,f.password);
    await first.capture(f.context,f.initial,s=>({...s,marks:[{id:'first',symbol:'8'}]}));
    await expect(second.capture(f.context,f.initial,s=>({...s,marks:[{id:'other',symbol:'9'}]}))).rejects.toThrow('another tab');
    expect(second.state.outbox).toEqual([]);
    const check=await Vault.unlock(f.data.user.email,f.password);
    expect(check.state.records[f.key].score.marks).toEqual([{id:'first',symbol:'8'}]);
    await Promise.all([first.lock(),second.lock(),check.lock()]);
  });
  it('retains conflict and dependent commands instead of overwriting or retrying them as new work',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'one',symbol:'7'}]}));
    await vault.capture(f.context,f.initial,s=>({...s,marks:[...s.marks,{id:'two',symbol:'8'}]}));
    await vault.receipt([{operationId:vault.state.outbox[0].operation.id,status:'conflict',reason:'Concurrent keeper edit'}]);
    expect(vault.state.outbox.map(q=>q.status)).toEqual(['conflict','blocked']);
    expect(vault.state.records[f.key].score.marks).toHaveLength(2);
    await expect(vault.capture(f.context,f.initial,s=>s)).rejects.toThrow('This end needs review');
    await expect(vault.refresh({...f.data,generation:2})).rejects.toThrow('restored');
    expect(vault.state.bootstrap.generation).toBe(1);
    await vault.lock();
  });
});

describe('fragment migration and failure recovery',()=>{
  it('keeps Undo across our own receipt and refresh, then clears it for an independent remote head',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'first',symbol:'9'}]}));
    await vault.capture(f.context,f.initial,s=>({...s,marks:[...s.marks,{id:'second',symbol:'10'}]}));
    const receivedAt='2026-11-21T10:00:00Z';
    await vault.receipt(vault.state.outbox.map(q=>({operationId:q.operation.id,status:'received' as const,revision:q.operation.baseRevision+1,receivedAt})));
    const own={...vault.state.records[f.key].score};
    await vault.refresh({...f.data,revision:2,scores:[own]});
    expect(vault.state.records[f.key].history).toHaveLength(2);
    await vault.capture(f.context,f.initial,s=>s,'undo');
    expect(vault.state.records[f.key].score.marks).toEqual([{id:'first',symbol:'9'}]);
    const undo=vault.state.outbox[0].operation;
    await vault.receipt([{operationId:undo.id,status:'received',revision:3,receivedAt}]);
    await vault.refresh({...f.data,revision:4,scores:[{...own,revision:4,lastOperationId:'independent-edit',marks:[{id:'first',symbol:'8'}]}]});
    expect(vault.state.records[f.key].history).toEqual([]);
    await expect(vault.capture(f.context,f.initial,s=>s,'undo')).rejects.toThrow('nothing to undo');
    await vault.lock();
  });
  it('writes only changed encrypted fragments and retains references for metadata-only edits',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),db=await openDB('opennock-private-v1');
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'private-mark',symbol:'9'}]}));
    const boot=await db.get('bootstraps',f.data.user.id),firstRecord=(await db.getAllFromIndex('records','vault',f.data.user.id))[0],firstOp=(await db.getAllFromIndex('operations','vault',f.data.user.id))[0];
    await vault.capture({...f.context,end:2},{...f.initial,id:scoreKey(f.context.entryId,f.context.keeperId,2),end:2},s=>({...s,marks:[{id:'second-end',symbol:'8'}]}));
    expect(await db.get('bootstraps',f.data.user.id)).toEqual(boot);
    expect(await db.get('records',firstRecord.id)).toEqual(firstRecord);
    expect(await db.get('operations',firstOp.id)).toEqual(firstOp);
    const before=vault.state;
    await vault.saveDraft('private-roster-draft',{name:'Sensitive student value'});
    await vault.mutate(s=>{s.selection.end=2;s.selections={workspace:{entryId:f.context.entryId,end:2}};});
    expect(vault.state.records).toBe(before.records);
    expect(vault.state.outbox).toBe(before.outbox);
    expect(vault.state.bootstrap).toBe(before.bootstrap);
    const drafts=await db.getAllFromIndex('drafts','vault',f.data.user.id);
    expect(drafts).toHaveLength(1);
    expect(JSON.stringify(drafts)).not.toContain('Sensitive student value');
    expect(JSON.stringify(drafts)).not.toContain('private-roster-draft');
    await vault.lock();
    const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(reopened.readDraft('private-roster-draft')).toEqual({name:'Sensitive student value'});
    expect(reopened.state.selection.end).toBe(2);
    expect(reopened.state.selections?.workspace.end).toBe(2);
    expect(reopened.state.outbox).toHaveLength(2);
    await reopened.saveDraft('private-roster-draft',undefined);
    expect(await db.getAllFromIndex('drafts','vault',f.data.user.id)).toEqual([]);
    await reopened.lock();
  });
  it('rolls back the score, outbox and revision if an operation fragment cannot be written',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),db=await openDB('opennock-private-v1');
    const before=vault.state,header=await db.get('vaults',f.data.user.id),notified=vi.fn(),unsubscribe=vault.subscribe(notified);
    const original=IDBObjectStore.prototype.put;
    const failure=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,value:unknown,key?:IDBValidKey){if(this.name==='operations')throw new DOMException('Injected quota failure','QuotaExceededError');return original.call(this,value,key);});
    try{await expect(vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'not-committed',symbol:'10'}]}))).rejects.toThrow('Injected quota failure');}finally{failure.mockRestore();unsubscribe();}
    expect(vault.state).toBe(before);expect(notified).not.toHaveBeenCalled();
    expect(await db.get('vaults',f.data.user.id)).toEqual(header);
    expect(await db.getAllFromIndex('records','vault',f.data.user.id)).toEqual([]);
    expect(await db.getAllFromIndex('operations','vault',f.data.user.id)).toEqual([]);
    await vault.lock();
    const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(reopened.state.outbox).toEqual([]);expect(reopened.state.records).toEqual({});
    await reopened.lock();
  });
  it('retains work when an acknowledgement omits or contradicts its durable receipt',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'one',symbol:'10'}]}));
    const operationId=vault.state.outbox[0].operation.id,before=vault.state;
    await expect(vault.receipt([{operationId,status:'received'}])).rejects.toThrow('couldn’t confirm your scores arrived');
    await expect(vault.receipt([{operationId,status:'duplicate',revision:9,receivedAt:'2026-11-21T10:00:00Z'}])).rejects.toThrow('couldn’t confirm your scores arrived');
    expect(vault.state).toBe(before);expect(vault.state.records[f.key].status).toBe('saved');expect(vault.state.outbox).toHaveLength(1);
    await vault.lock();
  });
  it('copies paper evidence and written totals to scores and commands, including clear and Undo',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    const context={...f.context,source:'paper' as const,evidenceId:'original-card',evidencePage:1,writtenTotal:27};
    const initial={...f.initial,source:'paper' as const,evidenceId:'original-card',evidencePage:1};
    await vault.capture(context,initial,s=>({...s,marks:[{id:'one',symbol:'9'}]}));
    expect(vault.state.records[f.key].score).toMatchObject({source:'paper',evidenceId:'original-card',evidencePage:1,writtenTotal:27});
    const retained=JSON.stringify(vault.state);
    await expect(vault.capture(f.context,initial,s=>s)).rejects.toThrow('entered a different way');
    await expect(vault.capture({...context,evidencePage:2},initial,s=>s)).rejects.toThrow('entered a different way');
    await expect(vault.capture({...context,evidenceId:'another-original'},initial,s=>s)).rejects.toThrow('entered a different way');
    expect(JSON.stringify(vault.state)).toBe(retained);
    await vault.capture({...context,writtenTotal:undefined},initial,s=>s);
    expect(vault.state.records[f.key].score.writtenTotal).toBeUndefined();expect(vault.state.outbox[1].operation.writtenTotal).toBeUndefined();
    await vault.capture({...context,writtenTotal:undefined},initial,s=>s,'undo');
    expect(vault.state.records[f.key].score).toMatchObject({source:'paper',evidenceId:'original-card',evidencePage:1,writtenTotal:27});
    expect(vault.state.outbox[2].operation).toMatchObject({source:'paper',evidenceId:'original-card',evidencePage:1,writtenTotal:27});
    await vault.lock();
  });
  it('migrates legacy ciphertext atomically and retries without losing records, order or drafts',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'first',symbol:'9'}]}));
    await vault.capture(f.context,f.initial,s=>({...s,marks:[...s.marks,{id:'second',symbol:'8'}],outOfOrder:true}));
    await vault.saveDraft('legacy-draft',{text:'Unsaved private notes'});
    await vault.mutate(s=>{s.selection={eventId:f.context.eventId,end:3};});
    const oldState=structuredClone(vault.state);await vault.lock();
    const db=await openDB('opennock-private-v1'),header=await db.get('vaults',f.data.user.id),encoder=new TextEncoder();
    const material=await crypto.subtle.importKey('raw',encoder.encode(f.password),'PBKDF2',false,['deriveKey']);
    const key=await crypto.subtle.deriveKey({name:'PBKDF2',salt:new Uint8Array(header.salt),iterations:310000,hash:'SHA-256'},material,{name:'AES-GCM',length:256},false,['encrypt']);
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const legacy={...header,format:undefined,cipher:{iv:[...iv],data:await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(f.data.user.id)},key,encoder.encode(JSON.stringify(oldState)))}};
    const stores=['bootstraps','records','operations','drafts'],tx=db.transaction(['vaults',...stores],'readwrite');
    for(const store of stores)for(const row of await tx.objectStore(store).index('vault').getAll(f.data.user.id))await tx.objectStore(store).delete(row.id);
    await tx.objectStore('vaults').put(legacy);await tx.done;
    const original=IDBObjectStore.prototype.put;
    const failure=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,value:unknown,recordKey?:IDBValidKey){if(this.name==='operations')throw new DOMException('Injected migration failure','QuotaExceededError');return original.call(this,value,recordKey);});
    try{await expect(Vault.unlock(f.data.user.email,f.password)).rejects.toThrow('couldn’t be opened');}finally{failure.mockRestore();}
    expect(await db.get('vaults',f.data.user.id)).toEqual(legacy);
    for(const store of stores)expect(await db.getAllFromIndex(store,'vault',f.data.user.id)).toEqual([]);
    const migrated=await Vault.unlock(f.data.user.email,f.password);
    expect((await db.get('vaults',f.data.user.id)).format).toBe(2);
    expect(migrated.state.records).toEqual(oldState.records);expect(migrated.state.outbox).toEqual(oldState.outbox);expect(migrated.state.selection).toEqual(oldState.selection);
    expect(migrated.readDraft('legacy-draft')).toEqual({text:'Unsaved private notes'});
    expect(await db.getAllFromIndex('operations','vault',f.data.user.id)).toHaveLength(2);
    await migrated.lock();
    const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(reopened.state.outbox.map(q=>q.operation.id)).toEqual(oldState.outbox.map(q=>q.operation.id));
    expect(reopened.state.records[f.key].score.outOfOrder).toBe(true);await reopened.lock();
  });
  it('blocks a received head when the server flags a conflict and reopens only a resolved head',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'one',symbol:'9'}]}));
    const operation=vault.state.outbox[0].operation;
    await vault.receipt([{operationId:operation.id,status:'received',revision:1,receivedAt:'2026-11-21T10:00:00Z'}]);
    const own=structuredClone(vault.state.records[f.key].score);
    await vault.refresh({...f.data,revision:2,scores:[{...own,conflict:true}]});
    expect(vault.state.records[f.key].status).toBe('conflict');
    expect(vault.state.records[f.key].history).toEqual([]);
    await expect(vault.capture(f.context,f.initial,s=>s)).rejects.toThrow('This end needs review');
    expect(vault.state.outbox).toEqual([]);
    await vault.refresh({...f.data,revision:3,scores:[{...own,revision:2,lastOperationId:'resolved',conflict:false}]});
    expect(vault.state.records[f.key].reason).toBeUndefined();
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'one',symbol:'8'}]}));
    expect(vault.state.outbox[0].operation.predecessorId).toBe('resolved');
    await vault.lock();
  });
  it('clears prior-generation Undo even when restored score content is identical',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'one',symbol:'9'}]}));
    const operation=vault.state.outbox[0].operation;
    await vault.receipt([{operationId:operation.id,status:'received',revision:1,receivedAt:'2026-11-21T10:00:00Z'}]);
    const score=structuredClone(vault.state.records[f.key].score);
    await vault.refresh({...f.data,generation:2,scores:[score]});
    expect(vault.state.records[f.key].history).toEqual([]);await vault.lock();
  });
});


describe('round-scoped encrypted capture',()=>{
  function nextRound(data:Bootstrap,id:string,ordinal:number):Round {
    const event=data.events[0];
    return {id,eventId:event.id,name:`Round ${ordinal}`,ordinal,presetId:event.presetId,presetVersion:event.presetVersion,status:'open',sealedAt:'2026-11-21T09:00:00Z',policyDeclarations:[{id:`${id}:policy`,policy:ordinal===1?'single':'double',kind:'initial',effectiveAt:'2026-11-21T09:00:00Z',actorId:data.user.id,scope:'whole-round'}]};
  }
  it('isolates the same entry, keeper and end across rounds through encryption, retry, receipt, refresh and Undo',async()=>{
    const f=fixture(),first=nextRound(f.data,f.context.eventId,1),second=nextRound(f.data,'second-round',2);
    const data={...f.data,rounds:[first,second]},vault=await Vault.unlock(data.user.email,f.password,data);
    const firstContext={...f.context,roundId:first.id,policyDeclarationId:first.policyDeclarations[0].id},secondContext={...f.context,roundId:second.id,policyDeclarationId:second.policyDeclarations[0].id};
    const firstKey=scoreRecordKey(firstContext),secondKey=scoreRecordKey(secondContext);
    const firstInitial={...f.initial,roundId:first.id},secondInitial={...f.initial,id:secondKey,roundId:second.id};
    expect(firstKey).toBe(f.key);expect(secondKey).not.toBe(firstKey);
    await vault.capture(firstContext,firstInitial,s=>({...s,marks:[{id:'first-round-arrow',symbol:'9'}]}));
    await vault.capture(secondContext,secondInitial,s=>({...s,marks:[{id:'second-round-arrow',symbol:'10'}]}));
    await vault.capture(firstContext,firstInitial,s=>({...s,marks:[{id:'first-round-arrow',symbol:'8'}]}));
    const operations=structuredClone(vault.state.outbox.map(q=>q.operation));
    expect(operations.map(op=>op.predecessorId)).toEqual([null,null,operations[0].id]);
    expect(operations.map(op=>op.baseRevision)).toEqual([0,0,1]);
    expect(vault.state.records[firstKey].score).toMatchObject({roundId:first.id,policyDeclarationId:firstContext.policyDeclarationId,revision:2});
    expect(vault.state.records[secondKey].score).toMatchObject({roundId:second.id,policyDeclarationId:secondContext.policyDeclarationId,revision:1});
    const scope=JSON.stringify([data.events[0].id,second.id,'grant','all']);
    await vault.mutate(s=>{s.selection={eventId:f.context.eventId,roundId:second.id,grantId:'grant',entryId:f.context.entryId,end:1};s.selections={[scope]:{entryId:f.context.entryId,end:1}};});
    await vault.lock();
    const reopened=await Vault.unlock(data.user.email,f.password);
    expect(reopened.state.selection.roundId).toBe(second.id);expect(reopened.state.selections?.[scope]).toEqual({entryId:f.context.entryId,end:1});
    expect(reopened.state.outbox.map(q=>q.operation)).toEqual(operations);
    expect(reopened.state.records[firstKey].score.marks[0].symbol).toBe('8');expect(reopened.state.records[secondKey].score.marks[0].symbol).toBe('10');
    const receivedAt='2026-11-21T10:00:00Z';
    await reopened.receipt([{operationId:operations[1].id,status:'duplicate',revision:1,receivedAt},{operationId:operations[0].id,status:'received',revision:1,receivedAt}]);
    expect(reopened.state.records[firstKey].status).toBe('saved');expect(reopened.state.records[secondKey].status).toBe('received');
    const remoteSecond={...reopened.state.records[secondKey].score,marks:[{id:'second-round-arrow',symbol:'7'}],revision:2,lastOperationId:'independent-second-round'};
    await reopened.refresh({...data,revision:5,scores:[remoteSecond]});
    expect(reopened.state.records[firstKey].score.marks[0].symbol).toBe('8');expect(reopened.state.records[secondKey].score.marks[0].symbol).toBe('7');
    await reopened.capture(firstContext,firstInitial,s=>s,'undo');
    expect(reopened.state.records[firstKey].score.marks[0].symbol).toBe('9');expect(reopened.state.records[secondKey].score.marks[0].symbol).toBe('7');
    const undo=reopened.state.outbox.at(-1)!.operation;
    expect(undo).toMatchObject({roundId:first.id,predecessorId:operations[2].id,policyDeclarationId:firstContext.policyDeclarationId});
    await reopened.lock();
  });
  it('leaves legacy queued bytes and encrypted fragment identities untouched when new rounds and defaults arrive',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),db=await openDB('opennock-private-v1');
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'legacy-arrow',symbol:'9'}]}));
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'legacy-arrow',symbol:'10'}]}));
    const before=JSON.stringify(vault.state.outbox.map(q=>q.operation)),legacyOperations=structuredClone(vault.state.outbox.map(q=>q.operation));
    const hash=async(value:string)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value))));
    const fingerprint=await hash(before),oldRecords=await db.getAllFromIndex('records','vault',f.data.user.id),oldOperations=await db.getAllFromIndex('operations','vault',f.data.user.id);
    const second=nextRound(f.data,'new-round',2);
    await vault.refresh({...f.data,revision:10,events:f.data.events.map(e=>({...e,recordPolicy:'single'})),rounds:[{...nextRound(f.data,f.context.eventId,1),legacyCaptureAmbiguous:true},second]});
    await vault.mutate(s=>{s.selection={eventId:f.context.eventId,roundId:second.id,end:1};});
    expect(JSON.stringify(vault.state.outbox.map(q=>q.operation))).toBe(before);
    expect(await db.getAllFromIndex('records','vault',f.data.user.id)).toEqual(oldRecords);
    expect(await db.getAllFromIndex('operations','vault',f.data.user.id)).toEqual(oldOperations);
    await vault.lock();
    const reopened=await Vault.unlock(f.data.user.email,f.password);
    expect(await hash(JSON.stringify(reopened.state.outbox.map(q=>q.operation)))).toEqual(fingerprint);
    expect(reopened.state.outbox.every(q=>!Object.hasOwn(q.operation,'roundId')&&!Object.hasOwn(q.operation,'policyDeclarationId'))).toBe(true);
    const context={...f.context,roundId:f.context.eventId};
    await reopened.capture(context,f.initial,s=>s,'undo');
    expect(reopened.state.records[f.key].score.marks).toEqual([{id:'legacy-arrow',symbol:'9'}]);
    expect(reopened.state.outbox.slice(0,2).map(q=>q.operation)).toEqual(legacyOperations);
    expect(reopened.state.outbox[2].operation).toMatchObject({roundId:f.context.eventId,baseRevision:2,predecessorId:legacyOperations[1].id});
    expect(Object.keys(reopened.state.records)).toEqual([f.key]);
    await reopened.lock();db.close();
  });
  it('refuses an initial score from another round and does not block another round after a conflict',async()=>{
    const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data);
    const other={...f.context,roundId:'other-round',policyDeclarationId:'other-round:policy'},otherKey=scoreRecordKey(other),initial={...f.initial,id:otherKey,roundId:other.roundId};
    const before=vault.state;
    await expect(vault.capture(other,f.initial,s=>s)).rejects.toThrow('round or scorer changed');
    expect(vault.state).toBe(before);
    await vault.capture(f.context,f.initial,s=>({...s,marks:[{id:'legacy',symbol:'8'}]}));
    await vault.capture(other,initial,s=>({...s,marks:[{id:'other',symbol:'9'}]}));
    const [legacyOperation,otherOperation]=vault.state.outbox.map(q=>q.operation);
    await vault.receipt([{operationId:legacyOperation.id,status:'conflict',reason:'First round needs review'}]);
    expect(vault.state.records[f.key].status).toBe('conflict');expect(vault.state.records[otherKey].status).toBe('saved');
    expect(vault.state.outbox.find(q=>q.operation.id===otherOperation.id)?.status).toBe('pending');
    await vault.capture(other,initial,s=>({...s,marks:[...s.marks,{id:'other-next',symbol:'10'}]}));
    expect(vault.state.outbox.at(-1)?.operation.predecessorId).toBe(otherOperation.id);
    await vault.lock();
  });
});

describe('reviewed corrections on the original device',()=>{
 async function dispute(count=1){
  const {data,key,initial,password,context}=fixture();
  const grant={id:context.grantId,userId:context.actorId,eventId:context.eventId,slot:context.slot,keeperId:context.keeperId,keeperName:context.keeperName,
   expiresAt:'2099-01-01T00:00:00Z',revoked:false,entryIds:[context.entryId]};
  data.grants=[grant];
  const vault=await Vault.unlock(data.user.email,password,data);
  for(let n=0;n<count;n++)await vault.capture(context,initial,s=>({...s,marks:[...s.marks,{id:'a'+n,symbol:'7'}]}));
  const receipts=vault.state.outbox.map(q=>({operationId:q.operation.id,status:'conflict' as const,reason:'Earlier change',conflictingRevision:4}));
  const remote:ScoreEnd={...initial,revision:5,lastOperationId:'official',actorId:'reviewer',receivedAt:'2026-12-28T09:00:00Z',
   marks:[{id:'a',symbol:'6'}],conflict:false};
  return {data,grant,vault,receipts,remote,key,password};
 }
 it('keeps both edits until each has a durable conflict receipt and requires confirmation of the latest correction',async()=>{
  const {data,vault,receipts,remote,key,password}=await dispute(2);
  await vault.receipt([receipts[0]]);
  await vault.refresh({...data,scores:[remote],revision:11});
  expect(vault.state.outbox.map(q=>q.status)).toEqual(['conflict','blocked']);
  for(const row of vault.state.outbox)expect(reviewedScore(vault.state,row)).toBeUndefined();
  const last=receipts[1].operationId;
  await expect(acceptReviewedScore(vault,last,remote)).rejects.toThrow(/changed/);
  expect(vault.state.outbox).toHaveLength(2);
  await vault.receipt([receipts[1]]);
  await vault.lock();
  const after=await Vault.unlock(data.user.email,password);
  expect(reviewedScore(after.state,after.state.outbox[0])).toBeUndefined();
  expect(reviewedScore(after.state,after.state.outbox[1])).toEqual(remote);
  const newer={...remote,revision:6,lastOperationId:'later-decision',marks:[{id:'a',symbol:'5'}]};
  await after.refresh({...data,scores:[newer],revision:12});
  await expect(acceptReviewedScore(after,last,remote)).rejects.toThrow(/changed/);
  expect(after.state.outbox).toHaveLength(2);
  await acceptReviewedScore(after,last,newer);
  await after.lock();
  const saved=await Vault.unlock(data.user.email,password);
  expect(saved.state.outbox).toEqual([]);
  expect(saved.state.records[key]).toEqual({status:'received',history:[],score:newer});
  await expect(acceptReviewedScore(saved,last,newer)).rejects.toThrow(/changed/);
  await saved.lock();
 });
 it('keeps the submitted version for ambiguous, stale, withdrawn or missing evidence',async()=>{
  const {data,grant,vault,receipts,remote,key}=await dispute();
  await vault.receipt(receipts);
  for(const [i,change] of ([
   {scores:[{...remote,revision:4}]},{scores:[{...remote,conflict:true}]},{scores:[remote,remote]},
   {scores:[{...remote,contextReview:{expectedVisitId:null,reason:'Review'}}]},
   {scores:[{...remote,slot:'B'}]},{scores:[{...remote,entryId:'elsewhere'}]},{scores:[{...remote,source:'paper'}]},
   {scores:[{...remote,keeperId:'other'}]},{scores:[{...remote,eventId:'other'}]},{scores:[{...remote,receivedAt:''}]},
   {scores:[remote],grants:[{...grant,revoked:true}]},{scores:[remote],grants:[]}
  ] as Partial<Bootstrap>[]).entries()){
   await vault.refresh({...data,...change,revision:i+1});
   expect(reviewedScore(vault.state,vault.state.outbox[0])).toBeUndefined();
   await expect(acceptReviewedScore(vault,receipts[0].operationId,remote)).rejects.toThrow(/changed/);
   expect(vault.state.records[key].score.marks[0].symbol).toBe('7');
   expect(vault.state.outbox).toHaveLength(1);
  }
  await vault.lock();
 });
 it('does not infer a decision from an unversioned conflict, even with a later server score',async()=>{
  const {data,vault,receipts,remote}=await dispute();
  await vault.receipt([{...receipts[0],conflictingRevision:undefined}]);
  await vault.refresh({...data,scores:[remote],revision:12});
  expect(reviewedScore(vault.state,vault.state.outbox[0])).toBeUndefined();
  await vault.lock();
 });
});

describe('offline edits after a change to the recorded setup',()=>{
 async function changed(){
  const f=fixture(),{data,initial,context,key,password}=f;
  const grant={id:context.grantId,userId:context.actorId,eventId:initial.eventId,slot:initial.slot,keeperId:initial.keeperId,
   keeperName:initial.keeperName,expiresAt:'2099-01-01T00:00:00Z',revoked:false,entryIds:[initial.entryId]};
  data.grants=[grant];
  const setup={eventId:initial.eventId,entryId:initial.entryId,actorId:data.user.id,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m' as const,
   face:'40 cm',at:'2026-12-24T10:00:00Z'};
  data.groups=[1,2].map(n=>({id:'group'+n,name:'Group '+n,eventId:initial.eventId,entryIds:[initial.entryId],laneId:null}));
  data.laneVisits=data.groups.map((group,i)=>({...setup,groupId:group.id,id:'visit'+i}));
  const original={...initial,revision:4,lastOperationId:'keeper-edit',laneVisitId:'visit0',
   receivedAt:'2026-12-24T10:00:00Z',marks:[{id:'one',symbol:'9'}]};
  data.scores=[original];
  const vault=await Vault.unlock(data.user.email,password,data);
  for(const symbol of ['8','7'])await vault.capture({...context,laneVisitId:original.laneVisitId},original,
   s=>({...s,marks:[...s.marks,{id:'arrow-'+symbol,symbol}]}));
  const [first,last]=vault.state.outbox.map(q=>q.operation.id);
  const current={...original,revision:5,laneVisitId:'visit1'};
  await vault.receipt([{operationId:first,status:'rejected',reason:changedRecordReasons.setup}]);
  await vault.refresh({...data,scores:[current],revision:20});
  const review=()=>changedScore(vault.state,vault.state.outbox[1]);
  const accept=(signature=review()!.signature,next:Partial<Bootstrap>={})=>acceptCurrentScore(vault,last,signature,
   ()=>vault.refresh({...vault.state.bootstrap,revision:vault.state.bootstrap.revision+1,...next}));
  return {vault,current,grant,review,accept,last,key,first,data,password};
 }
 it('keeps unsent dependants in an encrypted local copy, scoped to this user, generation and assignment',async()=>{
  const {vault,current,review,accept,key,grant,data,password}=await changed();
  expect(changedScore(vault.state,vault.state.outbox[0])).toBeUndefined();
  expect(review()).toMatchObject({blocked:true,before:{detail:expect.stringContaining('Group 1')},after:{detail:expect.stringContaining('Group 2')}});
  const old=structuredClone(vault.state.outbox),previous=structuredClone(vault.state.records[key]);
  expect(old.map(q=>q.status)).toEqual(['rejected','blocked']);
  await accept();
  await vault.lock();
  const reopened=await Vault.unlock(data.user.email,password);
  expect(reopened.state.records[key]).toEqual({score:current,status:'received',history:[]});
  expect(reopened.state.outbox).toEqual([]);
  const copies=savedBranches(reopened.state);
  expect(copies).toHaveLength(1);
  expect(copies[0].acceptedRevision).toBe(5);
  expect(copies[0].local).toEqual(previous);
  expect(copies[0].edits).toEqual(old);
  expect(JSON.stringify(copies[0].edits)).toBe(JSON.stringify(old));
  const boot=reopened.state.bootstrap;
  for(const change of [{user:{...data.user,id:'other'}},{generation:2},{scores:[]},{grants:[{...grant,revoked:true}]},
    {grants:[{...grant,expiresAt:'2020-01-01T00:00:00Z'}]}]){
   expect(savedBranches({...reopened.state,bootstrap:{...boot,...change}})).toEqual([]);
  }
  await reopened.lock();
 });
 it('refuses reconnect failures, another correction with the same operation ID and revoked access',async()=>{
  const {vault,last,review,accept,current,grant}=await changed(),old=structuredClone(vault.state.outbox);
  const signature=review()!.signature;
  await expect(acceptCurrentScore(vault,last,signature,async()=>{throw Error('offline');})).rejects.toThrow(/Reconnect/);
  await expect(accept(signature,{scores:[{...current,revision:6}]})).rejects.toThrow(/changed/);
  await expect(accept(review()!.signature,{grants:[{...grant,revoked:true}]})).rejects.toThrow(/changed/);
  expect(vault.state.outbox).toEqual(old);
  expect(savedBranches(vault.state)).toEqual([]);
  await vault.lock();
 });
 it('rolls back the entire change if the saved copy does not fit',async()=>{
  const {vault,accept,data,password,key}=await changed();
  const previous=structuredClone(vault.state.records[key]),edits=structuredClone(vault.state.outbox);
  const original=IDBObjectStore.prototype.put;
  const failure=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,value:unknown,recordKey?:IDBValidKey){
   if(this.name==='drafts')throw new DOMException('Injected quota failure','QuotaExceededError');
   return original.call(this,value,recordKey);
  });
  try{await expect(accept()).rejects.toThrow(/quota/);}finally{failure.mockRestore();}
  await vault.lock();
  const after=await Vault.unlock(data.user.email,password);
  expect(after.state.outbox).toEqual(edits);
  expect(after.state.records[key]).toEqual(previous);
  expect(savedBranches(after.state)).toEqual([]);
  await after.lock();
 });
 it('does not clear a broken chain, a different end, a pending edit or an unrelated refusal',async()=>{
  const {vault,current,review}=await changed();
  const state=vault.state,boot=state.bootstrap,[first,last]=state.outbox;
  expect(review()).toBeDefined();
  for(const outbox of [[{...first,reason:'The scoring grant expired or was revoked.'},last],
   [{...first,reason:changedRecordReasons.scan},last],[first,{...last,status:'pending' as const}],
   [first,{...last,reason:'Access changed'}],[first,{...last,operation:{...last.operation,predecessorId:'other'}}],
   [{...first,operation:{...first.operation,deviceId:'other'}},last]]){
   expect(changedScore({...state,outbox},outbox[1])).toBeUndefined();
  }
  for(const scores of [[current,current],[{...current,revision:4}],[{...current,conflict:true}],
   [{...current,contextReview:{reason:'review',expectedVisitId:null}}],[{...current,source:'paper' as const}],
   [{...current,end:2}],[{...current,slot:'B' as const}],[{...current,laneVisitId:'visit0'}]]){
   expect(changedScore({...state,bootstrap:{...boot,scores}},last)).toBeUndefined();
  }
  await vault.lock();
 });
});
