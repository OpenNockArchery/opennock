import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it,vi} from 'vitest';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {scoreRecordKey,type Bootstrap,type ScoreEnd} from '../src/domain/types';

function fixture(){
 const userId=crypto.randomUUID(),sample=createSampleData(userId),entry=sample.entries[0],at='2026-11-22T00:00:00.000Z';
 const data:Bootstrap={...sample,siteId:userId,generation:2,revision:8,user:{id:userId,email:`${userId}@example.test`,name:'Private coach',roles:['coach','scorer']}};
 const score:ScoreEnd={id:'received-score',eventId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:data.user.name,slot:'A',end:1,marks:[{id:'received-arrow',symbol:'9'}],revision:1,lastOperationId:'received-command',orderKnown:true,outOfOrder:false,source:'digital',actorId:userId,clientAt:at,receivedAt:at};
 data.scores=[score];
 data.notes=[{id:'private-note',entryId:entry.id,eventId:entry.eventId,end:null,authorId:userId,authorName:data.user.name,text:'Private observation before access changed.',createdAt:at,updatedAt:at}];
 data.grants=[{id:'old-authority',userId,keeperId:userId,keeperName:data.user.name,eventId:entry.eventId,entryIds:[entry.id],slot:'A',expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}];
 const context={siteId:data.siteId,generation:data.generation,deviceId:'refresh-test',grantId:data.grants[0].id,eventId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:data.user.name,actorId:userId,slot:'A' as const,end:1,source:'digital' as const};
 return {data,score,context,password:'private-refresh-test-password',key:scoreRecordKey(score)};
}
function deferred<T>(){let resolve!:(value:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};}
function redacted(data:Bootstrap,revision:number):Bootstrap{return {...data,revision,scores:[],notes:[],grants:[],coachingRestrictions:[{entryId:data.entries[0].id,eventId:data.events[0].id,roundId:data.events[0].id,reason:'Current independent records await comparison.'}]};}

