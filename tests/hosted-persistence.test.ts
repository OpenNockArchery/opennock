import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it} from 'vitest';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {scoreKey,type Bootstrap,type ScoreEnd} from '../src/domain/types';
import type {WorkspaceAuthContext} from '../src/domain/auth-context';

function fixture(){
 const userId=crypto.randomUUID(),loginIdentifier=`${userId}@original.test`,devicePassword='browser-only-original-password';
 const auth:Extract<WorkspaceAuthContext,{mode:'hosted'}>={version:1,mode:'hosted',workspace:{id:crypto.randomUUID(),siteId:crypto.randomUUID(),name:'Synthetic hosted workspace'},signInPath:'/api/hosted/sign-in',accountSecurityPath:'/api/hosted/account',directoryPath:'/api/hosted/workspaces',deviceIdentity:{userId,loginIdentifier}};
 const data:Bootstrap={...createSampleData(userId),auth,siteId:auth.workspace.siteId,generation:1,revision:0,user:{id:userId,email:`${userId}@current.test`,name:'Synthetic Adult',roles:['scorer']}};
 const entry=data.entries[0],key=scoreKey(entry.id,userId,1),initial:ScoreEnd={id:key,eventId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:data.user.name,slot:'A',end:1,marks:[],revision:0,lastOperationId:'',orderKnown:false,outOfOrder:false,source:'digital',actorId:userId,clientAt:'',receivedAt:''};
 const context={siteId:data.siteId,generation:1,deviceId:'synthetic-device',grantId:'grant',eventId:entry.eventId,entryId:entry.id,keeperId:userId,keeperName:data.user.name,actorId:userId,slot:'A' as const,end:1,source:'digital' as const};
 return {data,auth,loginIdentifier,devicePassword,initial,context,key};
}

