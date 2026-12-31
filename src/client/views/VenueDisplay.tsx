import {eventState,startedEnd} from '../labels';
import {useEffect,useMemo,useRef,useState} from 'react';
import {ChevronLeft,ChevronRight,Pause,Play,RefreshCw,Settings2,X} from 'lucide-react';
import QRCode from 'qrcode';
import type {AudienceResults,AudienceResultRow} from '../../domain/audiences';
import {ApiFailure} from '../api';
import {audienceUrl} from '../audience-handout';
import {audienceStatusLabels} from '../audience-presentation';
import {loadAudience} from '../audience-refresh';
import {advanceRotation,reconcileRotation,startRotation} from '../audience-rotation';
import {canShowSpectatorQr,divisionName,divisionOf,leadHistory,leaders,pageDetails,rotationRows,spectatorToken,venueCapacity,fitRotation,type LeadChange} from '../venue-standings';
import {Field} from './shared';
import {HoldNotice} from './HoldNotice';
import {holdStateLabels} from '../event-hold';
import './VenueDisplay.css';

const points=(total:number)=>total===1?'1 point':total+' points';
const identity=(row:AudienceResultRow)=>[row.identity,row.bow].filter(Boolean).join(' · ');
const clock=(value:string)=>new Date(value).toLocaleTimeString();

function summary(row:AudienceResultRow){
 const labels=audienceStatusLabels(row);
 return labels.state||labels.classification||(row.provisional?'Provisional':row.total===null?(row.status==='unscored'?'No score received':'Score pending'):
  row.tied?'Tied':startedEnd(row)||(row.lastRecordedEnd?'End '+row.lastRecordedEnd:''));
}

/** Low to high, as on a scorecard. Name the end unless the status beside it already does. */
function Arrows({row,status=''}:{row:AudienceResultRow;status?:string}){
 const arrows=row.lastArrows;
 if(!arrows)return null;
 const end='End '+arrows.end,named=status===end||status===end+' started';
 return <> · <span className="venue-arrows">{named?'':end+' · '}{arrows.symbols.join(' / ')}</span></>;
}

function Rankings({rows}:{rows:AudienceResultRow[]}){
 return <div className="venue-rankings">
  <table aria-label="Audience standings">
   <thead><tr><th>Rank</th><th>Archer</th><th>Score</th><th>Ends</th></tr></thead>
   <tbody>{rows.map(row=><tr key={row.key} data-row-key={row.key} className={row.rank===1?'first':''}>
    <td>{row.rank??'—'}{row.tied?' =':''}</td>
    <td><strong>{row.identity}</strong><small className={row.total===null?'pending':''}>{[row.bow,summary(row)].filter(Boolean).join(' · ')}<Arrows row={row} status={summary(row)}/></small></td>
    <td>{row.total??'—'}</td><td>{row.completeEnds} / {row.expectedEnds}</td>
   </tr>)}</tbody>
  </table>
  {!rows.length&&<p className="venue-blank">Waiting for entries</p>}
 </div>;
}

