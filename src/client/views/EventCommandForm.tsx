import './EventCommandForm.css';
import {useEffect,useRef,useState,type FormEvent,type ReactNode} from 'react';
import type {Bootstrap} from '../../domain/types';
import {ApiFailure} from '../api';
import {useAuthCooldown} from '../auth-cooldown';
import {useCoachingDraft,type CoachingCommandDraft} from '../coaching-drafts';
import type {Vault} from '../persistence';
import {Field} from './shared';

export interface EventDraftBase extends CoachingCommandDraft {id:string;expectedVersion:number;reason:string}
export const eventDraftKey=(data:Pick<Bootstrap,'siteId'|'generation'|'user'>,scope:readonly string[])=>'event-command:'+JSON.stringify([data.siteId,data.generation,data.user.id,...scope]);
const message=(error:unknown)=>error instanceof Error?error.message:'The event request could not be completed.';

/** Keep one controller alive through bootstrap changes; only untouched defaults rebase. */
export function useEventEditor<T extends EventDraftBase,R>({data,vault,scope,currentVersion,fresh,build,send,after,review,onReceived,onDenied}:{
 data:Bootstrap;vault:Vault;scope:readonly string[];currentVersion:number;fresh:()=>T;
 build:(draft:T)=>Record<string,unknown>;send:(body:Record<string,unknown>,signal:AbortSignal)=>Promise<R>;
 after:(receipt:R)=>T;review:(draft:T,signal:AbortSignal)=>Promise<{value:T;description:string}>;
 onReceived:(receipt:R)=>Promise<void>;onDenied:()=>void;
}){
 const draft=useCoachingDraft(vault,eventDraftKey(data,scope),fresh),[busy,setBusy]=useState<'send'|'review'|null>(null),[error,setError]=useState(''),[notice,setNotice]=useState(''),[reviewed,setReviewed]=useState(false),[reviewVersion,setReviewVersion]=useState(0),[reviewDescription,setReviewDescription]=useState(''),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 useEffect(()=>()=>request.current?.abort(),[]);
 useEffect(()=>{draft.controller.resetUnedited(fresh);setReviewed(false);},[currentVersion]);
 const pending=!!draft.value.submitted,stale=!pending&&draft.value.expectedVersion!==Math.max(currentVersion,reviewVersion);
 async function edit(patch:Partial<T>){setReviewed(false);setNotice('');setError('');try{await draft.controller.edit(patch);}catch(cause){setError(message(cause));}}
 async function submit(event:FormEvent,automaticReason?:string){
  event.preventDefault();if(request.current||draft.saving||stale||draft.value.rejection||!cooldown.ready())return;
  const controller=new AbortController();request.current=controller;setBusy('send');setError('');setNotice('');
  try{
   // The sender validates the receipt before CoachingDraft clears its durable command.
   const receipt=await draft.controller.send(value=>build({...value,reason:automaticReason??value.reason}),body=>send(body,controller.signal),after);
   if(controller.signal.aborted)return;setReviewed(false);setReviewDescription('');setNotice('Saved.');await onReceived(receipt);
  }catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(message(cause));if(cause instanceof ApiFailure&&[401,403].includes(cause.status))onDenied();}}
  finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setBusy(null);}
 }
 async function reviewCurrent(){
  if(request.current||draft.saving||!cooldown.ready())return;
  const controller=new AbortController();request.current=controller;setBusy('review');setError('');setNotice('');setReviewed(false);
  try{
   const original=draft.controller.snapshot().value;
   if(original.submitted&&!original.rejection)throw new Error('Retry the original command to confirm its receipt before starting another review.');
   const result=await review(original,controller.signal);controller.signal.throwIfAborted();
   if(draft.controller.snapshot().value!==original)throw new Error('The draft changed during review. Review the current record again.');
   await draft.controller.persist({...result.value,submitted:undefined,rejection:undefined,commandId:crypto.randomUUID()});
   if(controller.signal.aborted)return;setReviewVersion(result.value.expectedVersion);setReviewDescription(result.description);setNotice('Current record checked. Review your retained changes before applying them.');
  }catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(message(cause));if(cause instanceof ApiFailure&&cause.status===401)onDenied();}}
  finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setBusy(null);}
 }
 return {draft,value:draft.value,busy,pending,stale,error,notice,reviewed,setReviewed,edit,submit,reviewCurrent,reviewDescription,cooldown,disabled:!!busy||pending};
}
type Editor<T extends EventDraftBase>={
 value:T;draft:{saving:boolean;saved:boolean;error:string};busy:'send'|'review'|null;pending:boolean;stale:boolean;error:string;notice:string;reviewed:boolean;disabled:boolean;reviewDescription:string;
 setReviewed:(value:boolean)=>void;edit:(patch:Partial<T>)=>Promise<void>;submit:(event:FormEvent,automaticReason?:string)=>Promise<void>;reviewCurrent:()=>Promise<void>;cooldown:{seconds:number};
};
export function EventCommandForm<T extends EventDraftBase>({editor:e,label,children,submitLabel,canSubmit=true,requireReason=false,onCancel,cancelLabel='Cancel',compact=false}:{editor:Editor<T>;label:string;children:ReactNode;reviewText:string;submitLabel:string;canSubmit?:boolean;requireReason?:boolean;onCancel?:()=>void;cancelLabel?:string;compact?:boolean}){
 return <form className={'panel stack event-form'+(compact?' entry-request':'')} aria-label={label} onSubmit={event=>{event.preventDefault();if(canSubmit||e.pending)void e.submit(event,requireReason?undefined:submitLabel+'.');}}>
  <fieldset className="stack" disabled={e.disabled}><legend>{label}</legend>{children}{requireReason&&<Field label="Reason"><textarea required maxLength={2000} value={e.value.reason} onChange={event=>void e.edit({reason:event.target.value} as Partial<T>)}/></Field>}</fieldset>
  {e.draft.error&&<p className="notice error" role="alert">{e.draft.error}</p>}
  {e.stale&&<p className="notice">This record changed since your draft began. Your changes are retained. Review the current record before applying them.</p>}
  {e.value.rejection&&<p className="notice error" role="alert">{e.value.rejection}</p>}
  {e.reviewDescription&&<details><summary>Record reviewed for this change</summary><p>{e.reviewDescription}</p></details>}
  {e.error&&e.error!==e.value.rejection&&<p className="notice error" role="alert">{e.error}</p>}{e.notice&&<p className="notice" role="status">{e.notice}</p>}
  <div className="row"><button className="btn primary" disabled={!!e.busy||e.draft.saving||e.stale||!!e.value.rejection||requireReason&&!e.value.reason.trim()||!e.pending&&!canSubmit||e.cooldown.seconds>0}>{e.busy==='review'?'Reviewing current record…':e.busy==='send'?'Sending event change…':e.pending?'Retry event change':submitLabel}</button>{onCancel&&<button type="button" className="btn" disabled={!!e.busy} onClick={onCancel}>{e.pending?'Close':cancelLabel}</button>}{(e.stale||e.value.rejection)&&<button type="button" className="btn" disabled={!!e.busy||e.draft.saving||e.cooldown.seconds>0} onClick={()=>void e.reviewCurrent()}>Review current record</button>}</div>
  {e.cooldown.seconds>0&&<p className="hint">Try again in {e.cooldown.seconds} seconds.</p>}
 </form>;
}
