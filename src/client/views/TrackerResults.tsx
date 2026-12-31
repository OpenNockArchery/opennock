import {calendarDate} from '../labels';
import {useRef,useState} from 'react';
import {evaluateGoal} from '../../domain/coaching';
import type {ComparisonViewDefinition as Definition,ComparisonViewResult as Result,ComparisonRound} from '../../domain/cohorts';
import {contextId,progressRestricted} from '../../domain/season';
import {roundIdOf,type Bootstrap} from '../../domain/types';
import {entryResult} from '../../domain/scoring';
import {findRound,roundPolicy,roundPreset} from '../../domain/rounds';
import {ComparisonWorksheet,decimal,gapLabel,signed,setupDescription} from './ComparisonWorksheet';
import {Field,dateTime} from './shared';
import {useDelayedNotice} from '../DeviceButton';
import type {ReviewFreshness} from './RoundReview';

export type Navigation={
 onOpenRound:(round:{archerId:string;entryId:string;roundId:string},end?:number,destination?:'round-review'|'round-notes'|'end-detail')=>void;
 onOpenArcher:(id:string)=>void;
 freshness?:ReviewFreshness;
};
type Props=Navigation&{
 data:Bootstrap;definition:Definition;result:Result;population:string;disabled:boolean;waiting?:boolean;selectedArcherId:string;
 display:(options:Definition['display'])=>void;
};
type Column=Definition['display']['columns'][number];
const columnsFor=({metrics:m}:Definition):[Column,string][]=>[['total','Total'],['arrowMean','Mean arrow'],['rings','Top ring / X / miss'],['halves','Second half minus first half'],['positions',`Shot ${m.laterPosition} minus shot ${m.earlierPosition}`],['recovery','Recovery'],['status','Status'],['coverage','Order coverage'],['notes','Notes']];
const count=(n:number,name:string)=>n+' '+name+(n===1?'':'s');
const number=(value:number|null,def:Definition)=>decimal(value,def.metrics.precision);
function practiceChange(rows:ComparisonRound[]){
 const practice=rows.filter(r=>r.environment==='practice').sort((a,b)=>b.date.localeCompare(a.date));
 if(practice.length<2)return null;
 // The declared date has day precision. Do not invent a sequence for ties.
 if(practice[0].date===practice[1].date||practice[1].date===practice[2]?.date)return null;
 const latest=practice[0].analysis.total,prior=practice[1].analysis.total;
 return {prior,latest,difference:latest-prior};
}
function ArcherGoals({data,archerId,definition:d}:Pick<Props,'data'|'definition'>&{archerId:string}){
 if(progressRestricted(data,archerId))return <>Waiting for both scores.</>;
 const goals=data.goals.filter(g=>g.archerId===archerId&&g.startsOn&&g.startsOn<=d.to&&g.due>=d.from&&
  (g.type!=='score'||g.criteria&&contextId(g.criteria)===contextId(d.setup)));
 if(!goals.length)return <span className="tracker-muted">No matching goals</span>;
 return <>{goals.map(goal=>{
  const progress=evaluateGoal(goal,data);
  return <div key={goal.id}><strong>{goal.target} {goal.unit??'points'}</strong>
   <small>{progress.value===null?'No eligible result':(progress.status==='achieved'?'Met · ':'')+(goal.type==='score'?'Best ':'')+progress.value}</small>
  </div>;
 })}</>;
}
function Archers({data,definition:d,result:r,onOpenArcher,onOpenRound,selectedArcherId}:Props){
 const preset=data.presets.find(p=>p.id===d.setup.presetId&&p.version===d.setup.presetVersion);
 const maximum=preset&&Math.max(...preset.marks.map(mark=>mark.points))*preset.ends*preset.arrowsPerEnd;
 const included=new Map<string,ComparisonRound[]>();
 for(const row of r.included){const group=included.get(row.archerId)??[];group.push(row);included.set(row.archerId,group);}
 return <>
  <table aria-label="Archers overview" className="tracker-archers">
   <thead><tr><th>Archer</th><th>Practice</th><th>Competition</th><th>Gap<small>{gapLabel}</small></th><th>Practice change</th><th>Season goal</th><th>Ordered ends</th></tr></thead>
   <tbody>{r.archers.map(a=>{
    const {practice,competition,difference}=a.comparison,rows=included.get(a.archerId)??[];
    const last=rows.reduce<ComparisonRound|undefined>((latest,row)=>!latest||row.date>latest.date?row:latest,undefined);
    const ordered=rows.reduce((n,row)=>n+row.analysis.orderCoverage.ends,0);
    const expected=rows.reduce((n,row)=>n+row.analysis.orderCoverage.expectedEnds,0);
    const trend=practiceChange(rows),live=r.active.filter(row=>row.archerId===a.archerId);
    return <tr key={a.archerId} aria-current={a.archerId===selectedArcherId?'true':undefined}>
     <th scope="row"><button onClick={()=>onOpenArcher(a.archerId)}>{a.name}</button>
      {live.length?<small>{count(live.length,'round')} in progress</small>:a.missingReason&&<small>{a.missingReason}</small>}
      {rows.some(row=>row.provisional)&&<small>Includes provisional scores</small>}
     </th>
     <td data-label="Practice">{number(practice.meanScore,d)}<small>{count(practice.rounds,'round')}</small></td>
     <td data-label="Competition">{number(competition.meanScore,d)}<small>{count(competition.rounds,'round')}</small></td>
     <td data-label={'Gap · '+gapLabel}>{signed(difference.meanScore,d.metrics.precision)}</td>
     <td data-label="Practice change">{trend?<>{trend.prior} → {trend.latest}<small>{signed(trend.difference,0)} points</small></>:<>—<small>{!practice.rounds?'No completed practice':practice.rounds<2?'One practice':'Same-day order unknown'}</small></>}</td>
     <td data-label="Season goal"><ArcherGoals data={data} definition={d} archerId={a.archerId}/></td>
     <td data-label="Ordered ends">{expected?ordered+' / '+expected:'—'}
      {last&&<button onClick={()=>onOpenRound(last)} aria-label={'Review '+a.name}>Review round</button>}
     </td>
    </tr>;
   })}</tbody>
  </table>
  <p className="tracker-muted">Practice and competition show mean scores{maximum?' out of '+maximum:''}. Gap is competition minus practice. Change compares the last two practices on distinct dates. Goals use their own dates and eligibility.</p>
 </>;
}

