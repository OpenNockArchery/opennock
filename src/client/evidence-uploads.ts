import {useCallback,useEffect,useRef} from 'react';
import type {Vault} from './persistence';
import {api,ApiFailure,SyncRetryGate} from './api';
import {checkedUploadReceipt,evidenceDigest,evidenceUploadSchema,type EvidenceUploadCommand} from '../domain/evidence-upload';
import type {PhotoContext} from '../domain/photo-evidence';

const prefix='evidence-upload:';
export interface PendingEvidenceUpload {command:EvidenceUploadCommand;status:'pending'|'blocked';error?:string;retryAt?:number}
function validUpload(key:string,value:unknown):value is PendingEvidenceUpload{
 if(!value||typeof value!=='object')return false;
 const upload=value as PendingEvidenceUpload;
 return evidenceUploadSchema.safeParse(upload.command).success&&key===prefix+upload.command.id&&(upload.status==='pending'||upload.status==='blocked');
}
export function pendingEvidenceUploads(vault:Vault):PendingEvidenceUpload[]{
 return Object.entries(vault.state.drafts??{}).filter(([key,value])=>key.startsWith(prefix)&&validUpload(key,value)).map(([,value])=>value as PendingEvidenceUpload);
}
/** Older or damaged metadata must remain visible without inventing a command. */
export function evidenceUploadsNeedingRecovery(vault:Vault):string[]{
 return Object.entries(vault.state.drafts??{}).filter(([key,value])=>key.startsWith(prefix)&&!validUpload(key,value)).map(([key])=>key);
}
function sameScope(vault:Vault,command:EvidenceUploadCommand){
 const {siteId,generation,user}=vault.state.bootstrap;
 return command.siteId===siteId&&command.generation===generation&&command.actorId===user.id;
}
export async function queueEvidenceUpload(vault:Vault,file:File,scope:Pick<EvidenceUploadCommand,'eventId'|'roundId'|'entryId'|'slot'|'kind'>&{photoContext?:PhotoContext;extract?:EvidenceUploadCommand['extract'];cardPart?:EvidenceUploadCommand['cardPart']}){
 if(!file.size||file.size>10_000_000)throw Error('Choose a PDF or photo up to 10 MB.');
 const {siteId,generation,user}=vault.state.bootstrap,bytes=new Uint8Array(await file.arrayBuffer());
 const command=evidenceUploadSchema.parse({id:crypto.randomUUID(),siteId,generation,actorId:user.id,...scope,name:file.name.replace(/[\r\n]/g,' ').slice(0,200),bytes:bytes.byteLength,hash:await evidenceDigest(bytes)});
 if(!sameScope(vault,command))throw Error('The workspace changed. Choose the file again in the intended workspace.');
 await vault.saveAttachmentDraft(prefix+command.id,{command,status:'pending'} satisfies PendingEvidenceUpload,bytes);
 return command;
}
export async function retryEvidenceUpload(vault:Vault,id:string){
 const key=prefix+id,upload=vault.readDraft<PendingEvidenceUpload>(key);
 if(!upload)return;
 if(!sameScope(vault,upload.command))throw Error('This original belongs to an earlier workspace. Download it for recovery.');
 await vault.saveDraft(key,{...upload,status:'pending',error:undefined} satisfies PendingEvidenceUpload);
}
export async function downloadEvidenceUpload(vault:Vault,upload:PendingEvidenceUpload){
 const bytes=await vault.readDraftAttachment(prefix+upload.command.id);
 if(!bytes)throw Error('The saved original is unavailable. Keep this browser’s data for recovery.');
 if(bytes.byteLength!==upload.command.bytes||await evidenceDigest(bytes)!==upload.command.hash)throw Error('The saved original could not be verified. Keep this browser’s data for recovery.');
 downloadBytes(bytes,upload.command.name);
}
export async function downloadEvidenceRecovery(vault:Vault,key:string){
 if(!evidenceUploadsNeedingRecovery(vault).includes(key))throw Error('This upload is not awaiting recovery.');
 const bytes=await vault.readDraftAttachment(key);
 if(!bytes)throw Error('The saved original is unavailable. Keep this browser’s data for recovery.');
 // The vault authenticates the original encrypted bytes. Unreadable metadata
 // cannot provide a trusted filename or a command that is safe to resend.
 downloadBytes(bytes,'recovered-original.bin');
}
function downloadBytes(bytes:Uint8Array,name:string){
 const url=URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:'application/octet-stream'})),link=document.createElement('a');
 link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
