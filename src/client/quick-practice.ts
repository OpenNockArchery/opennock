import {ApiFailure,post} from './api';
import type {Vault,LocalState} from './persistence';
import {extendsPractice,ownScorecard,practiceLifetime,practiceSchema,type Practice,type SavedPractice} from '../domain/quick-practice';

export type PrivateDraft={practice:Practice;expires:number;dirty:boolean;problem?:'conflict'|'rejected'|'full';code:string;end:number};
const scope=({bootstrap:b}:LocalState)=>({siteId:b.siteId,generation:b.generation,actor:b.user.id});
const prefix=(s:LocalState)=>'quick-practice:'+JSON.stringify(scope(s))+':';
const key=(s:LocalState,id:string)=>prefix(s)+id;
export function localPractices(s:LocalState,now=Date.now()){
 const start=prefix(s);
 return Object.entries(s.drafts??{}).filter(([k])=>k.startsWith(start)).map(([,d])=>d as PrivateDraft).filter(d=>d.expires>now);
}
export function localPractice(s:LocalState,id:string){
 const d=s.drafts?.[key(s,id)] as PrivateDraft|undefined;
 return d&&d.expires>Date.now()?d:undefined;
}
export function prunePractices(vault:Vault){
 const now=Date.now();
 const expired=(k:string,d:unknown)=>k.startsWith('quick-practice:')&&(d as PrivateDraft)?.expires<=now;
 if(!Object.entries(vault.state.drafts??{}).some(([k,d])=>expired(k,d)))return;
 return vault.mutate(s=>{for(const [k,d] of Object.entries(s.drafts??{}))if(expired(k,d))delete s.drafts![k];},{skipUnchanged:true});
}
export function privateRequest<T>(vault:Vault,command:Record<string,unknown>,signal?:AbortSignal){
 const identity=scope(vault.state);
 return post<T>('/quick-practice',{...command,...identity},{signal}).then(response=>{
  if(JSON.stringify(identity)!==JSON.stringify(scope(vault.state)))throw Error('Reopen Open Nock and try again.');
  return response;
 });
}
function fresh(p:Practice):PrivateDraft{
 return {practice:p,expires:p.created+practiceLifetime,dirty:true,code:p.guests[0].code,end:1};
}
export function beginPractice(vault:Vault,p:Practice){
 const k=key(vault.state,p.id);
 return vault.mutate(s=>{
  if(k!==key(s,p.id)||s.drafts?.[k])throw Error('Reopen this practice.');
  (s.drafts??={})[k]=fresh(p);
 });
}
export function editPractice(vault:Vault,id:string,change:(doc:PrivateDraft)=>void){
 const k=key(vault.state,id);
 return vault.mutate(s=>{
  const d=localPractice(s,id);
  if(!d||k!==key(s,id))throw Error('Practice unavailable or expired.');
  change(d);
 });
}
// Never let a slow read undo a local tap or a newer read. Accept only an
// extension of the exact copy already saved on this device.
export async function loadPractice(vault:Vault,id:string,signal?:AbortSignal){
 const k=key(vault.state,id),reply=await privateRequest<SavedPractice>(vault,{action:'read',id},signal);
 const p=practiceSchema.parse(reply.practice);
 if(p.id!==id||!Number.isSafeInteger(reply.expires)||reply.expires<=Date.now()||reply.expires>p.created+practiceLifetime)throw Error('Invalid practice response.');
 await vault.mutate(s=>{
  if(signal?.aborted||k!==key(s,id))return;
  const d=localPractice(s,id);
  if(d&&(d.dirty||!extendsPractice(p,d.practice)))return;
  (s.drafts??={})[k]={...fresh(p),expires:reply.expires,dirty:false,code:d?.code??p.guests[0].code,end:d?.end??1};
 });
 return reply.links;
}
export function preserveCopy(vault:Vault,id:string){
 const copy=crypto.randomUUID();
 return vault.mutate(s=>{
  const d=localPractice(s,id);
  if(!d||d.problem!=='conflict')throw Error('Reopen this practice.');
  // Change only the session identifier. A copy cannot reset the expiry.
  s.drafts![key(s,copy)]={...d,practice:{...d.practice,id:copy,copyOf:id},problem:undefined,dirty:true};
  delete s.drafts![key(s,id)];
  return copy;
 });
}
type Receipt=ReturnType<typeof scope>&{id:string;expires:number;head:string|null;count:number;finished:boolean;ownCode?:string};
export async function deliverPractices(vault:Vault,signal:AbortSignal){
 const start=prefix(vault.state),identity=scope(vault.state);
 for(const {practice:p,expires} of localPractices(vault.state).filter(d=>d.dirty&&!d.problem).slice(0,3)){
  if(signal.aborted||prefix(vault.state)!==start||expires<=Date.now())return;
  try{
   const r=await privateRequest<Receipt>(vault,{action:'save',practice:p},signal);
   if(!r||r.id!==p.id||r.actor!==identity.actor||r.generation!==identity.generation||r.siteId!==identity.siteId
    ||r.head!==(p.changes.at(-1)?.id??null)||r.count!==p.changes.length||r.finished!==p.finished||r.ownCode!==ownScorecard(p)?.guest.code
    ||!Number.isSafeInteger(r.expires)||r.expires<=Date.now()||r.expires>p.created+practiceLifetime)throw Error('Practice receipt pending.');
   await vault.mutate(s=>{
    const d=localPractice(s,p.id);
    if(d&&prefix(s)===start){
     d.expires=r.expires;
     if(d.practice.finished===p.finished&&d.practice.changes.length===p.changes.length&&extendsPractice(d.practice,p))d.dirty=false;
    }
   },{skipUnchanged:true});
  }catch(error){
   if(!(error instanceof ApiFailure)||![400,409,410,413].includes(error.status))throw error;
   await vault.mutate(s=>{
    const d=localPractice(s,p.id);
    if(!d||prefix(s)!==start)return;
    if(error.status===410)delete s.drafts![key(s,p.id)];
    else d.problem=error.status===409?'conflict':error.status===413?'full':'rejected';
   },{skipUnchanged:true});
  }
 }
}
