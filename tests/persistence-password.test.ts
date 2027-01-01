import 'fake-indexeddb/auto';
import {openDB} from 'idb';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {SavedWorkHeldError,Vault,VaultPasswordError} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {scoreRecordKey,type Bootstrap,type ScoreEnd} from '../src/domain/types';

// Every attempt derives real keys, so the interruption cases take seconds.
vi.setConfig({testTimeout:30_000});
const old='synthetic-old-password',next='synthetic-new-password',stores=['vaults','bootstraps','records','operations','drafts','attachments'];
afterEach(()=>{vi.restoreAllMocks();});
function fixture(){
 const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),siteId:'site-'+id,generation:3,revision:4,user:{id,email:id+'@example.test',name:'Synthetic Member',roles:['scorer']},scores:[]};
 return {id,data,email:data.user.email};
}
async function score(vault:Vault,end=1,symbols=['10']){
 const {bootstrap}=vault.state,entry=bootstrap.entries[0],scope={eventId:entry.eventId,entryId:entry.id,keeperId:bootstrap.user.id,slot:'A' as const,end,source:'digital' as const};
 const initial={...scope,id:'',revision:0,lastOperationId:'',marks:[],orderKnown:true,outOfOrder:false,keeperName:bootstrap.user.name,actorId:bootstrap.user.id,clientAt:'',receivedAt:''} as unknown as ScoreEnd;
 const context={...scope,siteId:bootstrap.siteId,generation:bootstrap.generation,deviceId:'device',grantId:'grant',keeperName:bootstrap.user.name,actorId:bootstrap.user.id} as unknown as Parameters<Vault['capture']>[0];
 for(const symbol of symbols)await vault.capture(context,initial,current=>({...current,marks:[...current.marks,{id:crypto.randomUUID(),symbol}] as ScoreEnd['marks']}));
 return scoreRecordKey(context);
}
async function work(){
 const f=fixture(),vault=await Vault.unlock(f.email,old,f.data);
 const key=await score(vault,1,['10','9','8']);
 await vault.saveDraft('coaching-note:one',{text:'Private note'});
 const photo='evidence-upload:'+crypto.randomUUID(),bytes=new TextEncoder().encode('private photo bytes');
 await vault.saveAttachmentDraft(photo,{command:{id:photo}},bytes);
 const state=structuredClone(vault.state);await vault.lock();
 return {...f,key,photo,bytes,state};
}
const plain=(value:unknown)=>JSON.stringify(value,(_k,v)=>v instanceof ArrayBuffer?[...new Uint8Array(v)]:v);
async function rows(id:string){
 const db=await openDB('opennock-private-v1');
 try{return Object.fromEntries(await Promise.all(stores.map(async name=>[name,plain((await db.getAll(name)).filter(row=>(row.vaultId??row.id).startsWith(id)))])));}
 finally{db.close();}
}
/** Let the first writes through, then behave as if the browser stopped. */
function interrupt(after:number,store?:string){
 const native=IDBObjectStore.prototype.put;let writes=0;
 return vi.spyOn(IDBObjectStore.prototype,'put').mockImplementation(function(this:IDBObjectStore,value:unknown,key?:IDBValidKey){
  if((!store||this.name===store)&&writes++>=after)throw new DOMException('Synthetic interruption','AbortError');
  return key===undefined?native.call(this,value as never):native.call(this,value as never,key);
 });
}

/** Another tab acts while the next encryption for a write is still running. */
function meanwhile(act:()=>Promise<unknown>){
 const native=crypto.subtle.encrypt.bind(crypto.subtle);let acted=false;
 return vi.spyOn(crypto.subtle,'encrypt').mockImplementation(async(...input)=>{
  if(!acted){acted=true;await act();}
  return native(...input);
 });
}

