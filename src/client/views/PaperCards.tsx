import {useCallback,useEffect,useRef,useState} from 'react';
import {z} from 'zod';
import {grantAllows,roundIdOf,type Bootstrap,type Evidence,type ScoreEnd} from '../../domain/types';
import {cardExtractSchema} from '../../domain/card-extract';
import type {PaperCardCommand} from '../../domain/paper-card';
import {cardSource} from './PaperCardPreview';
import {PaperCardCopies,shareRecipient} from './PaperCardCopies';
import {PaperCardDecision,decisionSchema,pageSchema,readCardPage,sameCard,savedSchema,cardRules,statusLabel} from './PaperCardDecision';
import {ApiFailure} from '../api';
import type {Vault} from '../persistence';
import {pendingPaperCardCommands,paperCardCommandsNeedingRecovery,queuePaperCardCommand,retryPaperCardCommand,savedPaperCards} from '../paper-card-commands';
import {CardExtractEditor} from './CardExtractEditor';
import {Field,Feedback,useAction} from './shared';

type SavedCard=z.infer<typeof savedSchema>;
const editorSchema=z.object({
 mode:z.enum(['create','replace','associate','review']),decision:decisionSchema.optional(),commandId:z.uuid(),cardId:z.string(),captureId:z.string(),
 eventId:z.string(),roundId:z.string(),sourceId:z.string(),entryId:z.string(),slot:z.enum(['A','B']),keeperId:z.string(),
 parts:z.array(cardExtractSchema).max(200),status:z.enum(['readable','unreadable']),before:savedSchema.optional(),
}).strict().refine(value=>value.mode==='review'?!!value.decision&&value.before?.card.id===value.cardId&&
 value.before.card.eventId===value.eventId&&value.before.card.roundId===value.roundId&&value.before.card.status!=='duplicate':!value.decision);
type Editor=z.infer<typeof editorSchema>;

function ownGrants(data:Bootstrap,eventId:string,roundId:string){return data.grants.filter(g=>g.userId===data.user.id&&g.eventId===eventId&&roundIdOf(g)===roundId&&!g.revoked&&Date.parse(g.expiresAt)>Date.now());}
function canReviewSource(data:Bootstrap,item:Evidence){
 const grants=ownGrants(data,item.eventId,roundIdOf(item)),scoring=grants.filter(g=>grantAllows(g,'score'));
 if(data.user.roles.includes('admin')&&!scoring.length)return true;
 const access=(entryId:string|undefined|null)=>!!entryId&&data.entries.some(entry=>entry.id===entryId&&entry.eventId===item.eventId)&&grants.some(g=>(scoring.length?grantAllows(g,'score'):grantAllows(g,'score')||grantAllows(g,'correct'))&&g.slot===item.slot&&g.entryIds.includes(entryId));
 return item.pageCount>0&&item.pages.length===item.pageCount&&new Set(item.pages.map(page=>page.page)).size===item.pageCount&&access(item.entryId)&&item.pages.every(page=>Number.isSafeInteger(page.page)&&page.page>0&&page.page<=item.pageCount&&page.status==='bound'&&access(page.entryId));
}
function canReviewCard(data:Bootstrap,value:SavedCard){
 const {card,capture}=value,grants=ownGrants(data,card.eventId,card.roundId),scoring=grants.filter(g=>grantAllows(g,'score'));
 const permitted=data.user.roles.includes('admin')&&!scoring.length||grants.some(g=>(scoring.length?grantAllows(g,'score'):grantAllows(g,'score')||grantAllows(g,'correct'))&&g.entryIds.includes(card.entryId??'')&&g.slot===card.slot&&g.keeperId===card.keeperId);
 return permitted&&capture.parts.every(part=>{const source=data.evidence.find(item=>item.id===part.originalId);return !!source&&!source.deletion&&!source.sharingPaused&&
  source.kind==='scorecard'&&!source.extract&&source.eventId===card.eventId&&roundIdOf(source)===card.roundId&&
  source.hash===part.originalHash&&part.page<=source.pageCount&&canReviewSource(data,source);});
}

