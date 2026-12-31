import {Fragment,useCallback,useEffect,useRef,useState} from 'react';
import {grantAllows,roundIdOf,type Bootstrap,type Mark,type Preset,type ScoreEnd} from '../../domain/types';
import {findRound,roundPolicy} from '../../domain/rounds';
import {compareEnds,sortMarks,validateMarks,validateScore} from '../../domain/scoring';
import {cardSequence,originalPageMatches,verifiedCardOrder} from '../../domain/paper-order';
import {writtenTotalRulingApplies} from '../../domain/paper-totals';
import {paperCheckCurrent} from '../../domain/paper-check';
import {PaperReviewTotals} from './PaperReviewTotals';
import {canUseCalculated,cardRows,mismatchCount,recordTotals,type RecordTotals} from '../paper-card-review';
import {PaperReviewCard} from './PaperReviewCard';
import {PaperReviewCheck} from './PaperReviewCheck';
import {post} from '../api';
import {shootingPlace,visitChoice} from '../shooting-place';
import {correctionSummary,differingArrows} from '../paper-review';
import {Field,Feedback,id,useAction,type ViewProps} from './shared';
import {PaperOriginal} from './PaperOriginal';
import {PaperSourceChange} from './PaperSourceChange';
import type {ScoreCaptureQueue} from '../score-capture';
import type {Vault} from '../persistence';
import {useConflictReview} from './ConflictReview';
import {PaperReviewHistory} from './PaperReviewHistory';
import {PaperTotalReview,type PaperTotalAction} from './PaperTotalReview';
import './PaperReview.css';

type Props=ViewProps&{
 scores:ScoreEnd[];score?:ScoreEnd;preset:Preset;vault?:Vault;captures?:ScoreCaptureQueue;
 onChoose:(id:string)=>void;onSaving:(value:boolean)=>void;pickerRef?:React.Ref<HTMLSelectElement>;
};
type Draft={
 operationId:string;markIds:string[];values:string[];reason:string;orderKnown:boolean;outOfOrder:boolean;
 expectedRevision:number;laneVisitId?:string;writtenTotalAction?:PaperTotalAction;
 cardOrder?:{symbols:(string|null)[];evidenceVersion:number};
};
function newDraft(score:ScoreEnd):Draft{
 return {operationId:id(),markIds:score.marks.map(m=>m.id),values:score.marks.map(m=>m.symbol),
  reason:'',orderKnown:score.orderKnown,outOfOrder:score.outOfOrder,expectedRevision:score.revision};
}
function initialDraft(score:ScoreEnd,key:string,vault?:Pick<Vault,'readDraft'>):Draft{
 const saved=vault?.readDraft<Draft&{symbols?:string}>(key);
 if(!saved)return newDraft(score);
 // Keep drafts from the former text editor, including unreadable arrows.
 return {...newDraft(score),...saved,values:saved.values??(saved.symbols?.trim()?saved.symbols.split(',').map(s=>s.trim()):[])};
}
function original(data:Bootstrap,record:ScoreEnd,item=data.evidence.find(item=>item.id===record.evidenceId)){
 if(!originalPageMatches(record,item)||item.sharingPaused)return;
 const assigned=data.grants.some(g=>g.userId===data.user.id&&g.eventId===record.eventId&&roundIdOf(g)===roundIdOf(record)&&
  !g.revoked&&Date.parse(g.expiresAt)>Date.now()&&grantAllows(g,'score'));
 if((!data.user.roles.includes('admin')||assigned)&&(!item.entryId||item.pages.some(p=>p.status!=='bound')))return;
 return item;
}
function ArrowOptions({preset}:{preset:Preset}){
 return <>{preset.marks.map(m=><option value={m.symbol} key={m.symbol}>{m.symbol}</option>)}
  <option value="?">? Unclear</option><option value="">Blank</option></>;
}
function EndSummary({marks,preset,totals}:{marks:Mark[];preset:Preset;totals:RecordTotals}){
 const values=validateMarks(marks,preset);
 if(totals.differs)return <PaperReviewTotals totals={totals}/>;
 return <div className="paper-total">{values.complete?<><span>End total</span><strong>{values.total}</strong></>:
  <><span>{values.knownCount} of {preset.arrowsPerEnd} arrows</span><strong>Incomplete</strong></>}
 </div>;
}
function RecordPanel({record,marks,totals,differences,preset,selected,editable,disabled,onChoose}:{record:ScoreEnd;marks:Mark[];totals:RecordTotals;differences?:Set<string>;preset:Preset;selected:boolean;editable:boolean;disabled?:boolean;onChoose:Props['onChoose']}){
 return <section className="paper-record" aria-label={'Record '+record.slot}>
  <header><h3>Record {record.slot}</h3><span className="muted">{record.source==='paper'?'Paper':'Digital'}</span></header>
  <span>{record.keeperName}</span>
  {record.sortedImport&&<small className="muted">Sorted import · Entered order unavailable</small>}
  <div className="paper-arrows">{marks.map(mark=><span key={mark.id} className={differences?.has(mark.id)?'paper-difference':''}>
   {mark.symbol||'Blank'}{differences?.has(mark.id)&&<span className="paper-sr"> differs</span>}
  </span>)}</div>
  <EndSummary marks={marks} preset={preset} totals={totals}/>
  {!totals.differs&&totals.declared!==undefined&&<span className="muted">{totals.label} {totals.declared}</span>}
  {record.conflict&&<span className="paper-warning">Conflicting edits</span>}
  {record.contextReview&&<span className="paper-warning">Check the shooting setup</span>}
  {selected?<strong className="paper-selected">Reviewing {record.slot}</strong>:editable&&<button className="btn" type="button" disabled={disabled} onClick={()=>onChoose(record.id)}>Review {record.slot}</button>}
 </section>;
}

