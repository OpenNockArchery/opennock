import {PrivateQr} from './PrivateQr';
import {useEffect,useRef,useState,useMemo,type ReactNode} from 'react';
import {Check,Copy,QrCode,LockKeyhole} from 'lucide-react';
import {cardFor,sumArrows,type PersonalCard,type SavedPractice} from '../../domain/quick-practice';
import {privateRequest,type PrivateDraft} from '../quick-practice';
import {ApiFailure} from '../api';
import type {Vault} from '../persistence';
import {Field,download} from './shared';
import {archerNames} from '../labels';

export const dateLabel=(n:number)=>new Date(n).toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'});
export function canSaveTo(vault:Vault,person:string){
 const {people,user}=vault.state.bootstrap;
 return person===''||people.some(p=>p.id===person&&p.guardianIds.includes(user.id));
}
export function Destination({vault,person,setPerson}:{vault:Vault;person:string;setPerson:(s:string)=>void}){
 const b=vault.state.bootstrap,people=b.people.filter(p=>p.guardianIds.includes(b.user.id));
 if(!people.length&&!person)return null;
 return <Field label="Save to"><select value={person} onChange={e=>setPerson(e.target.value)}>
  {!canSaveTo(vault,person)&&<option disabled value={person}>Choose a new destination</option>}
  <option value="">My account</option>{[...archerNames(people,b.entries)].map(([id,name])=><option value={id} key={id}>{name}</option>)}
 </select></Field>;
}
export function PracticeCard({card,select}:{card:PersonalCard;select?:(n:number)=>void}){
 const values=card.round.flat();
 return <section className="panel stack quick-card">
  <div className="row spread"><h2>{card.guest.name} <span className="guest-label">{card.guest.code}</span></h2><strong>{values.length?sumArrows(values)+' pts':'—'}</strong></div>
  <p className="muted">{dateLabel(card.created)}{card.distance?' · '+card.distance+' '+card.unit:''} · {values.length} of {card.ends*card.perEnd} arrows</p>
  <div>
   <div className="card-line card-labels"><span>End</span><span>As entered</span><span>Total</span></div>
   {card.round.map((row,i)=>{
    const content=<><span>{i+1}</span><span>{[...row,...Array<string>(card.perEnd-row.length).fill('—')].join(' · ')}</span><strong>{row.length?sumArrows(row):'—'}</strong></>;
    return select?<button className="card-line" key={i} onClick={()=>select(i+1)}>{content}</button>:<div className="card-line" key={i}>{content}</div>;
   })}
  </div>
  {!select&&<button className="btn" onClick={()=>download('opennock-private-scorecard.json',JSON.stringify({format:'opennock-private-scorecard',version:1,unofficial:true,card},null,2))}>Download this scorecard</button>}
 </section>;
}

