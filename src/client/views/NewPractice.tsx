import type {Joined} from './ShootCodes';
import {useEffect,useMemo,useRef,useState} from 'react';
import {ArrowRight,Check,Plus,UserRound,X} from 'lucide-react';
import type {Bootstrap} from '../../domain/types';
import type {ArcherMatch} from '../../domain/archer-codes';
import {createPractice,type Practice,type QuickArcher} from '../../domain/quick-practice';
import {Field} from './shared';
import {accountRequest} from './ArcherProfile';
import {Scanner} from './PrivateQr';

type Entry={key:string;archer:QuickArcher;label:string};
type Props={data:Bootstrap;start:(practice:Practice)=>void;busy:boolean;includeMe?:boolean;joined?:Joined[]};
export function NewPractice({data,start,busy,includeMe=false,joined=[]}:Props){
 const [me,setMe]=useState(includeMe),[selected,setSelected]=useState<Entry[]>(()=>joined.map(a=>({key:'#'+a.code,archer:a,label:a.name+' · '+a.code})));
 const [choosing,setChoosing]=useState(false),[query,setQuery]=useState(''),[bulk,setBulk]=useState(false);
 const [names,setNames]=useState(''),[lookup,setLookup]=useState<{query:string;results:ArcherMatch[];error?:string}>();
 const [scan,setScan]=useState(''),[distance,setDistance]=useState(''),[unit,setUnit]=useState<'m'|'yd'>('m');
 const [ends,setEnds]=useState('10'),[arrows,setArrows]=useState('3'),[error,setError]=useState('');
 const search=useRef<HTMLInputElement>(null);
 const roster=useMemo(()=>{
  const names=new Map<string,number>();
  for(const p of data.people)names.set(p.name,(names.get(p.name)??0)+1);
  return data.people.map(p=>{
   const number=p.source==='quick-archers'?'':p.externalId?.trim()??'';
   const label=names.get(p.name)!>1?[p.name,...p.bowTypes,number||p.id.slice(-6)].join(' · '):p.name;
   return {id:p.id,name:p.name,number,label};
  }).sort((a,b)=>a.label.localeCompare(b.label));
 },[data.people]);
 const key=query.trim().toLocaleLowerCase();
 const matches=roster.filter(p=>p.label.toLocaleLowerCase().includes(key)||!!p.number&&p.number.toLocaleLowerCase()===key);
 const count=Number(me)+selected.length;
 const removed=selected.some(({archer:a})=>typeof a==='object'&&'personId'in a&&!roster.some(p=>p.id===a.personId));
 const results=lookup?.query===key?lookup:undefined;
 useEffect(()=>{
  if(!choosing||bulk||!scan&&(key.length<2||!navigator.onLine))return;
  const controller=new AbortController(),signal=controller.signal;
  const timer=setTimeout(()=>{
   void accountRequest<{matches:ArcherMatch[]}>(data,scan?{action:'scan',token:scan}:{action:'search',query:key},signal)
    .then(r=>{if(!signal.aborted)setLookup({query:key,results:r.matches});})
    .catch(()=>{if(!signal.aborted)setLookup({query:key,results:[],error:scan?'Ask for a new profile QR.':'Account search unavailable.'});});
  },scan?0:350);
  return ()=>{clearTimeout(timer);controller.abort();};
 },[key,scan,choosing,bulk,data.siteId,data.user.id,data.generation]);
 function close(){
  setChoosing(false);setBulk(false);setQuery('');setNames('');setScan('');setLookup(undefined);setError('');
 }
 function add(entries:Entry[]){
  if(!entries.length||entries.some(e=>!e.label.trim()))return;
  if(count+entries.length>100){setError('Choose up to 100 archers.');return;}
  if(entries.some(e=>selected.some(v=>v.key===e.key))){setError('Already added.');return;}
  setSelected([...selected,...entries]);close();
 }
 function guest(name:string):Entry{return {key:crypto.randomUUID(),archer:name,label:name};}
 const guestNames=names.split(/\r?\n/).map(n=>n.trim()).filter(Boolean);
 return <form className="panel stack quick-setup" aria-label="New quick practice" onSubmit={e=>{
  e.preventDefault();setError('');
  if(removed||busy||!count||choosing)return;
  try{
   const archers:QuickArcher[]=selected.map(row=>row.archer);
   if(me)archers.unshift({self:true,name:data.user.name.trim()||'Me'});
   start(createPractice(archers,{ends:Number(ends),perEnd:Number(arrows),distance:distance?Number(distance):null,unit}));
  }catch(err){setError((err as Error).message);}
 }}>
  <div className="row spread"><h2>Who’s shooting?</h2>{count>0&&<span className="muted">{count} {count===1?'archer':'archers'}</span>}</div>
  <div className="quick-picks">
   <button type="button" aria-pressed={me} onClick={()=>setMe(!me)}>{me?<Check size={18}/>:<UserRound size={18}/>}Me</button>
   <button type="button" aria-expanded={choosing} onClick={()=>{
    if(choosing)close();else{setChoosing(true);requestAnimationFrame(()=>search.current?.focus());}
   }}>{choosing?<X size={18}/>:<Plus size={18}/>}{choosing?'Cancel':'Add archer'}</button>
  </div>
  {selected.length>0&&<div className="quick-chosen" role="group" aria-label="Selected archers">
   {selected.map(({key,archer:a,label},i)=><div key={key} className="quick-guest">
    {typeof a==='string'?<input aria-label={'Guest '+(i+1)} autoComplete="off" value={a} maxLength={200} onChange={e=>{
     const value=e.target.value;setSelected(selected.map(row=>row.key===key?{...row,archer:value,label:value}:row));
    }}/>:<span>{label}{'personId'in a&&<small>Roster</small>}</span>}
    <button type="button" aria-label={'Remove '+label} onClick={()=>setSelected(selected.filter(row=>row.key!==key))}><X size={17}/></button>
   </div>)}
  </div>}
  {removed&&<p role="alert">Remove the unavailable archer before starting.</p>}
  {choosing&&<section className="stack quick-picker" aria-label="Add archer">
   {bulk?<>
    <Field label="One guest per line"><textarea rows={4} maxLength={20100} value={names} onChange={e=>setNames(e.target.value)}/></Field>
    <button type="button" disabled={!guestNames.length||guestNames.some(n=>n.length>200)} onClick={()=>add(guestNames.map(guest))}>Add guests</button>
   </>:<>
    <Field label="Find an archer"><input ref={search} type="search" maxLength={210} placeholder="Name or #code" autoComplete="off" value={query}
     onChange={e=>{setQuery(e.target.value);setScan('');setLookup(undefined);setError('');}} onKeyDown={e=>{if(e.key==='Enter')e.preventDefault();}}/></Field>
    <div className="quick-options">
     {results?.results.map(a=><button type="button" key={a.code} onClick={()=>add([{key:'#'+a.code,archer:{name:a.name,code:a.code},label:a.name+' · '+a.code}])}>
      <span>{a.name} · {a.code}{!!a.clubs.length&&<small>{a.clubs.join(' · ')}</small>}</span><Plus size={18}/>
     </button>)}
     {!scan&&matches.slice(0,20).map(p=><button type="button" key={p.id} disabled={selected.some(row=>row.key==='person:'+p.id)}
      onClick={()=>add([{key:'person:'+p.id,archer:{name:p.name,personId:p.id},label:p.label}])}>{p.label}<Plus size={18}/></button>)}
    </div>
    {results?.error&&<p role="status">{results.error}</p>}
    {!matches.length&&results&&!results.error&&!results.results.length&&<p className="muted">No matches.</p>}
    <button type="button" className="score-link" disabled={!key||query.trim().length>200||query.includes('#')} onClick={()=>add([guest(query.trim())])}><Plus size={17}/>Add guest</button>
    <Scanner kind="ARCHER" onRead={token=>{setLookup(undefined);setScan(token);setQuery('');}}/>
   </>}
   <button type="button" className="score-link" onClick={()=>{setBulk(!bulk);setScan('');setLookup(undefined);}}>{bulk?'One archer':'Bulk entry'}</button>
  </section>}
  <div className="quick-distance">
   <Field label="Distance (optional)"><input type="number" inputMode="decimal" min="0.01" max={1000} step="any" placeholder="Any" value={distance} onChange={e=>setDistance(e.target.value)}/></Field>
   <Field label="Unit"><select value={unit} onChange={e=>setUnit(e.target.value as 'm'|'yd')}><option value="m">m</option><option value="yd">yd</option></select></Field>
  </div>
  <details><summary>Round · {ends} {ends==='1'?'end':'ends'} × {arrows} {arrows==='1'?'arrow':'arrows'}</summary>
   <div className="quick-pair">
    <Field label="Ends"><input type="number" inputMode="numeric" required min={1} max={100} value={ends} onChange={e=>setEnds(e.target.value)}/></Field>
    <Field label="Arrows per end"><input type="number" inputMode="numeric" required min={1} max={12} value={arrows} onChange={e=>setArrows(e.target.value)}/></Field>
   </div>
  </details>
  {error&&<p className="notice error" role="alert">{error}</p>}
  <button className="btn primary" disabled={busy||!count||removed||choosing||selected.some(row=>!row.label.trim())}>Start scoring <ArrowRight size={18}/></button>
 </form>;
}
