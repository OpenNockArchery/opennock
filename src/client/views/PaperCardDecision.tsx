import {useEffect,useRef,useState} from 'react';
import {z} from 'zod';
import {paperCardSchema,paperCaptureSchema,type PaperCard} from '../../domain/paper-card';
import {roundIdOf,type Bootstrap,type ScoreEnd} from '../../domain/types';
import {paperOrigin,paperPageKey,partKey,protectsScoredPage} from '../../domain/paper-card-scores';
import {api,ApiFailure} from '../api';
import type {PaperCardBefore as SavedCard} from '../paper-card-commands';
import {Field} from './shared';
import {cardSource,PaperCardPreview} from './PaperCardPreview';
import './PaperCardDecision.css';

export const savedSchema=z.object({card:paperCardSchema,capture:paperCaptureSchema}).strict().refine(({card,capture})=>
 capture.cardId===card.id&&capture.id===card.captureId&&capture.eventId===card.eventId&&capture.roundId===card.roundId);
export const pageSchema=z.object({cards:z.array(savedSchema).max(20),nextCursor:z.string().min(1).optional()}).strict();
const statusSchema=z.enum(['pending','readable','unreadable','excluded']);
export const decisionSchema=z.object({status:statusSchema,compare:z.boolean(),target:savedSchema.optional()}).strict()
 .refine(value=>value.compare||!value.target);
export type Decision=z.infer<typeof decisionSchema>;
export const statusLabel:Record<PaperCard['status'],string>={
 pending:'Needs review',readable:'Readable',unreadable:'Needs a clearer scan',excluded:'Excluded',duplicate:'Duplicate',
};

export function compatibleCard(card:PaperCard,keep:PaperCard){
 return keep.id!==card.id&&keep.status==='readable'&&keep.eventId===card.eventId&&keep.roundId===card.roundId&&
  keep.entryId===card.entryId&&keep.slot===card.slot&&keep.keeperId===card.keeperId;
}
// A second upload of the same bytes can refer back to its scored original.
// The original itself stays protected, as does a card with incoming links.
export function cardRules(data:Bootstrap,{card,capture}:SavedCard,scores:ScoreEnd[],visible:SavedCard[]){
 const incoming=visible.some(row=>row.card.duplicateOf?.cardId===card.id);
 const used=scores.flatMap(score=>{
  if(score.source!=='paper'||!score.evidencePage||score.eventId!==card.eventId||roundIdOf(score)!==card.roundId||score.entryId!==card.entryId)return [];
  const item=data.evidence.find(e=>e.id===score.evidenceId);if(!item)return [];
  const origin=paperOrigin(item,score.evidencePage),key=paperPageKey(card.eventId,card.roundId,origin.hash,origin.page);
  return capture.parts.some(part=>partKey(card,part)===key)?[{score,key,direct:capture.parts.some(p=>p.originalId===origin.id&&p.page===origin.page)}]:[];
 });
 const original=used.some(page=>page.direct);
 return {incoming,original,used:used.length>0,canKeep:(target:SavedCard)=>!incoming&&!original&&compatibleCard(card,target.card)&&
  !used.some(({score,key})=>protectsScoredPage(card,{...card,status:'duplicate'},score,key,target.card,target.capture))};
}
export async function sameCard(value:SavedCard,signal?:AbortSignal){
 const current=savedSchema.safeParse(await api<unknown>('/api/paper-cards/'+encodeURIComponent(value.card.id),{signal}));
 if(!current.success)return false;
 const c=current.data.card;
 return c.id===value.card.id&&c.eventId===value.card.eventId&&c.roundId===value.card.roundId&&
  c.revision===value.card.revision&&c.captureId===value.card.captureId;
}
export async function readCardPage(eventId:string,roundId:string,signal:AbortSignal,cursor?:string){
 const query=new URLSearchParams({eventId,roundId});if(cursor)query.set('cursor',cursor);
 const result=pageSchema.safeParse(await api<unknown>('/api/paper-cards?'+query,{signal}));
 if(!result.success||result.data.cards.some(value=>value.card.eventId!==eventId||value.card.roundId!==roundId))
  throw Error('Couldn’t verify the card list.');
 return result.data;
}

