import {useEffect,useRef,useState} from 'react';
import {ChevronLeft,ChevronRight,Undo2} from 'lucide-react';
import {cardFor,changeEnd,endHistory,quickPoints,quickValues,sumArrows,type QuickValue} from '../../domain/quick-practice';
import {editPractice,type PrivateDraft} from '../quick-practice';
import type {Vault} from '../persistence';
import {OrderSwitch,ScoringSheet,type DisplayOrder} from '../ScoringReview';
import {PracticeCard} from './PracticeCards';

type Props={vault:Vault;draft:PrivateDraft;sync:()=>Promise<void>;home:()=>void;onUnsavedChange:(v:boolean)=>void};
type Action=Parameters<typeof changeEnd>[3];
type Tap={action:Action;code:string;end:number};
// Arrows the device couldn’t save, kept while the screen is locked.
const unsaved=new Map<string,Tap[]>();
export function PracticeScoring({vault,draft,sync,home,onUnsavedChange}:Props){
 const {practice:p,code,end,dirty}=draft;
 const [order,setOrder]=useState<DisplayOrder>('low'),[selected,setSelected]=useState<number>();
 const [review,setReview]=useState<'card'|'finish'>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const [saving,setSaving]=useState(false),[failed,setFailed]=useState(()=>unsaved.has(p.id));
 const queue=useRef<Tap[]>(unsaved.get(p.id)??[]),draining=useRef(false),moving=useRef(false),target=useRef<HTMLButtonElement>(null);
 const card=cardFor(p,code),values=card.round[end-1],history=endHistory(p,code,end);
 const rows=values.map((value,i)=>({value,i}));
 if(order==='low')rows.sort((a,b)=>quickPoints(a.value)-quickPoints(b.value));
 const full=values.length===p.perEnd;
 const idx=p.guests.findIndex(g=>g.code===code),next=p.guests[(idx+1)%p.guests.length];
 const tally=card.round.flat(),blocked=busy||saving||failed;
 useEffect(()=>{target.current?.scrollIntoView({block:'nearest',inline:'nearest'});},[code]);
 useEffect(()=>{
  if(queue.current.length)onUnsavedChange(true);
  return ()=>{if(queue.current.length)unsaved.set(p.id,queue.current);else unsaved.delete(p.id);};
 },[p.id]);
 useEffect(()=>{
  function warn(e:BeforeUnloadEvent){if(queue.current.length||moving.current){e.preventDefault();e.returnValue=true;}}
  window.addEventListener('beforeunload',warn);
  return ()=>window.removeEventListener('beforeunload',warn);
 },[]);
 function tap(action:Action){
  if(failed||moving.current)return;
  queue.current.push({action,code,end});setSelected(undefined);void drain();
 }
 async function drain(){
  if(draining.current)return;
  draining.current=true;onUnsavedChange(true);setSaving(true);setError('');setFailed(false);
  try{
   while(queue.current.length){
    const current=queue.current[0];
    await editPractice(vault,p.id,d=>{
     if(d.code!==current.code||d.end!==current.end)throw Error('Select the archer again.');
     d.practice.changes.push(changeEnd(d.practice,current.code,current.end,current.action));d.dirty=true;
    });
    queue.current.shift();
   }
   void sync();
  }catch{setFailed(true);}
  finally{setSaving(false);draining.current=false;onUnsavedChange(queue.current.length>0);}
 }
 async function update(guest:string,n:number,finish=false){
  if(queue.current.length||moving.current)return;
  moving.current=true;onUnsavedChange(true);setBusy(true);setError('');
  try{
   await editPractice(vault,p.id,d=>{
    if(d.practice.finished||d.practice.changes.length!==p.changes.length)throw Error('Check the current end.');
    d.code=guest;d.end=n;
    if(finish){d.practice.finished=true;d.dirty=true;}
   });
   setSelected(undefined);setReview(undefined);
   if(finish){window.scrollTo(0,0);void sync();}
  }catch{setReview(undefined);setError('This change wasn’t saved. Check this device and try again.');}
  finally{moving.current=false;onUnsavedChange(false);setBusy(false);}
 }
 function mark(value:QuickValue){tap({value,index:selected});}
 const totals=review==='finish'?p.guests.map(g=>cardFor(p,g.code)):[],missing=totals.reduce((n,c)=>n+c.ends*c.perEnd-c.round.flat().length,0);
 return <>
  <div className="row spread"><button className="score-link" disabled={blocked} onClick={home}><ChevronLeft size={17}/>My practices</button>
   <button className="score-link" disabled={blocked||!p.changes.length||!!draft.problem&&draft.problem!=='full'} onClick={()=>setReview('finish')}>Finish practice</button></div>
  <div className="quick-people" role="group" aria-label="Choose an archer">
   {p.guests.map(g=><button key={g.code} disabled={blocked} aria-pressed={code===g.code} ref={code===g.code?target:null} onClick={()=>void update(g.code,end)}>
    {g.self?'Me':g.name}{g.personId?' · Roster':''} <span className="guest-label">{g.code}</span>
   </button>)}
  </div>
  <section className="panel quick-pad">
   <div className="row spread">
    <h1>{card.guest.name} <span className="guest-label">{code}</span></h1>
    <button className="score-link" disabled={blocked} onClick={()=>setReview('card')}>Scorecard · {tally.length?sumArrows(tally)+' pts':'—'}</button>
   </div>
   <div className="quick-nav">
    <button aria-label="Previous end" disabled={blocked||end===1} onClick={()=>void update(code,end-1)}><ChevronLeft size={20}/></button>
    <strong>End {end} of {p.ends}{p.distance?' · '+p.distance+' '+p.unit:''}</strong>
    <button aria-label="Next end" disabled={blocked||end===p.ends} onClick={()=>void update(code,end+1)}><ChevronRight size={20}/></button>
   </div>
   <div className="row spread quick-arrows">
    <div role="group" aria-label="Recorded arrows">{rows.map(({value,i})=><button key={i} aria-pressed={selected===i} disabled={blocked} aria-label={'Arrow '+(i+1)+', '+value} onClick={()=>setSelected(selected===i?undefined:i)}>{value}</button>)}
     {Array.from({length:p.perEnd-values.length},(_,i)=><span aria-hidden="true" key={'empty'+i}>—</span>)}
    </div>
    <strong>{values.length?sumArrows(values):'—'} / {p.perEnd*10}</strong>
   </div>
   <div className="quick-status" role="status" aria-label="Current end save status">
    {values.length} of {p.perEnd} arrows{failed?' · Save failed':saving?' · Saving…':dirty?' · Saved on this device':p.changes.length?' · Received by server':''}
   </div>
   {failed&&<div role="alert" className="notice error"><p>{queue.current.length} {queue.current.length===1?'change':'changes'} not saved for {card.guest.name} · {code}, end {end}. Check this device has free space.</p>
    <div className="row"><button onClick={()=>void drain()}>Retry save</button>
     <button onClick={()=>{if(window.confirm('Discard only the unsaved changes for this end?')){queue.current=[];onUnsavedChange(false);setFailed(false);}}}>Discard unsaved changes</button></div>
   </div>}
   {error&&<p className="notice error" role="alert">{error}</p>}
   {selected!==undefined&&<div className="row spread"><span>Replace arrow {selected+1}</span><button onClick={()=>tap({remove:selected})}>Remove arrow</button></div>}
   <div className="keypad" role="group" aria-label="Arrow value keypad">
    {quickValues.map(v=><button key={v} className="score-key" disabled={busy||failed||full&&selected===undefined} onClick={()=>mark(v)}>{v}</button>)}
   </div>
   <div className="quick-move">
    <button disabled={blocked||history.length<2} onClick={()=>tap({undo:true})}><Undo2 size={17}/>Undo</button>
    {p.guests.length>1?<button className="btn primary" disabled={blocked} onClick={()=>void update(next.code,end)}>Next Archer <ChevronRight size={18}/></button>
    :end<p.ends?<button className="btn primary" disabled={blocked} onClick={()=>void update(code,end+1)}>Go to end {end+1} <ChevronRight size={18}/></button>
    :<button className="btn primary" disabled={blocked} onClick={()=>setReview('card')}>Review scorecard</button>}
   </div>
   <OrderSwitch value={order} onChange={setOrder}/>
   <p className="hint">Tap an arrow to change it. M is a miss. X scores 10.</p>
  </section>
  {review==='card'&&<ScoringSheet title="Scorecard" context="Choose an end to review or edit." onClose={()=>setReview(undefined)}>
   <PracticeCard card={card} select={n=>void update(code,n)}/>
  </ScoringSheet>}
  {review==='finish'&&<ScoringSheet title="Finish practice?" context={p.guests.some(g=>g.self)?'Check the scores before locking them. Your own card will go to My shooting.':'Check the scores before locking them. You can share each card separately.'} onClose={()=>setReview(undefined)}>
   <div className="stack">
    {totals.map(c=><div className="quick-row" key={c.guest.code}><span><strong>{c.guest.name}{p.guests.find(g=>g.code===c.guest.code)?.personId?' · Roster':''} · {c.guest.code}</strong><small>{c.round.flat().length} of {c.ends*c.perEnd} arrows</small></span><strong>{c.round.flat().length?sumArrows(c.round.flat())+' pts':'—'}</strong></div>)}
    {!!missing&&<p className="notice">{missing} unrecorded {missing===1?'arrow stays':'arrows stay'} blank. Only entered arrows count.</p>}
    <button className="btn primary" disabled={blocked} onClick={()=>void update(code,end,true)}>Finish and lock scores</button>
   </div>
  </ScoringSheet>}
 </>;
}
