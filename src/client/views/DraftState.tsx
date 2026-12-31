import {ApiFailure} from '../api';
import type {useCheckInDraft} from '../check-in-drafts';
import {Feedback,type useAction} from './shared';
import './DraftState.css';

export type FormDraft=Omit<ReturnType<typeof useCheckInDraft>,'value'|'from'|'edit'|'keep'|'send'>;
export interface Compared {label:string;now:string;yours:string}
/** What the person needs to know about work that isn't on the server yet. */
export function DraftState({draft,action,what,noun,rows,note,keep,load='Load current '+noun,mark=false}:{draft:FormDraft;action:ReturnType<typeof useAction>;what:string;noun:string;rows:Compared[];note?:string;keep?:()=>void;load?:string;mark?:boolean}){
  const changed=rows.filter(row=>row.now!==row.yours);
  return <>
    {draft.stale&&<div className="notice stack draft-compare" role="group" aria-label={'Compare '+noun}>
      <p>{what} changed since you started. Yours is not saved.</p>
      {note&&<p>{note}</p>}
      {changed.length?<table><thead><tr><td/><th scope="col">Saved now</th><th scope="col">Yours</th></tr></thead>
        <tbody>{changed.map(row=><tr key={row.label}><th scope="row">{row.label}</th><td>{row.now}</td><td>{row.yours}</td></tr>)}</tbody></table>:<p>Yours matches what is saved now.</p>}
      <div className="row"><button type="button" className="btn" onClick={draft.discard}>{load}</button>
        {keep&&changed.length>0&&<button type="button" className="btn" onClick={keep}>Keep my {noun}</button>}</div>
    </div>}
    {draft.pending&&!action.busy&&<p className="notice">We couldn’t confirm your last save. Save again to check it.</p>}
    {draft.error&&<p className="notice error" role="alert">This device couldn’t keep your changes. Keep this page open and try again. {draft.error}</p>}
    {draft.rejection&&!draft.stale&&!action.busy&&!action.error&&<p className="error" role="alert">{draft.rejection}</p>}
    {draft.dirty&&!draft.stale&&(mark||!draft.pending)&&<div className="row draft-row">{mark&&<span className="badge unsaved">Not saved</span>}{!draft.pending&&<button type="button" className="btn" disabled={action.busy} onClick={draft.discard}>Discard {noun} changes</button>}</div>}
    {(!action.error||action.error!==draft.error)&&<Feedback action={action}/>}
  </>;
}
/** A new record arrived after all, but its form has been edited since. */
export function AlreadySaved({name,noun,open,again}:{name:string;noun:string;open:()=>void;again:()=>void}){
  return <div className="notice stack" role="group" aria-label={`Saved ${noun}`}><p>{name} was already saved. Your later changes are not saved.</p><div className="row"><button type="button" className="btn" onClick={open}>Open {name}</button><button type="button" className="btn" onClick={again}>Keep mine as another {noun}</button></div></div>;
}
/** A refused save usually means the record moved on. Read it so both can be compared. */
export async function refreshAfterConflict<R>(send:Promise<R>,refresh:()=>Promise<void>){
  try{return await send;}
  catch(error){if(error instanceof ApiFailure&&error.status===409)await refresh().catch(()=>{});throw error;}
}
