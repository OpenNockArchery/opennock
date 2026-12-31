import {useEffect,useRef,useState} from 'react';
import type {Bootstrap} from '../../domain/types';
import type {PublicationReviewView,ReviewedPublicationInput} from '../../domain/publication-review';
import type {PublicationResult} from '../../domain/event-review';
import type {EventCommand} from '../../server/event-command';
import {api,ApiFailure,post} from '../api';
import {useCoachingDraft,type CoachingCommandDraft} from '../coaching-drafts';
import {useAuthCooldown} from '../auth-cooldown';
import {buildReviewCommand,checkedReviewReceipt,reviewPath,type ReviewReceipt} from '../review-operations';
import {checkedPublicationReview,publicationReviewPath} from '../publication-review';
import type {Vault} from '../persistence';
import {MissingDivisions} from './MissingDivisions';
import {EventCommandForm,eventDraftKey,useEventEditor,type EventDraftBase} from './EventCommandForm';
type Props={data:Bootstrap;vault:Vault;eventId:string;round:{id:string;name:string;version:number};received:(receipt:ReviewReceipt)=>Promise<void>;refresh:()=>Promise<void>;onDenied:()=>void};
interface ReviewHandle extends CoachingCommandDraft {reviewId:string;roundId:string;expectedGeneration:number;expectedVersion:number}
interface Draft extends EventDraftBase {fields:Omit<ReviewedPublicationInput,'reason'|'expectedVersion'>}
export function EventPublicationReview(props:Props){
 const {data,vault,eventId,round,onDenied,received}=props,[view,setView]=useState<PublicationReviewView|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState(''),request=useRef<AbortController|null>(null),shown=useRef(''),steps=useRef(0),cooldown=useAuthCooldown();
 const newHandle=():ReviewHandle=>({commandId:crypto.randomUUID(),reviewId:crypto.randomUUID(),roundId:round.id,expectedGeneration:data.generation,expectedVersion:round.version});
 const handle=useCoachingDraft(vault,eventDraftKey(data,['operations','publication-review',eventId,round.id]),newHandle);
 const check=(value:unknown,reviewId:string,revision=0)=>checkedPublicationReview(value,data,eventId,round.id,reviewId,revision);
 async function continueReview(reviewId:string,signal:AbortSignal,initial?:PublicationReviewView){
  let current=initial??check(await api(publicationReviewPath(eventId,reviewId),{signal}),reviewId);steps.current++;setView(current);
  for(let pages=0;['building','checking-access'].includes(current.status);pages++){
   if(pages>=205)throw Error('This review needs another pass. Resume the same review.');
   signal.throwIfAborted();if(document.visibilityState==='hidden')throw Error('Review paused while this page was in the background. Resume when you return.');
   current=check(await post(publicationReviewPath(eventId,reviewId)+'/advance',{expectedGeneration:data.generation,after:current.after},{signal}),reviewId,current.revision);steps.current++;setView(current);
  }
  // A refusal, so a publication waiting on this review can be reviewed again.
  if(current.status==='stale')throw new ApiFailure('This event changed during review. Review the round again.',409);
  return current;
 }
 async function performReview(force:boolean,signal:AbortSignal){
  let saved=handle.controller.snapshot();if(force||!saved.saved){await handle.controller.persist(newHandle());saved=handle.controller.snapshot();}
  signal.throwIfAborted();const {reviewId,roundId,expectedGeneration,expectedVersion}=saved.value;
  const initial=check(await post(publicationReviewPath(eventId),{reviewId,roundId,expectedGeneration,expectedVersion},{signal}),reviewId);
  return continueReview(reviewId,signal,initial);
 }
 const fresh=():Draft=>({id:round.id,commandId:crypto.randomUUID(),expectedVersion:round.version,reason:'',fields:{reviewId:'',roundId:round.id,sourceRevision:0,digest:''}});
 const fieldsFor=(next:PublicationReviewView):Draft['fields']=>({reviewId:next.reviewId,roundId:round.id,sourceRevision:next.preview!.sourceRevision,digest:next.preview!.digest});
 const editor=useEventEditor({data,vault,scope:['operations','publish',eventId,round.id],currentVersion:round.version,fresh,build:draft=>buildReviewCommand(data,eventId,'publish-reviewed',draft.commandId,{...draft.fields,expectedVersion:draft.expectedVersion,reason:draft.reason}),send:async(body,signal)=>{
  const command=body as unknown as EventCommand<ReviewedPublicationInput>;
  // Preserve a pre-upgrade exact command in the same encrypted editor scope.
  if(command.kind==='publish')return checkedReviewReceipt(await post(reviewPath(eventId,'review'),body,{signal}),data,command);
  await continueReview(command.input.reviewId,signal);
  return checkedReviewReceipt(await post(publicationReviewPath(eventId,command.input.reviewId)+'/publish',body,{signal}),data,command);
 },after:receipt=>({...fresh(),expectedVersion:(receipt.result as PublicationResult).roundVersion}),review:async(draft,signal)=>{
  const next=await performReview(true,signal);if(!next.preview?.ready)throw Error(next.preview?.reason??'The round is not ready for publication.');
  return {value:{...draft,expectedVersion:next.preview.roundVersion,fields:fieldsFor(next)},description:`Reviewed ${next.preview.accepted} accepted entries. Complete records, agreement, shooting context and eligibility were checked.`};
 },onReceived:received,onDenied});
 async function run(force=false){
  if(request.current||editor.pending||!cooldown.ready())return;const controller=new AbortController();request.current=controller;setBusy(true);setError('');setView(null);
  try{const next=await performReview(force||!!view&&['ready','published','stale'].includes(view.status),controller.signal);if(next.preview)await editor.edit({expectedVersion:next.preview.roundVersion,fields:fieldsFor(next)});}
  catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(cause instanceof Error?cause.message:'Publication review could not be completed.');if(cause instanceof ApiFailure&&cause.status===401)onDenied();}}
  finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setBusy(false);}
 }
 useEffect(()=>{
  const controller=new AbortController(),scope=JSON.stringify([data.siteId,data.generation,data.user.id,round.id]);
  // Any change in the club reads the review again. Keep it in place meanwhile, or a tap on Publish can be lost. The server refuses an outdated review.
  if(shown.current!==scope){shown.current=scope;setView(null);}
  // An answer read before the review's latest step is out of date, and the running review already has a newer one.
  const reviewId=handle.value.reviewId,step=steps.current,current=()=>!controller.signal.aborted&&steps.current===step&&handle.controller.snapshot().value.reviewId===reviewId;
  if(handle.saved){void api(publicationReviewPath(eventId,reviewId),{signal:controller.signal}).then(value=>{if(current()){const next=check(value,reviewId);setView(old=>old?.reviewId===reviewId&&old.revision>next.revision?old:next);}}).catch(cause=>{if(current()){setView(null);setError(cause instanceof Error?cause.message:'The saved review could not be read.');if(cause instanceof ApiFailure&&cause.status===401)onDenied();}});}
  return()=>controller.abort();
 },[data.siteId,data.generation,data.user.id,data.revision,round.id,round.version]);
 useEffect(()=>()=>request.current?.abort(),[]);
 const preview=view?.preview,reviewMatches=preview&&editor.value.fields.reviewId===view.reviewId&&editor.value.fields.digest===preview.digest;
 // Saving a division makes this review out of date. Keep the list and its result in place until the next one.
 const [incomplete,setIncomplete]=useState(false),[divisionNotice,setDivisionNotice]=useState('');
 useEffect(()=>{if(preview){setIncomplete(!preview.ready);if(preview.ready)setDivisionNotice('');}},[preview]);
 return <div className="stack" aria-label="Resumable publication review"><h3>{round.name}</h3><p className="hint">Review checks the whole round before showing whether it is ready. You can resume after closing the page or losing your connection.</p><div className="row"><button type="button" className="btn" onClick={()=>void run()} disabled={busy||!!editor.busy||editor.pending||handle.saving||cooldown.seconds>0}>{busy?'Reviewing round…':view&&['ready','published','stale'].includes(view.status)?'Review round again':handle.saved?'Resume publication review':'Review round for publication'}</button>{handle.saved&&!editor.pending&&!busy&&<button type="button" className="btn" disabled={!!editor.busy||handle.saving||cooldown.seconds>0} onClick={()=>void run(true)}>Start a new publication review</button>}{busy&&<button type="button" className="btn" onClick={()=>{request.current?.abort();request.current=null;setBusy(false);setError('Review paused. Resume when you are ready.');}}>Pause review</button>}</div>{busy&&<p role="status">Checking publication evidence. Results stay private until the complete review finishes.</p>}{error&&<p className="notice error" role="alert">{error}</p>}{handle.error&&<p className="notice error" role="alert">{handle.error}</p>}{view?.status==='stale'&&<p className="notice">Scores, assignments or rules changed. Review the round again before publishing.</p>}
 <EventCommandForm editor={editor} label="Round publication editor" submitLabel="Publish this round" canSubmit={!busy&&!!reviewMatches&&!!preview?.ready} reviewText="I reviewed the complete round and authorize this results publication">{preview?<><p>{preview.accepted} accepted entries · {preview.unresolved} requiring review.</p>{preview.reason&&<p className="notice">{preview.reason}</p>}</>:<p>Complete the round review before authorizing publication.</p>}<p className="hint">Publication creates a retained results snapshot. Spectator and venue visibility are controlled separately under Audience controls.</p></EventCommandForm>
 {view?.status!=='published'&&<MissingDivisions missing={incomplete} data={data} vault={vault} eventId={eventId} onSaved={async message=>{await props.refresh();setDivisionNotice(message+' Review the round again.');}}/>}{divisionNotice&&<p className="notice" role="status">{divisionNotice}</p>}</div>;
}
