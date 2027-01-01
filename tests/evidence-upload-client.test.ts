import 'fake-indexeddb/auto';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {ApiFailure,ApiTransportFailure,type ApiRequestOptions,api} from '../src/client/api';
import {deliverEvidenceUpload,downloadEvidenceRecovery,evidenceUploadsNeedingRecovery,pendingEvidenceUploads,queueEvidenceUpload,retryEvidenceUpload,type PendingEvidenceUpload} from '../src/client/evidence-uploads';
import {Vault} from '../src/client/persistence';
import {createSampleData} from '../src/domain/seed';
import {evidenceDigest,type EvidenceUploadCommand} from '../src/domain/evidence-upload';
import {encodeCardRaster} from '../src/domain/card-raster';
import {evidenceUploadCanonical} from '../src/domain/evidence-upload';
import type {Bootstrap} from '../src/domain/types';

const openVaults:Vault[]=[];
const prefix='evidence-upload:';
const uploadScope={eventId:'event-upload',roundId:'round-upload',entryId:'entry-upload',slot:'A' as const,kind:'scorecard' as const};
afterEach(async()=>{await Promise.all(openVaults.splice(0).map(vault=>vault.lock()));vi.restoreAllMocks();vi.unstubAllGlobals();});

function bytesOf(text:string):Uint8Array{return new TextEncoder().encode(text);}
function fileOf(text='Synthetic scorecard bytes',name='scorecard.pdf'):File{
 const bytes=bytesOf(text);return new File([bytes.buffer as ArrayBuffer],name,{type:'application/pdf'});
}
function validReceipt(command:EvidenceUploadCommand){return {receipt:{commandId:command.id,siteId:command.siteId,generation:command.generation,actorId:command.actorId,evidenceId:'evidence-received',hash:command.hash,bytes:command.bytes}};}
function sender(handler:(path:string,options:ApiRequestOptions)=>Promise<unknown>):typeof api{
 return (async(path:string,options:ApiRequestOptions={})=>handler(path,options)) as typeof api;
}
function formValues(options:ApiRequestOptions){
 const form=options.body as FormData,command=JSON.parse(String(form.get('command'))) as EvidenceUploadCommand,file=form.get('file');
 if(!(file instanceof File))throw new Error('Evidence request did not contain the original file.');
 return {command,file};
}
function deferred<T>(){
 let resolve!:(value:T)=>void,reject!:(reason?:unknown)=>void;
 const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});return {promise,resolve,reject};
}
async function fixture(text='Synthetic scorecard bytes',name='scorecard.pdf'){
 const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),siteId:'evidence-upload-'+id,generation:3,revision:20,user:{id,name:'Evidence reviewer',email:id+'@example.test',roles:['admin']}},vault=await Vault.unlock(data.user.email,'Synthetic-evidence-device-password',data),file=fileOf(text,name),command=await queueEvidenceUpload(vault,file,uploadScope),key=prefix+command.id;
 openVaults.push(vault);return {data,vault,file,command,key,bytes:bytesOf(text)};
}