describe('monotonic received workspace refresh',()=>{
 it('keeps the newer privacy snapshot when two delayed responses complete in reverse order, without discarding local work',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),db=await openDB('opennock-private-v1');
  await vault.capture(f.context,f.score,score=>({...score,marks:[{id:'local-unsent',symbol:'10'}]}));
  await vault.saveDraft('retained-private-draft',{text:'Keep this unsent draft.'});
  const before=vault.state,header=await db.get('vaults',f.data.user.id),notified=vi.fn(),unsubscribe=vault.subscribe(notified);
  const oldResponse=deferred<Bootstrap>(),newResponse=deferred<Bootstrap>();
  const olderRefresh=oldResponse.promise.then(snapshot=>vault.refresh(snapshot)),newerRefresh=newResponse.promise.then(snapshot=>vault.refresh(snapshot));
  const newer=redacted(f.data,10);
  // Queue both before either durable write completes: an outside-the-queue
  // comparison would see revision 8 for both responses and accept the stale one.
  newResponse.resolve(newer);oldResponse.resolve({...f.data,revision:9});
  await Promise.all([olderRefresh,newerRefresh]);
  expect(vault.state.bootstrap).toEqual(newer);
  expect(vault.state.records).toBe(before.records);expect(vault.state.outbox).toBe(before.outbox);
  expect(vault.readDraft('retained-private-draft')).toEqual({text:'Keep this unsent draft.'});
  expect(notified).toHaveBeenCalledTimes(1);
  expect((await db.get('vaults',f.data.user.id)).revision).toBe(header.revision+1);
  const committed=vault.state,committedHeader=await db.get('vaults',f.data.user.id);
  await vault.refresh(f.data);
  expect(vault.state).toBe(committed);expect(await db.get('vaults',f.data.user.id)).toEqual(committedHeader);
  unsubscribe();await vault.lock();
  const reopened=await Vault.unlock(f.data.user.email,f.password);
  expect(reopened.state.bootstrap).toEqual(newer);expect(reopened.state.bootstrap.notes).toEqual([]);expect(reopened.state.bootstrap.grants).toEqual([]);
  expect(reopened.state.records[f.key].score.marks).toEqual([{id:'local-unsent',symbol:'10'}]);expect(reopened.state.outbox).toHaveLength(1);
  expect(reopened.readDraft('retained-private-draft')).toEqual({text:'Keep this unsent draft.'});
  await reopened.lock();db.close();
 });

 it('accepts a restored newer generation with a reset revision, removes obsolete authority, and rejects a delayed older generation',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),db=await openDB('opennock-private-v1');
  await vault.capture(f.context,f.score,score=>({...score,marks:[{id:'received-local',symbol:'8'}]}));
  const operation=vault.state.outbox[0].operation;
  await vault.receipt([{operationId:operation.id,status:'received',revision:operation.baseRevision+1,receivedAt:'2026-11-22T00:01:00.000Z'}]);
  expect(vault.state.records[f.key]).toBeDefined();
  const oldResponse=deferred<Bootstrap>(),restoreResponse=deferred<Bootstrap>();
  const oldRefresh=oldResponse.promise.then(snapshot=>vault.refresh(snapshot)),newRefresh=restoreResponse.promise.then(snapshot=>vault.refresh(snapshot));
  const rejection=expect(oldRefresh).rejects.toThrow('earlier site generation'),restored={...redacted(f.data,1),generation:3};
  restoreResponse.resolve(restored);oldResponse.resolve({...f.data,revision:999});
  await Promise.all([newRefresh,rejection]);
  expect(vault.state.bootstrap).toEqual(restored);expect(vault.state.records).toEqual({});expect(vault.state.outbox).toEqual([]);
  const before=vault.state,header=await db.get('vaults',f.data.user.id);
  await expect(vault.refresh({...f.data,revision:1000})).rejects.toThrow('earlier site generation');
  expect(vault.state).toBe(before);expect(await db.get('vaults',f.data.user.id)).toEqual(header);
  await vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password);
  expect(reopened.state.bootstrap).toEqual(restored);expect(reopened.state.records).toEqual({});
  await reopened.lock();db.close();
 });

 it('still refuses a new generation while scores await receipt, retaining the complete encrypted state',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),db=await openDB('opennock-private-v1');
  await vault.capture(f.context,f.score,score=>({...score,marks:[{id:'pending',symbol:'M'}]}));
  const before=vault.state,header=await db.get('vaults',f.data.user.id);
  await expect(vault.refresh({...redacted(f.data,1),generation:3})).rejects.toThrow('pending scores');
  expect(vault.state).toBe(before);expect(await db.get('vaults',f.data.user.id)).toEqual(header);
  await vault.lock();const reopened=await Vault.unlock(f.data.user.email,f.password);
  expect(reopened.state.bootstrap.generation).toBe(2);expect(reopened.state.outbox).toHaveLength(1);expect(reopened.state.records[f.key].score.marks).toEqual([{id:'pending',symbol:'M'}]);
  await reopened.lock();db.close();
 });

 it('checks account and site before ignoring stale revisions, and accepts equal-revision permission redactions',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),db=await openDB('opennock-private-v1'),before=vault.state,header=await db.get('vaults',f.data.user.id);
  await expect(vault.refresh({...f.data,revision:1,user:{...f.data.user,id:'different-user'}})).rejects.toThrow('account or site changed');
  await expect(vault.refresh({...f.data,revision:1,siteId:'different-site'})).rejects.toThrow('account or site changed');
  expect(vault.state).toBe(before);expect(await db.get('vaults',f.data.user.id)).toEqual(header);
  // Expiration can narrow a filtered snapshot without a new data revision.
  const current=redacted(f.data,f.data.revision);await vault.refresh(current);
  expect(vault.state.bootstrap).toEqual(current);
  await vault.lock();db.close();
 });
});
