import {useEffect,useRef,useState,type CSSProperties,type PointerEvent} from 'react';
import {RotateCcw,RotateCw} from 'lucide-react';
import type {Bootstrap,Evidence} from '../../domain/types';
import {cardExtractSchema,type CardExtract,CARD_EXTRACT_MAX_PIXELS} from '../../domain/card-extract';
import {overlappingAreas} from '../../domain/card-areas';
import {encodeCardRaster} from '../../domain/card-raster';
import {loadCardOriginal,renderCardPage} from '../card-page';
import {queueEvidenceUpload} from '../evidence-uploads';
import type {Vault} from '../persistence';
import {Feedback,Field,useAction} from './shared';

type Rect=Pick<CardExtract,'x'|'y'|'width'|'height'>;
function CoordinateInput({value,min,max,disabled,onCommit}:{value:number;min:number;max:number;disabled:boolean;onCommit:(value:number)=>void}){
 const [draft,setDraft]=useState(String(value));useEffect(()=>setDraft(String(value)),[value]);
 function commit(){const parsed=Number(draft);if(!draft.trim()||!Number.isFinite(parsed)){setDraft(String(value));return;}const next=Math.min(max,Math.max(min,Math.round(parsed)));setDraft(String(next));onCommit(next);}
 return <input type="number" min={min} max={max} value={draft} disabled={disabled} onChange={event=>setDraft(event.target.value)} onBlur={commit} onKeyDown={event=>{if(event.key==='Enter'){event.preventDefault();event.currentTarget.blur();}}}/>;
}

