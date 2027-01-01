import {photoEntryName} from '../photo-selection';
import {shootingPlace} from '../shooting-place';
import {CardExtractEditor} from './CardExtractEditor';
import {IndividualCardCopies} from './WithdrawCardCopy';
import {pendingAreas,reviewAreas,type Withdrawal} from '../../domain/card-areas';
import {useCallback,useRef,useState} from 'react';
import {PaperCards} from './PaperCards';
import {ScanAccess} from './ScanAccess';
import {ChangePaperArcher} from './ChangePaperArcher';
import {Vault} from '../persistence';
import type {ScoreCaptureQueue} from '../score-capture';
import {PaperCapture} from './PaperCapture';
import {PaperReview} from './PaperReview';
import {photoRetention} from '../../domain/photo-retention';
import {photoVisitBounds} from '../../domain/photo-evidence';
import type {Evidence,ScoreEnd} from '../../domain/types';
import {grantAllows,roundIdOf} from '../../domain/types';
import {roundsForEvent,roundPreset,findRound} from '../../domain/rounds';
import {post} from '../api';
import {EvidenceUpload} from './EvidenceUpload';
import {ScorecardPages,PageTally} from './ScorecardPages';
import {pageCounts,needsPageReview,type EvidencePage,type VersionedFile} from '../../domain/evidence-pages';
import {Feedback,useAction,dateTime} from './shared';
import type {ViewProps} from './shared';
import {HoldNotice} from './HoldNotice';
type Sheet={copies:Evidence[];tally:EvidencePage[];scores:ScoreEnd[];linked?:boolean;needsRefresh?:boolean};
type FileProps=ViewProps&{item:VersionedFile;vault?:Vault;retry?:()=>Promise<void>;files:Evidence[];onSaving:(id:string,busy:boolean)=>void;
 canChange:()=>boolean;onReview:(id:string)=>void;
 sheet?:Sheet;editing:boolean;onStopped:(copy:VersionedFile,receipt:Withdrawal)=>void};