describe('work saved under an earlier password',()=>{
 it('tells a different password apart and changes nothing',async()=>{
  const f=await work(),before=await rows(f.id);
  await expect(Vault.unlock(f.email,next,f.data)).rejects.toBeInstanceOf(VaultPasswordError);
  await expect(Vault.reprotect('not the old password',next,f.data)).rejects.toBeInstanceOf(VaultPasswordError);
  expect(await rows(f.id)).toEqual(before);
 });

 it('re-protects every record, draft and photo with the original author and history',async()=>{
  const f=await work(),before=await rows(f.id);
  const vault=await Vault.reprotect(old,next,{...f.data,revision:5});
  expect(vault.state.outbox).toEqual(f.state.outbox);expect(vault.state.records).toEqual(f.state.records);
  expect(vault.state.records[f.key].history).toHaveLength(3);expect(vault.state.records[f.key].score.actorId).toBe(f.id);
  expect(await vault.readDraftAttachment(f.photo)).toEqual(f.bytes);
  await score(vault,2);await vault.lock();
  await expect(Vault.unlock(f.email,old)).rejects.toBeInstanceOf(VaultPasswordError);
  const again=await Vault.unlock(f.email,next);
  expect(again.state.outbox.map(q=>q.operation.id).slice(0,3)).toEqual(f.state.outbox.map(q=>q.operation.id));
  expect(again.state.outbox).toHaveLength(4);expect(again.state.drafts).toEqual(f.state.drafts);
  expect(await again.readDraftAttachment(f.photo)).toEqual(f.bytes);
  await again.deleteAttachmentDraft(f.photo);await again.lock();
  const after=await rows(f.id);
  expect(after.attachments).toBe('[]');expect(after.bootstraps).not.toBe(before.bootstraps);
  expect((JSON.parse(after.vaults) as unknown[]).length).toBe(1);
 });

 it('keeps exactly one working vault wherever the switch is interrupted',async()=>{
  const f=await work(),before=await rows(f.id);
  const total=stores.reduce((n,name)=>n+(JSON.parse(before[name]) as unknown[]).length,0);
  expect(total).toBe(9); // 1 vault, 1 bootstrap, 1 record, 3 operations, 2 drafts, 1 photo
  for(let writes=0;writes<total;writes++){
   const stop=interrupt(writes);
   await expect(Vault.reprotect(old,next,f.data),'after '+writes+' writes').rejects.toThrow('Synthetic interruption');
   stop.mockRestore();
   expect(await rows(f.id)).toEqual(before);
   await expect(Vault.unlock(f.email,next)).rejects.toBeInstanceOf(VaultPasswordError);
  }
  // Stopping after the commit leaves the vault complete under the new password.
  await Vault.reprotect(old,next,f.data);
  await expect(Vault.unlock(f.email,old)).rejects.toBeInstanceOf(VaultPasswordError);
  const vault=await Vault.unlock(f.email,next,f.data);
  expect(vault.state.outbox).toEqual(f.state.outbox);expect(await vault.readDraftAttachment(f.photo)).toEqual(f.bytes);await vault.lock();
 });

 it('converts nothing when any saved row is damaged',async()=>{
  const f=await work(),db=await openDB('opennock-private-v1');
  const [photo]=await db.getAllFromIndex('attachments','vault',f.id);photo.cipher.data=new Uint8Array(40).buffer;await db.put('attachments',photo);db.close();
  const before=await rows(f.id);
  await expect(Vault.reprotect(old,next,f.data)).rejects.toThrow();
  expect(await rows(f.id)).toEqual(before);
  const vault=await Vault.unlock(f.email,old);expect(vault.state.outbox).toEqual(f.state.outbox);await vault.lock();
 });

 it('stops another tab from overwriting the switched vault',async()=>{
  const f=await work(),stale=await Vault.unlock(f.email,old),vault=await Vault.reprotect(old,next,f.data);
  await expect(stale.saveDraft('late',{text:'x'})).rejects.toThrow('changed in another tab');
  await vault.saveDraft('current',{text:'y'});expect(vault.readDraft('current')).toEqual({text:'y'});
  await stale.lock();await vault.lock();
 });

 it('keeps what another tab saves while the vault is being re-protected',async()=>{
  const f=await work(),tab=await Vault.unlock(f.email,old),race=meanwhile(()=>tab.saveDraft('late',{text:'Saved in time'}));
  await expect(Vault.reprotect(old,next,f.data)).rejects.toThrow('changed in another tab');race.mockRestore();await tab.lock();
  const vault=await Vault.unlock(f.email,old,f.data);
  expect(vault.readDraft('late')).toEqual({text:'Saved in time'});expect(vault.state.outbox).toEqual(f.state.outbox);
  expect(await vault.readDraftAttachment(f.photo)).toEqual(f.bytes);await vault.lock();
  const moved=await Vault.reprotect(old,next,f.data);expect(moved.readDraft('late')).toEqual({text:'Saved in time'});await moved.lock();
 });

 it('sets a vault aside only as it was last read',async()=>{
  const f=await work(),tab=await Vault.unlock(f.email,old),race=meanwhile(()=>tab.saveDraft('late',{text:'Saved in time'}));
  await expect(Vault.startBeside(next,f.data)).rejects.toThrow('changed in another tab');race.mockRestore();
  // The other tab still owns a working vault.
  await tab.saveDraft('later',{text:'Still working'});await tab.lock();
  const vault=await Vault.unlock(f.email,old);expect(vault.readDraft('later')).toEqual({text:'Still working'});await vault.lock();
 });

 it('combines a locked vault only as it was last read',async()=>{
  const f=await work(),vault=await Vault.startBeside(next,f.data),db=await openDB('opennock-private-v1');
  const race=meanwhile(async()=>{const row=(await db.getAll('vaults')).find(item=>item.id===f.id);await db.put('vaults',{...row,revision:row.revision+1});});
  await expect(vault.recoverLockedWork(old)).rejects.toThrow('changed in another tab');race.mockRestore();db.close();
  expect(vault.state.outbox).toEqual([]);expect(await vault.lockedWork()).toBe(1);
  expect(await vault.recoverLockedWork(old)).toBe(1);expect(vault.state.outbox).toEqual(f.state.outbox);await vault.lock();
 });

 it('still opens a photo after a second password change',async()=>{
  const f=await work(),third='synthetic-third-password';
  await (await Vault.reprotect(old,next,f.data)).lock();await (await Vault.reprotect(next,third,f.data)).lock();
  const vault=await Vault.unlock(f.email,third);expect(await vault.readDraftAttachment(f.photo)).toEqual(f.bytes);
  await vault.deleteAttachmentDraft(f.photo);await vault.lock();expect((await rows(f.id)).attachments).toBe('[]');
 });

 it('refuses unsent work from before a restore without changing its password',async()=>{
  const f=await work(),before=await rows(f.id),restored={...f.data,generation:4};
  await expect(Vault.reprotect(old,next,restored)).rejects.toBeInstanceOf(SavedWorkHeldError);
  await expect(Vault.reprotect(old,next,restored)).rejects.toThrow('still saved on this device');
  expect(await rows(f.id)).toEqual(before);
  // The member can still carry on, and the work stays.
  const vault=await Vault.startBeside(next,restored);expect(await vault.lockedWork()).toBe(1);
  await expect(vault.recoverLockedWork(old)).rejects.toBeInstanceOf(SavedWorkHeldError);expect(await vault.lockedWork()).toBe(1);await vault.lock();
 });

 it('recognizes the account after its vault and its email both changed',async()=>{
  const f=await work(),vault=await Vault.startBeside(next,f.data);await vault.recoverLockedWork(old);await vault.lock();
  const before=await rows(f.id),email='changed-'+f.email,data={...f.data,user:{...f.data.user,email}};
  expect((await Vault.prepared(email,f.id)).status).toBe('identity-mismatch');
  await expect(Vault.unlock(email,next,data)).rejects.toThrow('saved under a different email');
  expect(await rows(f.id)).toEqual(before);
 });

 it('carries on beside the locked work, then opens it later',async()=>{
  const f=await work(),before=await rows(f.id);
  const vault=await Vault.startBeside(next,f.data);
  expect(vault.state.outbox).toEqual([]);expect(await vault.lockedWork()).toBe(1);
  await score(vault,2,['7']);
  const kept=await rows(f.id),own=(name:string,all:Record<string,string>)=>plain((JSON.parse(all[name]) as {vaultId?:string;id:string}[]).filter(row=>(row.vaultId??row.id)===f.id));
  for(const name of stores.slice(1))expect(own(name,kept),name).toBe(before[name]);
  const [oldRow]=JSON.parse(own('vaults',kept)),[original]=JSON.parse(before.vaults);
  expect(oldRow).toMatchObject({salt:original.salt,cipher:original.cipher});
  await vault.lock();
  expect((await Vault.prepared(f.email,f.id)).status).toBe('ready');
  await expect(Vault.unlock(f.email,old)).rejects.toBeInstanceOf(VaultPasswordError);

  const again=await Vault.unlock(f.email,next,f.data);
  const untouched=await rows(f.id);
  await expect(again.recoverLockedWork('wrong')).rejects.toBeInstanceOf(VaultPasswordError);
  expect(await rows(f.id)).toEqual(untouched);
  expect(await again.recoverLockedWork(old)).toBe(1);
  expect(await again.lockedWork()).toBe(0);
  const ids=again.state.outbox.map(q=>q.operation.id);
  expect(ids).toHaveLength(4);expect(ids.slice(1)).toEqual(f.state.outbox.map(q=>q.operation.id));
  expect(again.state.outbox.slice(1).map(q=>q.operation)).toEqual(f.state.outbox.map(q=>q.operation));
  expect(again.state.records[f.key]).toEqual(f.state.records[f.key]);
  expect(again.readDraft('coaching-note:one')).toEqual({text:'Private note'});
  expect(await again.readDraftAttachment(f.photo)).toEqual(f.bytes);await again.lock();
  const last=await Vault.unlock(f.email,next);
  expect(last.state.outbox.map(q=>q.operation.id)).toEqual(ids);expect(await last.readDraftAttachment(f.photo)).toEqual(f.bytes);await last.lock();
 });

 it('leaves the locked work whole when starting or combining is interrupted',async()=>{
  const f=await work(),before=await rows(f.id);
  const add=vi.spyOn(IDBObjectStore.prototype,'add').mockImplementation(()=>{throw new DOMException('Synthetic interruption','AbortError');});
  await expect(Vault.startBeside(next,f.data)).rejects.toThrow('Synthetic interruption');add.mockRestore();
  expect(await rows(f.id)).toEqual(before);
  const vault=await Vault.startBeside(next,f.data),aside=await rows(f.id);
  for(let writes=0;writes<7;writes++){
   const stop=interrupt(writes);
   await expect(vault.recoverLockedWork(old),'after '+writes+' writes').rejects.toThrow('Synthetic interruption');stop.mockRestore();
   expect(await rows(f.id)).toEqual(aside);expect(vault.state.outbox).toEqual([]);
  }
  expect(await vault.recoverLockedWork(old)).toBe(1);expect(vault.state.outbox).toEqual(f.state.outbox);await vault.lock();
 });

 it('refuses to mix two unsent versions of one end, or work from before a restore',async()=>{
  const f=await work(),vault=await Vault.startBeside(next,f.data);
  await score(vault,1,['1']);const aside=await rows(f.id);
  await expect(vault.recoverLockedWork(old)).rejects.toThrow('unsent changes to the same ends');
  expect(await rows(f.id)).toEqual(aside);
  const mine=vault.state.outbox[0].operation;
  await vault.receipt([{operationId:mine.id,status:'received',revision:1,receivedAt:'2026-12-01T00:00:00.000Z'} as never]);
  await vault.saveDraft('coaching-note:one',{text:'Newer note'});
  await expect(vault.recoverLockedWork(old)).rejects.toThrow('newer unfinished form');
  await vault.saveDraft('coaching-note:one',undefined);
  // The earlier edits keep their original base, so the server sees a conflict.
  expect(await vault.recoverLockedWork(old)).toBe(1);
  expect(vault.state.outbox.map(q=>q.operation)).toEqual(f.state.outbox.map(q=>q.operation));await vault.lock();

  const g=await work(),later=await Vault.startBeside(next,{...g.data,generation:4}),kept=await rows(g.id);
  await expect(later.recoverLockedWork(old)).rejects.toThrow('restored after this work was saved');
  expect(await rows(g.id)).toEqual(kept);expect(await later.lockedWork()).toBe(1);await later.lock();
 });

 it('keeps the unsent copy of a practice that was opened again',async()=>{
  const f=fixture(),first=await Vault.unlock(f.email,old,f.data),unsent={dirty:true,practice:{id:'one',changes:[1,2]}},sent={dirty:false,practice:{id:'one',changes:[1]}};
  await first.saveDraft('quick-practice:one',unsent);await first.saveDraft('quick-practice:two',sent);await first.lock();
  const vault=await Vault.startBeside(next,f.data);
  await vault.saveDraft('quick-practice:one',sent);await vault.saveDraft('quick-practice:two',unsent);
  expect(await vault.recoverLockedWork(old)).toBe(1);
  expect(vault.state.drafts).toMatchObject({'quick-practice:one':unsent,'quick-practice:two':unsent});await vault.lock();
  const g=fixture(),other=await Vault.unlock(g.email,old,g.data);await other.saveDraft('quick-practice:one',unsent);await other.lock();
  const beside=await Vault.startBeside(next,g.data),mine={dirty:true,practice:{id:'one',changes:[1,3]}};await beside.saveDraft('quick-practice:one',mine);
  await expect(beside.recoverLockedWork(old)).rejects.toThrow('newer unfinished form');
  expect(beside.readDraft('quick-practice:one')).toEqual(mine);expect(await beside.lockedWork()).toBe(1);await beside.lock();
 });

 it('is not stopped by anything the app saved on its own',async()=>{
  const f=fixture(),scope=[f.data.siteId,f.data.generation,f.id],k=(kind:string,...more:string[])=>kind+':'+JSON.stringify([...scope,...more]);
  const guide={commandId:'a',step:0,clubId:'one',clubName:'',name:'Club practice',date:'2026-12-01',timezone:'UTC',ends:'10',arrows:'3',distance:'',unit:'m',face:'',customFace:'',policy:'single',scorerIds:[f.id],secondScorerId:'',archers:{}};
  const done={...guide,distance:'18',archers:{p:{bow:'Recurve',scorerId:f.id}},plan:{complete:true}},started={...guide,distance:'18'};
  const publish=(id:string,reason='')=>({commandId:id,id:'round',expectedVersion:2,reason,fields:{reviewId:id}});
  const saved:[string,unknown,unknown][]=[
   [k('paper-card-index','event','round'),{cards:[{card:{id:'one',revision:1}}]},{cards:[{card:{id:'one',revision:2}}]}],
   ['paperSelection',{entryId:'one'},{entryId:'two'}],[k('paper-view'),{eventId:'one'},{eventId:'two'}],
   [k('progress-season','p'),{from:'2025'},{from:'2026'}],[k('personal-comparison','p'),{rounds:['1']},{rounds:[]}],[k('round-review','e','r','n'),{order:'low'},{order:'entered'}],
   [k('event-command','operations','publication-review','event','round'),{reviewId:'one'},{reviewId:'two'}],
   [k('event-command','operations','publish','event','round'),publish('one'),publish('two')],['correction:one',null,null],
  ];
  const first=await Vault.unlock(f.email,old,f.data);
  for(const [key,value]of saved)await first.saveDraft(key,value);
  await first.saveDraft(k('club-setup'),done);await first.lock();
  const vault=await Vault.startBeside(next,f.data);
  for(const [key,,value]of saved)await vault.saveDraft(key,value);
  await vault.saveDraft(k('club-setup'),guide);
  expect(await vault.recoverLockedWork(old)).toBe(1);
  // The newer copy stays in use.
  for(const [key,,value]of saved)expect(vault.readDraft(key),key).toEqual(value);
  await vault.lock();

  // Anything typed is kept from either side, and two typed forms still stop.
  for(const [key,typed,auto]of [['club-setup',started,guide],['event-command',publish('one','Final check'),publish('two')]] as const){
   const name=key==='club-setup'?(d:unknown[])=>key+':'+JSON.stringify(d.slice(0,3)):(d:unknown[])=>key+':'+JSON.stringify([...d.slice(0,3),'operations','publish','event','round']);
   for(const [locked,mine,kept]of [[typed,auto,typed],[auto,typed,typed],[typed,{...typed,commandId:'other'},null]] as const){
    const g=fixture(),at=name([g.data.siteId,g.data.generation,g.id]),earlier=await Vault.unlock(g.email,old,g.data);await earlier.saveDraft(at,locked);await earlier.lock();
    const beside=await Vault.startBeside(next,g.data);await beside.saveDraft(at,mine);
    if(kept){expect(await beside.recoverLockedWork(old)).toBe(1);expect(beside.readDraft(at)).toEqual(kept);}
    else{await expect(beside.recoverLockedWork(old)).rejects.toThrow('newer unfinished form');expect(beside.readDraft(at)).toEqual(mine);expect(await beside.lockedWork()).toBe(1);}
    await beside.lock();
   }
  }
 });

 it('holds work from several forgotten passwords and never shows it to another account',async()=>{
  const f=await work(),second=await Vault.startBeside(next,f.data);await score(second,2,['5']);await second.lock();
  const third=await Vault.startBeside('synthetic-third-password',f.data);expect(await third.lockedWork()).toBe(2);
  expect(await third.recoverLockedWork(next)).toBe(1);expect(third.state.outbox).toHaveLength(1);
  expect(await third.recoverLockedWork(old)).toBe(1);expect(third.state.outbox).toHaveLength(4);await third.lock();
  const g=await work(),other=fixture(),beside=await Vault.startBeside(next,g.data),stranger=await Vault.unlock(other.email,next,other.data);
  expect(await stranger.lockedWork()).toBe(0);await expect(stranger.recoverLockedWork(old)).rejects.toBeInstanceOf(VaultPasswordError);
  await beside.lock();await stranger.lock();
 });
});