describe('encrypted evidence upload delivery',()=>{
 it('retains a card crop and its source provenance through encrypted reload and exact delivery',async()=>{
  const f=await fixture();await f.vault.deleteAttachmentDraft(f.key);
  const pixels=encodeCardRaster(new Uint8Array([255,0,0,255]),1,1),extract={originalId:'shared-source',originalHash:'a'.repeat(64),originalVersion:7,page:2,rotation:90 as const,sourceWidth:800,sourceHeight:600,x:10,y:20,width:1,height:1};
  const command=await queueEvidenceUpload(f.vault,new File([new Uint8Array(pixels)],'Card 1.png'),{...uploadScope,extract});
  expect(evidenceUploadCanonical(command)).not.toBe(evidenceUploadCanonical({...command,extract:{...extract,page:3}}));
  expect(evidenceUploadCanonical(command)).not.toBe(evidenceUploadCanonical({...command,extract:{...extract,x:11}}));
  await f.vault.lock();const reopened=await Vault.unlock(f.data.user.email,'Synthetic-evidence-device-password',f.data);openVaults.push(reopened);
  expect(pendingEvidenceUploads(reopened)).toEqual([{command,status:'pending'}]);
  let attempts=0;const send=sender(async(_path,options)=>{const saved=formValues(options);expect(saved.command).toEqual(command);expect(new Uint8Array(await saved.file.arrayBuffer())).toEqual(pixels);if(++attempts===1)throw new ApiTransportFailure('network');return validReceipt(saved.command);});
  await expect(deliverEvidenceUpload(reopened,new AbortController().signal,send)).rejects.toMatchObject({kind:'network'});
  expect(pendingEvidenceUploads(reopened)[0].command.extract).toEqual(extract);
  await expect(deliverEvidenceUpload(reopened,new AbortController().signal,send)).resolves.toBe(true);expect(attempts).toBe(2);expect(pendingEvidenceUploads(reopened)).toEqual([]);
 });

 it('durably queues the original scope and bytes before sending and removes both only after a valid receipt',async()=>{
  const f=await fixture('Original signed scorecard bytes','round-one.pdf');let checkedDelete=false;
  const remove=f.vault.deleteAttachmentDraft.bind(f.vault);
  vi.spyOn(f.vault,'deleteAttachmentDraft').mockImplementation(async key=>{
   expect(key).toBe(f.key);expect(f.vault.readDraft<PendingEvidenceUpload>(key)?.command).toEqual(f.command);expect(await f.vault.readDraftAttachment(key)).toEqual(f.bytes);
   await remove(key);checkedDelete=true;expect(f.vault.readDraft(key)).toBeUndefined();expect(await f.vault.readDraftAttachment(key)).toBeUndefined();
  });
  const send=sender(async(path,options)=>{
   expect(path).toBe('/api/evidence');expect(options.method).toBe('POST');
   expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)?.command).toEqual(f.command);
   expect(await f.vault.readDraftAttachment(f.key)).toEqual(f.bytes);
   const {command,file}=formValues(options);expect(command).toEqual(f.command);expect(command).toMatchObject({siteId:f.data.siteId,generation:f.data.generation,actorId:f.data.user.id,eventId:uploadScope.eventId,roundId:uploadScope.roundId,entryId:uploadScope.entryId,slot:uploadScope.slot,kind:uploadScope.kind,name:'round-one.pdf',bytes:f.bytes.byteLength,hash:await evidenceDigest(f.bytes)});
   expect(file.name).toBe('round-one.pdf');expect(new Uint8Array(await file.arrayBuffer())).toEqual(f.bytes);return validReceipt(command);
  });
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,send)).resolves.toBe(true);
  expect(checkedDelete).toBe(true);expect(f.vault.readDraft(f.key)).toBeUndefined();expect(await f.vault.readDraftAttachment(f.key)).toBeUndefined();
 });

 it('does not send when encrypted local save fails',async()=>{
  const id=crypto.randomUUID(),data:Bootstrap={...createSampleData(id),siteId:'evidence-upload-'+id,generation:3,revision:20,user:{id,name:'Evidence reviewer',email:id+'@example.test',roles:['admin']}},vault=await Vault.unlock(data.user.email,'Synthetic-evidence-device-password',data);openVaults.push(vault);
  vi.spyOn(vault,'saveAttachmentDraft').mockRejectedValueOnce(new Error('Local storage unavailable'));
  await expect(queueEvidenceUpload(vault,fileOf(),uploadScope)).rejects.toThrow('Local storage unavailable');
  const send=vi.fn();await expect(deliverEvidenceUpload(vault,new AbortController().signal,send as unknown as typeof api)).resolves.toBe(false);
  expect(send).not.toHaveBeenCalled();expect(pendingEvidenceUploads(vault)).toEqual([]);
 });

 it('retains the exact command and original bytes after transport loss and reuses them on retry',async()=>{
  const f=await fixture(),sent:Array<{command:EvidenceUploadCommand;name:string;bytes:Uint8Array}>=[];
  const capture=sender(async(_path,options)=>{const {command,file}=formValues(options);sent.push({command,name:file.name,bytes:new Uint8Array(await file.arrayBuffer())});return validReceipt(command);});
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,sender(async()=>{throw new ApiTransportFailure('network');}))).rejects.toMatchObject({kind:'network'});
  expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)).toMatchObject({command:f.command,status:'pending'});expect(await f.vault.readDraftAttachment(f.key)).toEqual(f.bytes);
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,capture)).resolves.toBe(true);
  expect(sent).toEqual([{command:f.command,name:f.file.name,bytes:f.bytes}]);
 });

 it.each([
  {label:'missing receipt',makeReceipt:(_command:EvidenceUploadCommand)=>({})},
  {label:'different command',makeReceipt:(command:EvidenceUploadCommand)=>({...validReceipt(command),receipt:{...validReceipt(command).receipt,commandId:'another-command'}})},
  {label:'different content hash',makeReceipt:(command:EvidenceUploadCommand)=>({...validReceipt(command),receipt:{...validReceipt(command).receipt,hash:'0'.repeat(64)}})},
 ])('retains the local original for a $label',async({makeReceipt})=>{
  const f=await fixture();
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,sender(async(_path,options)=>makeReceipt(formValues(options).command)))).rejects.toThrow('receipt');
  expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)).toMatchObject({command:f.command,status:'pending'});expect(await f.vault.readDraftAttachment(f.key)).toEqual(f.bytes);
 });

 it('keeps the replayable command and binary when durable deletion fails',async()=>{
  const f=await fixture(),send=sender(async(_path,options)=>validReceipt(formValues(options).command));
  vi.spyOn(f.vault,'deleteAttachmentDraft').mockRejectedValueOnce(new Error('Local deletion failed'));
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,send)).rejects.toThrow('Local deletion failed');
  expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)).toMatchObject({command:f.command,status:'pending'});expect(await f.vault.readDraftAttachment(f.key)).toEqual(f.bytes);
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,send)).resolves.toBe(true);expect(f.vault.readDraft(f.key)).toBeUndefined();
 });

 it.each([400,403,409])('blocks automatic retry after explicit HTTP %s but keeps the original for a manual retry',async status=>{
  const f=await fixture(),failed=sender(async()=>{throw new ApiFailure('The upload needs review.',status);}),success=sender(async(_path,options)=>validReceipt(formValues(options).command));
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,failed)).rejects.toMatchObject({status});
  expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)).toMatchObject({command:f.command,status:'blocked'});expect(await f.vault.readDraftAttachment(f.key)).toEqual(f.bytes);
  const automatic=vi.fn();await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,automatic as unknown as typeof api)).resolves.toBe(false);expect(automatic).not.toHaveBeenCalled();
  await retryEvidenceUpload(f.vault,f.command.id);expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)?.status).toBe('pending');
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,success)).resolves.toBe(true);
 });

 it.each([429,503])('retains the exact upload through a %s cooldown and encrypted reload',async status=>{
  const f=await fixture(),now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now),retryAfter=60_000;
  const throttled=sender(async()=>{throw new ApiFailure('Try again later.',status,undefined,retryAfter);});
  await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,throttled)).rejects.toMatchObject({status});
  const deadline=f.vault.readDraft<PendingEvidenceUpload>(f.key)?.retryAt;expect(deadline).toBe(now+retryAfter+500);
  await f.vault.lock();const reopened=await Vault.unlock(f.data.user.email,'Synthetic-evidence-device-password',f.data);openVaults.push(reopened);
  expect(reopened.readDraft<PendingEvidenceUpload>(f.key)).toMatchObject({command:f.command,status:'pending',retryAt:deadline});expect(await reopened.readDraftAttachment(f.key)).toEqual(f.bytes);
  await retryEvidenceUpload(reopened,f.command.id);expect(reopened.readDraft<PendingEvidenceUpload>(f.key)?.retryAt).toBe(deadline);
  const early=vi.fn();await expect(deliverEvidenceUpload(reopened,new AbortController().signal,early as unknown as typeof api)).resolves.toBe(false);expect(early).not.toHaveBeenCalled();
  clock.mockReturnValue(deadline!+1);
  await expect(deliverEvidenceUpload(reopened,new AbortController().signal,sender(async(_path,options)=>{const saved=formValues(options);expect(saved.command).toEqual(f.command);expect(new Uint8Array(await saved.file.arrayBuffer())).toEqual(f.bytes);return validReceipt(saved.command);}))).resolves.toBe(true);
 });

 it.each(['siteId','generation','userId'] as const)('never sends an upload after the %s changes',async change=>{
  const f=await fixture();
  if(change==='siteId')f.vault.state.bootstrap.siteId='different-site';
  else if(change==='generation')f.vault.state.bootstrap.generation++;
  else f.vault.state.bootstrap.user={...f.vault.state.bootstrap.user,id:'different-user'};
  const send=vi.fn();await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,send as unknown as typeof api)).rejects.toThrow('club or account changed');
  expect(send).not.toHaveBeenCalled();expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)).toMatchObject({command:f.command,status:'blocked'});expect(await f.vault.readDraftAttachment(f.key)).toEqual(f.bytes);
 });

 it('does not send or clear when aborted while reading the original',async()=>{
  const f=await fixture(),saved=await f.vault.readDraftAttachment(f.key),entered=deferred<void>(),release=deferred<Uint8Array|undefined>(),signal=new AbortController();
  vi.spyOn(f.vault,'readDraftAttachment').mockImplementation(async()=>{entered.resolve();return release.promise;});
  const send=vi.fn(),delivery=deliverEvidenceUpload(f.vault,signal.signal,send as unknown as typeof api);await entered.promise;signal.abort();release.resolve(saved);
  await expect(delivery).resolves.toBe(false);expect(send).not.toHaveBeenCalled();expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)?.command).toEqual(f.command);
  vi.restoreAllMocks();expect(await f.vault.readDraftAttachment(f.key)).toEqual(f.bytes);
 });

 it('does not clear after abort while awaiting the upload response',async()=>{
  const f=await fixture(),entered=deferred<void>(),response=deferred<unknown>(),signal=new AbortController(),remove=vi.spyOn(f.vault,'deleteAttachmentDraft');
  const send=sender(async(_path,options)=>{expect(formValues(options).command).toEqual(f.command);entered.resolve();return response.promise;});
  const delivery=deliverEvidenceUpload(f.vault,signal.signal,send);await entered.promise;signal.abort();response.resolve(validReceipt(f.command));
  await expect(delivery).resolves.toBe(false);expect(remove).not.toHaveBeenCalled();expect(f.vault.readDraft<PendingEvidenceUpload>(f.key)?.command).toEqual(f.command);expect(await f.vault.readDraftAttachment(f.key)).toEqual(f.bytes);
 });

 it('keeps malformed and mismatched-key drafts available for recovery, without attempting delivery',async()=>{
  const f=await fixture('Unreadable historical attachment'),malformed=prefix+'legacy-draft',mismatched=prefix+'different-key';
  await f.vault.saveDraft(f.key,{command:{id:f.command.id},status:'pending'});
  await f.vault.saveAttachmentDraft(malformed,{command:{id:'legacy'},status:'pending'},f.bytes);
  await f.vault.saveAttachmentDraft(mismatched,{command:f.command,status:'pending'},f.bytes);
  const recovery=evidenceUploadsNeedingRecovery(f.vault);expect(recovery).toEqual(expect.arrayContaining([f.key,malformed,mismatched]));expect(pendingEvidenceUploads(f.vault)).toEqual([]);
  const send=vi.fn();await expect(deliverEvidenceUpload(f.vault,new AbortController().signal,send as unknown as typeof api)).resolves.toBe(false);expect(send).not.toHaveBeenCalled();
  const anchor={href:'',download:'',click:vi.fn()},createElement=vi.fn(()=>anchor),createObjectURL=vi.fn((_blob:Blob)=>`blob:recovered-original`),revokeObjectURL=vi.fn();
  vi.stubGlobal('document',{createElement});vi.stubGlobal('URL',{createObjectURL,revokeObjectURL});
  await downloadEvidenceRecovery(f.vault,mismatched);
  expect(createObjectURL).toHaveBeenCalledTimes(1);const blob=createObjectURL.mock.calls[0]![0];expect(new Uint8Array(await blob.arrayBuffer())).toEqual(f.bytes);
  expect(anchor.download).toBe('recovered-original.bin');expect(anchor.click).toHaveBeenCalledOnce();
  for(const key of [f.key,malformed,mismatched])expect(await f.vault.readDraftAttachment(key)).toEqual(f.bytes);
  expect(evidenceUploadsNeedingRecovery(f.vault)).toEqual(expect.arrayContaining([f.key,malformed,mismatched]));
 });
});
