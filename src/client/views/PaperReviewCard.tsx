import {useState} from 'react';
import type {Evidence,Preset,ScoreEnd} from '../../domain/types';
import {PaperReviewTotals} from './PaperReviewTotals';
import type {CardRow} from '../paper-card-review';
import {PaperOriginal} from './PaperOriginal';
import {CheckAction} from './PaperReviewCheck';
import {dateTime} from './shared';

type Props={
 item:Evidence;page:number;name:string;rows:CardRow[];selected:number;preset:Preset;
 ready:boolean;onReady:(ready:boolean)=>void;busy:boolean;onBusy:(busy:boolean)=>void;
 pending:boolean;onPending:(pending:boolean)=>void;onReview:(paper:ScoreEnd)=>void;refresh:()=>Promise<void>;
};

function Arrows({row,source,count}:{row:CardRow;source:'Digital'|'Paper';count:number}){
 const paper=source==='Paper';
 const marks=paper?row.marks:row.other,values=paper?row.values:row.otherValues;
 const differences=paper?row.diff?.a:row.diff?.b;
 const totals=paper?row.totals:row.otherTotals;
 if(!marks||!values||!totals)return null;
 return <div className="card-record" role="group" aria-label={source}>
  <span>{source}</span>
  <span aria-label={values.knownCount+' of '+count+' arrows'}>{values.knownCount}/{count}</span>
  <ul aria-label="Arrows" role="list">{marks.map(mark=>{
   const differs=differences?.has(mark.id);
   return <li key={mark.id} className={differs?'card-difference':''}>{mark.symbol||'Blank'}{differs&&<span className="paper-sr"> differs</span>}</li>;
  })}</ul>
  {totals.differs?<PaperReviewTotals totals={totals} inline/>:<>
   <strong aria-label={values.complete?'Total '+values.total:'Incomplete'}>{values.complete?values.total:'—'}</strong>
   {totals.declared!==undefined&&<span className="card-declared">{totals.label} {totals.declared}</span>}
  </>}
 </div>;
}

function CardEnd({row,preset,selected,disabled,included,onInclude,onReview}:{
 row:CardRow;preset:Preset;selected:boolean;disabled:boolean;included:boolean;
 onInclude:(value:boolean)=>void;onReview:Props['onReview'];
}){
 const {paper,digital,status,errors,draft,match,checked,orderDiff}=row;
 const title='End '+paper.end;
 return <section aria-label={title} className={'card-end'+(selected?' reviewing':'')}>
  <header>
   {row.check?<label>
    <input type="checkbox" aria-label={'Include end '+paper.end} checked={included} disabled={disabled}
     onChange={event=>onInclude(event.target.checked)}/>{title}
   </label>:<strong>{title}</strong>}
   <span className={checked?'card-confirmed':match?'':'card-issue'}>{status}</span>
   {errors&&errors!==status&&<span className="card-issue">{errors}</span>}
   {draft&&<span className="card-issue">Draft</span>}
   <button type="button" className="btn" aria-label={'Review end '+paper.end}
    onClick={()=>onReview(paper)} disabled={disabled}>Review</button>
  </header>
  <Arrows row={row} source="Digital" count={preset.arrowsPerEnd}/>
  <Arrows row={row} source="Paper" count={preset.arrowsPerEnd}/>
  {orderDiff&&<span className="card-issue">Shooting order differs</span>}
  {checked&&paper.paperCheck&&<time dateTime={paper.paperCheck.at}>{dateTime(paper.paperCheck.at)}</time>}
  {digital&&match&&!checked&&!paper.canCheckPaper&&<span>Check unavailable</span>}
 </section>;
}

export function PaperReviewCard({item,page,name,rows,selected,preset,ready,onReady,busy,onBusy,pending,onPending,onReview,refresh}:Props){
 const [skipped,setSkipped]=useState<Set<string>>(()=>new Set());
 const eligible=rows.filter(row=>row.check);
 const inputs=eligible.flatMap(row=>row.check&&!skipped.has(row.paper.id)?[row.check]:[]);
 const confirmed=rows.filter(row=>row.checked).length;
 const remaining=rows.length-confirmed-inputs.length;
 const disabled=busy||pending;
 return <section className="paper-page" aria-label="Whole scorecard">
  <header className="paper-review-heading">
   <h2>{name} · Scorecard</h2>
   <strong aria-live="polite" className={confirmed===rows.length?'card-confirmed':''}>{confirmed} of {rows.length} checked</strong>
  </header>
  <div className="card-comparison">
   <PaperOriginal item={item} page={page} onReady={onReady}/>
   <div className="card-ends">
    <header>
     {!!eligible.length&&<label>
      <input type="checkbox" checked={inputs.length===eligible.length} disabled={disabled}
       ref={el=>{if(el)el.indeterminate=!!inputs.length&&inputs.length<eligible.length;}}
       onChange={event=>setSkipped(new Set(event.target.checked?[]:eligible.map(row=>row.paper.id)))}/>
      Select all
     </label>}
     <span>Low to high</span>
    </header>
    {rows.map(row=><CardEnd key={row.paper.id} row={row} selected={selected===row.paper.end}
     preset={preset} disabled={disabled} onReview={onReview} included={!skipped.has(row.paper.id)}
     onInclude={include=>setSkipped(previous=>{
      const next=new Set(previous);
      if(include)next.delete(row.paper.id);else next.add(row.paper.id);
      return next;
     })}/>)}
   </div>
  </div>
  {!!eligible.length&&<CheckAction inputs={inputs} ready={ready} busy={busy} onBusy={onBusy}
   onPending={onPending} refresh={refresh}
   title={inputs.length?remaining===0?'All remaining ends match':remaining===1?'1 end will stay open':remaining+' ends will stay open':'Select matching ends'}
   label={inputs.length?'Confirm '+inputs.length+(inputs.length===1?' matching end':' matching ends'):'Confirm matching ends'}/>}
 </section>;
}
