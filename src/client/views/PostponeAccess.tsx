import {useEffect,useState} from 'react';
import {EXTEND_MAX,nextDay,type EndingAccess,type ExtendAccess,type HoldAccess} from '../../domain/event-hold';
import type {Bootstrap} from '../../domain/types';
import {api} from '../api';
import {checkedHoldAccess,holdPath} from '../event-hold';
import {taskActionLabels} from '../event-operations';
import {shortDate} from '../labels';
import {eventActionLabels} from './EventHistory';

interface Check {date:string;found?:HoldAccess;failed?:true}
/** Asks the server which assignments end too early. Nothing is changed by looking. */
export function useHoldAccess(data:Bootstrap,eventId:string,date:string,version:number){
 const [state,setState]=useState<Check>({date:''}),[attempt,setAttempt]=useState(0),{siteId,generation}=data;
 useEffect(()=>{
  setState({date:''});if(!date)return;
  const controller=new AbortController();
  // A typed date passes through several others first.
  const timer=window.setTimeout(()=>{
   api<unknown>(holdPath(eventId)+'/access?date='+encodeURIComponent(date),{signal:controller.signal}).then(value=>{
    const found=checkedHoldAccess(value,{siteId,generation},eventId,date);if(!controller.signal.aborted)setState({date,found});
   }).catch(()=>{if(!controller.signal.aborted)setState({date,failed:true});});
  },250);
  return ()=>{window.clearTimeout(timer);controller.abort();};
 },[eventId,date,version,attempt,siteId,generation]);
 const current=state.date===date?state:undefined;
 return {found:current?.found,failed:!!current?.failed,loading:!!date&&!current?.found&&!current?.failed,retry:()=>setAttempt(value=>value+1)};
}
const problems={ended:'Access already ended. Make a new assignment in Preparation.',review:'Can’t be extended. Check this assignment in Preparation.',
 corrections:'Includes correcting scores. Someone with “'+eventActionLabels.correct+'” can extend it.'};
function Rows({rows,timezone}:{rows:EndingAccess[];timezone:string}){
 const time=(at:string)=>new Date(at).toLocaleString(undefined,{month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZone:timezone});
 const list=(part:EndingAccess[])=><ul>{part.map(row=><li key={row.id}><strong>{row.name}</strong>
  <span>{[row.round,row.selfScoring?'Own card':row.archers+(row.archers===1?' archer':' archers')].filter(Boolean).join(' · ')}</span>
  <span>{row.actions.map(action=>taskActionLabels[action]).join(', ')}</span>
  <span>{row.status==='extend'?'Ends '+time(row.expiresAt):problems[row.status]}</span></li>)}</ul>;
 return <>{list(rows.slice(0,5))}{rows.length>5&&<details><summary>Show {rows.length-5} more</summary>{list(rows.slice(5))}</details>}</>;
}
export function PostponeAccess({found,failed,loading,retry,offer,checked,onChange}:ReturnType<typeof useHoldAccess>&{offer:ExtendAccess|undefined;checked:boolean;onChange:(on:boolean)=>void}){
 if(loading)return <p className="hint" role="status">Checking scoring access…</p>;
 if(failed||!found)return <div className="notice"><p>Couldn’t check scoring access. If you postpone now, nobody’s access changes.</p><button type="button" className="btn" onClick={retry}>Check again</button></div>;
 const day=shortDate(found.date),{ending,assignments,timezone}=found;
 if(!ending)return <p className="hint">No scoring access ends before {day} is over.</p>;
 if(!found.canExtend)return <p className="notice">{ending===1?'1 scoring assignment ends':ending+' scoring assignments end'} before {day} is over. An administrator, or an organizer with “{eventActionLabels['assign-tasks']}”, can extend {ending===1?'it':'them'}.</p>;
 const extend=assignments.filter(row=>row.status==='extend'),others=assignments.filter(row=>row.status!=='extend');
 return <div className="postpone-access" role="group" aria-label="Scoring access">
  {!!extend.length&&<><p>These assignments end before {day} is over:</p><Rows rows={extend} timezone={timezone}/>
   {offer?<><label className="check-label"><input type="checkbox" checked={checked} onChange={change=>onChange(change.target.checked)}/> Extend all of these tasks to the end of {shortDate(nextDay(found.date))}</label>
    <p className="hint">The extra day lets phones that reconnect late send their scores.</p>
    <p className="hint">This starts off so nobody gets extra time by accident. If you leave it off, their access still ends at the times above.</p></>:
    <p className="notice">You can extend up to {EXTEND_MAX} here. Extend these in Preparation.</p>}</>}
  {!!others.length&&<><p>{extend.length?'These also need attention:':'These assignments need attention before '+day+':'}</p><Rows rows={others} timezone={timezone}/></>}
 </div>;
}
