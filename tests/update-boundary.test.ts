import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {expect,it,vi} from 'vitest';
import {canReloadForUpdate} from '../src/client/persistence';

it('defers the app reload for queued work in any locked account without reading personal data',async()=>{
  expect(await canReloadForUpdate()).toBe(true);
  const db=await openDB('opennock-private-v1');
  const reads=['get','getAll','openCursor'] as const;
  const spies=reads.map(method=>vi.spyOn(IDBObjectStore.prototype,method));
  try{
    await db.add('vaults',{id:'a'});
    expect(await canReloadForUpdate()).toBe(false);
    await db.add('bootstraps',{id:'a'});
    await db.add('records',{id:'saved',vaultId:'a'});
    await db.add('vaults',{id:'b'});
    await db.add('bootstraps',{id:'b'});
    expect(await canReloadForUpdate()).toBe(true);
    for(const store of ['operations','drafts','attachments']){
      await db.add(store,{id:'pending',vaultId:'a'});
      expect(await canReloadForUpdate(),store).toBe(false);
      await db.delete(store,'pending');
      expect(await canReloadForUpdate()).toBe(true);
    }
    for(const spy of spies)expect(spy).not.toHaveBeenCalled();
    const tx=vi.spyOn(IDBDatabase.prototype,'transaction').mockImplementationOnce(()=>{throw new DOMException('Storage unavailable');});
    try{expect(await canReloadForUpdate()).toBe(false);}finally{tx.mockRestore();}
  }finally{
    for(const spy of spies)spy.mockRestore();
    db.close();
  }
});
