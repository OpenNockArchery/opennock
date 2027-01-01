import {useCallback,useEffect,useRef,useState} from 'react';
import type {VersionedFile} from '../../domain/evidence-pages';
import {canReassignPaperFile,canReassignPaperScore,targetVisitId,paperReassignmentSchema,type PaperReassignment} from '../../domain/paper-reassignment';
import {capturedDivision} from '../../domain/assignments';
import {oppositeRolesConflict} from '../../domain/scoring-assignments';
import {paperReopening} from '../../domain/paper-source-change';
import {findRound,roundPolicy} from '../../domain/rounds';
import {grantAllows,roundIdOf,type Bootstrap,type Entry,type LaneVisit,type ScoreEnd} from '../../domain/types';
import {ApiFailure,post} from '../api';
import {pendingEvidenceUploads} from '../evidence-uploads';
import {pendingOrderSettings} from '../order-settings';
import {pendingPaperCardCommands} from '../paper-card-commands';
import type {Vault} from '../persistence';
import {shootingPlace} from '../shooting-place';
import {Field,id,type ViewProps} from './shared';
import {PaperOriginal} from './PaperOriginal';
import './ChangePaperArcher.css';

type Props=ViewProps&{
 item:VersionedFile;vault:Vault;scores:ScoreEnd[];paused:boolean;
 onSaving:(key:string,busy:boolean)=>void;canChange:()=>boolean;onReview:(id:string)=>void;
};
type Sent={command:PaperReassignment;ends:number[]};
type Draft={
 version:string;to:string;reason:string;review?:string;setup?:boolean;reopen?:boolean;sent?:Sent;
};
type EntryLabel={name:string;number:string;details:string[]};

function sourceCard({item,data,scores,paused}:Props){
 const from=data.entries.find(e=>e.eventId===item.eventId&&e.id===item.entryId);
 const round=findRound(data,item),event=data.events.find(e=>e.id===item.eventId);
 const first=scores[0];
 if(item.reassigned||!from||from.status!=='accepted'||!round||!event||!first||!item._version||round.status==='draft'||round.legacyCaptureAmbiguous||
    !canReassignPaperFile(item,from.id)||scores.some(score=>score.keeperId!==first.keeperId||
     score.slot!==first.slot||!canReassignPaperScore(score,item)))return;
 const reopen=paperReopening(event,round);
 const version=JSON.stringify([item._version,from.id,from.name,from.archerNumber,paused,reopen,
  scores.map(s=>[s.id,s.revision,s.evidencePage,s.laneVisitId])]);
 return {from,round,reopen,version,first,published:!!round.publication||event.status==='published',
  choices:data.entries.filter(e=>e.eventId===event.id&&e.status==='accepted'&&e.archerId!==from.archerId)
   .sort((a,b)=>a.name.localeCompare(b.name)||a.archerNumber.localeCompare(b.archerNumber,'en',{numeric:true}))};
}
type Source=NonNullable<ReturnType<typeof sourceCard>>;

export function setupText(data:Pick<Bootstrap,'entries'|'groups'|'lanes'>,visit?:LaneVisit){
 if(!visit)return 'No setup recorded';
 const entry=data.entries.find(row=>row.id===visit.entryId);
 return [visit.setup?.bow,visit.setup&&entry?capturedDivision(entry,visit.setup.division):visit.setup?.division,visit.distance+' '+visit.unit,visit.face,
  (visit.groupId||visit.laneId)&&shootingPlace(data,visit)].filter(Boolean).join(' · ');
}

function label(entry:Entry,details:string[]):EntryLabel{
 const same=details.every(detail=>detail===details[0]);
 return {name:entry.name,number:entry.archerNumber,details:same?[details[0]]:details};
}
function EntrySummary({title,entry,ends}:{title:string;entry:EntryLabel;ends:number[]}){
 return <div className="paper-reassign-entry">
  <h4>{title}</h4><strong>{entry.name} · #{entry.number}</strong>
  {entry.details.map((detail,i)=><p key={i}>{entry.details.length>1&&'End '+ends[i]+' · '}{detail}</p>)}
 </div>;
}