function ActiveRounds({data,result:r,onOpenRound,freshness}:Props){
 const delayed=useDelayedNotice(freshness?.interruptedSince??null);
 return <section className="tracker-active" aria-label="Live tracker">
  <h3>Rounds in progress</h3>
  {delayed&&<p role="status">Delivery is delayed. Showing the last received arrows.</p>}
  {!r.active.length&&<p className="tracker-muted">No rounds in progress for this selection.</p>}
  {r.active.map(row=>{
   const round=findRound(data,row),preset=round&&roundPreset(data,round);
   const entry=data.entries.find(e=>e.id===row.entryId&&e.eventId===row.eventId&&e.archerId===row.archerId);
   if(!round||!preset||!entry||data.coachingRestrictions?.some(s=>s.eventId===row.eventId&&s.roundId===row.roundId&&s.entryId===row.entryId))return null;
   const scores=data.scores.filter(s=>s.eventId===row.eventId&&roundIdOf(s)===row.roundId&&s.entryId===row.entryId&&s.receivedAt);
   const result=entryResult(entry,scores,preset,roundPolicy(round),round.id);
   const current=result.ends.find(e=>!e.complete&&e.received)??result.ends.find(e=>!e.complete);
   const last=scores.reduce<string|null>((value,s)=>!value||s.receivedAt>value?s.receivedAt:value,null);
   const end=current?.end??1,record=current?.score;
   return <article key={row.id}>
    <div><h4>{entry.name} · {row.environment} · End {end} incomplete</h4>
     <p>{calendarDate(row.date)} · {row.eventName} · {row.roundName}</p>
     <p>{record?.marks.length?'Received arrows '+record.marks.map(m=>m.symbol||'—').join(' · ')+' ('+record.marks.length+'/'+preset.arrowsPerEnd+')':'Waiting for arrows'} · {row.analysis.knownArrows}/{row.analysis.expectedArrows} arrows · {row.analysis.knownArrows?row.analysis.total+' points so far':'No total yet'} · {result.completeEnds}/{preset.ends} complete ends</p>
     <small>{record&&record.keeperName+' · '}{roundPolicy(round)==='double'?'Two records required':'Single record'} · Last received {dateTime(last)}</small>
    </div>
    <button onClick={()=>onOpenRound(row,end,'end-detail')}>Open end detail</button>
   </article>;
  })}
  {!!r.active.length&&<p className="tracker-muted">In-progress rounds stay outside completed benchmarks.</p>}
 </section>;
}

