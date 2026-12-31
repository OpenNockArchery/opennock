import {calendarDate} from '../labels';
import {useMemo,useRef,useState} from 'react';
import type {Bootstrap,Preset} from '../../domain/types';
import {defaultAnalysisMetrics,validateAnalysisMetrics,type AnalysisMetrics} from '../../domain/analysis';
import {evaluateComparisonView,type ComparisonRound,type ComparisonRoundRef,type ComparisonViewDefinition as Definition} from '../../domain/cohorts';
import {contextId,type SeasonSelection,type SeasonHistory} from '../../domain/season';
import type {Vault} from '../persistence';
import {ComparisonWorksheet,roundIdentity,setupDescription} from './ComparisonWorksheet';
import {MetricEditor} from './ComparisonSettings';

export type ComparisonScope=SeasonSelection&{archerId:string};
type Props={
 data:Bootstrap;vault:Vault;history:SeasonHistory|null;scope?:ComparisonScope;
 onReview:(row:ComparisonRound)=>void;
};
type Preferences={metrics:AnalysisMetrics;rounds:ComparisonRoundRef[];includeProvisional:boolean};
export function PracticeComparison({history,scope,...props}:Props){
 const setup=history?.rows.find(r=>r.setup&&contextId(r.setup)===scope?.setup)?.setup;
 const preset=setup&&props.data.presets.find(p=>p.id===setup.presetId&&p.version===setup.presetVersion);
 return <section className="panel comparison-individual" aria-label="Individual practice comparison" id="practice-comparison" tabIndex={-1}>
  <div className="comparison-title"><h2>{history?.person.name&&history.person.name+' · '}Practice comparison</h2>
   <a href="#progress-overview">Season and setup</a></div>
  {!history?<p>Waiting for both scorers to finish this round.</p>:
   !setup||!preset||!scope||history.person.id!==scope.archerId?<p>Choose a season and recorded setup in Progress to compare rounds.</p>:
   <RoundChoice key={JSON.stringify([props.data.siteId,props.data.generation,props.data.user.id,scope])}
    {...props} history={history} scope={scope} setup={setup} preset={preset}/>}
 </section>;
}

