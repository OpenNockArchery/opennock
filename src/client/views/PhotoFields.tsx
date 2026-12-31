import type {Bootstrap,Entry,LaneVisit} from '../../domain/types';
import {photoVisitBounds} from '../../domain/photo-evidence';
import {emptyPhotoChoice,photoEntryDetail,type PhotoChoice,type photoOptions} from '../photo-selection';
import {shootingPlace} from '../shooting-place';
import {Field} from './shared';

type Options=ReturnType<typeof photoOptions>;
type Props={choice:PhotoChoice;options:Options;change:(value:PhotoChoice)=>void};
export function PhotoMode({choice,change,options}:Props){
 const {mode}=choice;
 return <Field label="Photo is of"><select value={mode} onChange={event=>change(emptyPhotoChoice(event.target.value as typeof mode))}>
  <option value="end">One archer</option>
  {(options.groupPossible||mode==='group')&&<option value="group">Group</option>}
  {(options.visits.length>0||mode==='visit')&&<option value="visit">Shooting visit</option>}
  {(options.targetPossible||mode==='target')&&<option value="target">Shared target</option>}
 </select></Field>;
}
function archerName(entry:Entry,visit?:LaneVisit){
 return [entry.name,photoEntryDetail(entry,visit)].filter(Boolean).join(' · ');
}
export function PhotoFields({data,maxEnd,choice,options,change}:Props&{data:Bootstrap;maxEnd:number}){
 const {mode,end,place,ids}=choice;
 const {entries,visits,choices,members,stale,validEnd}=options;
 const choose=(place:string)=>change({...choice,place,ids:[]});
 const shared=mode==='group'||mode==='target',label=mode==='group'?'Group':'Target';
 const toggle=(id:string)=>change({...choice,ids:ids.includes(id)?ids.filter(current=>current!==id):[...ids,id]});
 return <div className="photo-context stack" aria-label="Photo context">
  {mode==='visit'?<Field label="Shooting visit">
   <select value={place} onChange={event=>choose(event.target.value)}>
    <option value="">Choose a visit</option>
    {visits.map(({entry,visit})=>{
     const [first,last]=photoVisitBounds(data,visit,maxEnd)!;
     return <option key={visit.id} value={visit.id}>{archerName(entry,visit)} · {shootingPlace(data,visit)} · {first===last?'End '+first:'Ends '+first+'–'+last}</option>;
    })}
   </select>
  </Field>:<div className="photo-fields">
   {mode==='end'?<Field label="Archer"><select value={place} onChange={event=>choose(event.target.value)}>
    <option value="">Choose an archer</option>
    {entries.map(entry=><option key={entry.id} value={entry.id}>{archerName(entry)}</option>)}
   </select></Field>:<Field label={label}>
    <select value={members.length?place:''} disabled={!choices.length} onChange={event=>choose(event.target.value)}>
     <option value="">Choose a {label.toLowerCase()}</option>
     {choices.map(({place})=><option key={place.id} value={place.id}>{place.name}</option>)}
    </select>
   </Field>}
   <Field label="End"><input type="number" required min={1} max={maxEnd} inputMode="numeric" value={end}
    onChange={event=>change({...choice,end:event.target.value,ids:[]})}/></Field>
  </div>}
  {shared&&validEnd&&!choices.length&&<p role="status">No shared {label.toLowerCase()} for this end. Choose another end or one archer.</p>}
  {shared&&stale&&<p role="alert">The assignments changed. <button type="button" className="btn" onClick={()=>choose('')}>Choose again</button></p>}
  {shared&&!stale&&members.length>0&&<fieldset className="photo-archers">
   <legend>Archers in this photo</legend>
   <p className="muted" aria-live="polite">{ids.length<2?'Choose at least two.':ids.length+' selected'}</p>
   {members.map(({entry,visit})=><label key={visit.id}>
    <input type="checkbox" checked={ids.includes(visit.id)} disabled={ids.length>=100&&!ids.includes(visit.id)} onChange={()=>toggle(visit.id)}/>
    <span>{entry.name}</span><small>{photoEntryDetail(entry,visit)}</small>
   </label>)}
  </fieldset>}
 </div>;
}