export function CompletedPractice({vault,draft,back,history}:{vault:Vault;draft:PrivateDraft;back:ReactNode;history:()=>void}){
 const {practice:p,dirty,expires}=draft;
 const [states,setStates]=useState<SavedPractice['links']>(),[guest,setGuest]=useState(p.guests[0].code);
 const [secret,setSecret]=useState(''),[copy,setCopy]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const seq=useRef(0),lock=useRef(false);
 async function refresh(){
  const current=++seq.current;
  try{
   const reply=await privateRequest<SavedPractice>(vault,{action:'read',id:p.id});
   if(current===seq.current){setStates(reply.links);setError('');}
  }catch{if(current===seq.current)setError('Connect to check which scorecards are linked.');}
 }
 useEffect(()=>{
  if(dirty)return;
  void refresh();
  const reload=()=>{if(!lock.current)void refresh();};
  window.addEventListener('online',reload);
  return ()=>{seq.current++;window.removeEventListener('online',reload);};
 },[dirty,p.id]);
 function clear(){setSecret('');setCopy('');}
 async function act(action:'share'|'revoke'){
  if(lock.current||dirty)return;
  lock.current=true;setBusy(true);setError('');seq.current++;clear();
  try{
   const result=await privateRequest<{token?:string}>(vault,{action,id:p.id,guest});
   if(action==='share'&&!document.hidden)setSecret(result.token!);
   setStates(old=>{
    const next={...old};
    if(action==='revoke')delete next[guest];else next[guest]='issued';
    return next;
   });
  }catch(err){
   setStates(undefined);
   setError(err instanceof ApiFailure?err.message:'Could not confirm this change. Check link status before trying again.');
  }finally{lock.current=false;setBusy(false);}
 }
 useEffect(()=>{
  const hide=()=>{if(document.hidden)clear();};
  document.addEventListener('visibilitychange',hide);
  return ()=>document.removeEventListener('visibilitychange',hide);
 },[]);
 const rows=useMemo(()=>p.guests.map(g=>{
  const card=cardFor(p,g.code),values=card.round.flat();
  return {g,card,count:values.length,score:sumArrows(values)};
 }),[p]);
 const {card,g:chosen}=rows.find(r=>r.g.code===guest)!,status=states?.[guest];
 const active=useRef<HTMLDivElement>(null);
 return <>
  <div className="row spread">{back}<span className="quick-private"><LockKeyhole size={15}/>Private</span></div>
  <h1>Final scores</h1>
  <div className="quick-finals" role="group" aria-label="Choose a scorecard">
   {rows.map(({g,count,score})=><button key={g.code} disabled={busy} aria-pressed={g.code===guest} onClick={()=>{
    setGuest(g.code);clear();setError('');
    requestAnimationFrame(()=>active.current?.scrollIntoView({block:'nearest'}));
   }}>
    <span><strong>{g.name}{g.self?' (me)':g.personId?' · Roster':''}</strong> <span className="guest-label">{g.code}</span>
     <small>{count} of {p.ends*p.perEnd} arrows</small>
    </span><strong>{count?score+' pts':'—'}</strong>
   </button>)}
  </div>
  <div className="stack" ref={active}>
   {error&&<p role="alert" className="notice error">{error}</p>}
   {chosen.self?(!card.round.flat().length?<p>No arrows recorded.</p>
    :dirty?<p role="status">Saved on this device. Your card will appear in My shooting after sync.</p>
    :status==='linked'?<div className="row spread"><span role="status"><Check size={16}/> Saved to My shooting</span><button className="score-link" onClick={history}>View my shooting</button></div>
    :<button disabled={busy} onClick={()=>void refresh()}>Check my scorecard</button>)
    :dirty?<p className="muted">Sharing will be available after this practice syncs.</p>
    :!states?<button disabled={busy} onClick={()=>void refresh()}>Check link status</button>
    :status==='linked'?<p role="status"><Check size={16}/> Card claimed</p>
    :secret?<div className="panel stack quick-secret">
     <h2>{card.guest.name} · {guest}</h2>
     <p>In Quick practice, choose Scan or enter code. Share with this archer only.</p>
     <PrivateQr token={secret} kind="CARD"/>
     <output className="secret-output" aria-label="Single-use link code">{secret}</output>
     <div className="row"><button onClick={()=>void Promise.resolve().then(()=>navigator.clipboard.writeText(secret)).then(()=>setCopy('Copied'),()=>setCopy('Select the code to copy it.'))}> <Copy size={16}/>Copy code</button>
      <button onClick={clear}>Hide code</button><span role="status">{copy}</span></div>
    </div>:<>
      {status==='issued'&&<p className="hint">Replacing the code cancels the previous one.</p>}
      <button disabled={busy} className="btn primary" onClick={()=>void act('share')}><QrCode size={18}/>{status==='issued'?'Replace link code':'Share scorecard'}</button>
    </>}
    {status==='issued'&&<div className="row"><button disabled={busy} className="score-link" onClick={()=>void act('revoke')}>Revoke code</button>
      <button className="score-link" disabled={busy} onClick={()=>{clear();void refresh();}}>Check link status</button></div>}
  </div>
  <PracticeCard card={card}/>
  <p className="muted">Practice and unused codes expire {dateLabel(expires)}.</p>
 </>;
}
