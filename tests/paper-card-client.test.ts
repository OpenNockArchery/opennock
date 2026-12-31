import 'fake-indexeddb/auto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {ApiFailure,type ApiRequestOptions,api} from '../src/client/api';
import {deliverPaperCardCommand,paperCardCommandsNeedingRecovery,pendingPaperCardCommands,queuePaperCardCommand,retryPaperCardCommand,savedPaperCards,type PaperCardBefore} from '../src/client/paper-card-commands';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {applyPaperCardCommand,canonicalPaperJSON,type PaperCardCommand,type PaperCardReceipt} from '../src/domain/paper-card';
import type {Bootstrap} from '../src/domain/types';

const open:Vault[]=[];const prefix='paper-card-command:';const editorKey='paper-card-editor:card-1';
afterEach(async()=>{await Promise.all(open.splice(0).map(v=>v.lock()));vi.restoreAllMocks();});
function sender(handler:(path:string,options:ApiRequestOptions)=>Promise<unknown>):typeof api{return (async(path:string,options:ApiRequestOptions={})=>handler(path,options)) as typeof api;}
async function fixture(){
 const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),siteId:'paper-client-'+id,generation:3,revision:20,user:{id,name:'Paper reviewer',email:id+'@example.test',roles:['admin']}},vault=await Vault.unlock(data.user.email,'Synthetic-paper-device-password',data);open.push(vault);
 const command:PaperCardCommand={commandId:crypto.randomUUID(),siteId:data.siteId,generation:data.generation,kind:'create',cardId:'card-'+id,expectedRevision:0,eventId:'event',roundId:'round',entryId:'entry',slot:'A',keeperId:null,captureId:'capture-'+id,parts:[{originalId:'source',originalHash:'a'.repeat(64),originalVersion:1,page:1,rotation:0,sourceWidth:1000,sourceHeight:1000,x:10,y:10,width:100,height:100}],status:'pending'};
 await vault.saveDraft(editorKey,{commandId:command.commandId,parts:command.parts});await queuePaperCardCommand(vault,command,undefined,undefined,editorKey);
 return {vault,data,command,key:prefix+command.commandId};
}
async function receipt(command:PaperCardCommand,actorId:string,before?:PaperCardBefore):Promise<PaperCardReceipt>{
 const at='2026-11-24T12:00:00.000Z',result=applyPaperCardCommand(command,before?.card??null,actorId,at),bytes=new TextEncoder().encode(canonicalPaperJSON(command)),hash=await crypto.subtle.digest('SHA-256',bytes);
 return {id:command.commandId,siteId:command.siteId,generation:command.generation,actorId,requestHash:[...new Uint8Array(hash)].map(b=>b.toString(16).padStart(2,'0')).join(''),submitted:command,...result,at};
}

