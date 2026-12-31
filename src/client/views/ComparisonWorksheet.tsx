import {calendarDate,shortDate} from '../labels';
import {useState} from 'react';
import type {Bootstrap} from '../../domain/types';
import type {ComparisonViewDefinition as Definition,ComparisonViewResult as Result,ComparisonRound} from '../../domain/cohorts';
import './ComparisonWorksheet.css';

/** Keep the minus with its operand when a narrow column wraps. */
export const gapLabel='Competition −\u00a0practice';
export const decimal=(n:number|null,digits:number)=>n===null?'—':n.toFixed(digits);
export function signed(n:number|null,digits:number){
 if(n===null)return '—';
 const rounded=n.toFixed(digits);
 return Number(rounded)===0?(0).toFixed(digits):(n>0?'+':'')+rounded;
}
export const roundIdentity=(r:Pick<ComparisonRound,'eventId'|'roundId'|'entryId'>)=>JSON.stringify([r.eventId,r.roundId,r.entryId]);
export function setupDescription(data:Bootstrap,setup:Definition['setup']){
 const preset=data.presets.find(p=>p.id===setup.presetId&&p.version===setup.presetVersion);
 return [setup.distance+' '+setup.unit,setup.face,setup.bow,preset?preset.ends*preset.arrowsPerEnd+' arrows':'Format unavailable',preset?.name,'v'+setup.presetVersion].filter(Boolean).join(' · ');
}
type Props={
 data:Bootstrap;
 definition:Definition;
 result:Result;
 population:string;
 individual?:boolean;
 onReview?:(row:ComparisonRound)=>void;
};
type Row={title:string;practice:string;competition:string;delta:string;unit:string;samples:string};
const quantity=(n:number,label:string)=>n+' '+label+(n===1?'':'s');
export function comparisonRows({definition:d,result:r}:Pick<Props,'definition'|'result'>,topLabel:string,maximum?:number):Row[]{
 const {practice:p,competition:c,difference:gap}=r.comparison;
 const precision=d.metrics.precision,halfMean=d.metrics.algorithmVersion==='2'&&d.metrics.halfComparison==='mean-end';
 const samples=(a:number,b:number,unit:string)=>a+' / '+b+' '+unit;
 const rounds=samples(p.rounds,c.rounds,'rounds');
 const rate=(pair:typeof p.recovery)=>pair.successes+' / '+pair.opportunities+' · '+(pair.rate===null?'Unavailable':decimal(pair.rate*100,precision)+'%');
 const row=(title:string,a:number|null,b:number|null,delta:number|null,unit:string,coverage=rounds):Row=>({
  title,practice:decimal(a,precision),competition:decimal(b,precision),delta:signed(delta,precision),unit,samples:coverage
 });
 return [
  {title:'Rounds logged',practice:String(p.rounds),competition:String(c.rounds),delta:signed(c.rounds-p.rounds,0),unit:Math.abs(c.rounds-p.rounds)===1?'round':'rounds',samples:p.archers===1&&c.archers===1?'One archer in each':samples(p.archers,c.archers,'archers')},
  row('Mean round total'+(maximum===undefined?'':' out of '+maximum),p.meanScore,c.meanScore,gap.meanScore,'points'),
  row('Mean arrow score',p.arrowMean,c.arrowMean,gap.arrowMean,'points / arrow',samples(p.arrows,c.arrows,'arrows')),
  row('Mean '+topLabel+' count',p.meanTopRingCount,c.meanTopRingCount,gap.meanTopRingCount,'/ round'),
  row('Mean X count',p.meanXCount,c.meanXCount,gap.meanXCount,'/ round'),
  row('Mean miss count',p.meanMissCount,c.meanMissCount,gap.meanMissCount,'/ round'),
  row('Mean second − first half',p.meanHalfDifference,c.meanHalfDifference,gap.meanHalfDifference,halfMean?'points / end':'points',samples(p.halfDifferenceRounds,c.halfDifferenceRounds,'rounds')),
  row('Mean shot '+d.metrics.laterPosition+' − shot '+d.metrics.earlierPosition,p.meanPositionDifference,c.meanPositionDifference,gap.meanPositionDifference,'points / arrow',samples(p.positionDifferenceRounds,c.positionDifferenceRounds,'rounds')+' · '+samples(p.pairedEnds,c.pairedEnds,'paired ends')),
  {title:'Recovery · pooled',practice:rate(p.recovery),competition:rate(c.recovery),delta:signed(gap.recoveryPercentagePoints,precision),unit:'percentage points',samples:samples(r.included.filter(x=>x.environment==='practice'&&x.analysis.recovery.opportunities>0).length,r.included.filter(x=>x.environment==='competition'&&x.analysis.recovery.opportunities>0).length,'rounds with opportunities')},
 ];
}

