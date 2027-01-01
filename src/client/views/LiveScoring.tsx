import {useEffect,useLayoutEffect,useState} from 'react';
import {ArrowDown,ArrowUp,ChevronDown,ChevronUp,RefreshCw,SlidersHorizontal} from 'lucide-react';
import type {LiveField,LiveRow,LiveState} from '../../domain/live-event';
import {LiveRecords,type LiveProps} from './LiveRecords';
import {useLiveEvent} from './use-live-event';
import {HoldNotice} from './HoldNotice';
import './LiveScoring.css';

const stateNames:Record<LiveState,string>={
 empty:'No scores',partial:'In progress',matched:'Matched',received:'Received',
 provisional:'Awaiting check',mismatch:'Records differ',review:'Needs review'
};
const columns=[['group','Group'],['name','Archer'],['division','Division / bow'],
 ['distance','Distance'],['complete','Ends'],['total','Total'],['state','Record'],['receivedAt','Last score']] as const;
type Column=typeof columns[number][0];
const collator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
const defaults={term:'',lane:'',group:'',division:'',state:''};
const keyOf=(name:string|null)=>name===null?'none':'id:'+name;
const hasAlert=(row:LiveRow)=>row.assignmentIssue||row.equipmentReview||row.state==='review'||row.state==='mismatch';
const age=(value:string)=>Date.now()-Date.parse(value);
const delayed=(row:LiveRow)=>!!row.receivedAt&&row.complete<row.ends&&age(row.receivedAt)>15*60*1000;
const issueNames={arrivals:'Awaiting arrival',alerts:'Needs review',delayed:'No update in 15 min'};
const nameIn=(row:LiveRow,label:'lane'|'group'|'division')=>row[label]||(label==='lane'?'No lane':label==='group'?'Individual':'No division');
function filterNames(rows:LiveRow[],{group,lane,division,state}:typeof defaults){
 const named=(id:'laneId'|'groupId'|'divisionKey',label:'lane'|'group'|'division',value:string)=>{
  const row=value&&rows.find(row=>keyOf(row[id]||null)===value);
  return row?nameIn(row,label):'';
 };
 return [named('groupId','group',group),named('laneId','lane',lane),named('divisionKey','division',division),
  state&&(state==='alerts'?'All issues':stateNames[state as LiveState]??issueNames[state as keyof typeof issueNames])].filter(Boolean);
}
function options(rows:LiveRow[],id:'laneId'|'groupId'|'divisionKey',label:'lane'|'group'|'division'){
 return [...new Map(rows.map(row=>[keyOf(row[id]||null),nameIn(row,label)])).entries()]
  .sort(([,a],[,b])=>collator.compare(a,b)).map(([id,name])=><option key={id} value={id}>{name}</option>);
}
function stateMatches(row:LiveRow,filter:string){
 switch(filter){
  case '':return true;
  case 'arrivals':return !row.arrived;
  case 'alerts':return hasAlert(row);
  case 'delayed':return delayed(row);
  default:return row.state===filter;
 }
}
// Match against the whole field, so a search that happens to yield zero
// rows never clears a valid selection. A removed lane can hide its picker.
function currentFilters(field:LiveField,filters:typeof defaults){
 const {rows}=field;
 const lane=filters.lane&&rows.some(row=>row.lane)&&rows.some(row=>keyOf(row.laneId)===filters.lane)?filters.lane:'';
 const group=filters.group&&rows.some(row=>keyOf(row.groupId)===filters.group)?filters.group:'';
 const division=filters.division&&rows.some(row=>keyOf(row.divisionKey||null)===filters.division)?filters.division:'';
 const state=(filters.state==='arrivals'&&!field.trackArrivals||
  filters.state==='delayed'&&!field.rounds.some(r=>r.id===field.roundId&&r.status==='open'))?'':filters.state;
 return lane===filters.lane&&group===filters.group&&division===filters.division&&state===filters.state?
  filters:{...filters,lane,group,division,state};
}
function filterRows(rows:LiveRow[],filters:typeof defaults){
 const query=filters.term.trim().toLocaleLowerCase();
 return rows.filter(r=>(!query||[r.name,r.number].some(item=>item.toLocaleLowerCase().includes(query)))&&
  (!filters.lane||filters.lane===keyOf(r.laneId))&&(!filters.group||filters.group===keyOf(r.groupId))&&
  (!filters.division||filters.division===keyOf(r.divisionKey||null))&&stateMatches(r,filters.state));
}
function clock(value:string|number){return new Date(value).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});}
function compare(a:LiveRow,b:LiveRow,sort:Column,descending:boolean){
 const x=a[sort],y=b[sort];
 const byName=collator.compare(a.name,b.name)||a.id.localeCompare(b.id);
 if(x===null||y===null)return x===y?byName:x===null?1:-1;
 const difference=typeof x==='number'&&typeof y==='number'?x-y:collator.compare(String(x),String(y));
 return (descending?-difference:difference)||byName;
}
export function LiveScoring(props:LiveProps&{initialRound?:string}){
 const {data,eventId,onDenied}=props;
 const live=useLiveEvent(data,eventId,onDenied,props.initialRound);
 const {field,choice,anchor,body}=live;
 const [selectedFilters,setFilters]=useState(defaults),[sort,setSort]=useState<Column>('group'),[descending,reverse]=useState(false);
 const [showFilters,toggle]=useState(false),[stale,markStale]=useState(false);
 const filters=field?currentFilters(field,selectedFilters):selectedFilters;
 useLayoutEffect(()=>{if(filters!==selectedFilters)setFilters(filters);},[filters,selectedFilters]);
 const set=(key:keyof typeof defaults,value:string)=>setFilters(old=>({...old,[key]:value}));
 // Age the scores from the last successful update. A device that slept can hold
 // old totals long before its first refresh fails.
 useEffect(()=>{
  markStale(false);if(!live.failedSince)return;
  const timer=window.setTimeout(()=>markStale(true),Math.max(0,120000-(Date.now()-live.updated)));
  return ()=>window.clearTimeout(timer);
 },[live.failedSince,live.updated]);
 useLayoutEffect(()=>{
  const held=anchor.current,container=body.current;
  anchor.current=null;
  if(!held?.length||!container)return;
  const rendered=new Map([...container.querySelectorAll<HTMLElement>('[data-live-entry]')].map(r=>[r.dataset.liveEntry,r]));
  for(const {key,offset} of held){
   const row=rendered.get(key);
   if(!row)continue;
   container.scrollTop+=row.getBoundingClientRect().top-container.getBoundingClientRect().top-offset;
   break;
  }
 },[field]);
 function sortBy(key:Column){
  reverse(key===sort?!descending:key==='total'||key==='receivedAt'||key==='complete');setSort(key);
 }
 const sortButton=(key:Column,label:string)=><button type="button" onClick={()=>sortBy(key)}>{label}
  {sort===key&&(descending?<ArrowDown aria-hidden size={14}/>:<ArrowUp aria-hidden size={14}/>)}</button>;
 if(!field)return <section aria-label="Live scoring"><h2>Live scoring</h2>
  {live.error?<div role="alert">{live.error} <button type="button" className="btn" onClick={live.refreshField}>Retry</button></div>:<p role="status">Loading scores…</p>}
 </section>;
 const rows=field.rows,selected=rows.find(row=>row.id===choice.entryId);
 const filtered=filterRows(rows,filters).sort((a,b)=>compare(a,b,sort,descending));
 const visible=selected&&filtered.includes(selected);
 const open=field.rounds.find(round=>round.id===field.roundId)?.status==='open';
 const trackingArrival=field.trackArrivals;
 const alerts=[
  ['arrivals',issueNames.arrivals,trackingArrival?rows.filter(r=>!r.arrived).length:0],
  ['alerts',issueNames.alerts,rows.filter(hasAlert).length],
  ['delayed',issueNames.delayed,open?rows.filter(delayed).length:0]
 ] as const;
 const applied=Object.values(filters).some(Boolean);
 const picked=filterNames(rows,filters);
 const count=rows.length+' '+(rows.length===1?'entry':'entries');
 return <section className="live-scoring" aria-label="Live scoring">
  <header className="live-title">
   <h2>Live scoring</h2>
   <p>{applied?filtered.length+' of '+count:count} · Updated {clock(live.updated)}</p>
   <button type="button" className="btn" aria-label="Refresh scores" disabled={live.busy} onClick={live.refreshField}><RefreshCw size={17}/></button>
  </header>
  <HoldNotice hold={field.hold}/>
  <span className="live-sr" role="status">{live.message}</span>
  {stale&&<p className="notice" role="alert">Showing scores from {clock(live.updated)}. Trying to reconnect.</p>}
  <div className="live-pick">
   <label>Round<select value={field.roundId} onChange={e=>{setFilters(defaults);live.chooseRound(e.target.value);}}>
    {field.rounds.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}
   </select></label>
   <label>Archer<input type="search" aria-label="Find an archer" value={filters.term} placeholder="Search" onChange={e=>set('term',e.target.value)}/></label>
   <button type="button" className="btn live-toggle" aria-expanded={showFilters} onClick={()=>toggle(!showFilters)}><SlidersHorizontal size={16}/><span>Filters{picked.length>0&&' · '+picked.slice(0,2).join(', ')}</span>{picked.length>2&&' +'+(picked.length-2)}</button>
   <div className={'live-filters'+(showFilters?' expanded':'')}>
    <label>Group<select value={filters.group} onChange={e=>set('group',e.target.value)}><option value="">All groups</option>{options(rows,'groupId','group')}</select></label>
    {rows.some(row=>row.lane)&&<label>Lane<select value={filters.lane} onChange={e=>set('lane',e.target.value)}><option value="">All lanes</option>{options(rows,'laneId','lane')}</select></label>}
    <label>Division<select value={filters.division} onChange={e=>set('division',e.target.value)}><option value="">All divisions</option>{options(rows,'divisionKey','division')}</select></label>
    <label>Status<select value={filters.state} onChange={e=>set('state',e.target.value)}><option value="">All records</option>
     {Object.entries(stateNames).map(([key,name])=><option key={key} value={key}>{name}</option>)}
     {alerts.filter(([key])=>(key!=='arrivals'||trackingArrival)&&(key!=='delayed'||open)).map(([key,name])=><option key={key} value={key}>{key==='alerts'?'All issues':name}</option>)}
    </select></label>
    <label className="live-sort">Sort by<select value={sort} onChange={e=>sortBy(e.target.value as Column)}>{columns.map(([key,name])=><option key={key} value={key}>{name}</option>)}</select></label>
    <button type="button" className="btn live-sort" onClick={()=>reverse(!descending)}>{descending?'Descending':'Ascending'}</button>
   </div>
  </div>
  <div className="live-alerts">
   {alerts.map(([key,name,n])=>n>0&&<button type="button" key={key} aria-pressed={filters.state===key} onClick={()=>set('state',filters.state===key?'':key)}>{name} · {n}</button>)}
   {applied&&alerts.some(([,,n])=>n>0)&&<span>Alerts count the whole event.</span>}
   {applied&&<button type="button" onClick={()=>setFilters(defaults)}>Clear filters</button>}
  </div>
  {!rows.length?<p>No accepted archers yet.</p>:!filtered.length?<p>No archers match these filters.</p>:<>
   <div className="live-scroll" ref={body} role="region" aria-label="Live scores" tabIndex={0}>
    <table><thead><tr>{columns.map(([key,name])=><th key={key} scope="col" aria-sort={sort===key?descending?'descending':'ascending':'none'}>{sortButton(key,name)}</th>)}</tr></thead>
     <tbody>{filtered.map(row=>{
      const chosen=selected===row;
      return <tr key={row.id} data-live-entry={row.id} className={[chosen?'selected':'',live.changes.includes(row.id)?'recent':''].join(' ')}
       onClick={()=>live.openEntry(chosen?'':row.id)}>
       <td data-label="Group">{row.group??'—'}{row.lane&&<small>{row.lane}</small>}{row.assignmentIssue&&<small className="live-alert-text">Check assignment</small>}</td>
       <th scope="row"><button type="button" aria-expanded={chosen} aria-label={'Inspect '+row.name+' '+row.number}>
        {row.name}{chosen?<ChevronUp size={15}/>:<ChevronDown size={15}/>}</button>
        <small>{[row.number&&'#'+row.number,trackingArrival&&!row.arrived&&'Awaiting arrival',row.equipmentReview&&'Check equipment'].filter(Boolean).join(' · ')}</small>
       </th>
       <td data-label="Division">{row.division||'—'}<small>{row.bow}</small></td>
       <td data-label="Distance">{row.distance??'—'}</td>
       <td data-label="Ends">{row.complete}/{row.ends}</td>
       <td data-label="Total"><strong>{row.total??'—'}</strong></td>
       <td data-label="Record" className={hasAlert(row)||row.state==='provisional'?'live-alert-text':''}>{stateNames[row.state]}<small>{row.policy==='double'?'Double':'Single'}</small></td>
       <td data-label="Last score">{row.receivedAt?clock(row.receivedAt):'—'}{open&&delayed(row)&&<small>15+ min ago</small>}</td>
      </tr>;
     })}</tbody>
    </table>
   </div>
  </>}
  {selected&&!visible&&<div className="live-outside">
   <span>{selected.name} is outside your filters.</span>
   <button type="button" className="btn" onClick={()=>live.openEntry('')}>Close details</button>
  </div>}
  {selected&&(live.error&&field.selected?.id!==selected.id?
   <div role="alert">{live.error} <button type="button" className="btn" onClick={live.refreshField}>Retry</button></div>:
   <LiveRecords {...props} key={selected.id} row={selected} field={field} refreshField={live.refreshField} stale={!!live.failedSince}/>)}
 </section>;
}
