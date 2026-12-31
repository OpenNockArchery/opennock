import {useEffect,useState} from 'react';
import {ChevronRight} from 'lucide-react';
import type {EventAction} from '../../domain/event-management';
import type {HoldNotice} from '../../domain/event-hold';
import type {EventOverview as Overview} from '../../domain/event-overview';
import type {Bootstrap,Event} from '../../domain/types';
import {api} from '../api';
import {useAuthCooldown} from '../auth-cooldown';
import {checkInItem,overviewComplete,overviewItems,type OverviewTarget} from '../event-overview';
import {holdStateLabels} from '../event-hold';
import './EventOverview.css';

const readable:readonly EventAction[]=['register','prepare','assign-tasks','monitor','correct','publish'];
/** What this person can handle for the event, with the unfinished work first.
 * Unsynced scores on this device hold back everything derived from scores. */
export function EventOverview({data,eventId,status,hold,actions,waiting,onOpen}:{
 data:Bootstrap;eventId:string;status:Event['status'];hold?:HoldNotice;actions:readonly EventAction[];waiting:boolean;onOpen:(target:OverviewTarget)=>void;
}){
 const allowed=actions.filter(action=>readable.includes(action)).join(','),scope=JSON.stringify([data.siteId,data.generation,data.user.id,eventId,allowed,waiting]);
 const [loaded,setLoaded]=useState<{scope:string;overview:Overview}|null>(null),[failed,setFailed]=useState(false),[attempt,retry]=useState(0),cooldown=useAuthCooldown();
 useEffect(()=>{
  if(!allowed||!cooldown.ready())return;
  const controller=new AbortController();
  void api<Overview>('/event-management/'+encodeURIComponent(eventId)+'/overview'+(waiting?'?scoring=no':''),{signal:controller.signal,cache:'no-store'}).then(overview=>{
   if(controller.signal.aborted)return;
   if(overview.siteId!==data.siteId||overview.generation!==data.generation||overview.eventId!==eventId)throw Error('Another event was returned.');
   setLoaded({scope,overview});setFailed(false);
  }).catch(cause=>{if(!controller.signal.aborted){cooldown.failed(cause);setLoaded(null);setFailed(true);}});
  return ()=>controller.abort();
 },[scope,data.revision,attempt]);
 useEffect(()=>{
  const online=()=>retry(value=>value+1);
  window.addEventListener('online',online);
  return ()=>window.removeEventListener('online',online);
 },[]);
 const current=loaded?.scope===scope?loaded.overview:null,checkIn=checkInItem(data,eventId);
 if(!allowed&&!checkIn)return null;
 const all=[...(current?overviewItems(current,actions,status):[]),...(checkIn?[checkIn]:[])];
 const items=[...all.filter(item=>item.attention),...all.filter(item=>!item.attention)],needed=all.filter(item=>item.attention).length;
 const settled=!allowed||!!current,complete=settled&&!waiting&&(!current||overviewComplete(current));
 return <section className="panel event-overview" aria-label="Event overview">
  <h2>Overview</h2>
  {failed?<p className="notice" role="alert">Some of this event could not be checked. <button type="button" className="btn" disabled={cooldown.seconds>0} onClick={()=>retry(value=>value+1)}>Try again</button></p>:
   <p role="status" className="muted">{hold&&<strong>{holdStateLabels[hold.state]} · </strong>}{!settled?'Checking this event…':needed?needed+(needed===1?' thing needs':' things need')+' attention.':complete?'Nothing needs attention.':''}</p>}
  {settled&&waiting&&<p className="notice">Sync your changes to see scoring and results.</p>}
  {current&&!overviewComplete(current)&&<p className="notice">Some rounds were not checked. Open each round to see its scores.</p>}
  {items.length>0&&<ul>{items.map(({id,title,detail,attention,target})=>{
   const text=<span><strong>{title}</strong><small>{detail}</small></span>,look=attention?' needs':'';
   return <li key={id}>{target?<button type="button" className={'btn'+look} onClick={()=>onOpen(target)}>{text}<ChevronRight aria-hidden="true" size={18}/></button>:<div className={'plain'+look}>{text}</div>}</li>;
  })}</ul>}
 </section>;
}
