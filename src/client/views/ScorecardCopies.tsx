import {useId,useLayoutEffect,useRef,useState} from 'react';
import {ChevronDown,ChevronLeft,ChevronRight,ChevronUp,Download} from 'lucide-react';
import type {Bootstrap,Entry} from '../../domain/types';
import {cardCopyImage,cardCopyPdf,CardTooLarge,CardUnavailable,completeCard,type CardReader} from '../card-copy-pdf';
import './ScorecardCopies.css';

type Copy=NonNullable<Bootstrap['cardCopies']>[number];
type Format='png'|'pdf';

function save(blob:Blob,name:string){
 const url=URL.createObjectURL(blob),link=document.createElement('a');
 link.href=url;link.download=name;
 try{link.click();}finally{setTimeout(()=>URL.revokeObjectURL(url),1000);}
}

function Preview({reader,copy,part,alt}:{reader:CardReader;copy:Copy;part:{id:string;page:number};alt:string}){
 const [attempt,retry]=useState(0),[url,setUrl]=useState(''),[status,setStatus]=useState<'loading'|'ready'|'failed'>('loading');
 const [busy,setBusy]=useState<Format>(),[error,setError]=useState<Format|'large'>();
 const access=useRef<{signal:AbortSignal;release:()=>void}|null>(null);
 const multiple=completeCard(copy);
 useLayoutEffect(()=>{
  const controller=new AbortController(),signal=controller.signal;
  let src='';
  const release=()=>{if(src)URL.revokeObjectURL(src);src='';};
  access.current={signal,release};
  setStatus('loading');setUrl('');
  cardCopyImage(reader,part,copy.version,signal).then(blob=>{
   if(!signal.aborted){src=URL.createObjectURL(blob);setUrl(src);}
  }).catch(()=>{if(!signal.aborted)setStatus('failed');});
  return ()=>{controller.abort();release();access.current=null;};
 },[reader.siteId,reader.userId,part.id,part.page,copy.version,attempt]);

 async function download(format:Format){
  const current=access.current;
  if(!current||current.signal.aborted||busy)return;
  const {signal}=current;
  setError(undefined);setBusy(format);
  try{
   const blob=format==='pdf'?await cardCopyPdf(reader,copy,signal):await cardCopyImage(reader,part,copy.version,signal);
   if(signal.aborted)return;
   save(blob,'Scorecard-'+copy.slot+(format==='pdf'?'.pdf':'-page-'+part.page+'.png'));
   if(status==='failed')retry(n=>n+1);
  }catch(reason){
   if(signal.aborted)return;
   if(reason instanceof CardUnavailable){
    current.release();setUrl('');setStatus('failed');
   }
   setError(format==='pdf'&&reason instanceof CardTooLarge?'large':format);
  }finally{if(!signal.aborted)setBusy(undefined);}
 }
 const ready=status==='ready';
 return <>
  {ready&&<div className="round-copy-actions">
   {multiple&&<button type="button" disabled={!!busy} onClick={()=>void download('pdf')}>
    <Download size={16} aria-hidden/> Download PDF
   </button>}
   <a href={'/api/card-copies/'+encodeURIComponent(part.id)} referrerPolicy="no-referrer" download
    aria-disabled={!!busy} onClick={e=>{e.preventDefault();void download('png');}}>
    {!multiple&&<Download size={16} aria-hidden/>} {multiple?'Download part':'Download'}
   </a>
  </div>}
  {busy&&<p role="status">{busy==='pdf'?'Preparing PDF…':'Preparing download…'}</p>}
  {error==='large'?<p role="alert">This card is too large for one PDF. Download each part separately.</p>:
   error?<div className="row">
    <p role="alert">{error==='pdf'?'Can’t download the PDF. Try again.':'Can’t download this image. Try again.'}</p>
    <button type="button" onClick={()=>void download(error)}>Retry</button>
   </div>:status==='failed'&&!busy?<div className="row">
    <p role="alert">Can’t open this card. Check your connection or ask the organizer.</p>
    <button type="button" onClick={()=>retry(n=>n+1)}>Try again</button>
   </div>:null}
  {status==='loading'&&<p role="status">Opening card…</p>}
  {url&&<img hidden={!ready} src={url} alt={alt} onLoad={()=>setStatus('ready')}
   onError={()=>{access.current?.release();setUrl('');setStatus('failed');}}/>}
 </>;
}

function Card({copy,archer,index,reader}:{copy:Copy;archer:string;index?:number;reader:CardReader}){
 const [open,setOpen]=useState(false),[position,select]=useState(0),panel=useId();
 const label='Record '+copy.slot+' · ';
 const parts=completeCard(copy)?copy.parts:undefined,part=parts?.[position]??copy;
 const number=parts?position+1:copy.part?.number,total=parts?.length??copy.part?.total;
 const detail=(number?'Part '+number+' of '+total+' · ':'')+'Page '+part.page;
 const suffix=index?' · Copy '+index:'';
 useLayoutEffect(()=>{
  if(!open)return;
  const close=()=>setOpen(false);
  window.addEventListener('pagehide',close);window.addEventListener('popstate',close);
  return ()=>{window.removeEventListener('pagehide',close);window.removeEventListener('popstate',close);};
 },[open]);
 return <div className="round-card">
  <button type="button" aria-controls={panel} aria-expanded={open} onClick={()=>{select(0);setOpen(!open);}}>
   {open?<ChevronUp size={18} aria-hidden/>:<ChevronDown size={18} aria-hidden/>}
   {label+(parts?parts.length+' parts':detail)+suffix}
  </button>
  <div id={panel} hidden={!open}>
   {open&&parts&&<div className="round-copy-parts">
    <button type="button" aria-label="Previous part" onClick={()=>select(position-1)} disabled={position===0}>
     <ChevronLeft size={18} aria-hidden/><span>Previous part</span>
    </button>
    <span role="status">{detail}</span>
    <button type="button" aria-label="Next part" onClick={()=>select(position+1)} disabled={position===parts.length-1}>
     <span>Next part</span><ChevronRight size={18} aria-hidden/>
    </button>
   </div>}
   {open&&<Preview key={position} copy={copy} part={part} alt={archer+' · '+label+detail+suffix} reader={reader}/>}
  </div>
 </div>;
}

/** Remount when the signed-in person, access projection or capture changes.
 * The preview and all pending downloads disappear with the prior scope. */
export function ScorecardCopies({data,entry,roundId}:{data:Bootstrap;entry:Entry;roundId:string}){
 const copies=data.cardCopies?.filter(copy=>copy.eventId===entry.eventId&&copy.entryId===entry.id&&copy.roundId===roundId)
  .sort((a,b)=>a.slot.localeCompare(b.slot)||a.page-b.page);
 if(!copies?.length)return null;
 const reader={siteId:data.siteId,userId:data.user.id};
 return <section className="round-copies" aria-label="Paper scorecards">
  <h3>Paper scorecards</h3>
  {copies.map(copy=>{
   const same=copies.filter(other=>other.slot===copy.slot&&(copy.parts?
    other.parts?.length===copy.parts.length:!other.parts&&other.page===copy.page&&other.part?.number===copy.part?.number));
   const key=JSON.stringify([data.siteId,data.generation,data.user.id,data.user.roles,entry.archerId,copy]);
   return <Card key={key} reader={reader} copy={copy} archer={entry.name} index={same.length>1?same.indexOf(copy)+1:undefined}/>;
  })}
 </section>;
}
