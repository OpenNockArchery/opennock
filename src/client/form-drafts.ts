import type {Bootstrap} from '../domain/types';
import {draftOf,type CheckInDraft} from './check-in-drafts';
import {useCoachingDraft} from './coaching-drafts';
import type {Vault} from './persistence';

/** One unfinished form per account, site generation, form and the record it changes. */
type Scope=Pick<Bootstrap,'siteId'|'generation'|'user'>;
export const formDraftKey=(data:Scope,form:string,...record:string[])=>'form:'+JSON.stringify([data.siteId,data.generation,data.user.id,form,...record]);
/** The records this account has unfinished forms for. */
export function storedForms(data:Scope,drafts:Record<string,unknown>|undefined,form:string):{key:string;record:string[]}[]{
  return Object.keys(drafts??{}).filter(key=>key.startsWith('form:')).flatMap(key=>{
    const [siteId,generation,userId,kind,...record]=JSON.parse(key.slice(5)) as [string,number,string,string,...string[]];
    return siteId===data.siteId&&generation===data.generation&&userId===data.user.id&&kind===form?[{key,record}]:[];
  });
}
export const unsavedMark=(vault:Vault,...keys:string[])=>keys.some(key=>vault.readDraft(key)!==undefined)?' · Not saved':'';
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);

/** A form for a record that doesn't exist yet. The draft holds the new record's ID, so a retry
 * can't create it twice. Every save or discard is followed by another ID. */
export function useNewDraft<T extends object>(vault:Vault,key:string,blank:T,exists:(id:string)=>boolean){
  type Value=T&{id:string};
  const fresh=(values:T=blank)=>draftOf<Value>({...values,id:crypto.randomUUID()},[0]);
  const {controller,value:stored,error}=useCoachingDraft<CheckInDraft<Value>>(vault,key,fresh);
  const dirty=!controller.unedited(),pending=!!stored.submitted&&!stored.rejection;
  const value:Value=dirty?stored.value:{...blank,id:stored.value.id};
  return {
    value,versions:[0],dirty,pending,error,rejection:stored.rejection,
    /** This record arrived after all, but the form has been edited since. */
    stale:dirty&&!pending&&exists(value.id),
    edit(patch:Partial<T>){
      const next={...value,...patch};
      void (!pending&&same(next,{...blank,id:value.id})?controller.discard(draftOf(next,[0]),{...stored,value:next}):controller.persist(draftOf(next,[0]))).catch(()=>{});
    },
    discard(){void controller.discard(fresh()).catch(()=>{});},
    /** Keep these values for another record. They still need saving. */
    again(){void controller.persist(fresh(value)).catch(()=>{});},
    send<R>(request:(value:Value)=>Record<string,unknown>,post:(body:Record<string,unknown>)=>Promise<R>){
      controller.resetUnedited(()=>draftOf(value,[0]));
      return controller.send(draft=>request(draft.value),post,()=>fresh());
    },
    /** False when newer typing is waiting under this key. */
    settled:()=>controller.unedited(),
  };
}
