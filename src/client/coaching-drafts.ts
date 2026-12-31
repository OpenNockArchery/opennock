import {useMemo,useSyncExternalStore} from 'react';
import type {Bootstrap} from '../domain/types';
import {ApiFailure} from './api';
import type {Vault} from './persistence';

export interface CoachingCommandDraft {commandId:string;submitted?:Record<string,unknown>;rejection?:string}
interface DraftSnapshot<T> {value:T;saving:boolean;saved:boolean;error:string}
export function coachingDraftKey(data:Pick<Bootstrap,'siteId'|'generation'|'user'>,kind:'goal'|'evidence'|'activity',scope:readonly string[]){
  return `coaching-${kind}:`+JSON.stringify([data.siteId,data.generation,data.user.id,...scope]);
}
const messageOf=(error:unknown)=>(error instanceof Error?error.message:String(error))||'Couldn’t save on this device.';
/** A command enters encrypted storage before transmission. Unknown outcomes keep
 * the same identity and payload; clearing a confirmed receipt is also durable. */
export class CoachingDraft<T extends CoachingCommandDraft> {
  private state:DraftSnapshot<T>;
  private listeners=new Set<()=>void>();
  private sequence=0;
  private sending=0;
  private confirmed?:string;
  private clearing?:{commandId:string;receipt:Promise<unknown>};
  constructor(private vault:Pick<Vault,'readDraft'|'saveDraft'>,readonly key:string,fresh:()=>T){this.state=this.stored(fresh);}
  private stored(fresh:()=>T):DraftSnapshot<T>{const stored=this.vault.readDraft<T>(this.key);return {value:stored??fresh(),saving:false,saved:stored!==undefined,error:''};}
  /** Someone can leave a form and return while it still saves, sends or holds text that couldn't be saved. */
  reopen(fresh:()=>T){if(!this.sending&&!this.state.saving&&!this.state.error)this.state=this.stored(fresh);}
  snapshot=()=>this.state;
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>this.listeners.delete(listener);};
  private publish(next:DraftSnapshot<T>){this.state=next;for(const listener of this.listeners)listener();}
  /** True until someone types here or a command waits. */
  unedited(){return !this.state.saved&&!this.state.saving&&!this.state.error&&!this.state.value.submitted;}
  /** Refresh untouched form defaults without replacing durable work or its active sender. */
  resetUnedited(fresh:()=>T):boolean {
    if(!this.unedited())return false;
    this.publish({value:fresh(),saving:false,saved:false,error:''});return true;
  }
  async persist(value:T){
    const sequence=++this.sequence;this.publish({...this.state,value,saving:true,error:''});
    try{await this.vault.saveDraft(this.key,value);if(sequence===this.sequence)this.publish({value,saving:false,saved:true,error:''});}
    catch(error){if(sequence===this.sequence)this.publish({...this.state,saving:false,saved:false,error:messageOf(error)});throw error;}
  }
  edit(patch:Partial<T>){if(this.state.value.submitted)throw new Error('Confirm or explicitly review the retained command before editing.');return this.persist({...this.state.value,...patch,commandId:crypto.randomUUID(),rejection:undefined});}
  review(){return this.persist({...this.state.value,submitted:undefined,rejection:undefined,commandId:crypto.randomUUID()});}
  /** Give up this draft. `shown` stays on screen, and the stored copy stays too, if the device can't delete it. */
  async discard(next:T,shown=this.state.value){
    const sequence=++this.sequence;this.publish({...this.state,value:shown,saving:true,error:''});
    try{await this.vault.saveDraft(this.key,undefined);if(sequence===this.sequence)this.publish({value:next,saving:false,saved:false,error:''});}
    catch(error){if(sequence===this.sequence)this.publish({...this.state,saving:false,error:messageOf(error)});throw error;}
  }
  /** `after` is the next draft under the same key. A form for a new record must return another new one, never the record it created. */
  async send<R>(request:(value:T)=>Record<string,unknown>,send:(request:Record<string,unknown>)=>Promise<R>,after:(receipt:R)=>T):Promise<R>{
    // A confirmed command must not be stored again while it is being cleared.
    if(this.clearing?.commandId===this.state.value.commandId)return this.clearing.receipt as Promise<R>;
    const pending={...this.state.value,submitted:this.state.value.submitted??request(this.state.value)},{commandId}=pending;
    this.sending++;
    try{
      await this.persist(pending);
      let receipt:R;
      try{receipt=await send(pending.submitted);}
      catch(error){
        // A retry may have been confirmed first, or a newer command started.
        if(error instanceof ApiFailure&&[400,403,409].includes(error.status)&&this.confirmed!==commandId&&this.state.value.commandId===commandId)await this.persist({...pending,rejection:error.message});
        throw error;
      }
      this.confirmed=commandId;
      if(this.state.value.commandId!==commandId)return receipt;
      if(this.clearing?.commandId===commandId)return await this.clearing.receipt as R;
      const clearing={commandId,receipt:this.clear(commandId,()=>after(receipt)).then(()=>receipt)};
      this.clearing=clearing;
      try{return await clearing.receipt;}finally{if(this.clearing===clearing)this.clearing=undefined;}
    }finally{this.sending--;}
  }
  private async clear(commandId:string,next:()=>T){
    // A failed clear leaves the already stored exact command retryable.
    try{await this.vault.saveDraft(this.key,undefined);}
    catch(error){if(this.state.value.commandId===commandId)this.publish({...this.state,error:messageOf(error)});throw error;}
    if(this.state.value.commandId===commandId)this.publish({value:next(),saving:false,saved:false,error:''});
  }
}
// One controller for each form, so work in progress is never held in two places.
const open=new WeakMap<Vault,Map<string,unknown>>();
export function openCoachingDraft<T extends CoachingCommandDraft>(vault:Vault,key:string,fresh:()=>T):CoachingDraft<T>{
  const drafts=open.get(vault)??new Map<string,unknown>();open.set(vault,drafts);
  const known=drafts.get(key) as CoachingDraft<T>|undefined;
  if(known){known.reopen(fresh);return known;}
  const controller=new CoachingDraft<T>(vault,key,fresh);drafts.set(key,controller);return controller;
}
export function useCoachingDraft<T extends CoachingCommandDraft>(vault:Vault,key:string,fresh:()=>T){
  const controller=useMemo(()=>openCoachingDraft(vault,key,fresh),[vault,key]);
  const state=useSyncExternalStore(controller.subscribe,controller.snapshot,controller.snapshot);
  return {controller,...state};
}
