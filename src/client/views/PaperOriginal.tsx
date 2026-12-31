import {useEffect,useRef,useState,type ReactNode} from 'react';
import type {Evidence} from '../../domain/types';
import {loadCardOriginal,renderCardPage} from '../card-page';
import './PaperReview.css';

type Props={item:Evidence;page:number;title?:string;onReady?:(value:boolean)=>void;overlay?:(rotation:0|90|180|270)=>ReactNode;tools?:ReactNode};

/** Keep the private original in this view only. Discard it on a page,
 * permission or version change, even if a previous request finishes late. */
export function PaperOriginal({item,page,title="Original scorecard",onReady,overlay,tools}:Props){
 const host=useRef<HTMLDivElement>(null),[ratio,setRatio]=useState(1);
 const [rotation,setRotation]=useState<0|90|180|270>(0),[zoom,setZoom]=useState(1);
 const [error,setError]=useState(''),[loading,setLoading]=useState(true),[retry,setRetry]=useState(0);
 const version=(item as Evidence&{_version?:number})._version;
 // A sync can replace item with an identical object. Never reload just because
 // another archer's score came in.
 const {id,hash,mimeType,bytes}=item;
 useEffect(()=>{
  const abort=new AbortController(),container=host.current!;
  setLoading(true);setError('');onReady?.(false);
  void loadCardOriginal(item,abort.signal).then(buffer=>renderCardPage(item,buffer,page,rotation,abort.signal)).then(canvas=>{
   if(abort.signal.aborted)return;
   canvas.setAttribute('role','img');canvas.setAttribute('aria-label','Original scorecard, page '+page);
   container.replaceChildren(canvas);setRatio(canvas.width/canvas.height);setLoading(false);onReady?.(true);
  }).catch(()=>{
   if(abort.signal.aborted)return;
   setLoading(false);setError('Couldn’t open the original. Check your connection and access.');
  });
  return ()=>{abort.abort();container.replaceChildren();onReady?.(false);};
 },[id,hash,mimeType,bytes,version,page,rotation,retry,onReady]);
 return <section className="paper-original" aria-label={title}>
  {!overlay&&<header><h3>{title}</h3><span className="muted">Page {page}</span></header>}
  {/* The frame keeps its size in every state, so nothing below it moves under a finger. */}
  <div className="paper-photo" data-zoom={zoom} tabIndex={0} aria-label="Scorecard preview" role="region">
   {loading&&<p role="status" className="paper-photo-note">Opening page {page}…</p>}
   {error&&<div className="paper-photo-note"><p role="alert" className="error">{error}</p><button type="button" className="btn" onClick={()=>setRetry(n=>n+1)}>Try again</button></div>}
   {overlay?<div className="paper-area-map" hidden={loading||!!error} style={{width:(zoom*100)+'%',maxWidth:'calc(var(--area-height) * '+(zoom*ratio)+')'}}>
    <div ref={host}/>{!loading&&!error&&overlay(rotation)}
   </div>:<div ref={host} hidden={loading||!!error} style={{width:(zoom*100)+'%'}}/>}
  </div>
  <div className="paper-tools">
   <button type="button" className="btn" aria-label="Zoom out" disabled={loading||!!error||zoom===1} onClick={()=>setZoom(z=>z-1)}>−</button>
   <span>{zoom*100}%</span>
   <button type="button" className="btn" aria-label="Zoom in" disabled={loading||!!error||zoom===5} onClick={()=>setZoom(z=>z+1)}>+</button>
   <button type="button" className="btn" disabled={loading||!!error} onClick={()=>setRotation(value=>((value+90)%360) as typeof value)}>Rotate</button>
   {tools}
  </div>
 </section>;
}
