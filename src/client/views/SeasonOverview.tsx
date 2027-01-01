import {calendarDate,noteReaders,shortDate} from '../labels';
import {shootingPlace} from '../shooting-place';
import {useEffect,useMemo,useRef,useState} from 'react';
import {ChevronLeft,ChevronRight,X} from 'lucide-react';
import {type Bootstrap,roundIdOf,type ScoreEnd} from '../../domain/types';
import {initialSeason,progressRestricted,type SeasonHistory,selectSeason,validSeason,yearRange,type SeasonReport,type SeasonRound,type SeasonSelection} from '../../domain/season';
import type {ProgressRecord,ProgressSetup} from '../../domain/coaching';
import {ArrowOrderButtons,OriginalCard,arrowText,coachingSource,orderOptions,shotOrderLabel,sourceLabel,viewArrows,type ArrowOrder} from './CoachingOrder';
import {entryResult} from '../../domain/scoring';
import {findRound,roundPreset} from '../../domain/rounds';
import {scoreContext} from '../../domain/assignments';
import {Field} from './shared';
import type {Vault} from '../persistence';
import './SeasonOverview.css';

const contextLabel=(c:NonNullable<SeasonReport['context']>)=>[c.setup.distance+' '+c.setup.unit,c.setup.bow,c.setup.face,c.format.ends*c.format.arrowsPerEnd+' arrows'].join(' · ');
const policyName=(r:ProgressRecord)=>r.policy==='double'?'Double scoring':r.policy==='single'?'Single record':'Policy unknown';
const modeLabel=(r:SeasonRound)=>[r.environment==='competition'?'Official competition':'Practice',policyName(r)].join(' · ');
type Props={onSeason:(scope:(SeasonSelection&{archerId:string})|undefined)=>void;data:Bootstrap;history:SeasonHistory|null;archerId:string;vault:Vault;openRound:(record:ProgressRecord,end?:number)=>void;goals:(id?:string,setup?:ProgressSetup)=>void};