function reviewChange({data,item,scores}:Props,source:Source,to:Entry){
 const {first,version}=source;
 const scope=(r:{eventId:string;roundId?:string})=>r.eventId===item.eventId&&roundIdOf(r)===roundIdOf(item);
 const partner=data.scores.filter(s=>scope(s)&&s.entryId===to.id);
 const assignments=data.grants.filter(g=>scope(g)&&g.entryIds.includes(to.id)&&!g.revoked&&
  Date.parse(g.expiresAt)>Date.now()&&grantAllows(g,'score'));
 const ends=new Set(scores.map(s=>s.end));
 if(partner.some(s=>s.slot===first.slot&&ends.has(s.end)))return {issue:to.name+' already has scores for record '+first.slot+'.'};
 if(assignments.some(g=>g.slot===first.slot&&(g.keeperId!==first.keeperId||g.mode!=='paper')))
  return {issue:to.name+' has a different scorer for record '+first.slot+'.'};
 const opposite=[...assignments.filter(g=>g.slot!==first.slot),
  ...partner.filter(s=>s.slot!==first.slot).map(s=>({userId:s.actorId,keeperId:s.keeperId,mode:s.source}))];
 if(to.archerId===first.keeperId||scores.some(s=>opposite.some(g=>oppositeRolesConflict(
  {userId:s.actorId,keeperId:s.keeperId,mode:'paper'},g))))
  return {issue:'Choose an archer with a different scorer for each record.'};
 const visits=new Map(data.laneVisits.filter(scope).map(v=>[v.id,v]));
 const before:string[]=[],after:string[]=[],rows:PaperReassignment['scores']=[];
 let changed=false;
 for(const score of scores){
  const laneVisitId=targetVisitId(data.laneVisits,score,to.id);
  if(laneVisitId===undefined)return {issue:'Check the shooting setup for '+to.name+' at end '+score.end+'.'};
  const prior=score.laneVisitId?visits.get(score.laneVisitId):undefined;
  const next=laneVisitId?visits.get(laneVisitId):undefined;
  const oldSetup=setupText(data,prior),newSetup=setupText(data,next);
  changed ||= !next||!prior||oldSetup!==newSetup||prior.groupId!==next.groupId||prior.laneId!==next.laneId;
  before.push(oldSetup);after.push(newSetup);
  rows.push({id:score.id,revision:score.revision,laneVisitId});
 }
 const from=label(source.from,before),target=label(to,after);
 const key=JSON.stringify([version,to.id,from,target,rows,partner.sort((a,b)=>a.id.localeCompare(b.id)).map(s=>[s.id,s.revision])]);
 return {choice:{from,target,rows,changed,key}};
}

function pending({data,vault,item,pendingRounds}:Props,to:string){
 const same=(r:{eventId:string;roundId?:string})=>r.eventId===item.eventId&&roundIdOf(r)===roundIdOf(item);
 const affected=(r:{eventId:string;roundId?:string;entryId:string})=>same(r)&&(r.entryId===item.entryId||r.entryId===to);
 const local=vault.state;
 if(pendingRounds?.some(same)||local.outbox.some(q=>affected(q.operation))||
    Object.values(local.records).some(r=>r.status!=='received'&&affected(r.score))||
    pendingOrderSettings(local).some(q=>affected(q.scope))||
    pendingEvidenceUploads(vault).some(q=>q.command.extract?.originalId===item.id)||
    pendingPaperCardCommands(vault).some(q=>
      q.before?.capture.parts.some(p=>p.originalId===item.id)||'parts' in q.command&&q.command.parts.some(p=>p.originalId===item.id)))
  return 'Send your changes first.';
 if(data.scores.some(s=>affected(s)&&vault.readDraft('correction:'+s.id))||
   vault.readDraft('scan-review:'+JSON.stringify([data.siteId,data.generation,data.user.id,item.id,item.hash,true])))
  return 'Finish the open score or page review first.';
 return '';
}

function matches(value:unknown,{command,ends}:Sent){
 const result=value as Partial<Pick<PaperReassignment,'id'|'evidenceId'|'fromEntryId'|'toEntryId'>&{ends:number[]}>|null;
 return result?.id===command.id&&result.evidenceId===command.evidenceId&&result.fromEntryId===command.fromEntryId&&
  result.toEntryId===command.toEntryId&&JSON.stringify(result.ends)===JSON.stringify(ends);
}

