import {resultState} from '../labels';
import {useEffect,useRef,useState} from 'react';
import {ChevronLeft,ChevronRight} from 'lucide-react';
import type {RangeAnalysis,RoundAnalysis} from '../../domain/analysis';
import type {EndResult} from '../../domain/scoring';
import type {Preset} from '../../domain/types';
import './RoundOverview.css';

type Props={
 analysis:RoundAnalysis;
 ends:EndResult[];
 preset:Preset;
 precision:number;
 selectedEnd:number;
 select:(end:number)=>void;
};
function half(range:RangeAnalysis|null){
 if(!range)return 'Not set';
 const value=!range.knownArrows?'Pending':range.complete?range.total:'Partial '+range.total;
 return value+' · '+range.completeEnds+'/'+range.expectedEnds+' ends';
}
function point(end:EndResult){
 if(end.comparison.status==='invalid')return {value:null,state:'Invalid record'};
 if(end.comparison.status==='disputed')return {value:null,state:'Disputed'};
 if(!end.received)return {value:null,state:'Pending'};
 if(!end.valid||!end.complete)return {value:null,state:'Incomplete'};
 if(end.comparison.status!=='agreed')return {value:null,state:'Awaiting second record'};
 return {value:end.total,state:'Complete'};
}

function EndPlot({analysis,ends,preset,selectedEnd,select}:Props){
 const chart=useRef<HTMLDivElement>(null);
 const [size,setSize]=useState(10),[page,setPage]=useState(0);
 useEffect(()=>{
  const el=chart.current;if(!el)return;
  const resize=new ResizeObserver(([box])=>setSize(Math.max(2,Math.min(12,Math.floor((box.contentRect.width-44)/51)))));
  resize.observe(el);return ()=>resize.disconnect();
 },[]);
 // Distribute the ends across disjoint pages so a short final page never
 // repeats earlier points or shifts the previous page when navigating back.
 const count=ends.length,pages=Math.max(1,Math.ceil(count/size));
 const current=Math.min(page,pages-1);
 const from=Math.floor(current*count/pages),until=Math.floor((current+1)*count/pages);
 useEffect(()=>{
  setPage(selectedEnd>=1&&selectedEnd<=count?Math.ceil(selectedEnd*pages/count)-1:0);
 },[selectedEnd,pages,count]);
 const visible=ends.slice(from,until).map(e=>({...point(e),end:e.end}));
 const high=Math.max(...preset.marks.map(m=>m.points))*preset.arrowsPerEnd;
 const low=Math.min(0,...preset.marks.map(m=>m.points))*preset.arrowsPerEnd;
 const x=(i:number)=>100*(i+.5)/visible.length,y=(value:number)=>100*(high-value)/(high-low||1);
 return <div className="end-plot" ref={chart} role="group" aria-label="End totals">
  <div className="end-plot-title">
   <h3>End totals</h3>
   {pages>1&&<div>
    <button aria-label="Earlier ends" disabled={current===0} onClick={()=>setPage(current-1)}><ChevronLeft size={17}/></button>
    <span>{from+1}–{until} of {count}</span>
    <button aria-label="Later ends" disabled={current===pages-1} onClick={()=>setPage(current+1)}><ChevronRight size={17}/></button>
   </div>}
  </div>
  <div className="end-plot-area">
   {[...new Set([high,(high+low)/2,low])].map(v=><div key={v} className="end-tick" style={{top:y(v)+'%'}} aria-hidden="true"><span>{v}</span></div>)}
   <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
    {analysis.context.comparable&&visible.map(({value,end},i)=>{
     const previous=visible[i-1]?.value;
     if(value==null||previous==null)return null;
     return <line key={end} x1={x(i-1)} y1={y(previous)} x2={x(i)} y2={y(value)} stroke="currentColor" strokeWidth="2.5" vectorEffect="non-scaling-stroke"/>;
    })}
   </svg>
   {visible.map(({end,value,state},i)=><button key={end} type="button" aria-pressed={selectedEnd===end}
     aria-label={'Inspect end '+end+' · '+(value===null?state:value+' points')} title={'End '+end+' · '+state}
     style={{left:x(i)+'%'}} onClick={()=>select(end)}>
    {value!==null?<i style={{top:y(value)+'%'}}><strong>{value}</strong></i>:<em>—</em>}
    <span>{end}</span>
   </button>)}
  </div>
  <p className="end-legend">Select an end for its arrows and notes.{ends.some(e=>point(e).value===null)&&' A dash means there is no confirmed end total.'}</p>
  {analysis.context.comparable&&<div className="end-halves">
   <span>First half <strong>{half(analysis.halves.first)}</strong></span>
   <span>Second half <strong>{half(analysis.halves.second)}</strong></span>
  </div>}
 </div>;
}