export function CardExtractEditor({item,data,vault,retry,onSelect}:{item:Evidence;data:Bootstrap;vault?:Vault;retry?:()=>Promise<void>;onSelect?:(part:CardExtract)=>Promise<void>}){
 const [open,setOpen]=useState(false),[page,setPage]=useState(1),[rotation,setRotation]=useState<0|90|180|270>(0),[rendered,setRendered]=useState<HTMLCanvasElement>(),[rect,setRect]=useState<Rect>(),[entryId,setEntryId]=useState(''),[slot,setSlot]=useState<''|'A'|'B'>(item.slot??''),[loading,setLoading]=useState(false),[loadError,setLoadError]=useState(''),[corner,setCorner]=useState<{x:number;y:number}>();
 const bytes=useRef<Uint8Array|undefined>(undefined),surface=useRef<HTMLCanvasElement>(null),preview=useRef<HTMLCanvasElement>(null),start=useRef<{x:number;y:number}|undefined>(undefined),pressed=useRef<{x:number;y:number}|undefined>(undefined),anchor=useRef<{x:number;y:number}|undefined>(undefined),action=useAction();
 const entries=data.entries.filter(entry=>entry.eventId===item.eventId),version=(item as Evidence&{_version?:number})._version;
 useEffect(()=>{
  if(!open){bytes.current=undefined;setRendered(undefined);return;}
  const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),30000);let active=true;setLoading(true);setLoadError('');setRect(undefined);setRendered(undefined);setCorner(undefined);anchor.current=undefined;start.current=undefined;pressed.current=undefined;
  void(async()=>{try{const original=bytes.current??await loadCardOriginal(item,controller.signal);if(!active||controller.signal.aborted)return;bytes.current=original;const canvas=await renderCardPage(item,original,page,rotation,controller.signal);if(active)setRendered(canvas);}catch(error){if(active)setLoadError(error instanceof Error?error.message:'The original could not be opened.');}finally{clearTimeout(timeout);if(active)setLoading(false);}})();
  return ()=>{active=false;clearTimeout(timeout);controller.abort();};
 },[open,item.id,item.hash,item.bytes,version,page,rotation]);
 useEffect(()=>{const canvas=surface.current;if(canvas&&rendered){canvas.width=rendered.width;canvas.height=rendered.height;canvas.getContext('2d')!.drawImage(rendered,0,0);}},[rendered]);
 useEffect(()=>{const canvas=preview.current;if(canvas&&rendered&&rect){canvas.width=rect.width;canvas.height=rect.height;canvas.getContext('2d')!.drawImage(rendered,rect.x,rect.y,rect.width,rect.height,0,0,rect.width,rect.height);}},[rendered,rect]);
 function point(event:PointerEvent<HTMLCanvasElement>){const bounds=event.currentTarget.getBoundingClientRect();return {x:Math.max(0,Math.min(rendered!.width-1,Math.floor((event.clientX-bounds.left)*rendered!.width/bounds.width))),y:Math.max(0,Math.min(rendered!.height-1,Math.floor((event.clientY-bounds.top)*rendered!.height/bounds.height)))};}
 function select(event:PointerEvent<HTMLCanvasElement>){if(!start.current||!rendered)return;const end=point(event),x=Math.min(start.current.x,end.x),y=Math.min(start.current.y,end.y);setRect({x,y,width:Math.max(1,Math.abs(end.x-start.current.x)+1),height:Math.max(1,Math.abs(end.y-start.current.y)+1)});}
 function pointerDown(event:PointerEvent<HTMLCanvasElement>){
  if(action.busy||!event.isPrimary||event.button!==0)return;
  const position=point(event);pressed.current=position;start.current=anchor.current??position;event.currentTarget.setPointerCapture(event.pointerId);
  if(anchor.current)select(event);else setRect(undefined);
 }
 function pointerMove(event:PointerEvent<HTMLCanvasElement>){
  if(!pressed.current)return;
  const position=point(event);if(anchor.current||Math.abs(position.x-pressed.current.x)+Math.abs(position.y-pressed.current.y)>3)select(event);
 }
 function pointerUp(event:PointerEvent<HTMLCanvasElement>){
  if(!pressed.current||!start.current)return;
  const position=point(event),moved=Math.abs(position.x-pressed.current.x)+Math.abs(position.y-pressed.current.y)>3;
  if(anchor.current||moved){select(event);anchor.current=undefined;setCorner(undefined);}
  else{anchor.current=position;setCorner(position);setRect(undefined);}
  start.current=undefined;pressed.current=undefined;if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);
 }
 const recipient=entries.find(entry=>entry.id===entryId);
 const overlaps=!onSelect&&rect&&rendered&&data.evidence.some(other=>other.extract&&!other.withdrawal&&
  overlappingAreas(other.extract,{
   originalId:item.id,originalHash:item.hash,originalVersion:version??0,page,rotation,
   sourceWidth:rendered.width,sourceHeight:rendered.height,...rect,
  }));
 const tooLarge=!!rect&&rect.width*rect.height>CARD_EXTRACT_MAX_PIXELS;
 return <section className="card-extract stack" aria-label={onSelect?"Select card area":"Card copy"}><button type="button" className="btn" onClick={()=>{setEntryId('');setSlot(item.slot??'');setOpen(!open);}} disabled={action.busy}>{onSelect?(open?'Close selection':'Select card area'):(open?'Close card copy':'Create card copy')}</button>{open&&<>
  <div className="row card-copy-controls">{item.pageCount>1&&<Field label="Page"><select value={page} disabled={action.busy} onChange={event=>setPage(Number(event.target.value))}>{Array.from({length:item.pageCount},(_,index)=><option key={index+1}>{index+1}</option>)}</select></Field>}<button type="button" className="icon-btn" aria-label="Rotate page left" disabled={loading||action.busy} onClick={()=>setRotation(((rotation+270)%360) as typeof rotation)}><RotateCcw size={20}/></button><button type="button" className="icon-btn" aria-label="Rotate page right" disabled={loading||action.busy} onClick={()=>setRotation(((rotation+90)%360) as typeof rotation)}><RotateCw size={20}/></button></div>
  {loading&&<p role="status">Opening page…</p>}{loadError&&<p role="alert" className="error">{loadError}</p>}
  {rendered&&<><p className="muted">{corner?'Tap the opposite corner.':'Drag around the card, or tap two corners.'}</p><div className="card-crop-surface" style={{'--crop-ratio':rendered.width/rendered.height} as CSSProperties}><canvas ref={surface} aria-label="Source page; drag to select one card" width={rendered.width} height={rendered.height} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={()=>{start.current=undefined;pressed.current=undefined;}}/>{corner&&<span className="card-crop-corner" style={{left:`${100*corner.x/rendered.width}%`,top:`${100*corner.y/rendered.height}%`}}/>}{rect&&<span className="card-crop-box" style={{left:`${100*rect.x/rendered.width}%`,top:`${100*rect.y/rendered.height}%`,width:`${100*rect.width/rendered.width}%`,height:`${100*rect.height/rendered.height}%`}}/>}</div>
   <details><summary>Adjust selection</summary><div className="grid">{(['x','y','width','height'] as const).map(key=><Field key={key} label={{x:'Left',y:'Top',width:'Width',height:'Height'}[key]}><CoordinateInput min={key==='x'||key==='y'?0:1} max={key==='x'||key==='width'?rendered.width:rendered.height} value={rect?.[key]??(key==='width'||key==='height'?1:0)} disabled={action.busy} onCommit={value=>{const next={x:0,y:0,width:1,height:1,...rect,[key]:value};next.x=Math.max(0,Math.min(rendered.width-1,next.x));next.y=Math.max(0,Math.min(rendered.height-1,next.y));next.width=Math.max(1,Math.min(rendered.width-next.x,next.width));next.height=Math.max(1,Math.min(rendered.height-next.y,next.height));setRect(next);}}/></Field>)}</div></details>
   {rect&&<><h3>Card preview</h3><canvas className="card-crop-preview" ref={preview} aria-label="Selected card preview"/>{tooLarge&&<p role="alert" className="error">Select a smaller card area.</p>}{overlaps?<p role="alert" className="error">This overlaps a saved copy. Adjust the area or check the other copy.</p>:<p className="muted">{onSelect?"Add this area to the card.":"Check that only one archer’s card is visible."}</p>}</>}
   <form className="stack" onSubmit={event=>{event.preventDefault();void action.run(async()=>{if(overlaps||!vault||!rect||!version)throw Error('Refresh before saving this card.');const extract=cardExtractSchema.parse({originalId:item.id,originalHash:item.hash,originalVersion:version,page,rotation,sourceWidth:rendered.width,sourceHeight:rendered.height,...rect});if(onSelect){await onSelect(extract);setRect(undefined);return;}const pixels=rendered.getContext('2d')!.getImageData(rect.x,rect.y,rect.width,rect.height),encoded=encodeCardRaster(pixels.data,rect.width,rect.height),entry=entries.find(entry=>entry.id===entryId);if(!entry||!slot)throw Error('Choose the archer and paper record.');await queueEvidenceUpload(vault,new File([new Uint8Array(encoded)],`Card ${entry.archerNumber}.png`,{type:'image/png'}),{eventId:item.eventId,roundId:item.roundId??item.eventId,entryId,slot,kind:'scorecard',extract});setEntryId('');setSlot(item.slot??'');setOpen(false);void retry?.();},'');}}>{!onSelect&&<div className="grid"><Field label="Card archer"><select value={entryId} disabled={action.busy} required onChange={event=>setEntryId(event.target.value)}><option value="">Choose an archer</option>{entries.map(entry=><option key={entry.id} value={entry.id}>{entry.name} · #{entry.archerNumber} · {entry.bow}</option>)}</select></Field><Field label="Card record"><select value={slot} disabled={action.busy||!!item.slot} required onChange={event=>setSlot(event.target.value as typeof slot)}><option value="">Choose a record</option><option value="A">Record A</option><option value="B">Record B</option></select></Field></div>}<button className="btn primary" disabled={!vault||action.busy||!rect||!!overlaps||tooLarge||!onSelect&&(!recipient||!slot)||!version}>{action.busy?'Saving…':onSelect?'Add selected area':recipient?'Share with '+recipient.name:'Share card copy'}</button></form>
  </>}
 </>}<Feedback action={action}/></section>;
}