type Props={
 data:Bootstrap;before:SavedCard;decision:Decision;busy:boolean;saving:boolean;rules:ReturnType<typeof cardRules>;
 available:(value:SavedCard)=>boolean;onDenied:()=>void;onChange:(choice:Decision)=>void;
 onSave:()=>void;onCancel:()=>void;
};
export function PaperCardDecision({data,before,decision,busy,saving,rules,available,onChange,onSave,onCancel,onDenied}:Props){
 const {card,capture}=before,{compare,target,status}=decision;
 const [currentReady,setCurrentReady]=useState(false),[otherReady,setOtherReady]=useState(false);
 const [options,setOptions]=useState<SavedCard[]>([]),[more,setMore]=useState<string>();
 const [loading,setLoading]=useState(false),[error,setError]=useState(''),[incoming,setIncoming]=useState(false);
 const [search,setSearch]=useState<{cursor?:string}>({});
 const denied=useRef(onDenied);denied.current=onDenied;
 const {id,eventId,roundId,revision}=card;
 // Server cursors may lead through empty or unrelated pages. Walk through
 // them until a batch of compatible cards is ready, or the list ends.
 useEffect(()=>{
  if(!compare){setOptions([]);if(search.cursor)setSearch({});setMore(undefined);setLoading(false);setError('');return;}
  const controller=new AbortController(),{signal}=controller;
  setLoading(true);setError('');
  void(async()=>{
   const found=new Map<string,SavedCard>(),seen=new Set<string>();
   let cursor=search.cursor;
   do{
    if(cursor&&seen.has(cursor))throw Error();
    if(cursor)seen.add(cursor);
    const page=await readCardPage(eventId,roundId,signal,cursor);
    if(signal.aborted)return;
    for(const row of page.cards){
     if(row.card.duplicateOf?.cardId===id)setIncoming(true);
     if(compatibleCard(card,row.card))found.set(row.card.id,row);
    }
    cursor=page.nextCursor;
   }while(cursor&&found.size<20);
   setOptions(old=>[...(search.cursor?old.filter(row=>!found.has(row.card.id)):[]),...found.values()]);
   setMore(cursor);
  })().catch(error=>{
   if(signal.aborted)return;
   if(error instanceof ApiFailure&&[401,403,404].includes(error.status)){denied.current();return;}
   setError('Couldn’t load matching cards.');
  }).finally(()=>{if(!signal.aborted)setLoading(false);});
  return ()=>controller.abort();
 },[compare,search,id,eventId,roundId,revision]);
 const candidates=options.filter(item=>available(item)&&rules.canKeep(item));
 const selected=target&&candidates.find(row=>row.card.id===target.card.id);
 const stale=!!target&&(selected?selected.card.revision!==target.card.revision:!more&&!loading&&!error);
 const locked=rules.original||rules.incoming||incoming;
 const valid=compare?!locked&&!!selected&&otherReady&&!stale&&!error:
  status!==card.status&&!((locked||rules.used)&&status==='excluded');
 const archer=data.entries.find(entry=>entry.id===card.entryId)?.name??'Unidentified archer';
 return <section aria-label="Review card" className="card-choice">
  <header><h3>Review card</h3><span>{archer}{card.slot&&' · Record '+card.slot}</span></header>
  {compare?<div className="card-choice-options">
   <Field label="Card to keep"><select disabled={busy||loading||locked} aria-label="Card to keep"
     value={selected&&!stale?String(candidates.indexOf(selected)):''} onChange={e=>{
      const next=e.target.value?candidates[Number(e.target.value)]:undefined;
      setOtherReady(false);onChange({...decision,target:next});
     }}>
     <option value="">Choose a card</option>
     {candidates.map((item,i)=><option key={item.card.id} value={String(i)}>{cardSource(data,item.capture)}</option>)}
    </select></Field>
   {loading?<span role="status">Finding matching cards…</span>:error?<><span role="alert">{error}</span>
    <button className="btn" type="button" disabled={busy} onClick={()=>setSearch({})}>Try again</button></>:
    more?<button className="btn" type="button" disabled={busy} onClick={()=>setSearch({cursor:more})}>More matches</button>:
    !candidates.length&&<p>No other readable card matches this archer and record.</p>}
  </div>:<Field label="Card status"><select aria-label="Card status" disabled={busy} value={status} onChange={e=>{
   onChange({...decision,status:statusSchema.parse(e.target.value)});
  }}>{statusSchema.options.map(value=><option key={value} value={value} disabled={(locked||rules.used)&&value==='excluded'}>{statusLabel[value]}</option>)}</select></Field>}
  <div className="card-choice-pages">
   <PaperCardPreview title="Current card" capture={capture} data={data} onReady={setCurrentReady}/>
   {compare&&target&&selected&&!stale&&<PaperCardPreview key={target.capture.id} title="Card to keep" capture={target.capture} data={data} onReady={setOtherReady}/>}
  </div>
  {locked&&<p>{incoming||rules.incoming?'Other scans already refer to this card.':'This card has scores.'} It can’t be excluded or marked as a duplicate.</p>}
  {stale&&<p role="alert">The other card changed. Choose it again to check the new version.</p>}
  {compare&&!locked&&target&&!stale&&<p className="card-choice-warning">Mark the current card as a duplicate and keep the other card. This can’t be undone.</p>}
  <div className="card-choice-row">
   <button type="button" className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
   {compare?<button type="button" className="btn" disabled={busy} onClick={()=>onChange({status,compare:false})}>Back to status</button>:
    !locked&&<button type="button" className="btn" disabled={busy} onClick={()=>onChange({status,compare:true})}>Mark as duplicate</button>}
   <button type="button" className="btn primary" disabled={busy||saving||loading||!currentReady||!valid} onClick={onSave}>
    {compare?'Confirm duplicate':'Save status'}
   </button>
  </div>
 </section>;
}
