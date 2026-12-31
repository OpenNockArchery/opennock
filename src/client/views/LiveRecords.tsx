import {useEffect,useRef,useState} from 'react';
import type {LiveField,LiveRecord,LiveRow} from '../../domain/live-event';
import type {ScoreHistoryPage} from '../../domain/score-history';
import type {EventAction} from '../../domain/event-management';
import {api,ApiFailure} from '../api';
import type {Vault} from '../persistence';
import {checkedReviewView,reviewPath,type CorrectionView} from '../review-operations';
import {CorrectionForm} from './EventReviewOperations';
import {dateTime,type ViewProps} from './shared';
import {livePath} from './use-live-event';

export type LiveProps=ViewProps&{eventId:string;vault:Vault;actions:readonly EventAction[];onDenied:()=>void;openTasks:(roundId:string)=>void};
type Details=LiveProps&{field:LiveField;row:LiveRow;refreshField:()=>void;stale:boolean};
type Order='low'|'entered'|'card';
const display=(symbol:string)=>symbol||'?';
const symbols=(record:LiveRecord,order:Order)=>order==='low'?record.ordered:order==='entered'?(record.sortedImport?undefined:record.symbols):record.card?.symbols;
const missing=(order:Order)=>order==='entered'?'Entered order unavailable':'No card order';
const time=(iso:string)=>new Date(iso).toLocaleTimeString();
function RecordTools({record,props}:{record:LiveRecord;props:Details}){
 const {field,data,eventId,row,stale}=props;
 const [history,setHistory]=useState<ScoreHistoryPage>(),[view,setView]=useState<CorrectionView>();
 const [error,setError]=useState(''),[busy,setBusy]=useState(false);
 const active=useRef<AbortController|null>(null);
 useEffect(()=>()=>active.current?.abort(),[]);
 async function read(kind:'history'|'correction',before?:number){
  if(active.current)return;
  const controller=new AbortController();active.current=controller;
  const options={signal:controller.signal,cache:'no-store' as const};
  setBusy(true);setError('');
  const ids={roundId:field.roundId,entryId:row.id};
  try{
   if(kind==='history'){
    const query=new URLSearchParams({...ids,scoreId:record.id,...(before?{before:String(before)}:{})});
    const result=await api<Pick<LiveField,'siteId'|'generation'|'eventId'|'roundId'>&{entryId:string;scoreId:string;history:ScoreHistoryPage}>(livePath(eventId)+'?'+query,options);
    if(result.siteId!==data.siteId||result.generation!==data.generation||result.eventId!==eventId||result.roundId!==field.roundId||result.entryId!==row.id||result.scoreId!==record.id)throw Error();
    if(!controller.signal.aborted)setHistory(old=>({rows:[...(before&&old?old.rows:[]),...result.history.rows],next:result.history.next}));
   }else{
    const query=new URLSearchParams({...ids,kind:'correction'});
    const result=checkedReviewView(await api(reviewPath(eventId,'review')+'?'+query,options),data,eventId,'correction',ids);
    if(result.kind!=='correction'||!result.records.some(r=>r.id===record.id&&r.canCorrect&&r.revision===record.revision))throw Error();
    if(!controller.signal.aborted)setView(result);
   }
  }catch(e){
   if(controller.signal.aborted)return;
   if(e instanceof ApiFailure&&[401,403,404].includes(e.status)){setHistory(undefined);setView(undefined);props.refreshField();}
   setError('Couldn’t open this record. Refresh scores and try again.');
  }finally{active.current=null;if(!controller.signal.aborted)setBusy(false);}
 }
 const editable=view?.records.find(r=>r.id===record.id&&r.canCorrect);
 return <>
  <div className="live-links">
   {record.evidence&&<a href={'/api/evidence/'+encodeURIComponent(record.evidence.id)+'/file#page='+record.evidence.page} target="_blank" rel="noreferrer">View card · page {record.evidence.page}</a>}
   {record.canInspect&&<button type="button" disabled={busy||stale&&!history} onClick={()=>history?setHistory(undefined):void read('history')}>{history?'Hide history':'View history'}</button>}
   {record.canCorrect&&props.actions.includes('correct')&&<button type="button" disabled={busy||stale&&!view} onClick={()=>view?setView(undefined):void read('correction')}>{view?'Close correction':'Correct score'}</button>}
  </div>
  {error&&<p role="alert">{error}</p>}
  {history&&record.canInspect&&<div className="live-history">
   <h5>Record history</h5>
   {history.rows.map(item=><div key={item.revision}>
    <strong>Revision {item.revision} · {item.symbols.map(display).join(' / ')||'No arrows'}</strong>
    <p>{dateTime(item.at)} · {item.actor??'Unknown recorder'} · {item.sortedImport?'Sorted import':item.source==='paper'?'Paper':'Digital'}</p>
    {item.kind==='paper-check'&&<p>{item.checker&&item.checkedAt?`Paper checked by ${item.checker} · ${dateTime(item.checkedAt)}`:'Paper checked'}</p>}
    {item.reason&&<p>{item.reason}</p>}
   </div>)}
   {!history.rows.length&&<p>No earlier changes.</p>}
   {history.next&&<button type="button" className="btn" disabled={busy||stale} onClick={()=>void read('history',history.next!)}>Earlier changes</button>}
  </div>}
  {editable&&view&&record.canCorrect&&props.actions.includes('correct')&&
   <fieldset className="live-change" disabled={stale}><CorrectionForm {...props} mode="review" record={editable} view={view} received={async()=>{
    setView(undefined);props.refreshField();await props.refresh();
   }}/></fieldset>}
 </>;
}