function BenchmarkMatrix({rows,definition:d,topLabel}:{rows:Row[];definition:Definition;topLabel:string}){
 const half=d.metrics.algorithmVersion==='2'&&d.metrics.halfComparison==='mean-end'?'per end':'points';
 const labels=[['Rounds','count'],['Mean total','per round'],['Arrow','mean'],[topLabel,'per round'],['X','per round'],['Misses','per round'],['2nd − 1st half',half],['Shot gap',d.metrics.laterPosition+' − '+d.metrics.earlierPosition],['Recovery','successes / chances']];
 return <table className="benchmark-matrix" aria-label="Practice competition comparison">
  <thead><tr><th>Environment</th>{rows.map((row,i)=><th key={row.title} scope="col" title={row.title}>
   {labels[i][0]}<small>{labels[i][1]}</small>
  </th>)}</tr></thead>
  <tbody>{([['Practice','practice'],['Competition','competition'],['Gap','delta']] as const).map(([title,key])=>
   <tr key={key}><th scope="row">{title}{key==='delta'&&<small>{gapLabel}</small>}</th>{rows.map(row=><td data-label={row.title} key={row.title}>{row[key]}{key==='delta'&&row.unit==='percentage points'&&row.delta!=='—'?' pp':''}</td>)}</tr>
  )}</tbody>
 </table>;
}