export function SeasonOverview({onSeason,data,archerId,vault,openRound,goals,history}:Props){
 const key='progress-season:'+JSON.stringify([data.siteId,data.generation,data.user.id,archerId]);
 const [choice,setChoice]=useState<SeasonSelection|undefined>(()=>{
  const saved=vault.readDraft<SeasonSelection>(key);
  if(saved&&validSeason(saved))return saved;
 });
 const [custom,setCustom]=useState(false),[saveError,setSaveError]=useState(false),turn=useRef(0);
 const [card,setCard]=useState('');
 const selected=useMemo(()=>choice??(history?initialSeason(history):undefined),[choice,history]);
 const result=useMemo(()=>history&&selected?selectSeason(data,history,selected):null,[data,history,selected]);
 // A correction or an inbound score for a different setup must not switch
 // the context underneath someone reading this chart.
 useEffect(()=>{
  if(selected&&!selected.setup&&result?.key)setChoice({...selected,setup:result.key});
 },[result?.key,selected]);
 useEffect(()=>{
  onSeason(selected&&result?.key?{archerId,from:selected.from,through:selected.through,mode:selected.mode,setup:result.key}:undefined);
 },[archerId,selected?.from,selected?.through,selected?.mode,result?.key,onSeason]);
 if(!history||!selected)return progressRestricted(data,archerId)
  ?<section className="panel"><h2>Season unavailable</h2><p className="notice">Season scores will return when both scores are in.</p></section>:null;
 const current=history.years.find(year=>yearRange(year).from===selected.from&&yearRange(year).through===selected.through);
 const change=(patch:Partial<SeasonSelection>)=>{
  const next={...selected,...patch},version=++turn.current;
  setCard('');setSaveError(false);
  if(validSeason(next)){
   if(history&&!next.setup)next.setup=selectSeason(data,history,next)?.key??'';
   void vault.saveDraft(key,next).catch(()=>{if(version===turn.current)setSaveError(true);});
  }
  setChoice(next);
 };
 const {included=[],context,last,best,note}=result??{};
 const record=included.find(x=>x.id===card);
 const noteRow=note&&history.rows.find(r=>r.entryId===note.entryId&&r.eventId===note.eventId&&r.roundId===roundIdOf(note));
 const years=[...new Set([...history.years,Number(selected.from.slice(0,4))])].filter(Boolean).sort((a,b)=>b-a);
 const scope=[selected.from,selected.through,selected.mode,result?.key].join('/');
 return <section aria-label="Season progress" className="panel season">
  <header className="season-filters">
   <Field label="Season"><select value={custom||!current?'custom':String(current)} onChange={e=>{
    if(e.target.value==='custom')setCustom(true);
    else{setCustom(false);change({...yearRange(Number(e.target.value)),setup:''});}
   }}>
    {years.map(year=><option value={year} key={year}>{year} season</option>)}
    <option value="custom">Custom dates</option>
   </select></Field>
   <Field label="Shooting setup"><select value={result?.key??''} disabled={!result||!result.contexts.size&&!selected.setup} onChange={e=>change({setup:e.target.value})}>
    {!context&&<option value={selected.setup}>{selected.setup?'Setup unavailable':'No setup recorded'}</option>}
    {Array.from(result?.contexts??[],([id,c])=><option key={id} value={id}>{contextLabel(c)} · {c.format.name} v{c.setup.presetVersion}</option>)}
   </select></Field>
   <Field label="Scoring mode"><select value={selected.mode} onChange={e=>change({mode:e.target.value as SeasonSelection['mode']})}>
    <option value="all">All</option><option value="double">Double scoring only</option>
   </select></Field>
  </header>
  {(custom||!current)&&<div className="season-dates">
   <Field label="Season starts"><input type="date" value={selected.from} onChange={e=>change({from:e.target.value,setup:''})}/></Field>
   <Field label="Season ends"><input type="date" value={selected.through} onChange={e=>change({through:e.target.value,setup:''})}/></Field>
  </div>}
  {saveError&&<p role="alert">Couldn’t save these filters on this device.</p>}
  {!result?<p role="alert" className="notice">Choose a start date, then an end date on or after it.</p>:
   <div className="season-content">
    <section className="season-trend">
     <div className="season-context"><div><h2>{context?contextLabel(context):'Score history'}</h2>
      <p>{context?context.format.name+' · v'+context.setup.presetVersion+' · '+context.format.ends+' ends × '+context.format.arrowsPerEnd:'Completed practices and published competitions'}</p></div>
      {best&&<div className="season-best"><small>Season best</small><strong>{best.achievement.value} / {best.format.maximum}</strong></div>}
     </div>
     {context?.setup.face==='Not specified'&&<p className="hint">Compare this round only with others that have no target face listed.</p>}
     {included.length?<Trend key={scope} rows={included} open={openRound}/>:<div className="season-empty">
      <h3>No qualifying scores</h3>
      <p>{selected.mode==='double'?'Only rounds with two matching records count here.':'Finish a practice or publish competition results to see scores here.'}</p>
      {selected.setup&&!context&&<button onClick={()=>change({setup:''})}>Show available setups</button>}
     </div>}
     {last&&<div className="season-latest">
      <div><small>Latest completed round · {shortDate(last.occurredOn)}</small><strong>{last.achievement.value} / {last.format.maximum}</strong><span>{modeLabel(last)}</span></div>
      <div><button onClick={()=>openRound(last)}>Round review <ChevronRight size={16}/></button>
       <button onClick={()=>setCard(last.id)}>View scorecard <ChevronRight size={16}/></button></div>
     </div>}
     <details className="season-ledger"><summary>Round history · {included.length} included · {result.excluded.length} excluded</summary>
      <p className="muted">Complete practices and published competition results count.</p>
      <p className="hint">Switch setups to see another bow or distance.</p>
      {included.slice().reverse().map(r=><article key={r.id}>
       <div><strong>{calendarDate(r.occurredOn)} · {r.eventName} · {r.roundName}</strong><p>{modeLabel(r)} · {r.completeEnds} of {r.format.ends} ends</p></div>
       <button onClick={()=>setCard(r.id)}>{r.achievement.value} pts · Scorecard</button>
      </article>)}
      {result.excluded.map(({row,reason})=><article key={row.id}>
       <div><strong>{row.occurredOn?calendarDate(row.occurredOn):'Date unknown'} · {row.eventName} · {row.roundName}</strong><p>{reason}</p>
        {row.completeEnds!==null&&row.format&&<small>{row.completeEnds} of {row.format.ends} ends</small>}</div>
       {row.roundId&&row.format&&row.policy&&<button onClick={()=>openRound(row)}>Review round</button>}
      </article>)}
     </details>
    </section>
    <aside aria-label="Season goals" className="season-goals">
     <h2>Season goals</h2>
     {!result.goals.length&&<p className="muted">Set a target or track a routine.</p>}
     {result.goals.map(({goal,value,preview,count})=>{
      const score=goal.type==='score',unit=goal.unit??'points';
      const description=value===null?'Nothing counted yet':score?value<goal.target?(goal.target-value)+' points below goal':value===goal.target?'Goal reached':(value-goal.target)+' points above goal':value+' of '+goal.target+' complete';
      return <section className="season-goal" key={goal.id}>
       <h3>{goal.text||(score?'Score goal':goal.type==='activity'?'Practice goal':'Process goal')}</h3>
       <p>{goal.target} {unit} · Due {calendarDate(goal.due)}</p>
       <strong>{description}</strong>
       {value!==null&&<progress value={Math.max(0,Math.min(value,goal.target))} max={goal.target} aria-label={goal.text||goal.type+' goal'}/>}
       <small>{preview?'Double-only preview':score&&goal.criteria?.doubleOnly?'Double scoring only':score?'Eligible scores':'Logged activity'} · {count} {score?(count===1?'round':'rounds'):(count===1?'entry':'entries')} from {goal.startsOn?calendarDate(goal.startsOn):'start'}</small>
       <button onClick={()=>goals(goal.id)}>Review goal <ChevronRight size={15}/></button>
      </section>;
     })}
     {note&&noteRow&&<div className="season-note"><small>{note.kind==='reflection'?'Reflection':note.kind==='trigger'?'Trigger note':'Observation'} · {note.authorName} · {noteReaders(note)}</small><p>{note.text}</p>
      <button onClick={()=>openRound(noteRow,note.end??1)}>Open {note.end?'end '+note.end:'round'} <ChevronRight size={15}/></button></div>}
     <button className="btn" onClick={()=>goals(undefined,context?.setup)}>Edit goals</button>
    </aside>
   </div>}
  {record&&<HistoryCard key={record.id} data={data} row={record} close={()=>setCard('')} open={n=>{setCard('');openRound(record,n);}}/>}
 </section>;
}