function RoundChoice({history,scope,setup,preset,data,vault,onReview}:Props&{history:SeasonHistory;scope:ComparisonScope;setup:Definition['setup'];preset:Preset}){
 const archerId=history.person.id;
 const key='personal-comparison:'+JSON.stringify([data.siteId,data.generation,data.user.id,archerId,scope.from,scope.through,scope.setup,scope.mode]);
 const [preferences,setPreferences]=useState<Preferences>(()=>{
  const prior=vault.readDraft<Preferences>(key);
  return prior&&Array.isArray(prior.rounds)&&!validateAnalysisMetrics(prior.metrics,preset).length?prior:
   {metrics:defaultAnalysisMetrics(preset),rounds:[],includeProvisional:false};
 });
 const [choosing,setChoosing]=useState(!preferences.rounds.length),[problem,setProblem]=useState(false),sequence=useRef(0);
 const patch=(change:Partial<Preferences>)=>{
  const updated={...preferences,...change},turn=++sequence.current;
  setPreferences(updated);setProblem(false);
  if(!validateAnalysisMetrics(updated.metrics,preset).length)void vault.saveDraft(key,updated).catch(()=>{if(turn===sequence.current)setProblem(true);});
 };
 const {rounds,metrics,includeProvisional}=preferences;
 const filters:Definition=useMemo(()=>({
  population:{kind:'archers',archerIds:[archerId]},from:scope.from,to:scope.through,setup,metrics,
  includeProvisional,doubleOnly:scope.mode==='double',selection:{kind:'matching'},
  display:{sort:'date-desc',tab:'rounds',columns:['total','status','coverage']},
 }),[archerId,scope,setup,metrics,includeProvisional]);
 const definition:Definition=useMemo(()=>({...filters,selection:{kind:'explicit',rounds}}),[filters,rounds]);
 const access=useMemo(()=>({archerIds:[archerId],cohortIds:[]}),[archerId]);
 const result=useMemo(()=>evaluateComparisonView(definition,data,access),[definition,data,access]);
 const candidates=useMemo(()=>choosing?evaluateComparisonView(filters,data,access):null,[choosing,filters,data,access]);
 const selected=new Set(rounds.map(roundIdentity));
 const toggle=(r:ComparisonRound)=>{
  const {eventId,roundId,entryId}=r;
  patch({rounds:selected.has(r.id)?rounds.filter(x=>roundIdentity(x)!==r.id):[...rounds,{eventId,roundId,entryId}]});
 };
 const absent=result.excluded.filter(r=>selected.has(r.id));
 return <>
  <p className="comparison-context">{setupDescription(data,setup)} · {scope.from} – {scope.through}{scope.mode==='double'?' · Double scoring only':''}</p>
  <div className="comparison-toolbar">
   <button className="btn" aria-expanded={choosing} onClick={()=>setChoosing(!choosing)}>{choosing?'Close round selection':'Choose rounds'}</button>
   <span>{rounds.length} selected · {result.included.length} included</span>
   {!!rounds.length&&<button onClick={()=>{patch({rounds:[]});setChoosing(true);}}>Clear selection</button>}
  </div>
  {problem&&<p role="alert">Could not remember these choices on this device. Your scores are unchanged.</p>}
  {result.issues.map(issue=><p role="alert" className="notice" key={issue}>{issue}</p>)}
  {candidates&&<section className="comparison-picker" aria-label="Choose individual rounds">
   <h3>Choose rounds</h3>
   <p>Only rounds you select are compared. The selection stays on this device.</p>
   {scope.mode!=='double'&&<label className="comparison-check"><input type="checkbox" checked={includeProvisional} onChange={e=>patch({includeProvisional:e.target.checked})}/>Include complete provisional records</label>}
   <div className="comparison-choices">
    {(['practice','competition'] as const).map(type=>{
     const matches=candidates.included.filter(r=>r.environment===type);
     return <section key={type} aria-label={type==='practice'?'Practice rounds':'Competition rounds'}>
      <h4>{type==='practice'?'Practice':'Competition'}</h4>
      {matches.length===0&&<p>No qualifying rounds in this setup</p>}
      {matches.map(r=><button aria-pressed={selected.has(r.id)} key={r.id} disabled={!selected.has(r.id)&&selected.size>=2000} onClick={()=>toggle(r)}>
       <span>{calendarDate(r.date)} · {r.eventName} · {r.roundName}<small>{r.provisional?'Provisional':'Complete'} · {r.analysis.knownArrows} arrows · {history.rows.find(h=>h.id===r.id)?.policy==='double'?'Double scoring':'Single record'}</small></span>
       <strong>{r.analysis.total}</strong>
      </button>)}
     </section>;
    })}
   </div>
   {(!!candidates.excluded.length||!!candidates.active.length)&&<details>
    <summary>Other rounds · {candidates.excluded.length+candidates.active.length}</summary>
    {candidates.active.map(r=><p key={r.id}>{calendarDate(r.date)} · {r.eventName} · {r.roundName} · In progress</p>)}
    {candidates.excluded.map(r=>{
     const record=history.rows.find(h=>h.id===r.id);
     return <p key={r.id}>{record?.occurredOn?calendarDate(record.occurredOn):'Date unknown'} · {record?.eventName} · {record?.roundName} · {r.reason}</p>;
    })}
   </details>}
   <button className="btn primary" disabled={!rounds.length||result.status==='invalid'} onClick={()=>setChoosing(false)}>Compare selected rounds</button>
  </section>}
  {!!absent.length&&<div role="status" className="notice">
   {absent.map(r=><p key={r.id}>{history.rows.find(h=>h.id===r.id)?.roundName??'Selected round'} · {r.reason} <button onClick={()=>patch({rounds:rounds.filter(x=>roundIdentity(x)!==r.id)})}>Remove from selection</button></p>)}
  </div>}
  {result.active.map(r=><p key={r.id} className="notice">{r.eventName} · {r.roundName} is now incomplete and is excluded.</p>)}
  {!!rounds.length&&result.status==='ready'&&<ComparisonWorksheet individual data={data} result={result} definition={definition} population={history.person.name} onReview={onReview}/>}
  <MetricEditor metrics={metrics} preset={preset} onChange={metrics=>patch({metrics})}/>
 </>;
}