function Highlights({rows,change,featured}:{rows:AudienceResultRow[];change?:LeadChange;featured:AudienceResultRow[]}){
 const {first,next,lead}=leaders(rows),top=first[0];
 const scored=rows.filter(row=>row.total!==null).length;
 return <aside className="venue-highlights" aria-label="Division highlights">
  {featured.length?featured.map((row,index)=><section className="venue-feature" key={row.key}>
   <h3>{index?'Comparison':'Featured archer'}</h3><h2>{row.identity}</h2>
   <strong>{row.total??'—'}</strong><p>{row.completeEnds} / {row.expectedEnds} ends · {divisionName(row)}</p>
   <small>{[row.bow,summary(row)].filter(Boolean).join(' · ')}<Arrows row={row} status={summary(row)}/></small>
  </section>):<>
   {top?<section aria-label="Division leader">
    <h3>{first.length>1?'Tied for first':'Division leader'}</h3>
    <h2>{top.identity}{first.length>1?' + '+(first.length-1)+' more':''}</h2><strong>{top.total}</strong>
    <p>{lead===0?'Tied':lead===null?'Leading':points(lead)+' ahead'}</p>
    <small>{top.completeEnds} / {top.expectedEnds} ends{top.provisional?' · Provisional':''}</small>
   </section>:<section><h3>Division</h3><h2>{rows.length} {rows.length===1?'entry':'entries'}</h2><p>{scored?'Waiting for rankings':'Waiting for scores'}</p></section>}
   {top&&change&&change.key===top.key?<section>
    <h3>Lead change</h3><h2>{top.identity} takes the lead</h2>
    <p>From {change.behind} behind to {change.ahead} ahead</p><small>End {change.end} received{top.lastArrows?.end===change.end&&<Arrows row={top} status={'End '+change.end}/>}</small>
   </section>:next&&top?<section>
    <h3>In second</h3><h2>{next.identity}</h2>
    <p>{next.total!==null?points(next.total):'—'}</p><small>{next.completeEnds} / {next.expectedEnds} ends{next.provisional?' · Provisional':''}</small>
   </section>:<section><h3>Scores received</h3><h2>{scored} of {rows.length}</h2>
    <p>{rows.filter(row=>row.completeEnds===row.expectedEnds).length} finished</p>
   </section>}
  </>}
 </aside>;
}

function SpectatorCode({data,enabled,show}:{data:AudienceResults;enabled:boolean;show:(qr:{image:string;token:string}|undefined)=>void}){
 const [error,setError]=useState(''),[busy,setBusy]=useState(false);
 const controller=useRef<AbortController|undefined>(undefined);
 useEffect(()=>()=>controller.current?.abort(),[]);
 async function add(value:string){
  const token=spectatorToken(value,location.origin);
  if(!token){setError('Paste a spectator link from this site.');return;}
  const request=new AbortController();controller.current=request;
  const timer=setTimeout(()=>request.abort(),10000);
  setBusy(true);setError('');
  try{
   const result=await loadAudience<AudienceResults>('/public/'+encodeURIComponent(token)+'?audience=spectator',request.signal,null);
   if(result.status!==200||!canShowSpectatorQr(data,result.value)){
    setError('Use the same event and check both audiences’ name settings.');return;
   }
   const image=await QRCode.toDataURL(audienceUrl(location.origin,token,'spectator'),{margin:4,width:384});
   if(!request.signal.aborted)show({image,token});
  }catch{setError('Unable to verify this spectator link.');}
  finally{clearTimeout(timer);setBusy(false);}
 }
 return enabled?<button onClick={()=>show(undefined)}>Remove spectator QR</button>:
  <form onSubmit={event=>{
   event.preventDefault();
   const input=event.currentTarget.querySelector('input')!;
   void add(input.value.trim());input.value='';
  }}>
   <Field label="Spectator link"><input required autoComplete="off" spellCheck={false} type="password" placeholder="Paste the link from Results"/></Field>
   <button disabled={busy}>{busy?'Checking…':'Show spectator QR'}</button>
   {error&&<p role="alert">{error}</p>}
  </form>;
}

type Props={
 data:AudienceResults;round:string;onRound:(id:string)=>void;refresh:()=>void;checking:boolean;
 checkedAt:string|null;delayed:boolean;error:string;online:boolean;
};

