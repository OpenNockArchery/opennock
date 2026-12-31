import {useEffect,useRef,type ReactNode} from 'react';
import {ChevronLeft} from 'lucide-react';
import {receivedComparison,sortMarks,validateMarks,validateScore,writtenTotalRulingActive} from '../domain/scoring';
import {roundIdOf,scoreRecordKey,type Grant,type Preset,type ScoreEnd} from '../domain/types';
import {differingArrows} from './paper-review';
import type {LocalState} from './persistence';

export type DisplayOrder='low'|'entered';

// Only project the selected keeper's record. The local revision supersedes the
// received copy even while waiting for delivery, including a deletion or undo.
export function readKeeperScores(state:LocalState,grant:Grant,preset:Preset,double:boolean,order:DisplayOrder){
  const own=new Map<string,ScoreEnd>(),others=new Map<string,ScoreEnd[]>();
  for(const record of state.bootstrap.scores){
    if(record.eventId!==grant.eventId||roundIdOf(record)!==roundIdOf(grant))continue;
    const key=scoreRecordKey({...record,keeperId:grant.keeperId});
    if(record.keeperId===grant.keeperId)own.set(key,record);
    else others.set(key,[...others.get(key)??[],record]);
  }
  return (entryId:string,end:number)=>{
    const key=scoreRecordKey({...grant,entryId,end}),local=state.records[key],score=local?.score??own.get(key);
    const validated=score&&validateScore(score,preset);
    const review=!!(local&&local.status!=='received'&&local.status!=='saved'||validated&&!validated.valid);
    const complete=!!validated?.complete&&!review;
    const received=!!score?.receivedAt&&(!local||local.status==='received');
    const other=others.get(key)??[];
    // The cached partner may predate an offline correction. Compare only the
    // exact received revision that is on screen, never an unsent replacement.
    const head=own.get(key);
    const current=!!score&&!!head&&head.slot===grant.slot&&score.revision===head.revision&&score.lastOperationId===head.lastOperationId;
    const ownSum=score?.writtenTotal!==undefined?validateMarks(score.marks,preset):undefined;
    const wrongTotal=!!score&&!!ownSum?.complete&&ownSum.total!==score.writtenTotal&&!writtenTotalRulingActive(score,preset);
    const compare=complete&&received&&current&&other.length===1?receivedComparison(score,other[0],preset,double?'double':'single'):undefined;
    const matched=compare?.status==='agreed';
    const disputed=compare?.status==='disputed';
    const checked=complete&&received&&(matched||!double&&!other.length);
    let differences;
    if(double&&disputed&&score){
      const [a,b]=score.slot==='A'?[score,other[0]]:[other[0],score];
      const left=sortMarks(a.marks,preset,order),right=sortMarks(b.marks,preset,order);
      const extra=differingArrows(left,right);
      differences=[{slot:'A',marks:left,unmatched:extra.a},{slot:'B',marks:right,unmatched:extra.b}];
    }
    const status=wrongTotal?'Check total':review||compare?.status==='invalid'?'Review':disputed?'Disputed':compare?.status==='awaiting'&&compare.scoreAgrees?'Paper check pending':double&&matched?'Matched':received?'Received':local?'On device':'Pending';
    const values=score&&sortMarks(score.marks,preset,order).map(m=>m.symbol||'?').join(' · ');
    return {end,score,differences,wrongTotal,values:values||'—',complete,received,review,matched,disputed,checked,status,
      total:validated?.knownCount?validated.total:null,count:validated?.knownCount??0};
  };
}
export type EndRow=ReturnType<ReturnType<typeof readKeeperScores>>;

export function EnteredTotal({end,disabled,onRecord}:{end:number;disabled:boolean;onRecord:(total:number)=>void}){
 return <form className="keeper-entered" onSubmit={event=>{
  event.preventDefault();
  const input=event.currentTarget.elements.namedItem('entered') as HTMLInputElement;
  if(!disabled&&Number.isFinite(input.valueAsNumber))onRecord(input.valueAsNumber);
 }}>
  <label>Separate total for end {end} (optional)
   <input type="number" name="entered" inputMode="decimal" step="any" required disabled={disabled}/>
  </label>
  <button className="btn" type="submit" disabled={disabled}>Record total</button>
 </form>;
}

export function ArrowDifferences({records}:{records:NonNullable<EndRow['differences']>}){
 return <section className="keeper-differences" aria-label="Arrow differences">
  <strong>Arrows that differ</strong>
  {records.map(row=><div role="group" key={row.slot} aria-label={'Record '+row.slot}>
   <span>Record {row.slot}</span>
   <ul role="list">{row.marks.map(mark=><li key={mark.id}>
    {row.unmatched.has(mark.id)?<mark aria-label={mark.symbol+', differs'}>{mark.symbol}</mark>:mark.symbol}
   </li>)}</ul>
  </div>)}
 </section>;
}

export function OrderSwitch({value,onChange}:{value:DisplayOrder;onChange:(value:DisplayOrder)=>void}){
  return <div role="group" aria-label="Mark display order" className="order-switch">
    <button type="button" aria-pressed={value==='low'} onClick={()=>onChange('low')}>Low to high</button>
    <button type="button" aria-pressed={value==='entered'} onClick={()=>onChange('entered')}>Entered order</button>
  </div>;
}

export function ScoringSheet({title,context,onClose,children,compact=false}:{title:string;context:string;compact?:boolean;onClose:()=>void;children:ReactNode}){
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const element=ref.current!;
    element.showModal();
    return ()=>element.close();
  },[]);
  return <dialog ref={ref} className={compact?'scoring-sheet compact-sheet':'scoring-sheet'} aria-labelledby="sheet-title" onCancel={onClose}>
    <button className="score-link" onClick={onClose}><ChevronLeft size={18} aria-hidden="true"/>Back to scoring</button>
    <h2 id="sheet-title">{title}</h2>
    <p className="sheet-context">{context}</p>
    {children}
  </dialog>;
}

export function Scorecard({rows,end,detail,onSelect,disabled}:{rows:EndRow[];end:number;detail:(score:ScoreEnd)=>string;onSelect:(end:number)=>void;disabled:boolean}){
  const checked=rows.filter(row=>row.checked);
  const selected=rows[end-1]?.score;
  const selectedSetup=selected?detail(selected):null;
  return <>
    <p className="card-checked">{checked.length?checked.reduce((sum,row)=>sum+row.total!,0):'—'} checked · {checked.length} of {rows.length} ends</p>
    <div className="card-line card-labels"><span>End</span><span>Arrow values</span><span>Total</span></div>
    {rows.map(row=><button key={row.end} className="card-line" aria-current={row.end===end?true:undefined}
        disabled={disabled} onClick={()=>onSelect(row.end)} aria-label={'Open end '+row.end+', '+row.status+', '+row.values+', '+(row.total??'no total')}>
      <strong>{row.end}</strong><span>{row.values}</span><strong>{row.total??'—'}</strong>
      {(row.end===end||row.score&&(!row.checked||row.score.outOfOrder))&&<small>{row.complete?'Complete':row.count?'Partial':'Incomplete'} · {row.status}{row.score?.outOfOrder?' · Out of order':''}</small>}
      {row.score&&(row.end===end||detail(row.score)!==selectedSetup)&&<small>{detail(row.score)}</small>}
    </button>)}
    <button className="btn primary" disabled={disabled} onClick={()=>onSelect(end)}>End detail</button>
  </>;
}