function RoundLog({data,definition:d,result:r,onOpenRound,onOpenArcher,display,disabled,focused,setFocused}:Props&{focused:string;setFocused:(id:string)=>void}){
 const details=useRef<HTMLElement>(null);
 const focusRound=(id:string)=>{
  setFocused(id);
  requestAnimationFrame(()=>{
   details.current?.focus({preventScroll:true});
   details.current?.scrollIntoView({block:'nearest'});
  });
 };
 const columns=columnsFor(d),active=r.included.find(row=>row.id===focused)??r.included[0],shown=columns.filter(([id])=>d.display.columns.includes(id));
 const person=(row:ComparisonRound)=>data.people.find(p=>p.id===row.archerId)?.name??'Archer';
 function measure(row:ComparisonRound,key:Column){
  const a=row.analysis;
  switch(key){
   case 'total':return a.total;
   case 'arrowMean':return number(a.arrowMean,d);
   case 'rings':return a.topRingCount+' / '+a.xCount+' / '+a.missCount;
   case 'halves':return signed(a.halves.difference,d.metrics.precision)+(a.halves.difference!==null&&a.halves.unit==='points per end'?' / end':'');
   case 'positions':return <>{signed(a.pairedPosition.difference,d.metrics.precision)}<small>{a.pairedPosition.pairs} pairs</small></>;
   case 'recovery':return <>{a.recovery.successes} / {a.recovery.opportunities}<small>{a.recovery.rate===null?'Unavailable':number(a.recovery.rate*100,d)+'%'}</small></>;
   case 'status':return row.provisional?'Provisional':'Complete';
   case 'coverage':return <>{a.orderCoverage.ends}/{a.orderCoverage.expectedEnds} ends<small>{a.orderCoverage.arrows}/{a.orderCoverage.expectedArrows} arrows</small></>;
   case 'notes':{
    const notes=data.notes.filter(n=>n.eventId===row.eventId&&n.entryId===row.entryId&&roundIdOf(n)===row.roundId);
    return <button onClick={()=>onOpenRound(row,notes[0]?.end??1,notes[0]?.end?'end-detail':'round-notes')}>{notes.length?count(notes.length,'note'):'Add note'}</button>;
   }
  }
 }
 return <section className="tracker-rounds" aria-label="Round log">
  <div className="comparison-title"><h3>Round log · {r.included.length}</h3>
   <Field label="Tracker sort"><select value={d.display.sort} disabled={disabled} onChange={e=>display({...d.display,sort:e.target.value as Definition['display']['sort']})}>
    <option value="date-desc">Newest first</option><option value="date-asc">Oldest first</option><option value="archer">Archer name</option>
   </select></Field>
  </div>
  <details>
   <summary>Columns</summary>
   <fieldset disabled={disabled}><legend>Round log columns</legend>
    {columns.map(([key,label])=><label key={key} className="comparison-check">
     <input type="checkbox" checked={d.display.columns.includes(key)} disabled={d.display.columns.length===1&&d.display.columns.includes(key)}
      onChange={e=>display({...d.display,columns:e.target.checked?[...d.display.columns,key]:d.display.columns.filter(c=>c!==key)})}/>{label}
    </label>)}
   </fieldset>
  </details>
  {!active?<p>No completed rounds match this selection.</p>:<>
   <div className="tracker-log-window"><table className={'tracker-round-table'+(shown.length>5?' wide-log':'')} aria-label="Completed benchmark rounds">
    <thead><tr><th>Date and archer</th><th>Round</th>{shown.map(([id,label])=><th key={id}>{label}</th>)}<th>Review</th></tr></thead>
    <tbody>{r.included.map(row=><tr key={row.id} aria-current={row.id===active.id?'true':undefined}>
     <th scope="row"><button onClick={()=>onOpenArcher(row.archerId)}>{person(row)}</button><small>{calendarDate(row.date)}</small></th>
     <td data-label="Round">
      <button onClick={()=>focusRound(row.id)} aria-pressed={row.id===active.id}>{row.eventName} · {row.roundName}</button>
      <small>{row.environment}{row.provisional?' · Provisional':''}</small>
     </td>
     {shown.map(([key,name])=><td key={key} data-label={name}>{measure(row,key)}</td>)}
     <td data-label="Review"><button onClick={()=>onOpenRound(row)}>Review round</button></td>
    </tr>)}</tbody>
   </table></div>
   <article ref={details} tabIndex={-1} className="tracker-inspect" aria-label="Round details">
    <div className="comparison-title"><h4>{person(active)} · {calendarDate(active.date)} · {active.eventName} · {active.roundName}</h4><button onClick={()=>onOpenRound(active)}>View full round</button></div>
    <p>{setupDescription(data,d.setup)} · {active.provisional?'Provisional':'Complete'} · {active.analysis.knownArrows} arrows</p>
    <dl>{columns.map(([key,label])=><div key={key}><dt>{label}</dt><dd>{measure(active,key)}</dd></div>)}</dl>
    {active.analysis.excludedEnds.map(end=><p key={end.end}>End {end.end} · {end.reason}</p>)}
    <details><summary>Record provenance</summary>
     <p>Activity declaration {active.activityDeclarationId}</p>
     {active.membershipId&&<p>Membership record {active.membershipId}{active.membershipRevision&&<> · revision {active.membershipRevision} · period {active.membershipPeriodId}</>}</p>}
     <p>Scoring record {active.id}</p>
     {active.scoreRefs.map(ref=><p key={ref.id}>Score {ref.id} · revision {ref.revision}</p>)}
    </details>
   </article>
  </>}
 </section>;
}

