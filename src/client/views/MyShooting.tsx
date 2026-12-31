import {useMemo,type ReactNode} from 'react';
import {ArrowRight,ChevronRight,LockKeyhole} from 'lucide-react';
import {privateShooting,type CardReceipt} from '../../domain/quick-practice';
import {Field} from './shared';
import {dateLabel} from './PracticeCards';

type Props={
 choice:{person:string;setup:string};choose:(value:{person:string;setup:string})=>void;
 local:ReactNode;cards:CardReceipt[];profiles:Map<string,string>;ready:boolean;failed:boolean;more:boolean;
 load:(reset:boolean)=>void;start:()=>void;open:(receipt:CardReceipt)=>void;
};
export function MyShooting({choice,choose,local,cards,profiles,ready,failed,more,load,start,open}:Props){
 const {person,setup}=choice;
 const subject=person&&profiles.has(person)?person:null;
 const report=useMemo(()=>privateShooting(cards,subject,setup),[cards,subject,setup]);
 const {rows,arrows,complete,formats,filter}=report;
 return <section className="quick scoring stack" aria-label="Private shooting history">
  <div className="row spread"><h1>My shooting</h1><span className="quick-private"><LockKeyhole size={16}/>Only you</span></div>
  <p className="muted">Your saved scorecards stay in your account. Your club and coaches can’t see them.</p>
  <button className="btn primary" onClick={start}>Score myself <ArrowRight size={18}/></button>
  {local}
  {failed&&<div className="row"><p role="status">Couldn’t refresh your private history.</p><button onClick={()=>load(true)}>Try again</button></div>}
  {!ready&&!failed&&<p role="status">Loading your scorecards…</p>}
  {ready&&<>
   {!!profiles.size&&<Field label="Whose history"><select value={subject??''} onChange={e=>choose({person:e.target.value,setup:''})}>
    <option value="">My account</option>{Array.from(profiles,([id,name])=><option key={id} value={id}>{name}</option>)}
   </select></Field>}
   {!!formats.length&&<Field label="Practice format"><select value={filter} onChange={e=>choose({person,setup:e.target.value})}>
    <option value="">All formats</option>
    {formats.map(({key,label})=><option key={key} value={key}>{label}</option>)}
   </select></Field>}
   {!rows.length?<div className="panel stack">
     <h2>{more?'No matching cards on this page':'No saved cards yet'}</h2>
     <p>{subject?'Choose this archer when you keep a scorecard or use a link code.':'Choose Me in Quick practice. Finish the practice to keep your own card here, even when you score friends too.'}</p>
    </div>:<>
    <dl className="private-totals">
     <div><dt>Scorecards</dt><dd>{rows.length}</dd></div>
     <div><dt>Arrows</dt><dd>{arrows}</dd></div>
     <div><dt>Full rounds</dt><dd>{complete}</dd></div>
    </dl>
    <div className="panel stack shooting-history">
     <h2>Practice history</h2>
     <p className="muted">Newest first. Bars show points per recorded arrow out of 10. Misses count as zero.</p>
     <div className="private-history">
      {rows.map(({receipt,points,count,planned,average,label})=>
       <button key={receipt.id} className="private-entry" onClick={()=>open(receipt)}>
        <span className="row spread"><strong>{dateLabel(receipt.card.created)}</strong><strong>{count?points+' pts':'No arrows'} <ChevronRight size={17}/></strong></span>
        <span>{label} · {count} of {planned} arrows</span>
        <span className="private-average"><span aria-hidden="true"><i style={{width:(average??0)*10+'%'}}/></span>{average===null?'—':average.toFixed(2)}</span>
       </button>)}
     </div>
    </div>
   </>}
   {more&&<><p className="muted">Totals cover the scorecards loaded so far.</p><button onClick={()=>load(false)}>Load older scorecards</button></>}
  </>}
 </section>;
}
