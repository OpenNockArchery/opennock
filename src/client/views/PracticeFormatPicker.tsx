import {useState} from 'react';
import type {Bootstrap} from '../../domain/types';
import {api,post} from '../api';
import type {EventPreset} from '../event-commands';
import {buildPracticeFormatDraft,runPracticeFormatDraft,type PracticeFormatDraft} from '../practice-format';
import type {Vault} from '../persistence';
import {eventDraftKey} from './EventCommandForm';
import {Field} from './shared';

const keyFor=(preset:Pick<EventPreset,'id'|'version'>)=>JSON.stringify([preset.id,preset.version]);
export function PracticeFormatPicker({data,vault,scope,formats,selectedId,selectedVersion,policy,onSelect,onIncomplete}:{data:Bootstrap;vault:Vault;scope:string;formats:EventPreset[];selectedId:string;selectedVersion:number;policy:'single'|'double';onSelect:(preset:EventPreset)=>void;onIncomplete:(value:boolean)=>void}){
 const draftKey=eventDraftKey(data,['practice-format',scope]);
 const [pending,setPending]=useState<PracticeFormatDraft|undefined>(()=>vault.readDraft<PracticeFormatDraft>(draftKey));
 const [choice,setChoice]=useState<'saved'|'practice'|'custom'>(()=>pending?'practice':selectedId?'saved':formats.length?'saved':'practice');
 const [ends,setEnds]=useState(10),[arrows,setArrows]=useState(3),[distance,setDistance]=useState(''),[unit,setUnit]=useState<'m'|'yd'>('m'),[face,setFace]=useState(''),[customFace,setCustomFace]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const creating=choice!=='saved'||!!pending,selectedKey=keyFor({id:selectedId,version:selectedVersion});
 async function create(){if(busy)return;setError('');setBusy(true);
  try{
   const draft=pending??buildPracticeFormatDraft({ends:choice==='practice'?10:ends,arrowsPerEnd:choice==='practice'?3:arrows,distance:Number(distance),unit,face:face==='custom'?customFace:face,recordPolicy:policy},data);
   const item=await runPracticeFormatDraft(draft,{read:()=>api('/bootstrap'),post:body=>post('/admin/presets',body),save:async value=>{await vault.saveDraft(draftKey,value);setPending(value);},clear:async()=>{await vault.replaceDraft<PracticeFormatDraft>(draftKey,stored=>stored.id===draft.id);setPending(undefined);}});
   onSelect({id:item.id,name:item.name,version:item.version,recordPolicy:item.recordPolicy,distance:item.distance,unit:item.unit,face:item.face});setChoice('saved');onIncomplete(false);
  }catch(cause){setError(cause instanceof Error?cause.message:'The format could not be saved. Try again.');}
  finally{setBusy(false);}
 }
 return <div className="stack"><Field label="Event format"><select required value={pending?'__practice__':choice==='saved'?selectedKey:choice==='practice'?'__practice__':'__custom__'} disabled={busy||!!pending} onChange={event=>{const value=event.target.value;if(value==='__practice__'||value==='__custom__'){setChoice(value==='__practice__'?'practice':'custom');onIncomplete(true);}else{const preset=formats.find(row=>keyFor(row)===value);if(preset){setChoice('saved');onSelect(preset);onIncomplete(false);}}}}>
  {!selectedId&&formats.length>0&&<option value={selectedKey}>Choose a format</option>}
  {formats.map(row=><option key={keyFor(row)} value={keyFor(row)}>{row.name}</option>)}
  <option value="__practice__">Practice · 10 ends × 3 arrows (set distance)</option><option value="__custom__">Create a different format</option>
 </select></Field>
 {creating&&<div className="stack notice"><p>{pending?'Format creation is awaiting confirmation. Retry to check it.':choice==='practice'?'Practice · 10 ends × 3 arrows':'Choose ends and arrows for this format.'}</p>{!pending&&<><div className="grid">{choice==='custom'&&<><Field label="Ends"><input type="number" min="1" max="1000" value={ends} onChange={event=>setEnds(Number(event.target.value))}/></Field><Field label="Arrows per end"><input type="number" min="1" max="100" value={arrows} onChange={event=>setArrows(Number(event.target.value))}/></Field></>}<Field label="Distance"><input type="number" min="0.01" max="1000" step="any" required value={distance} onChange={event=>setDistance(event.target.value)}/></Field><Field label="Unit"><select value={unit} onChange={event=>setUnit(event.target.value as 'm'|'yd')}><option value="m">Metres</option><option value="yd">Yards</option></select></Field></div><Field label="Target face (optional)"><select value={face} onChange={event=>setFace(event.target.value)}><option value="">Not specified</option>{['40 cm','60 cm','80 cm','122 cm'].map(value=><option key={value} value={value}>{value}</option>)}<option value="custom">Other size</option></select></Field>{face==='custom'&&<Field label="Other target face"><input maxLength={200} value={customFace} onChange={event=>setCustomFace(event.target.value)}/></Field>}</>}
 <button type="button" className="btn" disabled={busy||!pending&&(!(Number(distance)>0)||face==='custom'&&!customFace.trim())} onClick={()=>void create()}>{busy?'Saving format…':pending?'Retry format creation':'Save format and use it'}</button>{error&&<p className="notice error" role="alert">{error}</p>}
 </div>}</div>;
}