export function TrackerResults(props:Props){
 const {result:r,definition:d,display,disabled,data}=props;
 const [focused,setFocused]=useState('');
 if(props.waiting)return null;
 if(r.status==='invalid')return <div role="alert">{r.issues.map(issue=><p key={issue}>{issue}</p>)}</div>;
 return <section className="tracker-results" aria-label="Comparison results">
  <div className="tracker-tabs" role="group" aria-label="Tracker display">
   {(['archers','rounds'] as const).map(tab=><button key={tab} aria-pressed={d.display.tab===tab} disabled={disabled}
    onClick={()=>display({...d.display,tab})}>{tab==='archers'?'Archers':'Rounds'}</button>)}
   <span>Private coaching view</span>
  </div>
  <dl className="tracker-counts">
   {[[r.population,'Selected archers'],[r.archers.filter(a=>a.hasEligibleRounds).length,'With completed rounds'],[r.included.length,'Completed rounds'],[r.active.length,'In progress']].map(([count,label])=>
    <div key={label}><dt>{label}</dt><dd>{count}</dd></div>)}
  </dl>
  <p className="tracker-muted">{props.population} · {setupDescription(data,d.setup)} · {d.from} – {d.to}
   {d.doubleOnly?' · Verified double records':''}{d.includeProvisional?' · Provisional included':''}{d.selection.kind==='explicit'?' · Selected rounds only':''}</p>
  {d.population.kind==='club'&&!r.population&&<p>No permitted club members overlap these dates. Try another date range or group.</p>}
  {d.display.tab==='archers'?<Archers {...props}/>:<>
   <ComparisonWorksheet data={data} definition={d} result={r} population={props.population}/>
   <RoundLog {...props} focused={focused} setFocused={setFocused}/>
  </>}
  <ActiveRounds {...props}/>
  <details><summary>Excluded records and membership coverage ({r.excluded.length})</summary>
   {r.roster.filter(row=>row.reason).map(row=><p key={row.archerId}>{row.name} · {row.reason}</p>)}
   {r.excluded.map((row,i)=><p key={row.id+i}>{data.people.find(p=>p.id===row.archerId)?.name??'Record'} · {data.events.find(e=>e.id===row.eventId)?.name??'Selected record'} · {data.rounds?.find(round=>round.eventId===row.eventId&&round.id===row.roundId)?.name} · {row.reason}</p>)}
  </details>
 </section>;
}