function ScoreReview({data,records,score,scores,vault,refresh,preset,onChoose,onSaving,wholeCard,onCheckPending}:Props&{
 score:ScoreEnd;records:ScoreEnd[];onCheckPending:(pending:boolean)=>void;wholeCard?:{ready:boolean;busy:boolean;back:()=>void};
}){
 const key='correction:'+score.id;
 const [draft,setDraft]=useState(()=>initialDraft(score,key,vault)),[saving,setSaving]=useState(false),[draftError,setDraftError]=useState('');
 const [order,setOrder]=useState<'low'|'entered'|'card'>('low'),[visiblePage,setVisiblePage]=useState('');
 const [checking,setChecking]=useState(false),[checkChanged,setCheckChanged]=useState(false);
 const [hasDraft,setHasDraft]=useState(()=>!!vault?.readDraft(key));
 const sequence=useRef(0),action=useAction(refresh);
 const newer=score.revision!==draft.expectedRevision;
 const conflict=useConflictReview(score);
 // A check records its own revision. Refresh a pristine editor without
 // clearing a pending correction when someone else changes the score.
 useEffect(()=>{
  if(newer&&!hasDraft&&!action.busy&&!saving)setDraft(newDraft(score));
 },[newer,hasDraft,action.busy,saving,score]);
 function change(patch:Partial<Draft>,discard=false){
  const next=discard?newDraft(score):{...draft,...patch,operationId:id()};
  if(patch.values)next.writtenTotalAction=undefined;
  setDraft(next);setHasDraft(!discard);setDraftError('');action.setMessage('');setSaving(true);
  const version=++sequence.current;
  if(!vault){setSaving(false);setDraftError('Unlock this device to save a draft.');return;}
  onSaving(true);
  void vault.saveDraft(key,discard?null:next).then(()=>{
   if(sequence.current===version){setSaving(false);onSaving(false);}
  }).catch(()=>{
   if(sequence.current===version){setSaving(false);setDraftError('Couldn’t save this draft. Try again before leaving.');}
  });
 }
 const entry=data.entries.find(e=>e.eventId===score.eventId&&e.id===score.entryId);
 const event=data.events.find(e=>e.id===score.eventId),round=findRound(data,score);
 const visit=data.laneVisits.find(v=>v.id===score.laneVisitId);
 const paper=score.source==='paper'?score:records.find(s=>s.source==='paper');
 const item=paper&&original(data,paper);
 const paused=!!paper&&data.evidence.some(file=>file.id===paper.evidenceId&&file.sharingPaused);
 const version=item?._version;
 const pageKey=item?JSON.stringify([item.id,version,paper?.evidencePage]):'';
 const ready=wholeCard?.ready??(!!pageKey&&visiblePage===pageKey);
 const showPage=useCallback((visible:boolean)=>setVisiblePage(previous=>visible?pageKey:previous===pageKey?'':previous),[pageKey]);
 const verified=paper&&verifiedCardOrder(paper,item);
 const hasEntered=records.some(record=>!record.sortedImport);
 const displayOrder=order==='card'&&!verified||order==='entered'&&!hasEntered?'low':order;
 const displayed=records.map(record=>displayOrder==='card'&&record.id===paper?.id&&verified?
  verified.marks:sortMarks(record.marks,preset,record.sortedImport||displayOrder==='low'?'low':'entered'));
 const comparison=records.length===2?compareEnds(records[0],records[1],preset):null;
 const other=round&&roundPolicy(round)==='double'&&records.length===2?records.find(record=>record.source==='digital'):undefined;
 const checkKey=paper&&other?JSON.stringify([paper.id,paper.revision,other.id,other.revision,version]):'';
 const previousCheck=useRef<string|undefined>(undefined);
 useEffect(()=>{
  if(!paper||!other)return;
  if(paperCheckCurrent(paper,other)){
   previousCheck.current=checkKey;setCheckChanged(false);
  }else if(previousCheck.current&&previousCheck.current!==checkKey)setCheckChanged(true);
 },[paper,other,checkKey]);
 const diff=comparison&&differingArrows(displayed[0],displayed[1]);
 const totals=records.map(record=>recordTotals(record,preset)),errors=mismatchCount(totals);
 const label=diff?.count?diff.count+(diff.count===1?' difference':' differences'):errors?'':comparison?.status==='agreed'?
  comparison.orderAgrees===false?'Check shooting order':'Scores match':comparison?.status==='invalid'?'Check records':comparison?'Incomplete':'';
 const marks=draft.values.map((symbol,i)=>({id:draft.markIds[i]??(draft.operationId+'-arrow-'+i),symbol}));
 const validation=validateMarks(marks,preset);
 const before=validateMarks(score.marks,preset);
 const changedArrows=marks.length!==score.marks.length||marks.some((mark,i)=>mark.id!==score.marks[i]?.id||mark.symbol!==score.marks[i]?.symbol);
 const correction=newer?[]:correctionSummary(score.marks,marks,preset);
 const changedSetup=draft.orderKnown!==score.orderKnown||draft.outOfOrder!==score.outOfOrder||!!draft.laneVisitId;
 const changed=changedArrows||changedSetup||!!draft.writtenTotalAction||!!draft.cardOrder||!!score.conflict;
 const needsTotal=score.writtenTotal!==undefined&&validation.complete&&validation.total!==score.writtenTotal;
 const symbols=draft.cardOrder?.symbols;
 const cardReady=!symbols||!!(ready&&version&&score.source==='paper'&&draft.cardOrder?.evidenceVersion===version&&
  symbols.every((s):s is string=>s!==null)&&symbols.length===preset.arrowsPerEnd&&cardSequence(marks,symbols));
 const canReviewPage=!!(score.source==='paper'&&version&&ready);
 const visits=data.laneVisits.filter(v=>v.entryId===score.entryId&&roundIdOf(v)===roundIdOf(score)&&
  v.firstEnd<=score.end&&(v.lastEnd===null||v.lastEnd>=score.end));
 const disabled=!vault||action.busy||newer||checking||wholeCard?.busy||score.source==='paper'&&paused;
 const editable=new Set(scores.map(record=>record.id));
 const partner=records.find(record=>editable.has(record.id)&&record.id!==score.id);
 const draftSlot=hasDraft||changed||draft.reason.trim()?score.slot:partner&&vault?.readDraft('correction:'+partner.id)?partner.slot:undefined;
 const calculated=validation.complete?validation.total:null;
 const evidenceId=score.source==='paper'?item?.id:score.evidenceId;
 const invalidRuling=draft.writtenTotalAction==='accept-calculated'&&
  !canUseCalculated(score.source,score.writtenTotal,calculated,evidenceId,score.evidencePage,canReviewPage);
 const allowed=conflict.ready&&changed&&!disabled&&!saving&&!draftError&&validation.valid&&cardReady&&!invalidRuling&&
  !!draft.reason.trim()&&(!score.contextReview||!!draft.laneVisitId);
 function submit(){
  if(!vault||!allowed)return;
  onSaving(true);
  void action.run(async()=>{
    await vault.saveDraft(key,draft);
    const result=await post<{score:ScoreEnd}>('/api/corrections',{
     operationId:draft.operationId,scoreId:score.id,expectedRevision:draft.expectedRevision,conflictVersion:conflict.version,
     marks,orderKnown:draft.orderKnown,outOfOrder:draft.outOfOrder,reason:draft.reason,
     ...(draft.writtenTotalAction?{writtenTotalAction:draft.writtenTotalAction}:{}),
     ...(draft.cardOrder?{cardOrder:draft.cardOrder}:{}),
     ...(draft.laneVisitId?{laneVisitId:draft.laneVisitId==='__unknown__'?null:draft.laneVisitId}:{})
    });
    await vault.replaceDraft<Draft>(key,stored=>stored.operationId===draft.operationId);setHasDraft(false);setDraft(newDraft(result.score));
  },'Correction applied with an audit record.').finally(()=>onSaving(false));
 }
 return <div className="paper-score">
  {wholeCard&&<button type="button" className="btn card-back" onClick={wholeCard.back}>Back to scorecard</button>}
  <div className="paper-review-heading">
   <div><h2>{entry?.name} · End {score.end}</h2>
    <span className="muted">{[round?.name,visit?.setup?.bow??entry?.bow,visit&&shootingPlace(data,visit),visit&&String(visit.distance)+' '+visit.unit].filter(Boolean).join(' · ')}</span>
   </div>
   {errors&&<strong className="paper-warning">{errors}</strong>}
   {label&&<strong className={label==='Scores match'?'paper-match':'paper-warning'}>{label}</strong>}
   <select aria-label="Arrow display" value={displayOrder} onChange={e=>setOrder(e.target.value as typeof order)}>
    <option value="low">Low to high</option>{hasEntered&&<option value="entered">Entered order</option>}
    {verified&&<option value="card">Card order</option>}
   </select>
  </div>
  {displayOrder==='card'&&<p className="muted">Record {paper?.slot} · Card order{records.length>1?(records.some(r=>r!==paper&&r.sortedImport)?' · Other record low to high':' · Other record as entered'):''}</p>}
  <div className="paper-comparison">
   {paper&&!wholeCard&&(item?<PaperOriginal key={pageKey} item={item} page={paper.evidencePage!} onReady={showPage}/>:
    <p className="notice">{paused?'Sharing paused. This scan is read-only.':'Original scorecard unavailable.'}</p>)}
   {records.map((record,i)=><RecordPanel key={record.id} record={record} totals={totals[i]} marks={displayed[i]} preset={preset}
    selected={record.id===score.id} editable={editable.has(record.id)} disabled={wholeCard?.busy} differences={i?diff?.b:diff?.a} onChoose={onChoose}/>)}
  </div>
  {!wholeCard&&!paused&&paper&&other&&comparison?.status==='agreed'&&<PaperReviewCheck key={checkKey} paper={paper} other={other} onPending={onCheckPending}
   evidenceVersion={version} ready={ready} draftSlot={draftSlot} busy={checking||saving||action.busy||!!draftError||newer}
   onBusy={value=>{if(value){action.setMessage('');action.setError('');}setChecking(value);onSaving(value);}} refresh={refresh} changed={checkChanged} onChanged={()=>setCheckChanged(true)}/>}
  {conflict.panel}
  <div className="paper-review-detail">
   <form className="stack paper-editor" onSubmit={event=>{event.preventDefault();submit();}}>
    <h3>Correct record {score.slot} · {score.keeperName}</h3>
    {newer&&!action.busy&&<div className="notice" role="alert">This score changed. Your draft is still here.
     <button className="btn" type="button" disabled={saving} onClick={()=>change({},true)}>Discard draft and load current score</button>
    </div>}
    {!vault&&<p className="notice">Unlock this device to make corrections.</p>}
    <fieldset className="stack" disabled={disabled}>
     <legend>{score.sortedImport?'Imported values':'Arrows as entered'}</legend>
     <div className="paper-inputs">
      {marks.map((mark,i)=><Field label={'Arrow '+(i+1)} key={mark.id}>
       <select value={mark.symbol} onChange={event=>change({values:draft.values.map((s,j)=>i===j?event.target.value:s)})}>
        <ArrowOptions preset={preset}/>
       </select>
      </Field>)}
     </div>
     {(marks.length>0||marks.length<preset.arrowsPerEnd)&&<div className="paper-tools">
      {marks.length<preset.arrowsPerEnd&&<button type="button" className="btn" onClick={()=>change({values:[...draft.values,''],markIds:[...marks.map(m=>m.id),id()]})}>Add arrow</button>}
      {marks.length>0&&<button type="button" className="btn" onClick={()=>change({values:draft.values.slice(0,-1),markIds:draft.markIds.slice(0,-1)})}>Remove last arrow</button>}
     </div>}
     {changedArrows&&<div className="paper-total" aria-live="polite">
      <span>End total</span><strong>{before.complete?before.total:'Incomplete'} → {validation.complete?validation.total:'Incomplete'}</strong>
     </div>}
     {(canReviewPage||symbols)&&<label><input type="checkbox" checked={!!symbols} onChange={event=>change({cardOrder:event.target.checked?{symbols:Array(preset.arrowsPerEnd).fill(null),evidenceVersion:version!}:undefined})}/> Record card order</label>}
     {symbols&&<div className="stack">
      <div className="paper-inputs">
       {symbols.map((symbol,i)=><Field key={i} label={'Card position '+(i+1)}>
        <select value={symbol??'__choose__'} onChange={event=>change({cardOrder:{...draft.cardOrder!,symbols:symbols.map((s,j)=>i===j?event.target.value:s)}})}>
         <option value="__choose__" disabled>Choose</option><ArrowOptions preset={preset}/>
        </select>
       </Field>)}
      </div>
      {!cardReady&&<p className="notice">{version!==draft.cardOrder?.evidenceVersion?'The page changed. Clear card order and check the new page.':!ready?'Open the original before saving its order.':'Match the arrows above in the order shown on the card.'}</p>}
     </div>}
    </fieldset>
    {(needsTotal||score.writtenTotalRuling||draft.writtenTotalAction||recordTotals(score,preset,before).mismatch)&&
     <PaperTotalReview source={score.source} inlinePage ready={canReviewPage} writtenTotal={score.writtenTotal} calculatedTotal={calculated}
      evidenceId={evidenceId} evidencePage={score.evidencePage} ruling={score.writtenTotalRuling}
      rulingActive={writtenTotalRulingApplies({...score,marks},preset)} action={draft.writtenTotalAction} disabled={disabled}
      onChange={writtenTotalAction=>change({writtenTotalAction})}/>}
    {(!score.sortedImport||score.contextReview||visits.length>0||score.laneVisitId)&&<details className="paper-setup" open={!!score.contextReview||changedSetup||comparison?.orderAgrees===false}>
     <summary>{score.sortedImport?'Shooting setup':'Shooting order and setup'}</summary>
     {!score.sortedImport&&<fieldset disabled={disabled} className="stack">
     <label><input type="checkbox" checked={draft.orderKnown} onChange={e=>change({orderKnown:e.target.checked})}/> Entered in shooting order</label>
     <label><input type="checkbox" checked={draft.outOfOrder} onChange={e=>change({outOfOrder:e.target.checked})}/> Shot out of order this end</label>
    </fieldset>}
    {(score.contextReview||visits.length>0||score.laneVisitId)&&<Field label="Group and distance">
     <select aria-label="Reviewed shooting context" disabled={disabled} value={draft.laneVisitId??''} required={!!score.contextReview} onChange={e=>change({laneVisitId:e.target.value})}>
      <option value="">{score.contextReview?'Choose the setup used':'Keep current setup'}</option><option value="__unknown__">Unknown</option>
      {visits.map(v=><option key={v.id} value={v.id}>{visitChoice(data,v)}{v.id===score.laneVisitId?' · Current':''}</option>)}
     </select>
    </Field>}
    {score.contextReview&&<p className="notice">{score.contextReview.reason}</p>}
    </details>}
    <Field label="Correction reason"><textarea aria-label="Correction reason" rows={2} required maxLength={2000} disabled={disabled} value={draft.reason} onChange={e=>change({reason:e.target.value})}/></Field>
    {validation.errors.map(error=><p className="error" key={error}>{error}</p>)}
    {(round?.publication||round?.status==='closed'||event?.status==='published'||event?.status==='closed')&&
     <p className="notice">Applying this correction reopens results for review.</p>}
    {draftError&&<p role="alert" className="error">{draftError} <button className="btn" type="button" onClick={()=>change({})}>Retry</button></p>}
    {!!correction.length&&<p className="paper-correction">
     <strong>Record {score.slot}{correction.map(part=><Fragment key={part}> · <span>{part}</span></Fragment>)}</strong>
     <small>Correcting as {data.user.name}</small>
    </p>}
    <div className="paper-tools">
     <button className="btn primary" disabled={!allowed}>Apply correction</button>
     {hasDraft&&!newer&&<button type="button" className="btn" disabled={disabled||saving} onClick={()=>change({},true)}>Discard draft</button>}
    </div>
    <Feedback action={action}/>
   </form>
   <section className="paper-history-group" aria-label="Score history">
    <h3>History</h3>
    {records.filter(record=>editable.has(record.id)).map(record=><PaperReviewHistory data={data} key={JSON.stringify([record.id,record.revision])} score={record}/>)}
   </section>
  </div>
 </div>;
}