// The plot connects successive attempts. Axes show actual dates, values and
// sample count. Button positions are derived from the raw, unrounded totals.
function Trend({rows,open}:{rows:SeasonRound[];open:(r:SeasonRound)=>void}){
 const [start,setStart]=useState<number|null>(null),root=useRef<HTMLDivElement>(null);
 const [size,setSize]=useState(6);
 useEffect(()=>{
  const el=root.current;if(!el)return;
  const watch=new ResizeObserver(([entry])=>setSize(Math.max(2,Math.min(8,Math.floor((entry.contentRect.width-40)/58)))));
  watch.observe(el);return ()=>watch.disconnect();
 },[]);
 const from=Math.max(0,Math.min(start??rows.length-size,rows.length-size)),visible=rows.slice(from,from+size);
 const scores=visible.map(r=>r.achievement.value);
 // Size the scale once for the whole selection, even on phones that only
 // show a few points per page. Round outwards to readable tick intervals.
 const all=rows.map(r=>r.achievement.value),lo=Math.min(...all),hi=Math.max(...all);
 const spacing=Math.max(1,(hi-lo)/2),unit=10**Math.floor(Math.log10(spacing));
 const step=([1,2,5,10].find(n=>n*unit>=spacing)??10)*unit;
 let bottom=Math.floor(lo/step)*step,upper=Math.ceil(hi/step)*step;
 if(upper-bottom<2*step){
  if(bottom>0)bottom-=step;
  upper=Math.max(upper,bottom+2*step);
 }
 const ticks=Array.from({length:(upper-bottom)/step+1},(_,i)=>upper-i*step);
 const x=(i:number)=>100*(i+.5)/visible.length,y=(v:number)=>100*(upper-v)/(upper-bottom);
 return <div className="season-chart" ref={root} role="group" aria-label="Score history">
  <div className="season-chart-title"><span>Score history · {from+1}–{from+visible.length} of {rows.length}</span>
   {size<rows.length&&<div><button aria-label="Earlier scores" disabled={!from} onClick={()=>setStart(Math.max(0,from-size))}><ChevronLeft size={17}/></button><button aria-label="Later scores" disabled={from+size>=rows.length} onClick={()=>setStart(from+size>=rows.length-size?null:from+size)}><ChevronRight size={17}/></button></div>}
  </div>
  <div className="season-plot" style={{marginLeft:(Math.max(String(upper).length,String(bottom).length)*.57+.85)+'rem'}}>
   {ticks.map(value=><div aria-hidden="true" key={value} className="season-tick" style={{top:y(value)+'%'}}><span>{value}</span></div>)}
   <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none"><polyline points={scores.map((value,i)=>[x(i),y(value)].join(',')).join(' ')} fill="none" stroke="currentColor" strokeWidth="2.5" vectorEffect="non-scaling-stroke"/></svg>
   {visible.map((row,i)=><div className="season-point" key={row.id} style={{left:x(i)+'%'}}>
    <button title={row.eventName+' · '+row.roundName} aria-label={'Review '+row.occurredOn+' · '+row.eventName+' · '+row.roundName+' · '+scores[i]+' points'} style={{top:y(scores[i])+'%'}} onClick={()=>open(row)}>
     <strong>{scores[i]}</strong><i aria-hidden="true"/>
    </button>
    <span>{shortDate(row.occurredOn)}</span>
   </div>)}
  </div>
 </div>;
}