export function ComparisonWorksheet(props:Props){
 const {result:r,definition:d,data,population,individual,onReview}=props;
 const [expanded,setExpanded]=useState(false);
 const names=new Map(data.people.map(p=>[p.id,p.name]));
 const sourceNames=new Map<string,string>();
 if(expanded)for(const s of data.scores)sourceNames.set(JSON.stringify([s.eventId,s.roundId??s.eventId,s.entryId,s.end,s.keeperId]),s.keeperName);
 const preset=data.presets.find(p=>p.id===d.setup.presetId&&p.version===d.setup.presetVersion);
 const top=preset&&Math.max(...preset.marks.map(m=>m.points));
 const x=preset?.marks.find(m=>m.symbol==='X');
 const topLabel=x&&x.points===top?(top===10?'10 including X':'top ring including X'):'Top ring';
 const metrics=d.metrics,rows=comparisonRows(props,topLabel,individual&&preset&&top!==undefined?top*preset.ends*preset.arrowsPerEnd:undefined);
 const message=[r.comparison.reason,r.comparison.practice.reason,r.comparison.competition.reason].filter((reason,i,all)=>!!reason&&all.indexOf(reason)===i);
 const sources=(['practice','competition'] as const).map(type=>{
  const matches=r.included.filter(x=>x.environment===type);
  const counts=r.coverage[type];
  const count=new Map<string,number>();
  for(const item of matches)count.set(item.archerId,(count.get(item.archerId)??0)+1);
  const contributors=r.contributors[type].map(id=>({
   id,name:names.get(id)??'Archer',count:count.get(id)??0
  }));
  return {type,title:type==='practice'?'Practice':'Competition',matches,counts,contributors};
 });
 const [practice,competition]=sources;
 const competing=new Set(competition.contributors.map(a=>a.id));
 const shared=practice.contributors.filter(a=>competing.has(a.id));
 const onlyPractice=practice.contributors.length-shared.length,onlyCompetition=competition.contributors.length-shared.length;
 const definitions=<div className="comparison-foot">
   <section><h4>Definitions</h4>
    <p>Each round counts once. Arrow scores use all eligible arrows. Recovery combines all attempts.</p>
    <p>Recovery requires a score of {metrics.recoveryTrigger} or less followed immediately by {metrics.recoveryTarget} or more. {metrics.recoveryAcrossEnds?'Includes known adjacent ends in the same visit.':'Within an end only.'}</p>
    <p>{metrics.algorithmVersion==='2'&&metrics.halfComparison==='mean-end'?'Halves use mean points per complete end.':'Halves use comparable complete totals.'} Position differences use paired shots in each round.</p>
   </section>
   <section><h4>Coverage</h4>
    <p>Counts list practice first, then competition. A dash means unavailable.</p>
    {sources.map(({title,counts})=><p key={title}>{title} · {counts.orderedArrows}/{counts.expectedArrows} ordered arrows · {counts.pairedEnds} paired ends</p>)}
    <details onToggle={e=>setExpanded(e.currentTarget.open)}><summary>Order sources and exclusions</summary>
     {expanded&&r.included.map(row=><article key={row.id}>
      <strong>{calendarDate(row.date)} · {row.eventName} · {row.roundName} · {names.get(row.archerId)}</strong>
      <p>{row.analysis.orderCoverage.ends}/{row.analysis.orderCoverage.expectedEnds} ordered ends</p>
      {row.analysis.excludedEnds.map(e=><p key={e.end}>End {e.end} · {e.reason}</p>)}
      {row.analysis.orderSources.map(s=><p key={s.end}>End {s.end} · {sourceNames.get(JSON.stringify([row.eventId,row.roundId,row.entryId,s.end,s.keeperId]))??'Keeper'} · {s.source==='paper'?'Card':'Digital'} · {s.independentlyVerified?'Order confirmed by both keepers':'Single order source'}</p>)}
     </article>)}
    </details>
   </section>
  </div>;
 return <section className={'comparison-sheet'+(individual?'':' pooled-comparison')} aria-label="Selected record comparison">
  {!individual&&<>
   <div className="comparison-title"><h3>Completed-round benchmarks</h3><span>{population}</span></div>
   <BenchmarkMatrix rows={rows} definition={d} topLabel={topLabel}/>
   <p className="benchmark-method">Gap = competition minus practice. Each round counts once. Arrow scores use all valid arrows. Recovery combines all attempts and shows the gap in percentage points (pp).</p>
  </>}
  <div className="comparison-sides">
   {sources.map(({type,title,matches,counts,contributors})=><div key={type}>
    <h4>{title} · {quantity(matches.length,'round')}</h4>
    <p>{!individual&&quantity(counts.archers,'archer')+' · '}{quantity(matches.reduce((n,r)=>n+r.analysis.knownArrows,0),'arrow')} · {counts.orderedEnds}/{counts.expectedEnds} ordered ends</p>
    {matches.length===0?<p>No qualifying rounds selected</p>:individual?
     <div className="comparison-links">{matches.map(m=><button key={m.id} onClick={()=>onReview?.(m)} title={m.eventName+' · '+m.roundName}
      aria-label={'Review '+m.date+' · '+m.eventName+' · '+m.roundName}>{shortDate(m.date)} · {m.analysis.total}{m.provisional?' · Provisional':''}</button>)}</div>
     :<details><summary>Contributors</summary>{contributors.map(a=><p key={a.id}>{a.name} · {quantity(a.count,'round')}</p>)}</details>}
   </div>)}
  </div>
  {!individual&&<p className="benchmark-participation">{shared.length} in both · {onlyPractice} practice only · {onlyCompetition} competition only. Participation can differ across environments. The gap describes these rounds only.</p>}
  {r.included.some(x=>x.provisional)&&<p className="notice">Includes scores awaiting a second check.</p>}
  {message.map(reason=><p className="notice" key={reason}>{reason}</p>)}
  <table className="comparison-metrics" aria-label="Practice competition comparison">
   <thead><tr><th>Measure</th><th>Practice</th><th>Competition</th><th>Competition minus practice</th></tr></thead>
   <tbody>{rows.map(row=><tr key={row.title}>
    <th scope="row">{row.title}<small>{row.samples}</small></th>
    <td data-label="Practice">{row.practice}</td>
    <td data-label="Competition">{row.competition}</td>
    <td data-label="Competition minus practice">{row.delta}{row.delta!=='—'&&<span> {row.unit}</span>}</td>
   </tr>)}</tbody>
  </table>
  {individual?definitions:<details className="benchmark-definitions">
   <summary>Definitions, samples and order sources</summary>
   {definitions}
   <dl>{rows.map(row=><div key={row.title}><dt>{row.title}</dt><dd>{row.samples}</dd></div>)}</dl>
  </details>}
 </section>;
}
