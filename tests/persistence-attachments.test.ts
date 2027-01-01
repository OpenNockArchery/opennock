import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {describe,expect,it,vi} from 'vitest';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap} from '../src/domain/types';

const dbName='opennock-private-v1';
function fixture(){
 const userId=crypto.randomUUID(),data:Bootstrap={...createSampleData(userId),siteId:userId,generation:3,revision:4,user:{id:userId,email:`${userId}@example.test`,name:'Synthetic Upload Owner',roles:['admin']}};
 return {data,password:'synthetic-attachment-vault-password'};
}
function createVersionOneDatabase():Promise<void>{
 return new Promise((resolve,reject)=>{
  const request=indexedDB.open(dbName,1);
  request.onupgradeneeded=()=>{const db=request.result;const vaults=db.createObjectStore('vaults',{keyPath:'id'});vaults.createIndex('login','loginHash',{unique:true});db.createObjectStore('meta');};
  request.onerror=()=>reject(request.error);
  request.onsuccess=()=>{request.result.close();resolve();};
 });
}
function snapshot(rows:unknown[]){return JSON.stringify(rows,(_key,value)=>value instanceof ArrayBuffer?[...new Uint8Array(value)]:value);}

describe('encrypted attachment drafts',()=>{
 it('upgrades the old database schema and lazily round-trips encrypted bytes after reopen',async()=>{
  await createVersionOneDatabase();
  const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),key='evidence-upload:'+crypto.randomUUID(),name='private-card-name-9c32.jpg',marker='PRIVATE_ATTACHMENT_CONTENT_9c32';
  const bytes=new TextEncoder().encode(marker),draft={name,command:{siteId:f.data.siteId,generation:f.data.generation,actorId:f.data.user.id}};
  expect(await vault.readDraftAttachment('missing-upload')).toBeUndefined();
  await vault.saveAttachmentDraft(key,draft,bytes);
  expect(vault.readDraft(key)).toEqual(draft);
  expect([...(await vault.readDraftAttachment(key))!]).toEqual([...bytes]);

  const db=await openDB(dbName),rawDrafts=await db.getAll('drafts'),rawAttachments=await db.getAll('attachments'),raw=snapshot([...rawDrafts,...rawAttachments]);
  expect([...db.objectStoreNames]).toContain('attachments');
  expect(raw).not.toContain(key);expect(raw).not.toContain(name);expect(raw).not.toContain(marker);
  expect(rawAttachments).toHaveLength(1);expect(rawAttachments[0].vaultId).toBe(f.data.user.id);
  expect(rawAttachments[0].id).not.toContain(key);expect(rawAttachments[0].id).not.toContain(name);
  expect([...new Uint8Array(rawAttachments[0].cipher.data)]).not.toEqual([...bytes]);
  db.close();await vault.lock();

  const decrypt=vi.spyOn(crypto.subtle,'decrypt');
  const reopened=await Vault.unlock(f.data.user.email,f.password);
  expect(reopened.readDraft(key)).toEqual(draft);
  expect(decrypt.mock.calls.every(([algorithm])=>!new TextDecoder().decode((algorithm as AesGcmParams).additionalData).includes(':attachments:'))).toBe(true);
  decrypt.mockRestore();
  expect([...(await reopened.readDraftAttachment(key))!]).toEqual([...bytes]);
  await reopened.lock();
 });

 it('commits JSON and bytes together and preserves both when replacement or deletion hits quota',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),key='evidence-upload:'+crypto.randomUUID(),oldDraft={version:'old',name:'old-private.jpg'},oldBytes=new TextEncoder().encode('old committed binary'),newDraft={version:'new',name:'new-private.jpg'},newBytes=new TextEncoder().encode('new replacement binary');
  await vault.saveAttachmentDraft(key,oldDraft,oldBytes);
  const db=await openDB(dbName),persisted=async()=>({drafts:await db.getAllFromIndex('drafts','vault',f.data.user.id),attachments:await db.getAllFromIndex('attachments','vault',f.data.user.id)}),before=snapshot([...(await persisted()).drafts,...(await persisted()).attachments]);

  const nativePut=IDBObjectStore.prototype.put;
  const put=vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,value:unknown,primaryKey?:IDBValidKey){
   if(this.name==='attachments')throw new DOMException('Synthetic quota exceeded','QuotaExceededError');
   return nativePut.call(this,value as never,primaryKey);
  });
  await expect(vault.saveAttachmentDraft(key,newDraft,newBytes)).rejects.toThrow();
  put.mockRestore();
  expect(vault.readDraft(key)).toEqual(oldDraft);expect([...(await vault.readDraftAttachment(key))!]).toEqual([...oldBytes]);
  const afterFailedReplace=await persisted();expect(snapshot([...afterFailedReplace.drafts,...afterFailedReplace.attachments])).toBe(before);

  const nativeDelete=IDBObjectStore.prototype.delete;
  const remove=vi.spyOn(IDBObjectStore.prototype,'delete').mockImplementation(function(this:IDBObjectStore,primaryKey:IDBValidKey|IDBKeyRange){
   if(this.name==='attachments')throw new DOMException('Synthetic quota exceeded','QuotaExceededError');
   return nativeDelete.call(this,primaryKey);
  });
  await expect(vault.deleteAttachmentDraft(key)).rejects.toThrow();
  remove.mockRestore();
  expect(vault.readDraft(key)).toEqual(oldDraft);expect([...(await vault.readDraftAttachment(key))!]).toEqual([...oldBytes]);
  const afterFailedDelete=await persisted();expect(snapshot([...afterFailedDelete.drafts,...afterFailedDelete.attachments])).toBe(before);

  const attachment=afterFailedDelete.attachments[0];await db.delete('attachments',attachment.id);
  await expect(vault.readDraftAttachment(key)).rejects.toThrow('couldn’t be opened');
  await db.put('attachments',attachment);

  await vault.deleteAttachmentDraft(key);
  expect(vault.readDraft(key)).toBeUndefined();expect(await vault.readDraftAttachment(key)).toBeUndefined();
  expect(await db.getAllFromIndex('drafts','vault',f.data.user.id)).toEqual([]);
  expect(await db.getAllFromIndex('attachments','vault',f.data.user.id)).toEqual([]);
  await vault.lock();db.close();
 });

 it('rejects oversized bytes without replacing the saved draft and retains them across generation refresh',async()=>{
  const f=fixture(),vault=await Vault.unlock(f.data.user.email,f.password,f.data),key='evidence-upload:'+crypto.randomUUID(),draft={siteId:f.data.siteId,generation:f.data.generation,actorId:f.data.user.id},bytes=new Uint8Array([0,255,1,128]);
  await vault.saveAttachmentDraft(key,draft,bytes);
  const maximum=new Uint8Array(10_000_000);maximum[0]=37;maximum[maximum.length-1]=219;
  await vault.saveAttachmentDraft(key,{...draft,size:10_000_000},maximum);
  expect((await vault.readDraftAttachment(key))?.byteLength).toBe(10_000_000);
  await vault.saveAttachmentDraft(key,draft,bytes);
  await expect(vault.saveAttachmentDraft(key,{generation:4},new Uint8Array(10_000_001))).rejects.toThrow('10,000,000');
  expect(vault.readDraft(key)).toEqual(draft);expect([...(await vault.readDraftAttachment(key))!]).toEqual([...bytes]);
  await vault.refresh({...f.data,generation:4,revision:0});
  expect(vault.state.bootstrap.generation).toBe(4);expect(vault.readDraft(key)).toEqual(draft);expect([...(await vault.readDraftAttachment(key))!]).toEqual([...bytes]);
  await vault.lock();
 });

 it('fences stale-tab writes and rejects an attachment copied across account keys or AAD',async()=>{
  const a=fixture(),b=fixture(),key='evidence-upload:'+crypto.randomUUID(),vaultA=await Vault.unlock(a.data.user.email,a.password,a.data),firstDraft={version:'first'},firstBytes=new TextEncoder().encode('account A bytes');
  await vaultA.saveAttachmentDraft(key,firstDraft,firstBytes);
  const stale=await Vault.unlock(a.data.user.email,a.password),nextDraft={version:'current'},nextBytes=new TextEncoder().encode('current account A bytes');
  await vaultA.saveAttachmentDraft(key,nextDraft,nextBytes);
  await expect(stale.saveAttachmentDraft(key,{version:'stale'},new TextEncoder().encode('stale overwrite'))).rejects.toThrow('changed in another tab');
  await expect(stale.readDraftAttachment(key)).rejects.toThrow('changed in another tab');
  expect(vaultA.readDraft(key)).toEqual(nextDraft);expect([...(await vaultA.readDraftAttachment(key))!]).toEqual([...nextBytes]);

  const vaultB=await Vault.unlock(b.data.user.email,b.password,b.data),bytesB=new TextEncoder().encode('account B bytes');
  await vaultB.saveAttachmentDraft(key,{version:'account B'},bytesB);
  const db=await openDB(dbName),fromA=(await db.getAllFromIndex('attachments','vault',a.data.user.id))[0],forB=(await db.getAllFromIndex('attachments','vault',b.data.user.id))[0];
  expect(fromA.id).not.toBe(forB.id);
  await db.put('attachments',{...forB,cipher:fromA.cipher});
  await expect(vaultB.readDraftAttachment(key)).rejects.toThrow('couldn’t be opened');
  expect([...(await vaultA.readDraftAttachment(key))!]).toEqual([...nextBytes]);
  await vaultA.lock();await stale.lock();await vaultB.lock();db.close();
 });
});