export function PaperReview(props:Props){
 const {scores,score,preset,data,onChoose,vault,onSaving}=props;
 const [visiblePage,setVisiblePage]=useState(''),[editorBusy,setEditorBusy]=useState(false);
 const [cardBusy,setCardBusy]=useState(false),[pending,setPending]=useState(false);
 const [changeKey,setChangeKey]=useState<string>(),[checkPending,setCheckPending]=useState(false);
 const selectedPaper=score?.source==='paper'&&vault&&scores.some(s=>s.id===score.id)?score:undefined;
 const scope=selectedPaper&&JSON.stringify([data.siteId,data.generation,data.user.id,selectedPaper.id]);
 const changing=!!scope&&changeKey===scope;
 const reviewSaving=useRef(onSaving);
 useEffect(()=>{reviewSaving.current=onSaving;},[onSaving]);
 useEffect(()=>{
  if(!changing)return;
  reviewSaving.current(true);
  return ()=>reviewSaving.current(false);
 },[changing]);
 useEffect(()=>{if(changeKey&&!changing)setChangeKey(undefined);},[changing,changeKey]);
 const cardRef=useRef<HTMLDivElement>(null),detailRef=useRef<HTMLDivElement>(null);
 function moveTo(section:typeof cardRef){
  const target=section.current;
  if(!target)return;
  // Move focus during the tap. The reviewer may be typing by the next frame.
  target.focus({preventScroll:true});
  requestAnimationFrame(()=>{
   if(document.activeElement===target)target.scrollIntoView({block:'start'});
  });
 }
 const people=new Map(data.entries.map(e=>[e.id,e]));
 const pairs=new Map<string,ScoreEnd[]>();
 const key=(s:ScoreEnd)=>JSON.stringify([s.eventId,roundIdOf(s),s.entryId,s.end]);
 // Only the current event, round and authorized correction slots reach this view.
 for(const record of scores){
  const group=pairs.get(key(record))??[];
  group.push(record);pairs.set(key(record),group);
 }
 // The check may include an already visible digital partner. It never
 // extends the correction picker or the authorized history slots.
 const editable=new Set(scores.map(record=>record.id));
 for(const visible of data.scores){
  if(visible.source!=='digital'||editable.has(visible.id))continue;
  const group=pairs.get(key(visible));
  if(group?.length===1&&group[0].source==='paper'&&group[0].canCheckPaper&&group[0].keeperId!==visible.keeperId&&group[0].slot!==visible.slot)
   group.push(visible);
 }
 const compare=(a:ScoreEnd,b:ScoreEnd)=>a.slot.localeCompare(b.slot);
 const differences:ScoreEnd[]=[],toCheck:ScoreEnd[]=[];
 const round=scores[0]&&findRound(data,scores[0]);
 const double=round&&roundPolicy(round)==='double';
 for(const group of pairs.values()){
  const invalid=group.filter(s=>!validateScore(s,preset).valid);
  if(invalid.length){
   // Start with the original when both totals are wrong. Otherwise open
   // the record needing correction, within the reviewer's permitted slots.
   differences.push(invalid.find(s=>s.source==='paper'&&editable.has(s.id))??
    invalid.find(s=>editable.has(s.id))??group[0]);
   continue;
  }
  if(group.length!==2)continue;
  const comparison=compareEnds(group[0],group[1],preset);
  if(double&&comparison.status==='agreed'){
   const paper=group.find(record=>record.source==='paper'),other=group.find(record=>record.source==='digital');
   if(paper?.canCheckPaper&&other&&!paperCheckCurrent(paper,other))toCheck.push(paper);
  }
  if(comparison.status==='disputed'||comparison.status==='invalid'||comparison.orderAgrees===false)
   differences.push(group.find(s=>s.source==='paper')??group[0]);
 }
 const records=score?pairs.get(key(score))!.filter(s=>s.id===score.id||s.slot!==score.slot&&s.keeperId!==score.keeperId).sort(compare):[];
 const paper=score?.source==='paper'?score:records.find(s=>s.source==='paper');
 const item=double&&paper?original(data,paper):undefined;
 const rows=paper&&item?cardRows(paper,pairs.values(),preset,item._version,
  id=>editable.has(id)&&!!vault?.readDraft('correction:'+id)):[];
 const pageKey=rows.length>1&&item&&paper?JSON.stringify([item.id,item._version,item.hash,paper.evidencePage,
  paper.eventId,roundIdOf(paper),paper.entryId,paper.slot,paper.keeperId]):'';
 const showPage=useCallback((value:boolean)=>setVisiblePage(previous=>value?pageKey:previous===pageKey?'':previous),[pageKey]);
 const wholeCard=pageKey?{ready:visiblePage===pageKey,busy:cardBusy||pending,back:()=>moveTo(cardRef)}:undefined;
 // Keep the two queues available for the next page without offering
 // to navigate to the same ends already shown on this one.
 const current=new Set(wholeCard?rows.map(row=>key(row.paper)):[]);
 const pendingChecks=toCheck.filter(s=>!current.has(key(s)));
 const needsReview=differences.filter(s=>!current.has(key(s)));
 const name=(s:ScoreEnd)=>[people.get(s.entryId)?.name,'End '+s.end,s.slot+' · '+s.keeperName].join(' · ');
 return <section className="panel stack paper-review" aria-label="Review scores">
  <header className="paper-review-heading">
   <h2>Review scores</h2>
   {!changing&&pendingChecks.length>0&&!(score&&pendingChecks.length===1&&key(score)===key(pendingChecks[0]))&&<button type="button" className="btn" disabled={wholeCard?.busy} onClick={()=>{
    const i=pendingChecks.findIndex(s=>score&&key(s)===key(score));
    onChoose(pendingChecks[(i+1)%pendingChecks.length].id);
   }}>Paper checks ({pendingChecks.length})</button>}
   {!changing&&needsReview.length>0&&!(score&&needsReview.length===1&&key(score)===key(needsReview[0]))&&<button type="button" className="btn" disabled={wholeCard?.busy} onClick={()=>{
    const i=needsReview.findIndex(s=>score&&key(s)===key(score));
    onChoose(needsReview[(i+1)%needsReview.length].id);
   }}>{score?'Next to review':'Review differences'} ({needsReview.length})</button>}
  </header>
  <Field label="Score to review"><select ref={props.pickerRef} aria-label="Received record to correct" disabled={changing||cardBusy||pending} value={score?.id??''} onChange={e=>onChoose(e.target.value)}>
   <option value="">Choose a record</option>
   {scores.map(s=><option key={s.id} value={s.id}>{name(s)}</option>)}
  </select></Field>
  {selectedPaper&&vault&&<PaperSourceChange key={scope} data={data} scores={scores} score={selectedPaper} vault={vault}
   refresh={props.refresh} original={original} captures={props.captures} pendingRounds={props.pendingRounds}
   busy={cardBusy||pending||editorBusy||checkPending} open={changing} onOpen={value=>setChangeKey(value?scope:undefined)}/>}
  {!changing&&wholeCard&&item&&paper&&<div tabIndex={-1} ref={cardRef} className="card-anchor">
   <PaperReviewCard key={pageKey} item={item} page={paper.evidencePage!} name={people.get(paper.entryId)?.name??'Archer'}
    selected={paper.end} rows={rows} preset={preset} ready={wholeCard.ready} onReady={showPage}
    refresh={props.refresh} busy={editorBusy||cardBusy} onBusy={value=>{setCardBusy(value);onSaving(value);}}
    pending={pending} onPending={setPending} onReview={record=>{onChoose(record.id);moveTo(detailRef);}}/>
  </div>}
  {!changing&&score&&<div tabIndex={-1} ref={detailRef} className="card-anchor">
   <ScoreReview key={score.id} {...props} score={score} records={records} wholeCard={wholeCard} onCheckPending={setCheckPending}
    onSaving={value=>{setEditorBusy(value);onSaving(value);}}/>
  </div>}
 </section>;
}