export function ChangePaperArcher(props:Props){
 const {data,item,vault,onSaving,scores,refresh,canChange,paused}=props;
 const key='change-paper-archer:'+JSON.stringify([data.siteId,data.generation,data.user.id,item.id,item.hash]);
 const [draft,setDraft]=useState(()=>vault.readDraft<Draft>(key));
 const [open,setOpen]=useState(false),[receipt,setReceipt]=useState<Sent>();
 const [busy,setBusy]=useState(false),[unsaved,setUnsaved]=useState(false),[message,setMessage]=useState('');
 const [saving,setSaving]=useState(false),[page,setPage]=useState(1),[loaded,setLoaded]=useState<string[]>([]);
 const [online,setOnline]=useState(navigator.onLine);
 const [query,setQuery]=useState(''),[resuming,setResuming]=useState(false);
 const mounted=useRef(false),writing=useRef(false),posting=useRef(false),sequence=useRef(0);
 const title=useRef<HTMLHeadingElement>(null);
 const source=sourceCard(props);
 const pageKey=JSON.stringify([item.id,item._version,page]);
 const seen=useCallback((ready:boolean)=>{
  if(ready)setLoaded(list=>list.includes(pageKey)?list:[...list,pageKey]);
 },[pageKey]);
 useEffect(()=>{
  mounted.current=true;
  const warn=(event:BeforeUnloadEvent)=>{if(writing.current||posting.current){event.preventDefault();event.returnValue='';}};
  window.addEventListener('beforeunload',warn);
  return ()=>{
   mounted.current=false;window.removeEventListener('beforeunload',warn);
   if(writing.current||posting.current)onSaving(key,false);
  };
 },[key,onSaving]);
 useEffect(()=>{
  if(!open)return;
  const status=()=>setOnline(navigator.onLine);
  status();window.addEventListener('online',status);window.addEventListener('offline',status);
  return ()=>{window.removeEventListener('online',status);window.removeEventListener('offline',status);};
 },[open]);
 const reviewing=!!draft?.review&&!resuming;
 useEffect(()=>{
  if(!open&&!receipt)return;
  title.current?.focus({preventScroll:true});title.current?.scrollIntoView({block:'nearest'});
 },[open,reviewing,receipt]);

 /** With `sent`, only the draft holding that request is replaced. Someone can return and start another change before its reply. */
 async function persist(next?:Draft,sent?:string){
  const stamp=++sequence.current;
  setDraft(next);setSaving(true);writing.current=true;onSaving(key,true);
  try{
   if(sent)await vault.replaceDraft<Draft>(key,stored=>stored.sent?.command.id===sent,next);
   else await vault.saveDraft(key,next);
   if(mounted.current&&stamp===sequence.current){
    writing.current=false;setUnsaved(false);onSaving(key,posting.current);
   }
  }catch{
   if(mounted.current&&stamp===sequence.current)setUnsaved(true);
  }finally{if(mounted.current&&stamp===sequence.current)setSaving(false);}
 }
 function change(patch:Partial<Draft>){
  if(!draft||posting.current||draft.sent)return;
  setMessage('');void persist({...draft,...patch});
 }
 function begin(){
  if(!canChange())return;
  if(!draft&&source)setDraft({version:source.version,to:'',reason:''});
  setMessage('');setLoaded([]);setOpen(true);setPage(1);setQuery('');setResuming(!!draft?.review);
 }
 function cancel(){
  if(posting.current||saving||draft?.sent)return;
  setOpen(false);setMessage('');void persist();
 }
 const to=source?.choices.find(e=>e.id===draft?.to);
 const review=source&&to?reviewChange(props,source,to):undefined;
 const choice=review?.choice;
 const stale=!source||source.version!==draft?.version||!!draft?.to&&!to||!!draft?.review&&draft.review!==choice?.key;
 const hold=open?pending(props,draft?.to??''):'';
 const locked=saving||busy||unsaved;
 const ends=scores.map(s=>s.end);
 const unseen=item.pages.find(p=>!loaded.includes(JSON.stringify([item.id,item._version,p.page])));
 const eligible=!!source&&!stale&&!!choice&&!!draft?.reason.trim()&&!locked&&!hold&&!unseen;
 const ready=eligible&&reviewing&&(!choice.changed||!!draft?.setup)&&(!source.reopen||!!draft?.reopen);
 async function submit(){
  if(!draft||locked||posting.current||!navigator.onLine||!canChange())return;
  let sent=draft.sent;
  if(!sent){
   if(!ready||!to||!item._version)return;
   const command:PaperReassignment={id:id(),siteId:data.siteId,generation:data.generation,actorId:data.user.id,
    evidenceId:item.id,evidenceVersion:item._version,fromEntryId:source.from.id,toEntryId:to.id,
    scores:choice.rows,reason:draft.reason.trim(),reopen:source.reopen};
   sent={command,ends};
  }
  const {command}=sent;
  if(!paperReassignmentSchema.safeParse(command).success||command.actorId!==data.user.id||command.siteId!==data.siteId||command.generation!==data.generation||command.evidenceId!==item.id)return;
  posting.current=true;setBusy(true);setMessage('');onSaving(key,true);
  try{
   // The same ID and exact reviewed bindings must survive a lost response,
   // including a reload after the server already moved the record.
   if(!draft.sent){
    const frozen={...draft,sent};
    try{await vault.saveDraft(key,frozen);}
    catch{setMessage('Couldn’t save the request. Try again.');return;}
    setDraft(frozen);
   }
   try{
    const result=await post<unknown>('/paper-reassignments',command);
    if(!matches(result,sent))throw Error();
   }catch(error){
    if(error instanceof ApiFailure&&[400,403,404,409,413].includes(error.status)){
     await persist({...draft,sent:undefined,review:undefined,setup:false,reopen:false},command.id);
     const safe=[
      'This scan is linked to another card or page. Leave it in place for review.',
      'This card has an earlier correction or a disputed score. Leave it in place for review.',
      'The other archer already has scores or a different scorekeeper for this record.',
      'Choose an archer whose scores are kept independently of this card.',
      'This card is too large to change in one step.',
      'Couldn’t verify this scan. Check the original and try again.',
     ];
     setMessage(error.status===403?'You no longer have access to change this card.':
      safe.includes(error.message)?error.message:'The card or round changed. Check the details again.');
     await refresh().catch(()=>setMessage('Reconnect to refresh the card.'));
    }else setMessage('Couldn’t confirm the change. Retry to check it.');
    return;
   }
   setReceipt(sent);setOpen(false);
   await persist(undefined,command.id);
   try{await refresh();}catch{setMessage('Refresh to see the corrected scores.');}
  }finally{
   posting.current=false;
   if(mounted.current){setBusy(false);onSaving(key,writing.current);}
  }
 }
 const retryDraft=unsaved&&<div className="row">
  <p role="alert">Couldn’t save on this device.</p>
  <button type="button" className="btn" disabled={busy||saving} onClick={()=>void persist(draft)}>Retry save</button>
 </div>;
 if(receipt){
  const current=data.entries.find(e=>e.id===receipt.command.toEntryId&&e.eventId===item.eventId);
  const moved=scores.find(s=>s.entryId===current?.id&&s.end===receipt.ends[0]);
  return <section className="paper-reassign" aria-label="Corrected archer">
   <h3 tabIndex={-1} ref={title}>Archer changed</h3>
   <p role="status">{current?.name}{current?' · ':''}Record {item.slot} · {receipt.ends.length} {receipt.ends.length===1?'end':'ends'}</p>
   <p>{paused?'Sharing is paused.':'Only administrators can open the scan.'}</p>
   {retryDraft}
   {message&&<p role="alert">{message}</p>}
   <div className="paper-reassign-actions">
    <button type="button" className="btn" disabled={locked} onClick={()=>setReceipt(undefined)}>Done</button>
    {moved&&!paused?<button type="button" className="btn primary" disabled={locked} onClick={()=>props.onReview(moved.id)}>Review corrected scores</button>:
     !moved&&<button type="button" className="btn" disabled={locked} onClick={()=>void refresh().then(()=>setMessage(''),()=>setMessage('Reconnect and refresh.'))}>Refresh scores</button>}
   </div>
  </section>;
 }
 if(!open||!draft)return <>
  {(source||draft)&&<button type="button" className="btn" disabled={locked} onClick={begin}>{draft?'Resume archer change':'Change archer'}</button>}
  {retryDraft}
 </>;
 if(draft.sent)return <section className="paper-reassign" aria-label="Change archer">
  <h3 ref={title} tabIndex={-1}>Change archer</h3>
  <p role="status">{busy?'Checking the change…':message||'Check whether the change went through.'}</p>
  <div className="paper-reassign-actions">
   <button type="button" className="btn" disabled={locked} onClick={()=>setOpen(false)}>Close</button>
   <button type="button" className="btn primary" disabled={locked||!online} onClick={()=>void submit()}>Retry change</button>
  </div>
 </section>;
 if(!source||stale)return <section className="paper-reassign" aria-label="Change archer">
  <h3 ref={title} tabIndex={-1}>Review the current card</h3>
  <p role="alert">The card, the scores or the round changed.</p>
  {retryDraft}
  <div className="paper-reassign-actions">
   <button type="button" className="btn" disabled={saving} onClick={cancel}>Discard draft</button>
   {source&&<button type="button" className="btn primary" disabled={locked} onClick={()=>{
    setLoaded([]);setPage(1);setMessage('');setResuming(false);
    void persist({version:source.version,reason:draft.reason,to:''});
   }}>Start review again</button>}
  </div>
 </section>;

 const choices=source.choices.filter(entry=>entry.id===draft.to||
   (entry.name+' #'+entry.archerNumber+' '+entry.bow).toLowerCase().includes(query.toLowerCase().trim()));
 const paired=roundPolicy(source.round)==='double';
 const count=ends.length+' '+(ends.length===1?'end':'ends');
 const partner=item.slot==='B'?'A':'B';
 const keepPartner=data.scores.some(s=>s.eventId===item.eventId&&roundIdOf(s)===roundIdOf(item)&&s.entryId===source.from.id&&s.slot===partner);
 return <section className="paper-reassign" aria-label="Change archer">
  <header>
   <h3 ref={title} tabIndex={-1}>{reviewing?'Review archer change':'Change archer'}</h3>
   <p className="paper-reassign-meta">{item.name} · Record {item.slot} · {source.first.keeperName} · {count}</p>
  </header>
  {reviewing&&choice?<div className="paper-reassign-form">
   <div className="paper-reassign-pair">
    <EntrySummary title="From" entry={choice.from} ends={ends}/>
    <EntrySummary title="To" entry={choice.target} ends={ends}/>
   </div>
   <ol className="paper-reassign-ends" aria-label="Ends to move">
    {scores.map(s=><li key={s.id}>
     <strong>End {s.end}</strong><span>{s.marks.map(mark=>mark.symbol||'Blank').join(' · ')}</span>
     {item.pageCount>1&&<span>Page {s.evidencePage}</span>}
    </li>)}
   </ol>
   <p className="paper-reassign-reason"><strong>Reason</strong><br/>{draft.reason.trim()}</p>
   {keepPartner&&<p>Record {partner} stays with {source.from.name}.</p>}
   <p>{paused?'Sharing stays paused.':'Only administrators will be able to open this scan.'}
    {paired&&!paused&&' Check the scores again after the move.'}</p>
   {choice.changed&&<label className="paper-reassign-confirm"><input type="checkbox" checked={!!draft.setup}
    onChange={e=>change({setup:e.target.checked})}/>I checked the change in shooting setup.</label>}
   {source.reopen&&<label className="paper-reassign-confirm"><input type="checkbox" checked={!!draft.reopen}
    onChange={e=>change({reopen:e.target.checked})}/>{source.published?'Reopen the round and remove published results':'Reopen the round'}</label>}
  </div>:<div className="paper-reassign-body">
   <div className="paper-reassign-source">
    {item.pageCount>1&&<Field label="Review page"><select value={page} onChange={e=>setPage(Number(e.target.value))}>
     {item.pages.map(p=><option key={p.page} value={p.page}>Page {p.page}</option>)}
    </select></Field>}
    <PaperOriginal item={item} page={page} onReady={seen}/>
    {unseen&&unseen.page!==page&&<button className="btn" type="button" onClick={()=>setPage(unseen.page)}>Review page {unseen.page}</button>}
   </div>
   <div className="paper-reassign-form">
    <div className="paper-reassign-entry">
     <h4>Filed under</h4>
     <strong>{source.from.name} · #{source.from.archerNumber}</strong>
    </div>
    {!source.choices.length?<p>No other archers are entered in this round.</p>:<>
     {source.choices.length>12&&<Field label="Find an archer"><input type="search" value={query} onChange={e=>setQuery(e.target.value)}/></Field>}
     <Field label="Correct archer"><select value={draft.to} onChange={e=>change({to:e.target.value,review:undefined,setup:false,reopen:false})}>
      <option value="">Choose an archer</option>
      {choices.map(e=><option key={e.id} value={e.id}>{e.name} · #{e.archerNumber} · {e.bow}</option>)}
     </select></Field>
     {review?.issue&&<p role="alert" className="error">{review.issue}</p>}
     <Field label="Reason for change"><textarea rows={3} value={draft.reason} maxLength={500} onChange={e=>change({reason:e.target.value,review:undefined,setup:false,reopen:false})}/></Field>
    </>}
   </div>
  </div>}
  {retryDraft}
  {(hold||message||!online)&&<p role="alert" className="error">{hold||message||'Connect to move these scores.'}</p>}
  <div className="paper-reassign-actions">
   <button type="button" className="btn" disabled={busy||saving} onClick={cancel}>Discard</button>
   {reviewing?<button type="button" className="btn" disabled={locked} onClick={()=>change({review:undefined,setup:false,reopen:false})}>Back</button>:
    <button type="button" className="btn" disabled={locked} onClick={()=>setOpen(false)}>Save for later</button>}
   {reviewing?<button type="button" className="btn primary" disabled={!online||!ready} onClick={()=>void submit()}>Move {count}</button>:
    <button type="button" className="btn primary" disabled={!eligible} onClick={()=>{setResuming(false);change({review:choice?.key});}}>Review change</button>}
  </div>
 </section>;
}