export function LiveRecords(props:Details){
 const {field,row}=props;
 const detail=field.selected;
 const records=detail?.records??[];
 const [end,chooseEnd]=useState(row.end),[order,setOrder]=useState<Order>('low');
 const current=end<=row.ends?end:row.end;
 if(!detail||detail.id!==row.id)return <div role="status">Loading records…</div>;
 const visible=records.filter(r=>r.end===current);
 const used=detail.visits.find(v=>visible.length?visible.some(r=>r.visitId===v.id):
  !v.replaced&&v.first<=current&&current<=(v.last??row.ends));
 const caption=used?[used.group,used.lane,used.bow,used.distance]:visible.length||detail.visits.length?[]:[row.group,row.lane,row.division,row.bow,row.distance];
 const hasCard=visible.some(r=>r.card);
 const hasEntered=visible.some(r=>!r.sortedImport);
 const orderForEnd=order==='card'&&!hasCard||order==='entered'&&!hasEntered?'low':order;
 return <section className="live-detail" aria-label={row.name+' records'}>
  <div className="live-record-heading">
   <div><h3>{row.name} · End {current}</h3>{!!caption.length&&<p>{caption.filter(Boolean).join(' · ')}</p>}</div>
   <div className="live-order">
    <label>End<select value={current} onChange={event=>chooseEnd(Number(event.target.value))}>
     {Array.from({length:row.ends},(_,index)=><option key={index} value={index+1}>{index+1}</option>)}
    </select></label>
    <label>Arrow order<select value={orderForEnd} onChange={event=>setOrder(event.target.value as Order)}>
     <option value="low">Low to high</option>{hasEntered&&<option value="entered">Entered order</option>}{hasCard&&<option value="card">Card order</option>}
    </select></label>
   </div>
  </div>
  <div className="live-details-grid">
   {visible.map(record=><article key={record.id} className="live-record" aria-label={'Record '+record.slot}>
    <h4>Record {record.slot} · {record.keeper}</h4>
    <div className="live-arrows"><span>{symbols(record,orderForEnd)?.map(display).join(' / ')??missing(orderForEnd)}</span><strong>{record.total??'—'}</strong></div>
    <p>{record.sortedImport?'Sorted import':record.source==='paper'?'Paper':'Digital'} · Received {time(record.receivedAt)}</p>
    {record.source==='paper'&&!record.visitId&&<p>Shooting setup unknown.</p>}
    {orderForEnd==='card'&&record.card&&<p>Checked against the card {dateTime(record.card.at)}</p>}
    {record.paperPending&&<strong>Paper check pending</strong>}
    {record.compare==='disputed'&&<strong className="live-alert-text">Records differ</strong>}
    {record.compare==='invalid'&&<strong className="live-alert-text">Needs review</strong>}
    <RecordTools key={JSON.stringify([record.id,record.revision,record.canInspect,record.canCorrect])} record={record} props={props}/>
   </article>)}
   {!visible.length&&<p>No score received for this end.</p>}
   {(detail.visits.length>0||props.actions.includes('assign-tasks'))&&<div className="live-visits"><h4>Assignments</h4>
    {detail.visits.map(visit=><div key={visit.id} className={visible.some(r=>r.visitId===visit.id)?'live-used':''}>
     <strong>{(visit.last??row.ends)<=visit.first?'End '+visit.first:'Ends '+visit.first+'–'+(visit.last??row.ends)}</strong> · {[visit.group,visit.lane,visit.distance].filter(Boolean).join(' · ')}
     {visit.replaced&&<p>Replaced</p>}
    </div>)}
    {props.actions.includes('assign-tasks')&&<button className="btn" type="button" onClick={()=>props.openTasks(props.field.roundId)}>Manage assignments</button>}
   </div>}
  </div>
  {records.length>0&&<details className="live-full"><summary>Full scorecard</summary>
   <div>{records.map(r=><button type="button" key={r.id} onClick={()=>chooseEnd(r.end)}>
    <span>End {r.end} · {r.slot}</span><span>{symbols(r,orderForEnd)?.map(display).join(' / ')??missing(orderForEnd)}</span><strong>{r.total??'—'}</strong>
   </button>)}</div>
  </details>}
 </section>;
}
