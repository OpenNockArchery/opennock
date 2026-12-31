import {useEffect,useState,type FormEvent,type MouseEvent} from 'react';
import {HOLD_NOTE_MAX,holdActions,nextDay,type HoldAction} from '../../domain/event-hold';
import type {Bootstrap} from '../../domain/types';
import {api,post} from '../api';
import {checkedEventDetail,type EventDetail} from '../event-commands';
import {calendarDate} from '../labels';
import {buildHoldCommand,checkedHoldReceipt,eventStanding,holdChoices,holdDraft,holdPath,offeredAccess,sameAccess} from '../event-hold';
import {PostponeAccess,useHoldAccess} from './PostponeAccess';
import type {EventCommand} from '../../server/event-command';
import type {HoldInput} from '../../domain/event-hold';
import type {Vault} from '../persistence';
import {EventCommandForm,useEventEditor} from './EventCommandForm';
import {Field} from './shared';

const choices:Partial<Record<HoldAction,{name:string;save:string;hint:string}>>={
 pause:{name:'Paused',save:'Pause event',hint:'Scorers can still finish and save scores.'},
 postpone:{name:'Postponed',save:'Postpone event',hint:'Entries, scores and results links stay the same.'},
 cancel:{name:'Cancelled',save:'Cancel event',hint:'New entries stop. Existing entries, scores and results are kept.'},
};
/** One quiet button while the event runs normally. The state itself is shown by the header beside it. */
export function EventHoldControls({data,vault,detail,onChanged,onDenied}:{data:Bootstrap;vault:Vault;detail:EventDetail;onChanged:()=>Promise<void>;onDenied:()=>void}){
 const {event,eventId}=detail,{hold}=event,[open,setOpen]=useState(false),[confirming,setConfirming]=useState(false),[extended,setExtended]=useState('');
 const editor=useEventEditor({data,vault,scope:['operations','hold',eventId],currentVersion:event.version,fresh:()=>holdDraft(event),
  build:draft=>buildHoldCommand(draft,data,eventId) as unknown as Record<string,unknown>,
  send:async(body,signal)=>checkedHoldReceipt(await post<unknown>(holdPath(eventId),body,{signal}),data,body as unknown as EventCommand<HoldInput>),
  after:receipt=>holdDraft({id:eventId,version:receipt.result.version,...(receipt.result.hold?{hold:receipt.result.hold}:{})}),
  review:async(draft,signal)=>{
   const current=checkedEventDetail(await api<unknown>('/event-management/'+encodeURIComponent(eventId),{signal}),data,eventId).event,fresh=holdDraft(current);
   const allowed=holdActions(current.hold?.state).includes(draft.action);setConfirming(false);
   return {value:{...draft,extendAccess:undefined,expectedVersion:current.version,action:allowed?draft.action:fresh.action},description:'Now: '+eventStanding(current)+'.'};
  },
  onReceived:async({result})=>{setOpen(false);setConfirming(false);setExtended(result.extended?`Scoring access now lasts to the end of ${calendarDate(nextDay(result.date))} for ${result.extended} ${result.extended===1?'assignment':'assignments'}.`:'');await onChanged();},onDenied});
 const {value}=editor,uncertain=editor.pending||!!value.rejection,finished=['published','closed'].includes(event.status);
 const choice=choices[value.action],asking=value.action==='cancel'&&confirming&&!uncertain;
 const postponing=(open||!!editor.error)&&value.action==='postpone'&&!uncertain,access=useHoldAccess(data,eventId,postponing?value.newDate:'',value.expectedVersion);
 const offer=access.found&&offeredAccess(access.found),checked=!!value.extendAccess&&!!offer&&sameAccess(value.extendAccess,offer);
 // The list changed since it was ticked. Ask again rather than send something else.
 useEffect(()=>{if(postponing&&access.found&&value.extendAccess&&!checked&&!editor.draft.saving)void editor.edit({extendAccess:undefined});},[postponing,access.found,value.extendAccess,checked,editor.draft.saving]);
 async function close(){setOpen(false);setConfirming(false);if(!uncertain)await editor.draft.controller.persist(holdDraft(event)).catch(()=>{});}
 async function resume(click:MouseEvent){
  setOpen(false);setExtended('');await editor.edit({action:'resume'});
  // Someone else changed the event, or the device could not keep this step. Show it instead of sending.
  if(editor.stale)setOpen(true);else await editor.submit(click as unknown as FormEvent);
 }
 function start(){setOpen(true);setExtended('');if(!uncertain&&value.action==='resume')void editor.edit({action:holdDraft(event).action});}
 // A cancellation is read back once before it is sent.
 const submit=async(sent:FormEvent)=>{if(value.action==='cancel'&&!confirming&&!uncertain){sent.preventDefault();setConfirming(true);}else await editor.submit(sent);};
 if(!open&&!uncertain&&!editor.error){
  if(!hold)return finished?null:<button type="button" className="btn hold-open" onClick={start}>Pause, postpone or cancel</button>;
  return <><div className="row">
   {hold.state==='cancelled'?<button type="button" className="btn" onClick={start}>Restore event</button>:<>
    <button type="button" className="btn primary" disabled={!!editor.busy||editor.cooldown.seconds>0} onClick={click=>void resume(click)}>Resume event</button>
    {!finished&&<button type="button" className="btn" onClick={start}>Change</button>}
   </>}
  </div>{extended&&<p className="hint" role="status">{extended}</p>}</>;
 }
 const label=asking?'Cancel this event?':value.action==='resume'?'Resume event':value.action==='restore'?'Restore event':'Pause, postpone or cancel';
 return <EventCommandForm editor={{...editor,submit}} compact label={label} reviewText="" canSubmit={!postponing||!value.newDate||!access.loading&&(!value.extendAccess||checked)}
  submitLabel={choice?value.action==='cancel'&&!asking?'Continue':choice.save:label} requireReason={!asking&&(value.action==='cancel'||value.action==='restore')}
  cancelLabel={asking?'Keep event':'Close'} onCancel={uncertain&&!value.rejection?undefined:()=>void(asking?setConfirming(false):close())}>
  {asking?<><p><strong>{event.name}</strong></p><p>{choice!.hint} You can restore it later.</p>{value.note.trim()&&<p>Public note: {value.note}</p>}</>:choice?<>
   <Field label="Event status"><select value={value.action} onChange={change=>void editor.edit({action:change.target.value as HoldAction,extendAccess:undefined})}>
    {holdChoices(hold).map(action=><option key={action} value={action}>{choices[action]!.name}</option>)}
   </select></Field>
   <p className="hint">{choice.hint}</p>
   {value.action==='postpone'&&<><Field label="New date (optional)"><input type="date" value={value.newDate} onChange={change=>void editor.edit({newDate:change.target.value,extendAccess:undefined})}/></Field>
    {!value.newDate?<p className="hint">Leave blank if you don’t know it yet.</p>:uncertain?value.extendAccess&&<p className="hint">Also extends scoring access: {value.extendAccess.assignments.length}.</p>:
     <PostponeAccess {...access} offer={offer} checked={checked} onChange={on=>void editor.edit({extendAccess:on?offer:undefined})}/>}</>}
   <Field label="Public note (optional)"><textarea maxLength={HOLD_NOTE_MAX} value={value.note} onChange={change=>void editor.edit({note:change.target.value})}/></Field>
   <p className="hint">Archers, scorers and anyone with a results link can read this.</p>
  </>:value.action==='restore'?<p>The event goes back to normal and new entries can be added again.</p>:<p>The notice is removed for everyone.</p>}
  {!asking&&(value.action==='cancel'||value.action==='restore')&&<p className="hint">The reason below is kept in the event record. Viewers don’t see it.</p>}
 </EventCommandForm>;
}