export function VenueDisplay({data,round,onRound,refresh,checking,checkedAt,delayed,error,online}:Props){
 const [screen,setScreen]=useState(()=>({width:innerWidth,height:innerHeight}));
 useEffect(()=>{
  const resize=()=>setScreen({width:innerWidth,height:innerHeight});
  window.addEventListener('resize',resize);
  return ()=>window.removeEventListener('resize',resize);
 },[]);
 const pageSize=Math.min(venueCapacity(screen.width,screen.height,data.event.hold),data.display.pageSize);
 const [rotation,setRotation]=useState(()=>startRotation(rotationRows(data.rows),pageSize));
 useEffect(()=>setRotation(old=>fitRotation(old,pageSize)),[pageSize]);
 const [paused,setPaused]=useState(false),[featured,setFeatured]=useState(''),[comparison,setComparison]=useState('');
 const [qr,setQr]=useState<{image:string;token:string;version:number}>();
 const dialog=useRef<HTMLDialogElement>(null),qrDialog=useRef<HTMLDialogElement>(null),latest=useRef(data);
 latest.current=data;
 const [history,setHistory]=useState(()=>({rows:data.rows,value:leadHistory(data.rows)}));
 if(history.rows!==data.rows)setHistory({rows:data.rows,value:leadHistory(data.rows,history.value)});
 const {byKey,groups,roster}=useMemo(()=>{
  const byKey=new Map<string,AudienceResultRow>(),groups=new Map<string|null,AudienceResultRow[]>();
  for(const row of data.rows){
   byKey.set(row.key,row);
   const key=divisionOf(row),list=groups.get(key)??[];
   list.push(row);groups.set(key,list);
  }
  return {byKey,groups,roster:rotationRows(data.rows)};
 },[data.rows]);
 const current=reconcileRotation(rotation,roster),page=current.pages[current.index];
 const info=pageDetails(current.pages,current.index);
 const division=groups.get(page?.divisionKey??null)??[],name=division.length?divisionName(division[0]):'Standings';
 // Keep every entry on its assigned page, updating placement within it.
 const keys=new Set(page?.rowKeys);
 const rows=division.filter(row=>keys.has(row.key));
 const nextCycle=current.index+1>=current.pages.length;
 const next=nextCycle?startRotation(roster,pageSize).pages[0]:current.pages[current.index+1];
 const nextRow=next&&byKey.get(next.rowKeys[0]),nextPage=nextCycle?null:pageDetails(current.pages,current.index+1);
 const nextRange=next?.rowKeys.length===1?'':nextPage?.range??(next?.rowKeys.length?'1–'+next.rowKeys.length:'');
 const feature=byKey.get(featured),other=byKey.get(comparison);
 const focus=feature?[feature,...(other&&other.key!==feature.key?[other]:[])]:[];
 const image=qr?.version===data.accessVersion&&online&&!error&&!delayed?qr.image:'';
 useEffect(()=>{
  // Pausing or postponing keeps the link. Check it again before showing its code beside the changed event.
  if(!qr||qr.version>=data.accessVersion||!online||error||delayed)return;
  const request=new AbortController(),timer=setTimeout(()=>request.abort(),10000);
  void loadAudience<AudienceResults>('/public/'+encodeURIComponent(qr.token)+'?audience=spectator',request.signal,null).then(result=>{
   if(request.signal.aborted||result.status!==200||result.value.accessVersion>data.accessVersion)return;
   setQr(canShowSpectatorQr(data,result.value)?{...qr,version:data.accessVersion}:undefined);
  }).catch(cause=>{if(!request.signal.aborted&&cause instanceof ApiFailure&&[401,403,404].includes(cause.status))setQr(undefined);}).finally(()=>clearTimeout(timer));
  return ()=>{clearTimeout(timer);request.abort();};
 },[qr,data.accessVersion,checkedAt,online,error,delayed]);
 const change=page?.divisionKey&&data.mode==='live'?history.value.changes.get(page.divisionKey):undefined;
 const navigate=(direction:number)=>setRotation(old=>advanceRotation(old,rotationRows(latest.current.rows),pageSize,direction));
 useEffect(()=>{
  if(paused)return;
  const timer=setInterval(()=>setRotation(old=>advanceRotation(old,rotationRows(latest.current.rows),pageSize)),data.display.dwellSeconds*1000);
  return ()=>clearInterval(timer);
 },[paused,data.display.dwellSeconds,pageSize]);
 const arrows=data.rows.some(row=>row.lastArrows);
 const timestamp=data.lastReceivedAt||checkedAt;
 const button=(label:string,onClick:()=>void,icon:React.ReactNode,disabled=false)=>
  <button aria-label={label} title={label} onClick={onClick} disabled={disabled}>{icon}</button>;
 return <div className={'venue-board'+(data.display.reducedMotion?' reduced-motion':'')}>
  <header>
   <div><h1>{data.event.name}</h1><div className="venue-division"><h2>{name}</h2><span>{data.round?.name}</span></div></div>
   <div className="venue-brand"><b>OPEN NOCK</b><span>{data.mode==='published'?'Published':data.event.hold?holdStateLabels[data.event.hold.state]:eventState(data.event.status)}</span></div>
  </header>
  <HoldNotice hold={data.event.hold} className="venue-hold"/>
  {error?<p className="venue-issue" role="alert">{error} Check the last update — it may be stale.</p>:
   delayed&&<p className="venue-issue" role="status" aria-label="Audience connection">{online?'Updates delayed':'Offline'} · Last checked {checkedAt&&clock(checkedAt)}</p>}
  <section aria-label="Venue rotation">
   <div role="status" aria-label="Venue rotation" className="venue-progress">
    <strong>{info?.count===1?'1 entry':info?.range?'Entries '+info.range+' of '+info.count:'No entries'}</strong>
    {info&&<span>Page {info.page} of {info.pages}</span>}
    {arrows&&<span>Arrows low to high</span>}
    <span className="venue-update">{timestamp?'Updated '+clock(timestamp):'Waiting for scores'}</span>
    <span className="venue-accessible">{name} · {data.rows.length} permitted entries</span>
   </div>
   <div className={'venue-content'+(arrows?' with-arrows':'')}>
    <Rankings rows={rows}/>
    <Highlights rows={division} change={change} featured={focus}/>
   </div>
  </section>
  <footer>
   <div className="venue-cycle">
    <small>Divisions</small><p>{info?'Division '+info.division+' of '+info.divisions:'—'}</p>
    <progress aria-label="Division progress" value={info?.division??0} max={info?.divisions??1}/>
   </div>
   <div className="venue-next">
    <small>Next screen</small><p>{nextRow?divisionName(nextRow):'Next cycle'}{nextRange?' · '+nextRange:''}</p>
   </div>
   {image&&<div className="venue-qr"><span>Scan for standings</span>
    <button aria-label="Enlarge spectator QR" onClick={()=>qrDialog.current?.showModal()}>
     <img src={image} alt="Spectator standings QR"/>
    </button>
   </div>}
   <div className="venue-buttons">
    {button('Previous page',()=>navigate(-1),<ChevronLeft/>)}
    {button(paused?'Resume rotation':'Pause rotation',()=>setPaused(value=>!value),paused?<Play/>:<Pause/>)}
    {button('Next page',()=>navigate(1),<ChevronRight/>)}
    {button('Refresh audience results',refresh,<RefreshCw/>,checking)}
    {button('Display controls',()=>dialog.current?.showModal(),<Settings2/>)}
   </div>
  </footer>
  {image&&<dialog ref={qrDialog} className="venue-scan" aria-label="Spectator standings">
   <div className="row spread"><h2>Scan for standings</h2>{button('Close spectator QR',()=>qrDialog.current?.close(),<X/>)}</div>
   <img src={image} alt="Enlarged spectator QR"/>
   <p>{data.event.name}</p>
  </dialog>}
  <dialog ref={dialog} aria-label="Display controls">
   <div className="stack">
    <div className="row spread"><h2>Display controls</h2>{button('Close display controls',()=>dialog.current?.close(),<X/>)}</div>
    <Field label="Audience round"><select value={round||data.round?.key||''} onChange={event=>onRound(event.target.value)}>
     {data.rounds.map(item=><option key={item.key} value={item.key}>{item.name}{item.published?' · published':''}</option>)}
    </select></Field>
    <Field label="Featured entry"><select value={feature?.key??''} onChange={event=>{setFeatured(event.target.value);setComparison('');}}>
     <option value="">Division leaders</option>{data.rows.map(row=><option key={row.key} value={row.key}>{identity(row)}</option>)}
    </select></Field>
    {feature&&<Field label="Comparison entry"><select value={other?.key??''} onChange={event=>setComparison(event.target.value)}>
     <option value="">None</option>{data.rows.filter(row=>row.key!==featured).map(row=><option key={row.key} value={row.key}>{identity(row)}</option>)}
    </select></Field>}
    <SpectatorCode key={data.accessVersion} data={data} enabled={!!image} show={value=>setQr(value&&{...value,version:data.accessVersion})}/>
    <p>Up to {pageSize} per page · {data.display.dwellSeconds} seconds per page</p>
   </div>
  </dialog>
 </div>;
}