describe('explicit hosted browser enrollment and unlock',()=>{
 it('distinguishes a missing prepared vault from explicit enrollment without silently creating one',async()=>{
  const f=fixture();
  expect(await Vault.prepared(f.loginIdentifier,f.data.user.id)).toEqual({status:'missing'});
  await expect(Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'existing'})).rejects.toThrow(/no saved work for this account/);
  expect(await Vault.prepared(f.loginIdentifier,f.data.user.id)).toEqual({status:'missing'});
  const vault=await Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'enroll'});expect(await Vault.prepared(f.loginIdentifier,f.data.user.id)).toEqual({status:'ready'});await vault.lock();
  await expect(Vault.unlock(f.loginIdentifier,'new-secret',f.data,{mode:'enroll'})).rejects.toThrow(/already has work saved/);
 });
 it('retains hosted identity, exact queued commands, selections and drafts through a browser restart',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'enroll'});
  await vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'original-mark',symbol:'9'}]}));await vault.saveDraft('note',{text:'Private draft',commandId:'original-command'});await vault.mutate(state=>{state.selection={eventId:f.initial.eventId,entryId:f.initial.entryId,end:1};});
  const original=structuredClone(vault.state);await vault.lock();
  const reopened=await Vault.unlock(f.loginIdentifier,f.devicePassword,undefined,{mode:'existing'});
  expect(reopened.state.bootstrap.auth).toEqual(f.auth);expect(reopened.state.outbox).toEqual(original.outbox);expect(reopened.state.records).toEqual(original.records);expect(reopened.state.selection).toEqual(original.selection);expect(reopened.readDraft('note')).toEqual({text:'Private draft',commandId:'original-command'});await reopened.lock();
 });
 it('does not change stored ciphertext after a wrong device password or an enrollment retry',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'enroll'});await vault.saveDraft('retained',{text:'Keep me'});await vault.lock();
  const db=await openDB('opennock-private-v1'),before=await db.get('vaults',f.data.user.id),fragments=await db.getAll('drafts');
  await expect(Vault.unlock(f.loginIdentifier,'wrong-device-password',f.data,{mode:'existing'})).rejects.toThrow(/doesn’t open the work saved/);
  await expect(Vault.unlock(f.loginIdentifier,'replacement-password',f.data,{mode:'enroll'})).rejects.toThrow(/already has work saved/);
  expect(await db.get('vaults',f.data.user.id)).toEqual(before);expect(await db.getAll('drafts')).toEqual(fragments);db.close();
  const recovered=await Vault.unlock(f.loginIdentifier,f.devicePassword,undefined,{mode:'existing'});expect(recovered.readDraft('retained')).toEqual({text:'Keep me'});await recovered.lock();
 });
 it('detects identifier and account collisions without replacing the saved identity',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'enroll'});await vault.lock();
  expect(await Vault.prepared(f.loginIdentifier,'another-user')).toEqual({status:'identity-mismatch'});expect(await Vault.prepared(f.data.user.email,f.data.user.id)).toEqual({status:'identity-mismatch'});
  await expect(Vault.unlock(f.data.user.email,f.devicePassword,{...f.data,auth:undefined},{mode:'enroll'})).rejects.toThrow(/saved under a different email/);
  await expect(Vault.unlock(f.loginIdentifier,f.devicePassword,{...f.data,user:{...f.data.user,id:'another-user'}},{mode:'existing'})).rejects.toThrow(/doesn’t match this device/);
  expect(await Vault.prepared(f.loginIdentifier,f.data.user.id)).toEqual({status:'ready'});
 });
 it('keeps the original local vault when the same adult links to hosted identity',async()=>{
  const f=fixture(),local={...f.data,auth:{version:1 as const,mode:'local' as const},user:{...f.data.user,email:f.loginIdentifier}},vault=await Vault.unlock(f.loginIdentifier,f.devicePassword,local);
  await vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'pre-link-mark',symbol:'8'}]}));const operations=structuredClone(vault.state.outbox);await vault.lock();
  const hosted=await Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'existing'});expect(hosted.state.bootstrap.auth).toEqual(f.auth);expect(hosted.state.outbox).toEqual(operations);expect(hosted.state.bootstrap.user.id).toBe(local.user.id);await hosted.lock();
 });
 it('rejects hosted descriptor changes and missing context without altering the current snapshot',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'enroll'}),before=vault.state;
  for(const changed of [{...f.data,auth:undefined},{...f.data,auth:{version:1,mode:'local'}},{...f.data,auth:{...f.auth,workspace:{...f.auth.workspace,id:'another-workspace'}}},{...f.data,auth:{...f.auth,deviceIdentity:{...f.auth.deviceIdentity!,loginIdentifier:'other@example.test'}}},{...f.data,auth:{...f.auth,deviceIdentity:{...f.auth.deviceIdentity!,userId:'another-user'}}}]){
   await expect(vault.refresh(changed as Bootstrap)).rejects.toThrow(/sign-in for this club changed/);expect(vault.state).toBe(before);
  }
  await vault.lock();
 });
 it('allows only one concurrent explicit enrollment, leaving the winning password usable',async()=>{
  const f=fixture(),results=await Promise.allSettled([Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'enroll'}),Vault.unlock(f.loginIdentifier,'another-browser-password',f.data,{mode:'enroll'})]);
  expect(results.filter(result=>result.status==='fulfilled')).toHaveLength(1);const index=results.findIndex(result=>result.status==='fulfilled'),winner=results[index] as PromiseFulfilledResult<Vault>;await winner.value.lock();
  const reopened=await Vault.unlock(f.loginIdentifier,index===0?f.devicePassword:'another-browser-password',undefined,{mode:'existing'});expect(reopened.state.bootstrap.auth).toEqual(f.auth);await reopened.lock();
 });
 it('drains accepted writes while rejecting later captures during departure, then locks without losing queued work',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'enroll'});
  const accepted=vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'accepted',symbol:'10'}]}));vault.suspend();
  await expect(vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'too-late',symbol:'M'}]}))).rejects.toThrow(/Unlock this device/);await vault.drain();await accepted;
  expect(vault.state.outbox).toHaveLength(1);vault.resume();await vault.saveDraft('after-resume',{text:'Retained'});
  const lock=vault.lock();await expect(vault.saveDraft('late',{text:'Must not save'})).rejects.toThrow(/Unlock this device/);await lock;
  const reopened=await Vault.unlock(f.loginIdentifier,f.devicePassword,undefined,{mode:'existing'});expect(reopened.state.records[f.key].score.marks).toEqual([{id:'accepted',symbol:'10'}]);expect(reopened.state.outbox).toHaveLength(1);expect(reopened.readDraft('after-resume')).toEqual({text:'Retained'});expect(reopened.readDraft('late')).toBeUndefined();await reopened.lock();
 });
 it('queues hosted authority refresh before a later capture without delaying it for identity hashing',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.loginIdentifier,f.devicePassword,f.data,{mode:'enroll'});
  const refresh=vault.refresh({...f.data,revision:1,events:f.data.events.map(event=>({...event,status:'closed' as const}))});
  const capture=vault.capture(f.context,f.initial,score=>({...score,marks:[{id:'after-close',symbol:'9'}]}),'marks',{revision:0,lastOperationId:'',validate:()=>{if(vault.state.bootstrap.events.find(event=>event.id===f.initial.eventId)?.status==='closed')throw new Error('This event is closed.');}});
  await expect(capture).rejects.toThrow('This event is closed.');await refresh;
  expect(vault.state.outbox).toEqual([]);expect(vault.state.records).toEqual({});expect(vault.state.bootstrap.revision).toBe(1);await vault.lock();
 });
});