function cardError(error?:string){
 switch(error){
  case 'This card already has scores. Keep it with its original archer and scorer.':
  case 'This card already has scores and can’t be skipped.':
  case 'Other scans refer to this card. Keep the original and its current assignment.':return error;
  case 'Current access to this paper record is required.':return 'Ask the organizer to check your access.';
  default:return 'This change is still on this device. Check the current card and your access before retrying.';
 }
}

export function PendingPaperCards({vault,retry,canRetry=true}:{vault:Vault;retry?:()=>Promise<void>;canRetry?:boolean}){
 const pending=pendingPaperCardCommands(vault),recovery=paperCardCommandsNeedingRecovery(vault),action=useAction();
 if(!pending.length&&!recovery.length)return null;
 return <section className="stack" aria-label="Pending paper cards">
  {pending.map(item=><article className="notice stack" key={item.command.commandId}>
   <strong>{item.command.kind==='review'?'Card status · '+statusLabel[item.command.status]:item.command.kind==='duplicate'?'Mark as duplicate':'Paper card'}</strong>
   <p role="status">{item.status==='blocked'?cardError(item.error):navigator.onLine?'Saving card…':'Waiting for connection.'}</p>
   {canRetry&&<button className="btn" disabled={action.busy} onClick={()=>void action.run(async()=>{await retryPaperCardCommand(vault,item.command.commandId);void retry?.();},'')}>Retry card</button>}
  </article>)}
  {recovery.map(key=><article className="notice" key={key}><strong>Paper card needs recovery</strong><p>Keep this browser’s data and ask an organizer to review the saved change.</p></article>)}
  <Feedback action={action}/>
 </section>;
}

// Limit the shortcut to the correction picker’s existing scope. A scan
// assigned to a record cannot move scores or grant access by itself.
function firstLinkedEnd({card,capture}:SavedCard,scores:ScoreEnd[]){
 if(!capture.replacesCaptureId||!card.entryId||!card.slot||card.status!=='readable')return;
 const records=scores.filter(row=>row.eventId===card.eventId&&roundIdOf(row)===card.roundId&&
   row.entryId===card.entryId&&row.slot===card.slot&&row.source==='paper'&&!!row.receivedAt&&
   (!card.keeperId||row.keeperId===card.keeperId));
 if(new Set(records.map(row=>row.keeperId)).size!==1)return;
 return records.sort((a,b)=>a.end-b.end)[0];
}