/** One file at a time, independent of scoring. No receipt means no local removal. */
export async function deliverEvidenceUpload(vault:Vault,signal:AbortSignal,send:typeof api=api):Promise<boolean>{
 const upload=pendingEvidenceUploads(vault).find(value=>value.status==='pending'&&(value.retryAt??0)<=Date.now());
 if(!upload||signal.aborted)return false;
 const key=prefix+upload.command.id;
 try{
  if(!sameScope(vault,upload.command))throw new ApiFailure('This original belongs to an earlier workspace. Download it for recovery.',409);
  const bytes=await vault.readDraftAttachment(key);
  if(!bytes||bytes.byteLength!==upload.command.bytes||await evidenceDigest(bytes)!==upload.command.hash)throw new ApiFailure('The saved original could not be verified. Download it for recovery.',409);
  if(signal.aborted)return false;
  const form=new FormData();form.set('command',JSON.stringify(upload.command));form.set('file',new File([new Uint8Array(bytes)],upload.command.name));
  const result=await send<unknown>('/api/evidence',{method:'POST',body:form,signal});
  if(signal.aborted)return false;
  checkedUploadReceipt(result,upload.command);
  await vault.deleteAttachmentDraft(key);
  return true;
 }catch(error){
  if(signal.aborted)throw error;
  const blocked=error instanceof ApiFailure&&[400,401,403,404,409,413,422].includes(error.status);
  const retryAt=error instanceof ApiFailure&&error.retryAfterMs!==undefined?Date.now()+error.retryAfterMs+500:upload.retryAt;
  // Keep command identity and original bytes unchanged, including after a
  // response was received but its local acknowledgement could not be saved.
  await vault.saveDraft(key,{...upload,status:blocked?'blocked':'pending',error:blocked?error.message:'Waiting to upload.',retryAt} satisfies PendingEvidenceUpload).catch(()=>{});
  throw error;
 }
}
export function useEvidenceUploadDelivery(vault:Vault,refresh:(signal?:AbortSignal)=>Promise<void>,enabled:boolean){
 const running=useRef<Promise<void>|null>(null),controller=useRef<AbortController|null>(null),gate=useRef(new SyncRetryGate()),alive=useRef(true);
 const run=useCallback(async(force=false)=>{
  if(!enabled||!alive.current||document.visibilityState!=='visible'||!gate.current.allows(navigator.onLine,force))return;
  if(running.current)return running.current;
  if(!pendingEvidenceUploads(vault).some(value=>value.status==='pending'&&(value.retryAt??0)<=Date.now()))return;
  const current=new AbortController();controller.current=current;
  running.current=(async()=>{
   try{if(await deliverEvidenceUpload(vault,current.signal)){gate.current.succeeded();if(!current.signal.aborted)await refresh(current.signal);}}
   catch(error){gate.current.failed(error);}
   finally{running.current=null;if(controller.current===current)controller.current=null;}
  })();
  return running.current;
 },[vault,refresh,enabled]);
 useEffect(()=>{
  alive.current=true;
  const pause=()=>controller.current?.abort(),wake=()=>{if(document.visibilityState==='visible')void run(true);},network=()=>{if(navigator.onLine)wake();else pause();},visibility=()=>{if(document.visibilityState==='visible')wake();else pause();};
  window.addEventListener('online',network);window.addEventListener('offline',network);window.addEventListener('focus',wake);window.addEventListener('pageshow',wake);window.addEventListener('pagehide',pause);document.addEventListener('visibilitychange',visibility);
  const timer=setInterval(()=>void run(),1000);void run();
  return()=>{alive.current=false;pause();clearInterval(timer);window.removeEventListener('online',network);window.removeEventListener('offline',network);window.removeEventListener('focus',wake);window.removeEventListener('pageshow',wake);window.removeEventListener('pagehide',pause);document.removeEventListener('visibilitychange',visibility);};
 },[run]);
 return run;
}