function ScorecardEvidenceCard({item,data,refresh,vault,retry,files,onSaving,sheet,editing,onStopped,canChange,onReview,pendingRounds}:FileProps) {
 const [refreshing,setRefreshing]=useState(false);
 const accessKey=JSON.stringify([data.siteId,data.generation,data.user.id,item.id,item.hash]);
 const [confirmed,setConfirmed]=useState('');
 const paused=!!item.sharingPaused||!!item.pauseSharing||confirmed===accessKey;
 const entries=data.entries.filter(e=>e.eventId===item.eventId);
 const scoped=data.grants.filter(g=>g.userId===data.user.id&&g.eventId===item.eventId&&roundIdOf(g)===roundIdOf(item)&&!g.revoked&&Date.parse(g.expiresAt)>Date.now());
 const unrestrictedAdmin=data.user.roles.includes('admin')&&!scoped.some(g=>grantAllows(g,'score'));
 const canReview=!paused&&(unrestrictedAdmin||scoped.some(g=>g.slot===item.slot&&g.entryIds.includes(item.entryId??'')&&(grantAllows(g,'score')||grantAllows(g,'correct'))));
 const file='/api/evidence/'+encodeURIComponent(item.id)+'/file';
 if(item.extract)return <article className="panel row spread">
  <div><h2>{entries.find(entry=>entry.id===item.entryId)?.name??'Card copy'}</h2>
   <p className="muted">Record {item.slot} · Page {item.extract.page}</p></div>
  {paused?<strong>Sharing paused</strong>:<a className="btn" href={file} download={item.name}>Download card copy</a>}
 </article>;
 const canOpen=unrestrictedAdmin||item.pages.every(p=>p.status==='bound');
 const {copies,tally,needsRefresh}=sheet??{copies:[],tally:item.pages};
 const counts=pageCounts(tally);
 const changed=unrestrictedAdmin&&item.pages.some((p,i)=>p.status==='split'&&tally[i]?.status==='pending');
 const canSplit=unrestrictedAdmin&&item.pages.some(p=>p.status==='pending'&&reviewAreas(item,p.page,copies).length>0);
 const status=counts.pending===0?'Reviewed':counts.pending===1?'1 page to review':counts.pending+' pages to review';
 return <article className="panel stack original-sheet" data-review={counts.pending>0&&canReview?'pending':'done'}>
  <header><h2>{item.name}</h2><p className="muted">
   {findRound(data,item)?.name??'Round unavailable'} · {item.pageCount===1?'1 page':item.pageCount+' pages'} · {paused?'Private scan':item.reassigned?'Corrected · Admins only':tally.every(p=>p.status==='split')?'Cards separated':status}
  </p></header>
  {canOpen?<div className="row"><a href={file} target="_blank" rel="noreferrer">Open original</a></div>:
   <p className="notice">Ask the organizer for your card copy.</p>}
  {unrestrictedAdmin&&!item.cardPart&&!item.deletion&&<div className="scan-access-row" key={accessKey}>
   <ScanAccess item={item} data={data} refresh={refresh} paused={paused} onSaving={onSaving} onPaused={()=>setConfirmed(accessKey)}/>
   {vault&&sheet&&<ChangePaperArcher item={item} data={data} vault={vault} pendingRounds={pendingRounds} paused={paused}
    scores={sheet.linked||copies.length?[]:sheet.scores} refresh={refresh} canChange={canChange} onReview={onReview} onSaving={onSaving}/>}
  </div>}
  {!paused&&!editing&&copies.length>0&&<IndividualCardCopies
   key={JSON.stringify([data.siteId,data.generation,data.user.id,data.user.roles,item.id,item._version,unrestrictedAdmin])}
   admin={unrestrictedAdmin} needsRefresh={needsRefresh} copies={copies} entries={entries} original={item} data={data} refresh={refresh} onSaving={onSaving} onStopped={onStopped}/>}
  {paused?null:needsRefresh?<div className="row">
   <p role="alert">Refresh before making another copy or reviewing this page.</p>
   <button type="button" disabled={refreshing} onClick={()=>{
    setRefreshing(true);void refresh().catch(()=>{}).finally(()=>setRefreshing(false));
   }}>{refreshing?'Refreshing…':'Refresh'}</button>
  </div>:changed?<p className="notice">Card copies changed. Check the areas in Page review.</p>:
   canSplit&&<p className="muted">When all cards are ready, choose Cards separated in Page review.</p>}
  {!needsRefresh&&canReview&&canOpen&&<CardExtractEditor item={item} data={data} vault={vault} retry={retry}/>}
  {!needsRefresh&&canReview&&<ScorecardPages key={String(unrestrictedAdmin)} item={item} data={data} refresh={refresh}
   files={files} entries={entries} copies={copies} vault={vault} admin={unrestrictedAdmin} canOpen={canOpen} onSaving={onSaving}/>}
  <details><summary>File details</summary>
   <p>Uploaded {dateTime(item.createdAt)} · {(item.bytes/1024).toFixed(0)} KB</p>
   <code>{item.hash}</code>
  </details>
 </article>;
}
function PhotoEvidenceCard({item,data,refresh}:ViewProps&{item:Evidence}){
 const version=(item as Evidence&{_version?:number})._version??0,action=useAction(refresh),admin=data.user.roles.includes('admin'),context=item.photoContext;
 const retention=item.retention??photoRetention(item,data),round=findRound(data,item),maxEnd=round?roundPreset(data,round)?.ends??1000:1000;
 const visitById=(id:string)=>data.laneVisits.find(v=>v.id===id&&v.eventId===item.eventId&&roundIdOf(v)===roundIdOf(item));
 function caption(){
  if(!context)return 'Archer and end not recorded';
  if(context.kind==='end')return photoEntryName(data.entries,item.eventId,context.entryId)+' · End '+context.end;
  if(context.kind==='visit'){
   const visit=visitById(context.visitId),bounds=visit&&photoVisitBounds(data,visit,maxEnd);
   return visit&&bounds?[photoEntryName(data.entries,item.eventId,visit.entryId,visit),shootingPlace(data,visit),
    bounds[0]===bounds[1]?'End '+bounds[0]:'Ends '+bounds[0]+'–'+bounds[1]].join(' · '):'Archer and end not recorded';
  }
  const place=context.kind==='group'?data.groups.find(g=>g.eventId===item.eventId&&g.id===context.groupId)?.name??'Group':
   data.lanes.find(l=>l.id===context.laneId)?.name??'Target';
  return place+' · End '+context.end;
 }
 const subjects=context?.kind==='group'?context.assignmentIds:context?.kind==='target'?context.visitIds:[];
 const actionLabel=item.keep?'Use 30-day limit':'Keep photo';
 const status=item.deletion?.deletedAt?'Deleted '+dateTime(item.deletion.deletedAt):
  item.deletion?'Deletion requested '+dateTime(item.deletion.requestedAt):
  item.keep?'Kept until you change this setting':retention.holdReason??
  (retention.expiresAt?'Expires '+dateTime(retention.expiresAt):'Expires 30 days after the round closes');
 return <article className="panel stack photo-card">
  {item.sharingPaused&&<strong>Sharing paused</strong>}
  <header>
   <div><h2>{item.name}</h2>
    <p className="muted">{round?.name??'Round unavailable'} · {item.actorId===data.user.id?'Uploaded by you':'Uploaded by another member'} · {dateTime(item.createdAt)}</p>
   </div>
   {!item.deletion&&<a href={`/api/evidence/${encodeURIComponent(item.id)}/file`} target="_blank" rel="noreferrer">Open photo</a>}
  </header>
  <div><strong>{caption()}</strong>
   {subjects.length>0&&<p className="photo-subjects">{subjects.map(id=>{
    const visit=visitById(id);return visit?photoEntryName(data.entries,item.eventId,visit.entryId,visit):'Archer';
   }).join(', ')}</p>}
  </div>
  <div className="row spread photo-expiry">
   <p className="muted">{status}</p>
   {admin&&!item.deletion&&!item.sharingPaused&&<form onSubmit={event=>{
    event.preventDefault();
    void action.run(()=>post<{evidence:Evidence&{_version:number}}>(
     `/api/evidence/${encodeURIComponent(item.id)}`,{keep:!item.keep,_version:version}),'');
   }}>
    <button className="btn" disabled={action.busy||!!item.deletion||!version}>{action.busy?'Saving…':actionLabel}</button>
   </form>}
  </div>
  <Feedback action={action}/>
 </article>;
}
function EvidenceCard(props:FileProps){return props.item.kind==='photo'?<PhotoEvidenceCard {...props}/>:<ScorecardEvidenceCard {...props}/>;}
export function EvidenceView({data,refresh,vault,captures,pendingRounds,onUnsavedChange,sync,retryUploads,retryCards,onReviewSavedWork}:ViewProps&{onReviewSavedWork?:()=>void;vault?:Vault;captures?:ScoreCaptureQueue;onUnsavedChange?:(unsaved:boolean)=>void;sync?:()=>Promise<void>;retryUploads?:()=>Promise<void>;retryCards?:()=>Promise<void>}) {
 const reviewPicker=useRef<HTMLSelectElement>(null);
 function openScores(id:string){
  if(!canChange())return;
  const picker=reviewPicker.current;
  if(!picker||picker.disabled){
   setNavigationError('Finish reviewing the current score first.');
   return;
  }
  setNavigationError('');
  setScoreId(id);
  picker.focus({preventScroll:true});
  requestAnimationFrame(()=>{
   if(picker.matches(':focus'))picker.scrollIntoView({block:'center'});
  });
 }
 function openCorrectedScore(id:string){
  if(!canChange())return;
  if(!entryId){openScores(id);return;}
  if(reviewPicker.current?.disabled){setNavigationError('Finish reviewing the current score first.');return;}
  setEntryId('');
  requestAnimationFrame(()=>openScores(id));
 }
 const cardUnsaved=useRef(false),scoreUnsaved=useRef(false),reviewUnsaved=useRef(false),pageWrites=useRef(new Set<string>());
 const [navigationError,setNavigationError]=useState(''),[cardEditing,setCardEditing]=useState(false);
 const writing=useCallback(()=>cardUnsaved.current||scoreUnsaved.current||reviewUnsaved.current||pageWrites.current.size>0,[]);
 const notify=useRef(onUnsavedChange);notify.current=onUnsavedChange;
 const pageSaving=useCallback((id:string,busy:boolean)=>{
  if(busy)pageWrites.current.add(id);else pageWrites.current.delete(id);
  notify.current?.(writing());
  if(!writing())setNavigationError('');
 },[writing]);
 const cardSaving=useCallback((value:boolean)=>{cardUnsaved.current=value;notify.current?.(writing());},[writing]);
 const scoreSaving=useCallback((value:boolean)=>{scoreUnsaved.current=value;notify.current?.(writing());},[writing]);
 function reviewSaving(value:boolean){reviewUnsaved.current=value;notify.current?.(writing());if(!value)setNavigationError('');}
 function canChange(){if(!writing())return true;setNavigationError('Wait for changes to save before switching scores.');return false;}
 const selectionKey='paper-view:'+JSON.stringify([data.siteId,data.generation,data.user.id]),remembered=vault?.readDraft<{eventId:string;roundId:string}>(selectionKey);const [eventId,setEventId]=useState(remembered?.eventId&&data.events.some(event=>event.id===remembered.eventId)?remembered.eventId:data.events[0]?.id??''),[roundId,setRoundId]=useState(remembered?.roundId??''),[entryId,setEntryId]=useState(''),[scoreId,setScoreId]=useState('');const event=data.events.find(e=>e.id===eventId),rounds=event?roundsForEvent(data,event):[],round=rounds.find(r=>r.id===roundId)??rounds[0],preset=round?roundPreset(data,round):undefined,scores=data.scores.filter(s=>s.eventId===eventId&&roundIdOf(s)===round?.id&&(!entryId||s.entryId===entryId)).filter(s=>{const own=data.grants.filter(g=>g.userId===data.user.id&&!g.revoked&&Date.parse(g.expiresAt)>Date.now()&&g.eventId===s.eventId&&roundIdOf(g)===roundIdOf(s)&&g.entryIds.includes(s.entryId));const matching=(g:typeof own[number])=>g.keeperId===s.keeperId&&g.slot===s.slot;return (!own.some(g=>grantAllows(g,'score'))||own.some(g=>grantAllows(g,'score')&&matching(g)))&&(data.user.roles.includes('admin')||own.some(g=>grantAllows(g,'correct')&&matching(g)));}),score=scores.find(s=>s.id===scoreId);
 const originals=useRef<HTMLDivElement>(null);
 const files=data.evidence.filter(e=>e.eventId===eventId&&roundIdOf(e)===round?.id);
 const sheets=files.filter(file=>file.kind==='scorecard'&&!file.extract&&!file.deletion);
 // Keep a confirmed withdrawal visible even if refreshing the list fails.
 // A receipt applies only to the precise copy revision in this account.
 const [stopped,remember]=useState<ReadonlyMap<string,Withdrawal>>(()=>new Map());
 const receiptKey=(copy:VersionedFile)=>JSON.stringify([selectionKey,copy.id,copy.hash,copy._version]);
 function onStopped(copy:VersionedFile,receipt:Withdrawal){
  remember(previous=>new Map(previous).set(receiptKey(copy),receipt));
 }
 const bySheet=new Map<string,Sheet>(sheets.map(sheet=>[sheet.id,{copies:[],tally:[],scores:[]}]));
 // A filter can hide the original archer. Move the whole card or none of it.
 for(const record of data.scores){
  if(record.evidenceId)bySheet.get(record.evidenceId)?.scores.push(record);
 }
 for(const sheet of bySheet.values())sheet.scores.sort((a,b)=>a.end-b.end);
 for(const file of sheets)for(const page of file.pages){
  const linked=page.linkedPage&&bySheet.get(page.linkedPage.evidenceId);
  if(linked)linked.linked=true;
 }
 for(const copy of files){
  if(!copy.extract)continue;
  const sheet=bySheet.get(copy.extract.originalId);
  if(!sheet)continue;
  const receipt=!copy.withdrawal&&stopped.get(receiptKey(copy));
  if(receipt)sheet.needsRefresh=true;
  sheet.copies.push(receipt?{...copy,withdrawal:receipt}:copy);
 }
 const activeSheets=sheets.filter(file=>!file.sharingPaused);
 const pages=activeSheets.flatMap(sheet=>{
  const group=bySheet.get(sheet.id)!;
  // Only the tally changes. The original remains a private split page.
  group.tally=sheet.pages.map(page=>pendingAreas(sheet,page,group.copies)?{...page,status:'pending' as const}:page);
  return group.tally;
 });
 function nextFile(){
  if(!canChange())return;
  const review=originals.current?.querySelector<HTMLDetailsElement>('.original-sheet[data-review=pending] .sheet-review');
  if(review){review.open=true;review.querySelector('summary')?.focus();review.scrollIntoView({block:'start'});}
 }
 return <div className="stack"><header><h1>Paper &amp; photos</h1></header><HoldNotice hold={event?.hold} scoring/>{navigationError&&<p role="alert" className="error">{navigationError}</p>}{cardEditing&&<p className="muted">{event?.name} · {round?.name}</p>}<div hidden={cardEditing}><EvidenceUpload key={JSON.stringify([eventId,round?.id])} data={data} vault={vault} eventId={eventId} roundId={round?.id??''} entryId={entryId} onEvent={value=>{if(!canChange())return;setNavigationError('');setEventId(value);setRoundId('');setEntryId('');setScoreId('');void vault?.saveDraft(selectionKey,{eventId:value,roundId:''}).catch(()=>{});}} onRound={value=>{if(!canChange())return;setNavigationError('');setRoundId(value);setScoreId('');void vault?.saveDraft(selectionKey,{eventId,roundId:value}).catch(()=>{});}} onEntry={value=>{if(!canChange())return;setNavigationError('');setEntryId(value);setScoreId('');}} retry={retryUploads}/></div>{!cardEditing&&scores.length>0&&preset&&<PaperReview pickerRef={reviewPicker} data={data} refresh={refresh} pendingRounds={pendingRounds} captures={captures} preset={preset} vault={vault} scores={scores} score={score} onSaving={reviewSaving} onChoose={value=>{if(!canChange())return;setScoreId(value);}}/>}{vault&&event&&round&&<PaperCards key={JSON.stringify([data.siteId,data.generation,data.user.id,event.id,round.id])} data={data} vault={vault} eventId={event.id} roundId={round.id} retry={retryCards} retryUploads={retryUploads} canShare={canChange} reviewScores={preset?scores:[]} onReview={openScores} onUnsavedChange={cardSaving} onEditingChange={setCardEditing}/>}<div hidden={cardEditing}><div className="stack" ref={originals}>
  {activeSheets.length>1&&data.user.roles.includes('admin')&&!data.grants.some(g=>g.userId===data.user.id&&g.eventId===eventId&&roundIdOf(g)===round?.id&&!g.revoked&&Date.parse(g.expiresAt)>Date.now()&&grantAllows(g,'score'))&&
   <section className="panel sheet-count" aria-label="Original uploads">
    <h2>{activeSheets.length} uploads</h2><PageTally pages={pages}/>
    {pages.some(needsPageReview)&&<button type="button" onClick={nextFile}>Continue review</button>}
   </section>}
  {files.filter(item=>!item.cardPart&&(!item.extract||!bySheet.has(item.extract.originalId))).map(item=>
   <EvidenceCard key={item.id} item={item} data={data} refresh={refresh} vault={vault} retry={retryUploads} files={activeSheets}
    sheet={bySheet.get(item.id)} pendingRounds={pendingRounds} canChange={canChange} onReview={openCorrectedScore} editing={cardEditing} onSaving={pageSaving} onStopped={onStopped}/>)}
 </div></div>{vault&&captures&&(captures.snapshot().source==='paper'&&captures.snapshot().outstanding||data.grants.some(grant=>grant.userId===data.user.id&&grant.mode==='paper'&&!grant.revoked))&&<PaperCapture onReviewSavedWork={onReviewSavedWork} data={data} refresh={refresh} vault={vault} captures={captures} onUnsavedChange={scoreSaving} sync={sync}/>}</div>;}