describe('encrypted paper-card command delivery',()=>{
 it('preserves pending commands and unfinished card edits across a rejected generation refresh',async()=>{
  const f=await fixture(),restored={...f.data,generation:f.data.generation+1,revision:1};
  await expect(f.vault.refresh(restored)).rejects.toThrow(/pending paper cards/);
  expect(f.vault.state.bootstrap.generation).toBe(f.data.generation);expect(pendingPaperCardCommands(f.vault)[0]?.command).toEqual(f.command);
  await deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>receipt(f.command,f.data.user.id)));
  await f.vault.saveDraft(editorKey,{parts:f.command.kind==='create'?f.command.parts:[]});
  await expect(f.vault.refresh(restored)).rejects.toThrow(/pending paper cards/);expect(f.vault.readDraft(editorKey)).toBeDefined();
 });
 it('hides receipt overlays from another actor or generation and exposes malformed capture drafts for recovery',async()=>{
  const f=await fixture();await deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>receipt(f.command,f.data.user.id)));
  expect(savedPaperCards(f.vault)).toHaveLength(1);const kept=savedPaperCards(f.vault)[0];f.vault.state.bootstrap.generation++;
  expect(savedPaperCards(f.vault)).toEqual([]);f.vault.state.bootstrap.generation--;f.vault.state.bootstrap.user.id='another-account';expect(savedPaperCards(f.vault)).toEqual([]);
  const malformed={command:{kind:'review',commandId:crypto.randomUUID(),siteId:f.data.siteId,generation:f.data.generation,cardId:f.command.cardId,expectedRevision:1,status:'readable'},actorId:'another-account',status:'pending',before:{card:kept.card}};
  const key=prefix+malformed.command.commandId;await f.vault.saveDraft(key,malformed);
  expect(()=>pendingPaperCardCommands(f.vault)).not.toThrow();expect(paperCardCommandsNeedingRecovery(f.vault)).toContain(key);
 });
 it('atomically queues before clearing the editor draft, then survives encrypted reload and exact retry',async()=>{
  const f=await fixture();
  expect(f.vault.readDraft(editorKey)).toBeUndefined();
  const sent:unknown[]=[];await f.vault.lock();const vault=await Vault.unlock(f.data.user.email,'Synthetic-paper-device-password',f.data);open.push(vault);
  const result=await receipt(f.command,f.data.user.id),send=sender(async(path,options)=>{expect(path).toBe('/api/paper-cards');expect(options.method).toBe('POST');const body=JSON.parse(String(options.body));sent.push(body);expect(body).toEqual(f.command);return result;});
  await expect(deliverPaperCardCommand(vault,new AbortController().signal,send)).resolves.toBe(true);
  expect(sent).toEqual([f.command]);expect(pendingPaperCardCommands(vault)).toEqual([]);expect(savedPaperCards(vault)).toMatchObject([{card:result.card,capture:result.capture}]);
 });
 it('retains command on lost reply and rejects altered or mismatched receipts',async()=>{
  const f=await fixture();const send=sender(async()=>{throw new Error('connection lost');});
  await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,send)).rejects.toThrow('connection lost');expect(f.vault.readDraft(f.key)).toBeDefined();
  const good=await receipt(f.command,f.data.user.id);
  await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>({...good,requestHash:'0'.repeat(64)})))).rejects.toThrow(/receipt/i);
  expect(f.vault.readDraft(f.key)).toBeDefined();
  await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>good))).resolves.toBe(true);
 });
 it('keeps the encrypted capture overlay when a metadata-only review is received',async()=>{
  const f=await fixture(),created=await receipt(f.command,f.data.user.id);
  await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>created))).resolves.toBe(true);
  const before={card:created.card,capture:created.capture!},command:PaperCardCommand={commandId:crypto.randomUUID(),siteId:f.data.siteId,generation:f.data.generation,kind:'review',cardId:created.card.id,expectedRevision:1,status:'readable'};
  await queuePaperCardCommand(f.vault,command,before);
  await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>receipt(command,f.data.user.id,before)))).resolves.toBe(true);
  expect(savedPaperCards(f.vault)).toMatchObject([{card:{revision:2},capture:created.capture}]);
 });
 it.each(['siteId','generation','userId'] as const)('does not send after the %s changes',async change=>{
  const f=await fixture();if(change==='siteId')f.vault.state.bootstrap.siteId='different-site';else if(change==='generation')f.vault.state.bootstrap.generation++;else f.vault.state.bootstrap.user={...f.vault.state.bootstrap.user,id:'different-user'};
  const send=vi.fn();await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,send as unknown as typeof api)).rejects.toThrow();expect(send).not.toHaveBeenCalled();expect(pendingPaperCardCommands(f.vault)).toMatchObject([{status:'blocked'}]);
 });
 it('blocks an explicit revocation but allows a manual retry without changing command bytes',async()=>{
  const f=await fixture(),send=sender(async()=>{throw new ApiFailure('Revoked.',403);});
  await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,send)).rejects.toMatchObject({status:403});expect(pendingPaperCardCommands(f.vault)[0]?.status).toBe('blocked');
  await retryPaperCardCommand(f.vault,f.command.commandId);expect(pendingPaperCardCommands(f.vault)[0]?.command).toEqual(f.command);
 });
 it.each(['manual retry','delivery failure'] as const)('does not resurrect a command when a receipt is committed ahead of a %s update',async update=>{
  const f=await fixture(),result=await receipt(f.command,f.data.user.id),mutate=f.vault.mutate.bind(f.vault);
  vi.spyOn(f.vault,'mutate').mockImplementationOnce(async(change,options)=>{
   await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>result))).resolves.toBe(true);
   return mutate(change,options);
  });
  if(update==='manual retry')await retryPaperCardCommand(f.vault,f.command.commandId);
  else await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>{throw new ApiFailure('Cooldown',503,undefined,60_000);}))).rejects.toMatchObject({status:503});
  expect(pendingPaperCardCommands(f.vault)).toEqual([]);
  expect(savedPaperCards(f.vault)).toMatchObject([{card:result.card,capture:result.capture}]);
 });
 it.each([429,503])('honors saved %s cooldown across manual retry and encrypted reload',async status=>{
  const f=await fixture(),now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now),retryMs=60_000;
  await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,sender(async()=>{throw new ApiFailure('Cooldown',status,undefined,retryMs);}))).rejects.toMatchObject({status});
  const deadline=pendingPaperCardCommands(f.vault)[0]?.retryAt;expect(deadline).toBe(now+retryMs);
  await retryPaperCardCommand(f.vault,f.command.commandId);await f.vault.lock();const vault=await Vault.unlock(f.data.user.email,'Synthetic-paper-device-password',f.data);open.push(vault);
  const send=vi.fn();await expect(deliverPaperCardCommand(vault,new AbortController().signal,send as unknown as typeof api)).resolves.toBe(false);expect(send).not.toHaveBeenCalled();
  clock.mockReturnValue(deadline!+1);await expect(deliverPaperCardCommand(vault,new AbortController().signal,sender(async()=>receipt(f.command,f.data.user.id)))).resolves.toBe(true);
 });
 it('does not send without a durable queue write and exposes malformed records for recovery',async()=>{
  const f=await fixture();await f.vault.mutate(state=>{delete state.drafts?.[f.key];});vi.spyOn(f.vault,'mutate').mockRejectedValueOnce(new Error('Storage unavailable'));
  await expect(queuePaperCardCommand(f.vault,f.command)).rejects.toThrow('Storage unavailable');const send=vi.fn();await expect(deliverPaperCardCommand(f.vault,new AbortController().signal,send as unknown as typeof api)).resolves.toBe(false);expect(send).not.toHaveBeenCalled();
  await f.vault.saveDraft(prefix+'corrupt',{legacy:true});expect(paperCardCommandsNeedingRecovery(f.vault)).toContain(prefix+'corrupt');
 });
 it('refuses command ID reuse when saved before state differs',async()=>{
  const f=await fixture();const same=f.command;
  const before=f.vault.readDraft<any>(f.key);expect(before).toBeDefined();
  await expect(queuePaperCardCommand(f.vault,{...same,status:'readable'})).rejects.toThrow(/retained content/i);
 });
});
