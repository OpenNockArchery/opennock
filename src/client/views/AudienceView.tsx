import {eventState,startedEnd} from '../labels';
import {useEffect,useMemo,useRef,useState} from 'react';
import type {AudienceResultRow,AudienceResults,ResultsAudience} from '../../domain/audiences';
import {audienceErrorMessage,audienceInformationMessage,audienceStatusLabels} from '../audience-presentation';
import {AudienceRefresh,loadAudience} from '../audience-refresh';
import {VenueDisplay} from './VenueDisplay';
import {Bookmark,BookmarkCheck,RefreshCw} from 'lucide-react';
import {Field,dateTime} from './shared';
import {divisionName} from '../venue-standings';
import {followedKey,readFollowed,saveFollowed,stillVisible} from '../followed-entries';
import {useDelayedNotice} from '../DeviceButton';
import {ReadingAnchor} from './ReadingAnchor';
import {HoldNotice} from './HoldNotice';
import {eventWhen,holdStateLabels} from '../event-hold';
import './AudienceView.css';

function useAudience(path:string,accountId?:string,siteId?:string){
 const scope=JSON.stringify([path,accountId??null,siteId??null]);
 const [state,setState]=useState<{scope:string;data:AudienceResults|null;error:string;checkedAt:string|null}>({scope,data:null,error:'',checkedAt:null});
 const [checking,setChecking]=useState(false),[online,setOnline]=useState(navigator.onLine),[visible,setVisible]=useState(document.visibilityState==='visible');
 const [unavailableSince,setUnavailableSince]=useState<number|null>(null);
 const delayed=useDelayedNotice(unavailableSince);
 const controller=useRef<AudienceRefresh<AudienceResults>|null>(null);
 useEffect(()=>{
  const refresh=new AudienceRefresh<AudienceResults>({load:(signal,etag,accessTag)=>loadAudience<AudienceResults>(path,signal,etag,accountId,siteId,accessTag),receive:data=>setState(old=>({scope,data,error:'',checkedAt:old.scope===scope?old.checkedAt:null})),checked:()=>{
   setUnavailableSince(null);
   setState(old=>old.scope===scope?{...old,error:'',checkedAt:new Date().toISOString()}:old);
  },failed:(error,clear)=>{
   setUnavailableSince(old=>old??Date.now());
   setState(old=>({scope,data:clear||old.scope!==scope?null:old.data,checkedAt:old.scope===scope?old.checkedAt:null,error:audienceErrorMessage(error)}));
  },checking:setChecking});
  controller.current=refresh;
  const activity=()=>{const connected=navigator.onLine,shown=document.visibilityState==='visible';setOnline(connected);if(!connected)setUnavailableSince(old=>old??Date.now());setVisible(shown);refresh.setActive(connected&&shown);};
  const pause=()=>{setVisible(false);refresh.setActive(false);};
  activity();window.addEventListener('pageshow',activity);window.addEventListener('pagehide',pause);window.addEventListener('online',activity);window.addEventListener('offline',activity);document.addEventListener('visibilitychange',activity);
  return()=>{refresh.stop();window.removeEventListener('pageshow',activity);window.removeEventListener('pagehide',pause);window.removeEventListener('online',activity);window.removeEventListener('offline',activity);document.removeEventListener('visibilitychange',activity);};
 },[path,accountId,siteId,scope]);
 return {...(state.scope===scope?state:{scope,data:null,error:'',checkedAt:null}),checking,online,visible,delayed,retry:()=>{if(document.visibilityState==='visible')controller.current?.refresh(true);}};
}
export function AudienceView({endpoint,audience,initialRound='',accountId,siteId}:{endpoint:string;audience:ResultsAudience;initialRound?:string;accountId?:string;siteId?:string}){
 const [round,setRound]=useState(initialRound),[search,setSearch]=useState(''),[division,setDivision]=useState(''),[show,setShow]=useState('all'),[followed,setFollowed]=useState<Set<string>>(()=>new Set());
 const separator=endpoint.includes('?')?'&':'?',path=endpoint+(round?`${separator}round=${encodeURIComponent(round)}`:'');
 const state=useAudience(path,accountId,siteId),data=state.data;
 const divisions=useMemo(()=>new Map((data?.rows??[]).map(row=>[row.divisionKey||'@awaiting',row.divisionPath.join(' / ')||'Awaiting division'])),[data]);
 const rows=(data?.rows??[]).filter(row=>(!division||(row.divisionKey||'@awaiting')===division)&&(!search||`${row.identity} ${row.archerNumber} ${row.bow}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()))&&(show==='all'||show==='followed'&&followed.has(row.key)||show==='mine'&&row.myEntry));
 const followScope=data?followedKey(audience,data.event.key,accountId):null;
 useEffect(()=>{if(followScope){const kept=readFollowed(followScope);if(kept)setFollowed(kept);}},[followScope]);
 useEffect(()=>{
  // Another published round can list different archers, so only a complete field can drop one.
  if(!data||!followScope||data.mode==='information'||data.mode==='published'&&data.rounds.length>1)return;
  const kept=readFollowed(followScope),current=kept&&stillVisible(kept,data.rows);
  if(current&&current!==kept){saveFollowed(followScope,current);setFollowed(current);}
 },[data,followScope]);
 function follow(key:string){
  if(!followScope)return;
  // Start from this device's list, because another tab may have changed it.
  const next=new Set(readFollowed(followScope)??followed);
  if(!next.delete(key))next.add(key);
  saveFollowed(followScope,next);setFollowed(next);
 }
 const refreshLabel='Refresh audience results';
 const [identity,setIdentity]=useState(data?.identity);
 if(data&&identity!==data.identity){
  if(identity==='names')setSearch('');
  setIdentity(data.identity);
 }
 if(data&&data.mode!=='information'&&audience==='venue')return <VenueDisplay key={JSON.stringify([data.event.key,data.round?.key,data.generation,data.mode,data.identity])} data={data}
  round={round} onRound={setRound} refresh={state.retry} checking={state.checking} checkedAt={state.checkedAt} delayed={state.delayed} error={state.error} online={state.online}/>;
 const time=data?.lastReceivedAt||state.checkedAt;
 const format=data?.format;
 const hold=data?.event.hold,date=data&&eventWhen(data.event);
 const status=data?.mode==='published'?'Published':hold?holdStateLabels[hold.state]:data?.mode==='live'?eventState(data.event.status):'';
 return <ReadingAnchor revision={data?.revision??0} scope={JSON.stringify([endpoint,round,division,show,search])}>
  <div className={'audience-view audience-'+audience}>
   <header>
    <div className="row spread">
     <div className="audience-name">{audience==='participant'?'Participant':audience==='venue'?'Venue display':'Open Nock · Spectator'}</div>
     <div className="row">
      {status&&<span className={'audience-state'+(hold&&data.mode!=='published'?' held':'')}>{status}</span>}
      <button aria-label={refreshLabel} disabled={state.checking} onClick={state.retry}><RefreshCw size={17}/></button>
     </div>
    </div>
    <h1>{data?data.event.name:'Open Nock results'}</h1>
    {data&&<p className="audience-subtitle">{date} · {data.round?.name||(hold?holdStateLabels[hold.state]:eventState(data.event.status))}{format?' · '+format.ends+' × '+format.arrowsPerEnd+(format.arrowsPerEnd===1?' arrow':' arrows'):''}</p>}
   </header>
   <HoldNotice hold={hold}/>
   {state.delayed&&data&&<p role="status" className="notice" aria-label="Audience connection">{state.online?'Updates delayed':'Offline'} · Last checked {dateTime(state.checkedAt)}</p>}
   {state.error&&(!data||state.delayed)&&<p role="alert" className="error">{state.error}</p>}
   {!data&&!state.error&&<p role="status">Loading results…</p>}
   {data&&<>
    {data.rounds.length>1&&<Field label="Audience round"><select value={round||data.round?.key||''} onChange={event=>{setRound(event.target.value);setDivision('');}}>
     {data.rounds.map(item=><option value={item.key} key={item.key}>{item.name}{item.published?' · Published':''}</option>)}
    </select></Field>}
    {data.mode==='information'?<p className="notice">{audienceInformationMessage()}</p>:<>
     <div className="audience-filters">
      <select aria-label="Audience division" value={division} onChange={event=>setDivision(event.target.value)}>
       <option value="">All divisions</option>
       {division&&!divisions.has(division)&&<option value={division}>Division unavailable</option>}
       {[...divisions].map(([key,label])=><option value={key} key={key}>{label}</option>)}
      </select>
      <select aria-label="Show entries" value={show} onChange={event=>setShow(event.target.value)}>
       <option value="all">All entries</option><option value="followed">Followed entries</option>
       {audience==='participant'&&<option value="mine">My entries</option>}
      </select>
      <input type="text" inputMode="search" aria-label="Search entries" value={search} onChange={event=>setSearch(event.target.value)}
       placeholder={data.identity==='numbers'?'Search by archer number or bow':'Search by name, number or bow'}/>
     </div>
     <div className="audience-count"><span>{rows.length} {rows.length===1?'entry':'entries'}</span>
      {time&&<time dateTime={time}>Updated {new Date(time).toLocaleTimeString()}</time>}
     </div>
     <AudienceTable rows={rows} followed={followed} onFollow={follow}/>
     {!rows.length&&<p className="audience-empty">{search||division?'No matching archers.':show==='followed'?'Select the bookmark next to an archer to follow them.':show==='mine'?'You have no entries in this round.':'No entries yet.'}</p>}
    </>}
   </>}
  </div>
 </ReadingAnchor>;
}

export function AudienceTable({rows,followed,onFollow}:{rows:AudienceResultRow[];followed:Set<string>;onFollow:(key:string)=>void}){
 const sections:{key:string;name:string;rows:AudienceResultRow[]}[]=[],runs=new Map<string,number>();
 let previous:string|undefined;
 for(const row of rows){
  if(row.divisionKey!==previous||!sections.length){
   // Withdrawn entries follow the ranked field, so a division can appear again.
   const run=runs.get(row.divisionKey)??0;
   runs.set(row.divisionKey,run+1);previous=row.divisionKey;
   sections.push({key:JSON.stringify([row.divisionKey,run]),name:divisionName(row),rows:[]});
  }
  sections.at(-1)!.rows.push(row);
 }
 return <div className="audience-table">
  <table aria-label="Audience standings">
   <thead><tr><th>Rank</th><th>Archer</th><th>Score</th><th>Ends</th><th>Follow</th></tr></thead>
   {sections.map(section=><tbody key={section.key}>
    {runs.size>1&&<tr className="audience-division"><th scope="rowgroup" colSpan={5}>{section.name}</th></tr>}
    {section.rows.map(row=>{
     const selected=followed.has(row.key),labels=audienceStatusLabels(row);
     const note=[labels.state,labels.classification,row.provisional&&'Provisional',row.participationStatus==='accepted'&&row.total===null&&(row.status==='unscored'?'No score received':'Score pending')].filter(Boolean).join(' · ');
     return <tr key={row.key} data-row-key={row.key} className={row.rank===1?'first':''}>
      <td data-label="Rank">{row.rank??'—'}{row.tied?' =':''}</td>
      <td data-label="Archer">
       <strong>{row.identity}</strong>{row.myEntry&&<span className="badge">My entry</span>}
       <small>{[row.bow,divisionName(row)].filter(Boolean).join(' · ')}</small>
       {note&&<small className="audience-note">{note}</small>}
      </td>
      <td data-label="Score">{row.total??'—'}
       {row.gap!==null&&row.gap>0&&<small aria-label={row.gap+' behind'} title={row.gap+' behind'}>−{row.gap}</small>}
      </td>
      <td data-label="Ends">{row.completeEnds}/{row.expectedEnds}{startedEnd(row)&&<small>{startedEnd(row)}</small>}</td>
      <td data-label="Follow">
       <button aria-label={'Follow '+row.identity+' · '+row.bow} title={selected?'Unfollow':'Follow'}
        aria-pressed={selected} onClick={()=>onFollow(row.key)}>
        {selected?<BookmarkCheck size={19}/>:<Bookmark size={19}/>}
       </button>
      </td>
     </tr>;
    })}
   </tbody>)}
  </table>
 </div>;
}