export function PaperCards({data,vault,eventId,roundId,retry,retryUploads,canShare,onUnsavedChange,onEditingChange,reviewScores=[],onReview}:{retryUploads?:()=>Promise<void>;canShare?:()=>boolean;reviewScores?:ScoreEnd[];onReview?:(id:string)=>void;data:Bootstrap;vault:Vault;eventId:string;roundId:string;retry?:()=>Promise<void>;onUnsavedChange?:(value:boolean)=>void;onEditingChange?:(value:boolean)=>void}){
 const scope=JSON.stringify([data.siteId,data.generation,data.user.id,eventId,roundId]),editorKey='paper-card-editor:'+scope,cacheKey='paper-card-index:'+scope;
 const storedEditor=vault.readDraft(editorKey),initial=editorSchema.safeParse(storedEditor),malformedEditor=storedEditor!==undefined&&!initial.success;
 const [editor,setEditor]=useState<Editor|undefined>(initial.success?initial.data:undefined),[saveError,setSaveError]=useState(''),[saving,setSaving]=useState(false);
 const [page,setPage]=useState(()=>{const parsed=pageSchema.safeParse(vault.readDraft(cacheKey));return parsed.success?parsed.data:{cards:[] as SavedCard[],nextCursor:undefined as string|undefined};});
 const [stale,setStale]=useState(false),[denied,setDenied]=useState(false),[loading,setLoading]=useState(false),[loadError,setLoadError]=useState(''),[cursors,setCursors]=useState<(string|undefined)[]>([undefined]);
 const editorRef=useRef(editor),saveSequence=useRef(0),alive=useRef(true),request=useRef<AbortController|null>(null),cursorRef=useRef(cursors),action=useAction();
 const [sharing,setSharing]=useState('');
 useEffect(()=>{onEditingChange?.(!!editor||!!sharing);},[!!editor,!!sharing,onEditingChange]);
 const callback=useRef(onUnsavedChange);callback.current=onUnsavedChange;
 const originals=data.evidence.filter(item=>item.kind==='scorecard'&&!item.extract&&!item.deletion&&!item.sharingPaused&&item.eventId===eventId&&roundIdOf(item)===roundId&&canReviewSource(data,item));
 const grants=ownGrants(data,eventId,roundId),scoring=grants.filter(g=>grantAllows(g,'score')),admin=data.user.roles.includes('admin')&&!scoring.length;
 const eligible=grants.filter(g=>scoring.length?grantAllows(g,'score'):grantAllows(g,'score')||grantAllows(g,'correct'));
 const entries=data.entries.filter(entry=>entry.eventId===eventId&&(admin||eligible.some(g=>g.entryIds.includes(entry.id))));
 const people=new Map(data.people.map(person=>[person.id,person.name]));people.set(data.user.id,data.user.name);for(const grant of grants)people.set(grant.keeperId,grant.keeperName);
 const pending=pendingPaperCardCommands(vault),received=savedPaperCards(vault).filter(value=>value.card.eventId===eventId&&value.card.roundId===roundId).map(value=>`${value.card.id}:${value.card.revision}`).sort().join('|');
 // A current authorized list is authoritative. Old local receipts must never
 // put a reassigned or newly inaccessible card back into that list.
 const cards=denied?[]:page.cards.filter(value=>canReviewCard(data,value));
 const editorAllowed=!denied&&(admin||eligible.length>0)&&(!editor?.before||canReviewCard(data,editor.before))&&
  (!editor?.decision?.target||canReviewCard(data,editor.decision.target))&&(!editor||editor.parts.every(part=>originals.some(item=>item.id===part.originalId&&item.hash===part.originalHash)));
 function waitingFor(id:string){
  return pending.some(item=>item.command.cardId===id||item.target?.id===id);
 }
 function available(value:SavedCard){
  return !denied&&!waitingFor(value.card.id)&&canReviewCard(data,value);
 }
 const rules=(value:SavedCard)=>cardRules(data,value,reviewScores,cards);
 const copyKey=({card}:SavedCard)=>JSON.stringify([scope,card.id,card.revision,card.captureId]);
 const selected=sharing&&cards.find(row=>copyKey(row)===sharing&&!waitingFor(row.card.id));
 const recipient=selected&&shareRecipient(data,selected);
 const copySaving=useCallback((value:boolean)=>{setSaving(value);callback.current?.(value);},[]);
 const endSharing=useCallback(()=>setSharing(''),[]);
 useEffect(()=>{
  if(sharing&&!recipient){setSharing('');action.setError('This card changed or is no longer available. Refresh the cards.');}
 },[sharing,!!recipient]);
 const revokeView=useCallback(()=>{
  request.current?.abort();setLoading(false);setDenied(true);setPage({cards:[]});
  void vault.saveDraft(cacheKey,undefined).catch(()=>{});
 },[vault,cacheKey]);
 async function persist(next:Editor|undefined){
  const sequence=++saveSequence.current;if(next){editorRef.current=next;setEditor(next);}setSaving(true);setSaveError('');callback.current?.(true);
  try{await vault.saveDraft(editorKey,next);if(alive.current&&sequence===saveSequence.current){if(!next){editorRef.current=undefined;setEditor(undefined);}setSaving(false);callback.current?.(false);}}
  catch(error){if(alive.current&&sequence===saveSequence.current){setSaving(false);setSaveError(error instanceof Error?error.message:'The card could not be saved.');}throw error;}
 }
 function change(patch:Partial<Editor>){if(editorRef.current)void persist({...editorRef.current,...patch}).catch(()=>{});}
 const load=useCallback(async(cursor?:string,history:(string|undefined)[]=[undefined])=>{
  request.current?.abort();const controller=new AbortController();request.current=controller;setLoading(true);setLoadError('');
  try{
   const result=await readCardPage(eventId,roundId,controller.signal,cursor);
   if(controller.signal.aborted)return;
   const editing=editorRef.current;
   if(editing?.before){
    const current=await sameCard(editing.before,controller.signal);
    const target=editing.decision?.target;
    const other=!target||await sameCard(target,controller.signal);
    if(!controller.signal.aborted&&editing===editorRef.current)setStale(!current||!other);
   }
   if(controller.signal.aborted)return;
   setDenied(false);setPage(result);setCursors(history);cursorRef.current=history;if(!cursor)await vault.saveDraft(cacheKey,result);
  }catch(error){if(!controller.signal.aborted){setLoadError(navigator.onLine?'Couldn’t refresh the cards.':'Reconnect to refresh the cards.');
   if(error instanceof ApiFailure&&[401,403,404].includes(error.status))revokeView();
  }}
  finally{if(alive.current&&!controller.signal.aborted)setLoading(false);}
 },[vault,eventId,roundId,cacheKey,revokeView]);
 useEffect(()=>{alive.current=true;void load();return()=>{alive.current=false;request.current?.abort();};},[load]);
 const previousReceipt=useRef(received);
 useEffect(()=>{if(previousReceipt.current!==received){previousReceipt.current=received;void load(cursorRef.current.at(-1),cursorRef.current);}},[received,load]);
 useEffect(()=>{const wake=()=>{if(navigator.onLine&&document.visibilityState==='visible')void load(cursorRef.current.at(-1),cursorRef.current);};window.addEventListener('online',wake);window.addEventListener('focus',wake);return()=>{window.removeEventListener('online',wake);window.removeEventListener('focus',wake);};},[load]);
 useEffect(()=>{const warn=(event:BeforeUnloadEvent)=>{if(saving||saveError||action.busy){event.preventDefault();event.returnValue='';}};window.addEventListener('beforeunload',warn);return()=>window.removeEventListener('beforeunload',warn);},[saving,saveError,action.busy]);
 function start(before?:SavedCard,mode:Editor['mode']='create'){
  if(malformedEditor||saving||action.busy||editorRef.current||before&&!available(before))return;
  setStale(false);action.setError('');
  const card=before?.card,source=originals[0],assignment=!admin?eligible.find(g=>g.slot===source?.slot&&g.entryIds.includes(source.entryId??'')):undefined;
  const decision=mode==='review'&&card&&card.status!=='duplicate'?{status:card.status,compare:false}:undefined;
  void persist({mode,...(decision?{decision}:{}),commandId:crypto.randomUUID(),cardId:card?.id??crypto.randomUUID(),captureId:crypto.randomUUID(),eventId,roundId,sourceId:source?.id??'',entryId:card?.entryId??source?.entryId??'',slot:card?.slot??source?.slot??'A',keeperId:card?.keeperId??assignment?.keeperId??'',parts:[],status:'readable',...(before?{before}:{})}).catch(()=>{});
 }
 async function submit(){
  const value=editorRef.current;if(!value)throw Error('Open a card first.');
  if(!editorAllowed)throw Error('Current access to this card is required. The saved edit is retained.');
  if(stale)throw Error('The card changed. Reload it before saving.');
  const binding=value.mode==='replace'||value.mode==='review'?value.before!.card:{entryId:value.entryId||null,slot:value.entryId?value.slot:null,keeperId:value.entryId?value.keeperId||null:null};
  if(!admin&&!eligible.some(g=>g.entryIds.includes(binding.entryId??'')&&g.slot===binding.slot&&g.keeperId===binding.keeperId))throw Error('Choose your assigned archer, paper record and scorer.');
  for(const part of value.mode==='associate'?value.before!.capture.parts:value.parts){
   const source=originals.find(item=>item.id===part.originalId),page=source?.pages.find(item=>item.page===part.page);
   if(!source||source.hash!==part.originalHash||!page||!['pending','bound'].includes(page.status)||source.entryId!==null&&source.entryId!==binding.entryId||source.slot!==null&&source.slot!==binding.slot||page.entryId!==undefined&&page.entryId!==binding.entryId)throw Error('The selected area belongs to a different paper record. Choose a matching source.');
  }
  const base={commandId:value.commandId,siteId:data.siteId,generation:data.generation,cardId:value.cardId};
  let command:PaperCardCommand;
  if(value.mode==='review'){
   const {decision,before}=value;
   if(!before||!decision||!available(before)||before.card.status==='duplicate')throw Error('Check the current card first.');
   const {target,status,compare}=decision;
   const guard=rules(before);
   if((compare||status==='excluded')&&guard.incoming||!compare&&status==='excluded'&&guard.used)throw Error('Keep this card with its existing scores and scans.');
   if(navigator.onLine){
    callback.current?.(true);
    try{
     if(!await sameCard(before)||target&&!await sameCard(target)){
      setStale(true);return;
     }
    }catch(error){
     if(error instanceof ApiFailure&&[401,403,404].includes(error.status)){revokeView();return;}
     throw Error('Couldn’t check the cards. Try again.');
    }finally{if(alive.current)callback.current?.(false);}
   }
   const current=vault.state.bootstrap;
   if(!alive.current||editorRef.current!==value||!canReviewCard(current,before)||current.user.id!==data.user.id||
      current.siteId!==data.siteId||current.generation!==data.generation)throw Error('Check your access before saving.');
   const expectedRevision=before.card.revision;
   if(compare){
    if(!target||!guard.canKeep(target)||!available(target)||!canReviewCard(current,target))
     throw Error('Choose a current, readable card for the same archer and scorer.');
    command={...base,kind:'duplicate',expectedRevision,targetCardId:target.card.id,targetRevision:target.card.revision};
   }else{
    if(status===before.card.status)throw Error('Choose a different status.');
    command={...base,kind:'review',expectedRevision,status};
   }
  }else if(value.mode==='associate'){if(!value.before)throw Error('Reload this card.');command={...base,kind:'associate',expectedRevision:value.before.card.revision,entryId:value.entryId||null,slot:value.entryId?value.slot:null,keeperId:value.entryId?value.keeperId||null:null};}
  else if(value.mode==='replace'){if(!value.before)throw Error('Reload this card.');command={...base,kind:'replace',expectedRevision:value.before.card.revision,captureId:value.captureId,parts:value.parts,status:value.status};}
  else command={...base,kind:'create',expectedRevision:0,eventId,roundId,entryId:value.entryId||null,slot:value.entryId?value.slot:null,keeperId:value.entryId?value.keeperId||null:null,captureId:value.captureId,parts:value.parts,status:value.status};
  callback.current?.(true);setSaving(true);
  try{await queuePaperCardCommand(vault,command,value.before,value.decision?.target?.card,editorKey);editorRef.current=undefined;setEditor(undefined);setSaveError('');callback.current?.(false);void retry?.();}
  catch(error){setSaveError(error instanceof Error?error.message:'The card could not be saved.');throw error;}
  finally{setSaving(false);}
 }
 const source=originals.find(item=>item.id===editor?.sourceId),busy=saving||action.busy;
 const cancel=()=>{action.setError('');void persist(undefined).then(()=>{
  if(!editorAllowed||stale){setStale(false);void load();}
 }).catch(()=>{});};
 const retrySave=saveError&&<p role="alert" className="error">{saveError} Keep this page open.
  <button className="btn" onClick={()=>void persist(editorRef.current).catch(()=>{})} disabled={busy}>Retry saving</button>
 </p>;
 return <section className="panel stack paper-cards" aria-label="Paper cards">
  <div className="row spread"><h2>Cards</h2>{!editor&&!sharing&&<button className="btn primary" onClick={()=>start()} disabled={malformedEditor||denied||!originals.length}>Add card</button>}</div>
  {malformedEditor&&<p role="alert" className="notice">A saved card edit could not be opened. Keep this browser’s data for recovery.</p>}
  {sharing?selected&&recipient&&<PaperCardCopies key={sharing} value={selected} data={data} vault={vault}
    recipient={recipient} busy={busy} loading={loading} onSaving={copySaving} onDone={endSharing}
    retry={retryUploads} onUnavailable={revokeView}/>:editor&&(!editorAllowed||stale)?<div className="notice stack">
   <p role="alert">{stale?'This card changed. Discard the edit and open the current card.':'Access to this card changed. Your edit is saved on this device.'}</p>
   <div className="row">{!stale&&<button type="button" className="btn" disabled={loading||busy} onClick={()=>void load()}>Retry access</button>}
    <button type="button" className="btn" disabled={busy} onClick={cancel}>Discard edit</button>
   </div>{retrySave}
  </div>:editor?.mode==='review'&&editor.decision&&editor.before?<><PaperCardDecision key={editor.commandId}
    data={data} before={editor.before} decision={editor.decision} onChange={decision=>{action.setError('');change({decision});}}
    busy={busy} saving={loading||!!saveError||!available(editor.before)} available={available}
    rules={rules(editor.before)} onDenied={revokeView} onSave={()=>void action.run(submit,'')} onCancel={cancel}/>
    {retrySave}</>:editor?<section className="stack" aria-label="Card editor">
   <h3>{editor.mode==='create'?'New card':editor.mode==='replace'?'Replace scan':'Card details'}</h3>
   {editor.mode!=='replace'&&<div className="grid">
    <Field label="Archer"><select value={editor.entryId} disabled={busy} onChange={event=>{const entryId=event.target.value,assignment=!admin?eligible.find(g=>g.entryIds.includes(entryId)):undefined;change({entryId,slot:assignment?.slot??editor.slot,keeperId:assignment?.keeperId??''});}}>{admin&&<option value="">Not identified</option>}{entries.map(entry=><option key={entry.id} value={entry.id}>{entry.name} · #{entry.archerNumber}</option>)}</select></Field>
    {editor.entryId&&<><Field label="Paper record"><select value={editor.slot} disabled={busy} onChange={event=>{const slot=event.target.value as 'A'|'B',assignment=!admin?eligible.find(g=>g.entryIds.includes(editor.entryId)&&g.slot===slot):undefined;change({slot,keeperId:assignment?.keeperId??''});}}>{(['A','B'] as const).filter(slot=>admin||eligible.some(g=>g.entryIds.includes(editor.entryId)&&g.slot===slot)).map(slot=><option key={slot} value={slot}>Record {slot}</option>)}</select></Field><Field label="Scored by"><select value={editor.keeperId} disabled={busy} onChange={event=>change({keeperId:event.target.value})}>{admin&&<option value="">Not known</option>}{[...people].filter(([id])=>admin||eligible.some(g=>g.entryIds.includes(editor.entryId)&&g.slot===editor.slot&&g.keeperId===id)).map(([id,name])=><option value={id} key={id}>{name}</option>)}</select></Field></>}
   </div>}
   {editor.mode!=='associate'&&<>
    {editor.parts.length>0&&<ol className="paper-regions" aria-label="Card areas">{editor.parts.map((part,index)=><li key={index}><span>{data.evidence.find(item=>item.id===part.originalId)?.name??'Original'} · Page {part.page}</span><button className="btn" disabled={busy} aria-label={`Remove area ${index+1}`} onClick={()=>change({parts:editor.parts.filter((_,position)=>position!==index)})}>Remove</button></li>)}</ol>}
    <Field label="Source file"><select value={editor.sourceId} disabled={busy} onChange={event=>{const source=originals.find(item=>item.id===event.target.value),assignment=!admin?eligible.find(g=>g.slot===source?.slot&&g.entryIds.includes(source.entryId??'')):undefined;change({sourceId:event.target.value,...(editor.mode==='create'&&!editor.parts.length&&source?.entryId?{entryId:source.entryId,slot:source.slot??editor.slot,keeperId:assignment?.keeperId??editor.keeperId}:{})});}}>{originals.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
    {source&&<CardExtractEditor key={source.id} item={source} data={data} vault={vault} onSelect={async part=>{const current=editorRef.current;if(!current)throw Error('Open the card again.');if(current.parts.length>=200)throw Error('A card can contain up to 200 areas.');if(current.parts.some(value=>JSON.stringify(value)===JSON.stringify(part)))throw Error('This area is already on the card.');await persist({...current,parts:[...current.parts,part]});}}/>}
    <Field label="Readability"><select value={editor.status} disabled={busy} onChange={event=>change({status:event.target.value as Editor['status']})}><option value="readable">Readable</option><option value="unreadable">Needs a clearer scan</option></select></Field>
   </>}
   {retrySave}
   <div className="row"><button className="btn primary" disabled={busy||!!saveError||editor.mode!=='associate'&&!editor.parts.length} onClick={()=>void action.run(submit,'')}>{busy?'Saving…':'Save card'}</button><button className="btn" disabled={busy} onClick={()=>void persist(undefined).catch(()=>{})}>Cancel</button></div>
  </section>:<>
   {cards.length===0&&!loading&&!loadError&&<p className="muted">{originals.length?'Select the areas belonging to each card.':'Upload a score sheet to add cards.'}</p>}
   {cards.map(value=>{
    const waiting=malformedEditor||loading||busy||waitingFor(value.card.id);
    const linked=firstLinkedEnd(value,reviewScores),reference=value.card.duplicateOf;
    const kept=reference&&cards.find(row=>row.card.id===reference.cardId&&row.card.revision===reference.revision);
    return <article className="paper-card-summary stack" key={value.card.id}>
    <div><h3>{entries.find(entry=>entry.id===value.card.entryId)?.name??'Unidentified archer'}</h3><p className="muted">{value.card.slot?`Record ${value.card.slot} · `:''}{value.capture.parts.length} {value.capture.parts.length===1?'area':'areas'} · {statusLabel[value.card.status]}</p>{value.card.keeperId&&<small>Scored by {people.get(value.card.keeperId)??'Original scorer'}</small>}</div>
    <div><p className="card-file">{cardSource(data,value.capture)}</p>
     {kept&&<p className="card-file">Duplicate of {cardSource(data,kept.capture)}</p>}
    </div>
    {value.card.status!=='duplicate'&&<div className="row">
     <button type="button" className="btn" disabled={waiting} onClick={()=>start(value,'review')}>Review card</button>
     {admin&&shareRecipient(data,value)&&<button type="button" className="btn" disabled={waiting}
      onClick={()=>{if(canShare&&!canShare())return;action.setError('');setSharing(copyKey(value));}}>Share card</button>}
     {onReview&&linked&&<button type="button" className="btn" disabled={waiting} onClick={()=>onReview(linked.id)}>Review linked scores</button>}
     <button className="btn" disabled={waiting} onClick={()=>start(value,'replace')}>Replace scan</button>
     <button className="btn" disabled={waiting} onClick={()=>start(value,'associate')}>Edit details</button>
    </div>}
   </article>;})}
   {loading&&cards.length===0&&<p role="status">Loading cards…</p>}
   {loadError&&<p role="alert" className="error">{loadError}</p>}
   <div className="row"><button className="btn" disabled={loading} onClick={()=>void load()}>Refresh cards</button>{cursors.length>1&&<button className="btn" disabled={loading} onClick={()=>{const next=cursors.slice(0,-1);void load(next.at(-1),next);}}>Previous cards</button>}{page.nextCursor&&<button className="btn" disabled={loading} onClick={()=>void load(page.nextCursor,[...cursors,page.nextCursor])}>More cards</button>}</div>
  </>}
  <Feedback action={action}/><PendingPaperCards vault={vault} retry={retry}/>
 </section>;
}
