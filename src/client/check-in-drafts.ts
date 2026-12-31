import type {Bootstrap} from '../domain/types';
import {useCoachingDraft,type CoachingCommandDraft} from './coaching-drafts';
import type {Vault} from './persistence';

type Scope=Pick<Bootstrap,'siteId'|'generation'|'user'>;
/** `versions` and `from` are the records and form values this draft began from.
 * The record it changes comes first. `basis` is anything else its answers rely on. */
export interface CheckInDraft<T> extends CoachingCommandDraft {value:T;versions:number[];from:T;basis?:unknown}
const prefix='check-in:',same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
/** Check-in covers a whole event, so the event stands for every round in it. */
export const checkInDraftKey=(data:Scope,eventId:string,archerId:string,form:string)=>prefix+JSON.stringify([data.siteId,data.generation,data.user.id,eventId,archerId,form]);
/** Archers with an unfinished check-in on this device, each as [event, archer]. */
export function storedCheckIns(data:Scope,drafts:Record<string,unknown>|undefined):Set<string>{
  return new Set(Object.keys(drafts??{}).filter(key=>key.startsWith(prefix)).flatMap(key=>{
    const [siteId,generation,userId,eventId,archerId]=JSON.parse(key.slice(prefix.length)) as unknown[];
    return siteId===data.siteId&&generation===data.generation&&userId===data.user.id?[JSON.stringify([eventId,archerId])]:[];
  }));
}
export const draftOf=<T>(value:T,versions:number[],from=value,basis?:unknown):CheckInDraft<T>=>({commandId:crypto.randomUUID(),value,versions,from,...(basis===undefined?{}:{basis})});
/** An untouched form follows the server. Once edited, it is kept on this device with
 * the versions the person started from, so a later change elsewhere has to be compared. */
export function useCheckInDraft<T extends object>(vault:Vault,key:string,current:T,versions:number[],basis?:unknown){
  const {controller,value:stored,error}=useCoachingDraft<CheckInDraft<T>>(vault,key,()=>draftOf(current,versions,current,basis));
  const dirty=!controller.unedited(),pending=!!stored.submitted&&!stored.rejection;
  // After a save, hold the received values until the refreshed record arrives.
  const held=dirty||stored.versions[0]>versions[0],value=held?stored.value:current,from=held?stored.from:current,reliedOn=held?stored.basis:basis;
  // An unconfirmed save may be the change we see, so it is retried before comparing.
  const moved=dirty&&!pending&&versions.some((version,index)=>version>stored.versions[index]);
  // Setting a lane also moves the entry on. That is no conflict for an equipment
  // check whose own saved values are the ones this person started from.
  const follows=moved&&same(current,from)&&same(basis,reliedOn),base=held&&!follows?stored.versions:versions;
  return {
    value,from,versions:base,dirty,pending,error,rejection:stored.rejection,
    stale:moved&&!follows,
    // A failed write stays on screen and shows through `error`.
    edit(patch:Partial<T>){
      const next={...value,...patch};
      // A change back to the saved values ends the draft, unless an unconfirmed save may still have arrived.
      void (!pending&&same(base,versions)&&same(next,current)?controller.discard(draftOf(next,versions,next,basis),{...stored,value:next}):controller.persist(draftOf(next,base,from,reliedOn))).catch(()=>{});
    },
    discard(){void controller.discard(draftOf(current,versions,current,basis)).catch(()=>{});},
    /** Keep these values after comparing them with the current record. They still need saving. */
    keep(value:T){void controller.persist(draftOf(value,versions,current,basis)).catch(()=>{});},
    async send<R>(request:(value:T,version:number)=>Record<string,unknown>,post:(body:Record<string,unknown>)=>Promise<R>,received:(receipt:R)=>{value:T;version:number}){
      controller.resetUnedited(()=>draftOf(value,base,value,reliedOn));
      if(follows)await controller.persist(draftOf(value,base,from,reliedOn));
      return controller.send(draft=>request(draft.value,draft.versions[0]),post,receipt=>{const saved=received(receipt);return draftOf(saved.value,[saved.version,...versions.slice(1)],saved.value,basis);});
    },
  };
}
