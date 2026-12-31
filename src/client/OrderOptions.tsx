import {useState} from 'react';
import type {Entry,Grant} from '../domain/types';
import {orderDeclarationAt} from '../domain/shooting-order';
import type {Vault} from './persistence';
import {effectiveOrderRecord,effectiveOrderPreference,orderSettingFirstEnd,queueOrderSetting} from './order-settings';

/** One control in both locations; ordinary scoring never asks for an extra confirmation. */
export function OrderOptions({vault,assignments,entries,end,onClose,onSaving,onSaved}:{vault:Vault;assignments:ReadonlyMap<string,Grant>;entries:Entry[];end:number;onClose:()=>void;onSaving:(saving:boolean)=>void;onSaved:()=>void}){
 const [saving,setSaving]=useState(false),[error,setError]=useState('');
 async function change(entry:Entry,enabled:boolean){
  const grant=assignments.get(entry.id);
  if(saving||!grant)return;
  setSaving(true);onSaving(true);setError('');
  try{await queueOrderSetting(vault,{grantId:grant.id,entryId:entry.id,enabled,end});onSaved();}
  catch(error){setError(error instanceof Error?error.message:'The setting could not be saved. Try again.');}
  finally{setSaving(false);onSaving(false);}
 }
 return <section className="panel stack order-options" aria-label={entries.length===1?'Archer options':'Group options'}>
  <div className="row spread"><h2>{entries.length===1?'Archer options':'Group options'}</h2><button className="btn" type="button" disabled={saving} onClick={onClose}>Done</button></div>
  <p className="muted">Scores entered in shooting order</p>
  <div className="order-options-list">{entries.map(entry=>{
   const grant=assignments.get(entry.id);
   if(!grant)return null;
   const record=effectiveOrderRecord(vault.state,grant,entry.id),preference=effectiveOrderPreference(vault.state,grant.keeperId,entry.archerId);
   let firstEnd:number|undefined;try{firstEnd=orderSettingFirstEnd(vault.state,grant,entry.id,end);}catch{}
   const known=firstEnd===undefined?preference.enabled:orderDeclarationAt(record,firstEnd)?.enabled??false;
   return <label className="check-label order-option" key={entry.id}><span><strong>{entry.name}</strong><small className="muted">{firstEnd?`From end ${firstEnd}`:'Future rounds'}</small>{entries.some(other=>other.id!==entry.id&&other.archerId===entry.archerId)&&<small className="muted">{entry.bow} · #{entry.archerNumber}</small>}</span><input type="checkbox" aria-label={`Scores entered in shooting order for ${entry.name} #${entry.archerNumber} · ${entry.bow}`} checked={known} disabled={saving||!record} onChange={event=>void change(entry,event.target.checked)}/></label>;
  })}</div>
  <p className="hint">Changes apply to unscored ends and future rounds. Recorded ends keep their original setting.</p>
  {entries.some(entry=>{const grant=assignments.get(entry.id);return !grant||!effectiveOrderRecord(vault.state,grant,entry.id);})&&<p className="hint">Connect once to prepare shooting order settings for this assignment.</p>}
  {error&&<p className="notice error" role="alert">{error}</p>}
 </section>;
}