export function RoundOverview(props:Props){
 const {analysis:a,preset,precision,ends}=props;
 if(a.restricted)return null;
 const maximum=Math.max(...preset.marks.map(m=>m.points))*a.expectedArrows;
 const order=a.orderCoverage,pair=a.pairedPosition;
 const confirmed=ends.filter(end=>point(end).value!==null).length;
 const omitted=a.excludedEnds.filter(e=>ends[e.end-1]?.received);
 const available=a.shotPositions.some(p=>p.arrows);
 const unverified=a.orderSources.filter(s=>!s.independentlyVerified&&ends[s.end-1]?.partner);
 const sources=[...new Set(a.orderSources.map(s=>{
  const e=ends[s.end-1];
  const record=[e?.score,e?.partner].find(r=>r?.keeperId===s.keeperId);
  return record?record.keeperName+(record.source==='paper'?' · Card':''):'';
 }).filter(Boolean))];
 return <section className="review-overview" aria-label="Round overview" id="round-overview">
  <div className="round-overview-totals">
   <div>
    <strong>{a.knownArrows?a.total:'—'} <small>/ {maximum}</small></strong>
    <span>{a.status==='valid'?'Round total':a.knownArrows?'Partial total':'No score yet'}</span>
   </div>
   <div>
    <strong>{a.arrowMean===null?'—':a.arrowMean.toFixed(precision)}</strong>
    <span>Average arrow · {a.knownArrows}/{a.expectedArrows}</span>
   </div>
   <div className="order-coverage" data-partial={order.arrows!==order.expectedArrows}>
    <b>Shooting order · {order.ends} of {order.expectedEnds} ends</b>
    <span>{order.arrows} of {order.expectedArrows} arrows{sources.length?' · '+sources.join(', '):''}</span>
    {unverified.length>0&&<span>Order recorded by one keeper only · {unverified.length} {unverified.length===1?'end':'ends'}</span>}
    {omitted.length===1&&<span>End {omitted[0].end} · {omitted[0].reason}</span>}
    {omitted.length>1&&<details><summary>{omitted.length} received ends excluded from order</summary>
     {omitted.map(e=><p key={e.end}>End {e.end} · {e.reason}</p>)}
    </details>}
   </div>
  </div>
  <div className="overview-status">{resultState(a.status)} · {confirmed}/{preset.ends} confirmed ends</div>
  {!a.context.comparable&&a.knownArrows>0&&<p className="hint">{a.context.reason??'The shooting setup varies.'} Position comparisons are unavailable. Check individual ends below.</p>}
  <div className="review-charts">
   <EndPlot {...props}/>
   <section aria-label="Average by shot" className="review-positions">
    <h3>Average by shot</h3>
    {!available?<p>{a.context.comparable?'Waiting for arrows with recorded shooting order.':'No comparable shooting sequence yet.'}</p>:<>
     <dl>{a.shotPositions.map(({position,mean,arrows})=><div key={position}>
      <dt>Shot {position} <small>{arrows} {arrows===1?'arrow':'arrows'}</small></dt>
      <dd>{mean===null?'—':mean.toFixed(precision)}</dd>
     </div>)}</dl>
     {pair.laterPosition<=preset.arrowsPerEnd&&<div className="review-delta">
      <span>Shot {pair.laterPosition} − shot {pair.earlierPosition}<small>{pair.pairs} paired {pair.pairs===1?'end':'ends'}</small></span>
      <b>{pair.difference===null?'—':(pair.difference>0?'+':'')+pair.difference.toFixed(precision)}</b>
     </div>}
    </>}
   </section>
  </div>
  <div className="review-overview-actions">
   <a href="#round-notes">Round notes</a><a className="btn primary" href="#round-diagnostics">View analysis</a>
  </div>
 </section>;
}
