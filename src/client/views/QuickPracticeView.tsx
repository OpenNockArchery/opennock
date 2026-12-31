import type {Joined} from './ShootCodes';
import {ArcherProfile} from './ArcherProfile';
import {ArcherExport} from './ArcherExport';
import {Scanner} from './PrivateQr';
import {useEffect,useMemo,useRef,useState,useSyncExternalStore} from 'react';
import {ArrowRight,ChevronLeft,KeyRound,LockKeyhole,Plus} from 'lucide-react';
import {sumArrows,type CardReceipt,type Practice,type PracticeLibrary,type PracticeSummary} from '../../domain/quick-practice';
import {beginPractice,loadPractice,localPractice,localPractices,preserveCopy,privateRequest,type PrivateDraft} from '../quick-practice';
import type {Vault} from '../persistence';
import {ApiFailure} from '../api';
import {Field} from './shared';
import {PracticeScoring} from './PracticeScoring';
import {CompletedPractice,canSaveTo,Destination,PracticeCard,dateLabel} from './PracticeCards';
import {NewPractice} from './NewPractice';
import {MyShooting} from './MyShooting';
import './QuickPractice.css';

type Props={personal:boolean;initial?:Joined[]|'card';openHistory:()=>void;vault:Vault;sync:()=>Promise<void>;onUnsavedChange:(value:boolean)=>void};
type Library=Omit<PracticeLibrary,'more'>&{next:number|null};
const empty:Library={practices:[],cards:[],next:null};
function summary(d:PrivateDraft):PracticeSummary{
 const p=d.practice;
 return {id:p.id,copy:!!p.copyOf,expires:d.expires,created:p.created,count:p.guests.length,first:p.guests[0].name,finished:p.finished,version:0};
}
export function QuickPracticeView({personal,initial,openHistory,vault,sync,onUnsavedChange}:Props){
 const [historyFilter,setHistoryFilter]=useState({person:'',setup:''});
 const [starting,setStarting]=useState(Array.isArray(initial)),[ready,setReady]=useState(false);
 const s=useSyncExternalStore(vault.subscribe,vault.snapshot);
 const [id,setId]=useState(''),[card,setCard]=useState<CardReceipt|'unavailable'>(),[library,setLibrary]=useState(empty);
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[loadingFailed,setLoadingFailed]=useState(false);
 const [scanned,setScanned]=useState(false),[token,setToken]=useState(''),[person,setPerson]=useState(''),[redeeming,setRedeeming]=useState(initial==='card');
 const locked=useRef(false),round=useRef(0);
 const [now,setNow]=useState(Date.now);
 const resetClaim=()=>{setScanned(false);setToken('');setPerson('');setRedeeming(false);};
 const home=()=>{setId('');setStarting(false);setCard(undefined);setError('');resetClaim();window.scrollTo(0,0);};
 const show=(next:string)=>{resetClaim();setStarting(false);setId(next);setNow(Date.now());window.scrollTo(0,0);};
 // Private account cards and cards linked to managed profiles are distinct.
 // Never relabel a removed profile's card as the signed-in user's own.
 const managed=useMemo(()=>new Map(s.bootstrap.people.filter(p=>p.guardianIds.includes(s.bootstrap.user.id)).map(p=>[p.id,p.name])),[s.bootstrap.people,s.bootstrap.user.id]);
 const available=useMemo(()=>library.cards.filter(c=>c.person===null||managed.has(c.person)),[library.cards,managed]);
 const removed=card&&card!=='unavailable'&&card.person!==null&&!managed.has(card.person);
 useEffect(()=>{
  if(removed)setCard('unavailable');
  if(historyFilter.person&&!managed.has(historyFilter.person))setHistoryFilter({person:'',setup:''});
  if(available.length!==library.cards.length)setLibrary(previous=>previous.cards===library.cards?{...previous,cards:available}:previous);
 },[removed,available,library.cards,managed,historyFilter.person]);
 const d=localPractice(s,id);
 const offline=localPractices(s,now);
 const drafts=offline.filter(d=>d.practice.guests.some(g=>g.self)&&(!d.practice.finished||d.dirty));
 const pending=drafts.filter(d=>d.practice.finished).map(d=>d.practice.id).sort().join(',');

 async function fetchLibrary(offset=0){
  const n=++round.current;
  try{
   const data=await privateRequest<PracticeLibrary>(vault,{action:'library',offset});
   if(n!==round.current)return;
   setLoadingFailed(false);setReady(true);
   setLibrary(previous=>({practices:[...offset?previous.practices:[],...data.practices],
     cards:[...new Map([...offset?previous.cards:[],...data.cards].map(c=>[c.id,c])).values()],moreCards:data.moreCards,next:data.more?offset+25:null}));
  }catch{if(n===round.current)setLoadingFailed(true);}
 }
 useEffect(()=>{
  const tick=()=>setNow(Date.now()),timer=setInterval(tick,30000);
  const reload=()=>{
   tick();if(id||card)return;
   if(navigator.onLine)void fetchLibrary();
   else if(personal)setLoadingFailed(true);
  };
  reload();window.addEventListener('online',reload);window.addEventListener('focus',reload);
  return ()=>{round.current++;clearInterval(timer);window.removeEventListener('online',reload);window.removeEventListener('focus',reload);};
 },[vault,id,card,s.bootstrap.generation,pending,personal]);
 async function run(fn:()=>Promise<void>){
  if(locked.current)return;
  locked.current=true;setBusy(true);setError('');
  try{await fn();}
  catch(err){setError(err instanceof ApiFailure?err.message:'Could not complete that step. Check this device and try again.');}
  finally{locked.current=false;setBusy(false);}
 }
 async function open(target:string){
  const local=localPractice(vault.state,target);
  if(!local||!local.dirty&&navigator.onLine){
   try{await loadPractice(vault,target);}
   catch(err){if(!local||err instanceof ApiFailure&&[401,403,404,410].includes(err.status))throw err;}
  }
  show(target);
 }
 const practices=new Map(library.practices.filter(p=>p.expires>now).map(p=>[p.id,p]));
 for(const draft of offline)practices.set(draft.practice.id,summary(draft));
 const back=<button className="score-link" disabled={busy} onClick={home}><ChevronLeft size={18}/>{personal?'My shooting history':'My practices'}</button>;
 const notice=error&&<p className="notice error" role="alert">{error}</p>;
 if(card==='unavailable'||removed)return <div className="quick scoring stack"><div>{back}</div><p role="status">This scorecard is no longer available to this account.</p></div>;
 if(card)return <div className="quick scoring stack"><div>{back}</div>
  <div className="row spread"><h1>My scorecard</h1><span className="quick-private" aria-label="Private" title="Only you"><LockKeyhole size={17}/>{card.person!==null&&managed.get(card.person)}</span></div>
  <PracticeCard card={card.card}/></div>;
 if(id)return <div className="quick scoring stack">
  {notice}
  {!d?<>{back}<p role="alert">This practice expired or is unavailable.</p></>:<>
   {d.problem==='conflict'&&<section className="notice stack" role="alert"><p>This practice changed on another device. Preserve these scores separately to keep both versions.</p>
    <button disabled={busy} onClick={()=>void run(async()=>{show(await preserveCopy(vault,id));void sync();})}>Keep both practices</button></section>}
   {(d.problem==='rejected'||d.problem==='full')&&<p role="alert" className="notice error">Only saved on this device. {d.problem==='full'?'There’s no room for it online until older practices expire. ':'Check your device clock and '}<button onClick={()=>void run(async()=>{
    await vault.mutate(state=>{const local=localPractice(state,id);if(local)delete local.problem;});void sync();
   })}>Retry delivery</button></p>}
   {d.practice.finished?<CompletedPractice key={id} vault={vault} draft={d} back={back} history={personal?home:openHistory}/>
    :<PracticeScoring key={id} draft={d} vault={vault} sync={sync} home={home} onUnsavedChange={onUnsavedChange}/>}
  </>}
 </div>;
 if(personal&&!starting)return <MyShooting choice={historyFilter} choose={setHistoryFilter} local={<><ArcherProfile data={s.bootstrap}/><ArcherExport vault={vault}/>{notice}{drafts.map(d=>
  <button key={d.practice.id} className="quick-row" disabled={busy} onClick={()=>void run(()=>open(d.practice.id))}>
   <span>{dateLabel(d.practice.created)}<small>{d.practice.finished?'Saved on this device':'Practice in progress'}</small></span>
   <span>{d.practice.finished?'Review':'Resume'} <ArrowRight size={16}/></span>
  </button>)}</>} cards={available} profiles={managed} ready={ready} failed={loadingFailed} more={!!library.moreCards}
  load={reset=>void fetchLibrary(reset?0:library.next??0)} start={()=>{setHistoryFilter({person:'',setup:''});setStarting(true);window.scrollTo(0,0);}} open={receipt=>{setCard(receipt);window.scrollTo(0,0);}}/>;
 const form=<NewPractice joined={Array.isArray(initial)?initial:undefined} data={s.bootstrap} start={start} busy={busy} includeMe={personal}/>;
 if(personal)return <div className="quick scoring stack"><div>{back}</div>{notice}{form}</div>;
 const hasSessions=practices.size>0||available.length>0;
 return <div className="quick scoring stack">
  <div className="row spread"><h1>Quick practice</h1><span className="quick-private"><LockKeyhole size={15}/>Always private</span></div>
  <p className="muted">Practice sheets are kept for 60 days. Saved cards stay in My shooting.</p>
  {notice}
  {hasSessions&&!redeeming&&<button className="btn primary" aria-expanded={starting} onClick={()=>setStarting(!starting)}><Plus size={18}/>{starting?'Close new practice':'New practice'}</button>}
  <div className="quick-form" hidden={redeeming||hasSessions&&!starting} onFocus={()=>setStarting(true)}>{form}</div>
  <div className="row spread"><button className="score-link" disabled={busy} aria-expanded={redeeming} onClick={()=>{resetClaim();setRedeeming(!redeeming);setError('');}}><KeyRound size={17}/>Scan or enter code</button><button className="score-link" disabled={busy} onClick={openHistory}>View my shooting <ArrowRight size={16}/></button></div>
  {redeeming&&<form className="panel stack" autoComplete="off" aria-label="Link a private scorecard" onSubmit={e=>{
   e.preventDefault();if(!canSaveTo(vault,person))return;void run(async()=>{
    const receipt=await privateRequest<CardReceipt>(vault,{action:'redeem',token:token.trim(),person:person||null});
    resetClaim();setCard(receipt);window.scrollTo(0,0);
   });
  }}>
   <h2>Save one scorecard</h2>
   <Scanner kind="CARD" disabled={busy} onRead={value=>{setToken(value);setScanned(true);setError('');}}/>
   {scanned&&<p role="status">Code scanned. Save this card to My shooting?</p>}
   <Field label="Link code"><input type="password" autoComplete="off" maxLength={128} required value={token} onChange={e=>{setToken(e.target.value);setScanned(false);}}/></Field>
   <Destination vault={vault} person={person} setPerson={setPerson}/>
   <button className="btn primary" disabled={busy||!token.trim()||!canSaveTo(vault,person)}>Save scorecard</button>
  </form>}
  <section className="quick-list stack">
   {Array.from(practices.values()).sort((a,b)=>b.created-a.created).map(p=><button className="quick-row" key={p.id} disabled={busy} onClick={()=>void run(()=>open(p.id))}>
    <span><strong>{p.copy?'Copy · ':''}{p.first}{p.count>1?' + '+(p.count-1):''}</strong><small>{dateLabel(p.created)} · Expires {dateLabel(p.expires)}{localPractice(s,p.id)?.problem?' · Needs review':''}</small></span>
    <span>{p.finished?'Review':'Resume'} <ArrowRight size={16}/></span>
   </button>)}
   {available.map(c=><button className="quick-row" key={c.id} disabled={busy} onClick={()=>{setCard(c);resetClaim();window.scrollTo(0,0);}}>
    <span><strong>{c.card.guest.name} · {c.card.guest.code}</strong><small>My scorecard · {dateLabel(c.card.created)}</small></span><span>{sumArrows(c.card.round.flat())} pts <ArrowRight size={16}/></span>
   </button>)}
   {library.next!==null&&<button onClick={()=>void fetchLibrary(library.next!)}>Load older practices</button>}
   {loadingFailed&&<button onClick={()=>void fetchLibrary()}>Refresh my practices</button>}
  </section>

 </div>;
 function start(p:Practice){
  void run(async()=>{
   onUnsavedChange(true);
   try{await beginPractice(vault,p);show(p.id);void sync();}
   finally{onUnsavedChange(false);}
  });
 }
}