export function HistoryCard({row,data,open,close}:{row:SeasonRound;data:Bootstrap;open:(end:number)=>void;close:()=>void}){
 const ref=useRef<HTMLDialogElement>(null);
 const [arrowOrder,setArrowOrder]=useState<ArrowOrder>('low'),[keeper,setKeeper]=useState<'A'|'B'|'canonical'>('canonical');
 const entry=data.entries.find(e=>e.eventId===row.eventId&&e.id===row.entryId);
 const round=findRound(data,row),preset=round&&roundPreset(data,round);
 useEffect(()=>{const element=ref.current;if(!element)return;element.showModal();return ()=>element.close();},[]);
 if(!entry||!round||!preset)return null;
 const result=entryResult(entry,data.scores,preset,row.policy!,row.roundId);
 const records=result.ends.flatMap(e=>[e.score,e.partner]).filter((s):s is ScoreEnd=>!!s);
 const slots=[...new Set(records.map(r=>r.slot))];
 const ends=result.ends.map(end=>{
  const record=keeper==='canonical'?end.score:[end.score,end.partner].find(r=>r?.slot===keeper);
  return {end,source:record?.receivedAt?coachingSource(record,data.evidence):undefined};
 });
 const order=orderOptions(ends.flatMap(row=>row.source?[row.source]:[]),arrowOrder);
 return <dialog className="history-card" aria-labelledby="history-card-title" ref={ref} onCancel={close}>
  <div className="row spread"><h2 id="history-card-title">{entry.name} · Scorecard</h2><button onClick={close} aria-label="Close scorecard"><X size={18}/></button></div>
  <p>{row.eventName} · {row.roundName} · {calendarDate(row.occurredOn)}</p>
  <p>{contextLabel({setup:row.setup,format:row.format})} · {modeLabel(row)}</p>
  <h3>{row.achievement.value} / {row.format.maximum}</h3>
  {slots.length>1&&<Field label="Scorecard record"><select value={keeper} onChange={e=>setKeeper(e.target.value as typeof keeper)}>
   <option value="canonical">Scoring record</option>{slots.map(slot=><option key={slot} value={slot}>Record {slot}</option>)}
  </select></Field>}
  <ArrowOrderButtons name="Scorecard order" control={order} choose={setArrowOrder}/>
  {ends.map(({end,source})=>{
   if(!source)return <p key={end.end}>End {end.end} · Selected record unavailable</p>;
   const {record}=source,context=scoreContext(data,record),arrows=viewArrows(source,preset,order.value);
   return <article key={end.end}>
    <button className="history-end" aria-label={'Review end '+end.end} onClick={()=>open(end.end)}>
     <span>{end.end}</span><strong>{arrowText(arrows.marks)}</strong><strong>{end.total}</strong>
    </button>
    {arrows.unavailable&&<small>{arrows.label} · {arrows.unavailable}</small>}
    <p>{record.slot} · {record.keeperName} · {sourceLabel(record)} · Version {record.revision}</p>
    <small>{shotOrderLabel(record)}</small>
    {context.status==='resolved'&&<small>{shootingPlace(data,context.visit)} · {context.setup.distance} {context.setup.unit} · {context.setup.face}</small>}
    <OriginalCard source={source}/>
   </article>;
  })}
 </dialog>;
}
