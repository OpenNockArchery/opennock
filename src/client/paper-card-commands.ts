import {useCallback,useEffect,useRef} from 'react';
import type {Vault} from './persistence';
import {api,ApiFailure,SyncRetryGate} from './api';
import {applyPaperCardCommand,canonicalPaperJSON,paperCardCommandSchema,paperCardReceiptSchema,paperCaptureSchema,type PaperCard,type PaperCapture,type PaperCardCommand,type PaperCardReceipt} from '../domain/paper-card';

const commandPrefix='paper-card-command:',receiptPrefix='paper-card-receipt:';
export interface PaperCardBefore {card:PaperCard;capture:PaperCapture}
export interface PendingPaperCardCommand {command:PaperCardCommand;actorId:string;before?:PaperCardBefore;target?:PaperCard;status:'pending'|'blocked';error?:string;retryAt?:number}
interface PaperCardReceiptOverlay {receipt:PaperCardReceipt;capture:PaperCapture}
type DraftVault=Pick<Vault,'state'|'readDraft'|'mutate'|'subscribe'>;

async function digest(value:unknown):Promise<string>{
 const bytes=new TextEncoder().encode(typeof value==='string'?value:JSON.stringify(value));
 const hash=await crypto.subtle.digest('SHA-256',bytes);
 return [...new Uint8Array(hash)].map(byte=>byte.toString(16).padStart(2,'0')).join('');
}
const equal=(left:unknown,right:unknown)=>canonicalPaperJSON(left)===canonicalPaperJSON(right);
const commandKey=(id:string)=>commandPrefix+id;
const receiptKey=(id:string)=>receiptPrefix+id;
function scoped(vault:DraftVault,command:PaperCardCommand){
 const boot=vault.state.bootstrap;
 if(command.siteId!==boot.siteId||command.generation!==boot.generation)throw new ApiFailure('The club or account changed, so this card can’t be sent. Don’t clear this browser’s data.',409);
 return boot.user.id;
}
function parsePending(key:string,value:unknown):PendingPaperCardCommand|undefined{
 if(!value||typeof value!=='object')return;
 const draft=value as PendingPaperCardCommand,parsed=paperCardCommandSchema.safeParse(draft.command);
 if(key!==commandKey(parsed.success?parsed.data.commandId:'')||!parsed.success||typeof draft.actorId!=='string'||!draft.actorId||!['pending','blocked'].includes(draft.status)||draft.error!==undefined&&typeof draft.error!=='string'||draft.retryAt!==undefined&&(!Number.isFinite(draft.retryAt)||draft.retryAt<0))return;
 if(draft.command.kind==='create'?draft.before!==undefined:!draft.before)return;
 if(draft.before){const card=paperCardReceiptSchema.shape.card.safeParse(draft.before.card),capture=paperCaptureSchema.safeParse(draft.before.capture);if(!card.success||!capture.success||card.data.id!==draft.command.cardId||capture.data.cardId!==card.data.id||capture.data.id!==card.data.captureId||capture.data.eventId!==card.data.eventId||capture.data.roundId!==card.data.roundId)return;}
 if(draft.command.kind==='duplicate'?(!draft.target||draft.target.id!==draft.command.targetCardId||draft.target.revision!==draft.command.targetRevision):draft.target!==undefined)return;
 if(draft.target&&!paperCardReceiptSchema.shape.card.safeParse(draft.target).success)return;
 return draft;
}
function matchesCommand(current:PendingPaperCardCommand,draft:PendingPaperCardCommand):boolean{
 return current.actorId===draft.actorId&&equal(current.command,draft.command)&&equal(current.before??null,draft.before??null)&&equal(current.target??null,draft.target??null);
}
function parseOverlay(key:string,value:unknown):PaperCardReceiptOverlay|undefined{
 if(!value||typeof value!=='object')return;
 const overlay=value as PaperCardReceiptOverlay,receipt=paperCardReceiptSchema.safeParse(overlay.receipt);
 const capture=paperCaptureSchema.safeParse(overlay.capture);
 if(key!==receiptKey(receipt.success?receipt.data.id:'')||!receipt.success||!capture.success||capture.data.id!==receipt.data.card.captureId||capture.data.cardId!==receipt.data.card.id||capture.data.eventId!==receipt.data.card.eventId||capture.data.roundId!==receipt.data.card.roundId)return;
 return overlay;
}
export function paperCardCommandsNeedingRecovery(vault:DraftVault):string[]{
 return Object.entries(vault.state.drafts??{}).filter(([key,value])=>key.startsWith(commandPrefix)?!parsePending(key,value):key.startsWith(receiptPrefix)&&!parseOverlay(key,value)).map(([key])=>key);
}
export function pendingPaperCardCommands(vault:DraftVault):PendingPaperCardCommand[]{
 return Object.entries(vault.state.drafts??{}).filter(([key])=>key.startsWith(commandPrefix)).flatMap(([key,value])=>{const parsed=parsePending(key,value);return parsed?[parsed]:[];});
}
export function savedPaperCards(vault:DraftVault):PaperCardBefore[]{
 const latest=new Map<string,PaperCardBefore>();
 for(const [key,value]of Object.entries(vault.state.drafts??{}))if(key.startsWith(receiptPrefix)){
  const overlay=parseOverlay(key,value);if(!overlay||overlay.receipt.siteId!==vault.state.bootstrap.siteId||overlay.receipt.generation!==vault.state.bootstrap.generation||overlay.receipt.actorId!==vault.state.bootstrap.user.id)continue;
  const current=latest.get(overlay.receipt.card.id);
  if(!current||overlay.receipt.card.revision>current.card.revision)latest.set(overlay.receipt.card.id,{card:overlay.receipt.card,capture:overlay.capture});
 }
 return [...latest.values()];
}
export async function queuePaperCardCommand(vault:DraftVault,command:PaperCardCommand,before?:PaperCardBefore,target?:PaperCard,clearDraftKey?:string):Promise<void>{
 const parsed=paperCardCommandSchema.parse(command),actorId=scoped(vault,parsed);
 if(parsed.kind==='create'?before!==undefined:!before)throw new Error('Reload the current paper card before editing it.');
 if(before&&(before.card.id!==parsed.cardId||before.card.revision!==parsed.expectedRevision||before.capture.cardId!==parsed.cardId||before.capture.id!==before.card.captureId))throw new Error('The saved paper card does not match this command.');
 if(parsed.kind==='duplicate'?(!target||target.id!==parsed.targetCardId||target.revision!==parsed.targetRevision):target!==undefined)throw new Error('Load the selected duplicate target before saving.');
 if(clearDraftKey!==undefined&&!clearDraftKey.startsWith('paper-card-editor:'))throw new Error('Only a paper-card editor draft can be cleared when saving.');
 if(target&&!paperCardReceiptSchema.shape.card.parse(target))throw new Error('The selected duplicate target is invalid.');
 if(before){const card=paperCardReceiptSchema.shape.card.parse(before.card),capture=paperCaptureSchema.parse(before.capture);if(capture.eventId!==card.eventId||capture.roundId!==card.roundId)throw new Error('The saved capture does not match its paper card.');}
 applyPaperCardCommand(parsed,before?.card??null,actorId,'2026-11-24T00:00:00.000Z',target);
 const pending:PendingPaperCardCommand={command:parsed,actorId,...(before?{before:structuredClone(before)}:{}),...(target?{target:structuredClone(target)}:{}),status:'pending'};
 const key=commandKey(parsed.commandId),existing=vault.readDraft<unknown>(key);
 if(existing!==undefined){const prior=parsePending(key,existing);if(!prior||prior.actorId!==actorId||!equal(prior.command,parsed)||!equal(prior.before??null,before??null)||!equal(prior.target??null,target??null))throw new Error('This paper command ID already has retained content.');if(!clearDraftKey)return;}
 for(const item of pendingPaperCardCommands(vault)){
  if(item.command.commandId===parsed.commandId)continue;
  if(item.command.cardId===parsed.cardId)throw new Error('This card already has an unconfirmed change. Retry it first.');
  if(item.command.commandId===parsed.commandId)throw new Error('This paper command ID is already in use.');
 }
 for(const [receiptDraftKey,value]of Object.entries(vault.state.drafts??{}))if(receiptDraftKey.startsWith(receiptPrefix)){
  const overlay=parseOverlay(receiptDraftKey,value);
  if(overlay?.receipt.id===parsed.commandId){if(equal(overlay.receipt.submitted,parsed)){if(clearDraftKey)await vault.mutate(state=>{if(clearDraftKey)delete state.drafts?.[clearDraftKey];});return;}throw new Error('This paper command ID already identifies a different saved change.');}
 }
 await vault.mutate(state=>{
  state.drafts??={};
  const boot=vault.state.bootstrap;if(parsed.siteId!==boot.siteId||parsed.generation!==boot.generation||actorId!==boot.user.id)throw new Error('The club or account changed, so this card wasn’t saved.');
  const current=state.drafts[key];
  if(current!==undefined){const prior=parsePending(key,current);if(!prior||prior.actorId!==actorId||!equal(prior.command,parsed)||!equal(prior.before??null,before??null)||!equal(prior.target??null,target??null))throw new Error('This paper command ID already has retained content.');}
  else {
   for(const [draftKey,value]of Object.entries(state.drafts))if(draftKey.startsWith(commandPrefix)){
    const other=parsePending(draftKey,value);if(other?.command.commandId===parsed.commandId)continue;if(other?.command.cardId===parsed.cardId)throw new Error('This card already has an unconfirmed change. Retry it first.');
   }
   state.drafts[key]=pending;
  }
  if(clearDraftKey)delete state.drafts[clearDraftKey];
 });
}
export async function retryPaperCardCommand(vault:DraftVault,commandId:string):Promise<void>{
 const key=commandKey(commandId),draft=parsePending(key,vault.readDraft<unknown>(key));if(!draft)return;
 await vault.mutate(state=>{
  const drafts=state.drafts;if(!drafts||drafts[receiptKey(commandId)]!==undefined)return;
  const current=parsePending(key,drafts[key]);if(!current||!matchesCommand(current,draft))return;
  if(scoped(vault,current.command)!==current.actorId)throw new ApiFailure('The club or account changed, so this card can’t be sent. Don’t clear this browser’s data.',409);
  drafts[key]={...current,status:'pending',error:undefined} satisfies PendingPaperCardCommand;
 },{skipUnchanged:true});
}
async function verifiedReceipt(value:unknown,draft:PendingPaperCardCommand):Promise<PaperCardReceiptOverlay>{
 const parsed=paperCardReceiptSchema.safeParse(value);if(!parsed.success)throw new Error('The paper-card receipt could not be verified. The exact command is retained for retry.');
 const receipt=parsed.data,command=draft.command;
 if(receipt.id!==command.commandId||receipt.siteId!==command.siteId||receipt.generation!==command.generation||receipt.actorId!==draft.actorId||receipt.requestHash!==await digest(canonicalPaperJSON(command))||!equal(receipt.submitted,command))throw new Error('The paper-card receipt did not match its saved command.');
 const expected=applyPaperCardCommand(command,draft.before?.card??null,draft.actorId,receipt.at,draft.target);
 if(!equal(receipt.card,expected.card)||!equal(receipt.capture??null,expected.capture??null))throw new Error('The paper-card receipt does not match the expected transition. The exact command is retained for retry.');
 const capture=receipt.capture??draft.before?.capture;
 if(!capture)throw new Error('The paper-card receipt omitted its retained capture.');
 return {receipt,capture};
}
function blockedError(error:unknown){return error instanceof ApiFailure&&[400,401,403,404,409,413,422].includes(error.status);}
export async function deliverPaperCardCommand(vault:DraftVault,signal:AbortSignal,send:typeof api=api):Promise<boolean>{
 const draft=pendingPaperCardCommands(vault).find(item=>item.status==='pending'&&(item.retryAt??0)<=Date.now());
 if(!draft||signal.aborted)return false;
 const key=commandKey(draft.command.commandId);
 try{
  if(scoped(vault,draft.command)!==draft.actorId)throw new ApiFailure('The club or account changed, so this card can’t be sent. Don’t clear this browser’s data.',409);
  const response=await send<unknown>('/api/paper-cards',{method:'POST',body:JSON.stringify(draft.command),signal});
  if(signal.aborted)return false;
  const overlay=await verifiedReceipt(response,draft);
  await vault.mutate(state=>{
   const current=parsePending(key,state.drafts?.[key]);
   if(!current||!matchesCommand(current,draft))throw new Error('The saved paper command changed while its receipt was being checked. Keep it for recovery.');
   if(state.bootstrap.siteId!==draft.command.siteId||state.bootstrap.generation!==draft.command.generation||state.bootstrap.user.id!==draft.actorId)throw new Error('The current account or workspace changed while the receipt was being saved. Keep the command for recovery.');
   state.drafts??={};state.drafts[receiptKey(overlay.receipt.id)]=overlay;delete state.drafts[key];
  });
  return true;
 }catch(error){
  if(signal.aborted)return false;
  const retryAt=error instanceof ApiFailure&&error.retryAfterMs!==undefined&&[429,503].includes(error.status)?Date.now()+error.retryAfterMs:undefined;
  const blocked=blockedError(error);
  try{await vault.mutate(state=>{
   const drafts=state.drafts;if(!drafts||drafts[receiptKey(draft.command.commandId)]!==undefined)return;
   const current=parsePending(key,drafts[key]);if(!current||!matchesCommand(current,draft))return;
   drafts[key]={...current,status:blocked?'blocked':'pending',error:blocked?(error instanceof Error?error.message:String(error)):undefined,...(retryAt!==undefined?{retryAt:Math.max(current.retryAt??0,retryAt)}:{})} satisfies PendingPaperCardCommand;
  },{skipUnchanged:true});}catch{/* The original durable command remains queued. */}
  throw error;
 }
}
export function usePaperCardDelivery(vault:Vault,enabled:boolean):()=>Promise<void>{
 const running=useRef<Promise<void>|null>(null),controller=useRef<AbortController|null>(null),gate=useRef(new SyncRetryGate()),alive=useRef(true);
 const run=useCallback(async(force=false)=>{
  if(!enabled||!alive.current||document.visibilityState!=='visible'||!gate.current.allows(navigator.onLine,force))return;
  if(running.current)return running.current;
  if(!pendingPaperCardCommands(vault).some(item=>item.status==='pending'&&(item.retryAt??0)<=Date.now()))return;
  const current=new AbortController();controller.current=current;
  running.current=(async()=>{try{if(await deliverPaperCardCommand(vault,current.signal)){gate.current.succeeded();}else if(!current.signal.aborted)gate.current.failed(new Error('Paper command delivery is waiting.'));}catch(error){gate.current.failed(error);}finally{running.current=null;if(controller.current===current)controller.current=null;}})();
  return running.current;
 },[vault,enabled]);
 useEffect(()=>{
  alive.current=true;const pause=()=>controller.current?.abort(),wake=()=>{if(document.visibilityState==='visible')void run(true);},network=()=>{if(navigator.onLine)wake();else pause();},visibility=()=>{if(document.visibilityState==='visible')wake();else pause();};
  const unsubscribe=vault.subscribe(()=>void run());window.addEventListener('online',network);window.addEventListener('offline',network);window.addEventListener('focus',wake);window.addEventListener('pageshow',wake);window.addEventListener('pagehide',pause);document.addEventListener('visibilitychange',visibility);
  const timer=setInterval(()=>void run(),1000);void run();return()=>{alive.current=false;pause();clearInterval(timer);unsubscribe();window.removeEventListener('online',network);window.removeEventListener('offline',network);window.removeEventListener('focus',wake);window.removeEventListener('pageshow',wake);window.removeEventListener('pagehide',pause);document.removeEventListener('visibilitychange',visibility);};
 },[run,vault]);
 return useCallback(()=>run(true),[run]);
}
