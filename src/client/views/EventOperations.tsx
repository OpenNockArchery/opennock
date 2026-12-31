import {movedSince,pickArchers,type ArcherPick} from '../../domain/group-picks';
import {MovedArchers} from './MovedArchers';
import {roundState} from '../labels';
import {useEffect,useRef,useState,type ReactNode,type RefObject} from 'react';
import type {Bootstrap} from '../../domain/types';
import {api,ApiFailure,post} from '../api';
import {useAuthCooldown} from '../auth-cooldown';
import {appendPreparationAccounts,checkedPreparationAccountPage,preparationAccountsPath,preparationIdentityChoices,buildPreparationCommand,canSubmitPreparation,checkedPreparation,checkedPreparationReceipt,preparationActionLabels,preparationPath,preparationRecord,preparationScope,reviewPreparationDraft,taskActionLabels,type Preparation,type PreparationCommand,type PreparationDraft,type PreparationKind,type PreparationReceipt,type PreparedGrant} from '../event-operations';
import type {Vault} from '../persistence';
import type {PreparationChoice} from '../event-overview';
import {EventCommandForm,useEventEditor} from './EventCommandForm';
import {Field,dateTime} from './shared';
import {assignmentActive,assignmentChange,assignmentInput,ordinaryOwnEntry,selfScoringInput,expiryInstant,localExpiry,groupNumber,groupNumberError,nextGroupName,groupChange} from '../event-operations';
type Props={open?:PreparationChoice;data:Bootstrap;vault:Vault;eventId:string;refresh:()=>Promise<void>;onDenied:()=>void};
type FormProps=Props&{preparation:Preparation;
 /** Refreshes asked for, and how many of them the shown preparation includes. */
 refreshes:RefObject<number>;refreshed:number;onReceived:(receipt:PreparationReceipt)=>Promise<void>};
type Edit=(input:Record<string,unknown>)=>void;
const savedMessage:Record<PreparationKind,string>={
 'round-save':'Round saved.','round-open':'Round opened.','round-close':'Round closed.','round-policy':'Scoring method updated.',
 'task-save':'Assignment saved.','group-save':'Group saved.','entry-starting-assignment':'Starting position saved.',
};
function assignmentName(data:Preparation,grant:PreparedGrant){
 if(grant.selfScoring){
  const entry=data.entries.find(row=>row.id===grant.entryIds[0]);
  if(entry)return entryLabel(entry);
 }
 const person=data.accounts.find(row=>row.id===grant.userId)?.name;
 return person??(grant.userId===grant.keeperId?grant.keeperName:'Assigned account');
}
function AssignmentDetails({current,grant,identityOnly=false}:{current:Preparation;grant:PreparedGrant;identityOnly?:boolean}){
 const round=current.rounds.find(row=>row.id===(grant.roundId??current.eventId));
 const selected=new Set(grant.entryIds);
 const names=identityOnly||grant.selfScoring?[]:current.entries.filter(row=>selected.has(row.id)).map(entryLabel);
 return <div className="stack" style={{gap:'.4rem'}}>
  <strong>{assignmentName(current,grant)}</strong>
  <p>{round?.name??'Round unavailable'} · Record {grant.slot} · {grant.selfScoring?'Self-scoring':grant.mode==='paper'?'Paper':'Digital'}</p>
  {grant.keeperId!==grant.userId&&<p>Scorekeeper · {grant.keeperName}</p>}
  {!identityOnly&&!grant.selfScoring&&<>
   <p>{(grant.actions??['score']).map(action=>taskActionLabels[action]).join(' · ')}</p>
   <p>{names.length>4?names.length+' archers':names.join(', ')}</p>
  </>}
 </div>;
}
const movedInDraft=(data:Preparation,{id,input}:PreparationDraft)=>movedSince(data.entries,id,input.entryIds as string[],input.expectedAssignments as ArcherPick[]|undefined);
function OperationForm({data,vault,eventId,onDenied,onReceived,onBusy,preparation,kind,id,draftFor,freshInput,label,children}:FormProps&{
 /** Says while a change is being sent or checked, for a form that a refresh could replace. */
 onBusy?:(busy:boolean)=>void;
 /** Keeps an unfinished new record for one round apart from any other. */
 draftFor?:string;kind:PreparationKind;id?:string;freshInput:(id:string)=>Record<string,unknown>;label:string;
 children:(value:PreparationDraft,edit:Edit,current:Preparation)=>ReactNode;
}){
 const [reviewed,setReviewed]=useState<Preparation|null>(null);
 const [removeVersion,setRemoveVersion]=useState<number|null>(null);
 const current=reviewed&&reviewed.revision>preparation.revision?reviewed:preparation;
 const record=id?preparationRecord(current,kind,id):undefined;
 const grant=kind==='task-save'&&record&&'keeperId'in record?record:undefined;
 const removing=!!grant&&grant.version===removeVersion;
 const fresh=():PreparationDraft=>{
  const nextId=id??crypto.randomUUID();
  return {id:nextId,commandId:crypto.randomUUID(),expectedVersion:record?.version??0,reason:'',kind,input:freshInput(nextId)};
 };
 const editor=useEventEditor({
  data,vault,scope:[...preparationScope(kind,eventId,id),...(draftFor?['round',draftFor]:[])],currentVersion:record?.version??0,fresh,
  build:value=>{
   const next=kind==='task-save'?assignmentChange(value,current,removing):kind==='group-save'?groupChange(value,current):value;
   return buildPreparationCommand(next,data,eventId) as unknown as Record<string,unknown>;
  },
  send:async(body,signal)=>checkedPreparationReceipt(await post<unknown>(preparationPath(eventId),body,{signal}),data,body as unknown as PreparationCommand),
  after:receipt=>{
   if(!id)return fresh();
   const result=receipt.result;
   const value='round'in result?result.round:'grant'in result?result.grant:'group'in result?result.group:result.entry;
   return {...fresh(),expectedVersion:value.version};
  },
  review:async(value,signal)=>{
   const result=await reviewPreparationDraft(value,data,eventId,()=>api(preparationPath(eventId),{signal}));
   setReviewed(result.current);setRemoveVersion(null);
   return result;
  },onReceived,onDenied,
 });
 const working=!!editor.busy;useEffect(()=>onBusy?.(working),[working]);
 const draft=editor.value,allowed=canSubmitPreparation(current,draft),edit:Edit=input=>void editor.edit({input});
 // A link names its round. An unfinished form left on another round comes back to it.
 useEffect(()=>{
  if(!draftFor||editor.pending||draft.input.roundId===draftFor)return;
  const round=current.rounds.find(row=>row.id===draftFor);
  edit({...draft.input,roundId:draftFor,...(round?.recordPolicy==='double'?{}:{slot:'A'})});
 },[draftFor]);
 const canRemove=grant&&assignmentActive(grant)&&canSubmitPreparation(current,{...draft,input:{...assignmentInput(grant,grant.id,current),revoked:true}});
 const pendingRemoval=kind==='task-save'&&(draft.submitted?.input as {revoked?:boolean}|undefined)?.revoked;
 const numberError=kind==='group-save'&&!id?groupNumberError(String(draft.input.name),current.groups):'';
 if(grant&&!assignmentActive(grant)&&!editor.pending){
  return <section aria-label="Assignment details" className="panel stack">
   <strong>{grant.revoked?'Assignment removed':'Assignment expired'}</strong>
   <AssignmentDetails current={current} grant={grant}/>
   {!grant.revoked&&<p>Ended {dateTime(grant.expiresAt)}</p>}
   <p className="hint">Choose New assignment to give access again.</p>
  </section>;
 }
 if(grant&&canRemove&&removing&&!editor.pending&&!editor.stale){
  return <section aria-label="Remove assignment" className="panel stack">
   <h4>Remove this assignment?</h4>
   <AssignmentDetails current={current} grant={grant}/>
   {editor.draft.saved&&<p>Unsaved edits won’t be applied.</p>}
   {editor.error&&<p role="alert" className="error">{editor.error}</p>}
   <div className="row">
    <button type="button" className="btn danger" disabled={editor.disabled||editor.draft.saving||editor.cooldown.seconds>0}
     onClick={event=>void editor.submit(event,'Remove assignment.')}>Confirm removal</button>
    <button type="button" className="btn" disabled={editor.disabled} onClick={()=>setRemoveVersion(null)}>Cancel</button>
   </div>
  </section>;
 }
 // Limit this check to identities the organizer can already see. The server
 // also checks account aliases and roster relationships on every save.
 const ownPaper=kind==='task-save'&&draft.input.mode==='paper'&&(draft.input.actions as string[]).includes('score')&&
  data.entries.some(entry=>entry.eventId===eventId&&entry.archerId===draft.input.keeperId&&
   (draft.input.entryIds as string[]).includes(entry.id));
 const needsPolicy=kind==='task-save'&&!current.allowSelfScoring&&draft.rejection?.includes('self-scoring');
 const moved=kind==='group-save'&&!draft.submitted&&movedInDraft(current,draft).length>0;
 const display=draft.rejection?{...editor,error:editor.error===draft.rejection?'':editor.error,
  value:{...draft,rejection:needsPolicy?'Turn on self-scoring in Event details to assign this archer their own scorecard.':draft.rejection}}:editor;
 return <EventCommandForm editor={display} label={label} submitLabel={preparationActionLabels[kind]}
   canSubmit={allowed&&!numberError&&!ownPaper&&!moved} reviewText="Review changes">
  {!allowed&&!editor.pending&&!(kind==='task-save'&&(draft.input.selfScoring===true||ordinaryOwnEntry(current,draft.input)))&&<p className="notice">You can’t make this change right now.</p>}
  {pendingRemoval?<p role="status">{editor.busy?'Removing assignment…':'Removal hasn’t been confirmed.'}</p>:children(draft,edit,current)}
  {ownPaper&&!editor.pending&&<p className="error" role="alert">Choose someone else to score this archer’s paper card.</p>}
  {numberError&&!editor.pending&&<p role="alert" className="error">{numberError}</p>}
  {grant&&canRemove&&!editor.pending&&<div className="row">
   <button type="button" className="btn danger" disabled={editor.draft.saving||editor.stale||!!draft.rejection||editor.cooldown.seconds>0}
    onClick={()=>setRemoveVersion(grant.version)}>Remove assignment</button>
  </div>}
 </EventCommandForm>;
}
const entryLabel=(entry:Preparation['entries'][number])=>`${entry.name} · ${entry.bow} · #${entry.archerNumber}`;
function EntryChoices({data,selected,onChange,requiredIds=[],starting=false,ownAccount}:{data:Preparation;selected:string[];onChange:(ids:string[])=>void;requiredIds?:string[];starting?:boolean;ownAccount?:string}){
 const [search,setSearch]=useState(''),visible=data.entries.filter(entry=>entryLabel(entry).toLowerCase().includes(search.toLowerCase()));
 return <fieldset className="stack"><legend>Archers · {selected.length} selected</legend>{(data.entries.length>6||!!search)&&<Field label="Find an archer"><input value={search} onChange={event=>setSearch(event.target.value)} type="search"/></Field>}{visible.map(entry=><label className="check-label" key={entry.id}><input type="checkbox" checked={selected.includes(entry.id)} disabled={requiredIds.includes(entry.id)||!selected.includes(entry.id)&&(starting&&!entry.canAssign||!!ownAccount&&entry.selfScorerId===ownAccount)} onChange={event=>onChange(event.target.checked?[...selected,entry.id]:selected.filter(id=>id!==entry.id))}/>{entryLabel(entry)}{starting&&!entry.canAssign?' · Locked':''}</label>)}{!visible.length&&<p>No matching archers.</p>}{selected.some(id=>!data.entries.some(entry=>entry.id===id))&&<p className="notice error">An archer is no longer available.</p>}</fieldset>;
}
function Rounds(props:FormProps){
 const {preparation}=props,[selected,setSelected]=useState(preparation.rounds[0]?.id??''),[kind,setKind]=useState<PreparationKind>('round-save'),[busy,setBusy]=useState(false),round=preparation.rounds.find(row=>row.id===selected);
 const available:PreparationKind[]=round?[...(round.canSave?['round-save' as const]:[]),...(round.canOpen?['round-open' as const]:[]),...(round.canClose?['round-close' as const]:[]),...(round.canPolicy?['round-policy' as const]:[])]:['round-save'];
 // A refresh can show the round already opened before the answer arrives. Keep this form until it does.
 useEffect(()=>{if(!busy&&!available.includes(kind))setKind(available[0]??'round-save');},[selected,round?.version,available.join(','),busy]);
 const choices=available.includes(kind)||!busy?available:[kind,...available];
 async function received(receipt:PreparationReceipt){await props.onReceived(receipt);if('round'in receipt.result)setSelected(receipt.result.round.id);}
 function freshInput(id:string){const preset=preparation.presets.find(row=>row.id===round?.presetId&&row.version===round?.presetVersion)??preparation.presets[0];return kind==='round-save'?{id,name:round?.name??'',presetId:preset?.id??'',presetVersion:preset?.version??1,recordPolicy:round?.recordPolicy??preset?.recordPolicy??'single'}:kind==='round-policy'?{roundId:id,policy:round?.recordPolicy==='single'?'double':'single'}:{roundId:id};}
 return <section className="stack" aria-label="Prepare rounds"><Field label="Round"><select value={selected} disabled={busy} onChange={event=>setSelected(event.target.value)}>{preparation.actions.includes('prepare')&&<option value="">New round</option>}{preparation.rounds.map(row=><option key={row.id} value={row.id}>{row.ordinal}. {row.name} · {roundState(row.status)}</option>)}</select></Field>{round&&<p className="notice">{round.recordPolicy==='double'?'Two independent scorekeepers':'One scorekeeper'}{round.sealed?' · Rules locked':''}</p>}{round&&!choices.length?<p>You can’t edit rounds right now.</p>:<><Field label="Round action"><select value={kind} disabled={busy} onChange={event=>setKind(event.target.value as PreparationKind)}>{choices.map(action=><option key={action} value={action}>{action==='round-open'&&round?.status==='closed'?'Reopen round':preparationActionLabels[action]}</option>)}</select></Field><OperationForm key={JSON.stringify([selected,kind])} {...props} onReceived={received} onBusy={setBusy} kind={kind} id={selected||undefined} freshInput={freshInput} label={selected?'Edit round':'Create round'}>{(draft,edit,current)=>{
 const input=draft.input,patch=(value:Record<string,unknown>)=>edit({...input,...value});return kind==='round-save'?<><Field label="Round name"><input required maxLength={200} value={String(input.name??'')} onChange={event=>patch({name:event.target.value})}/></Field><Field label="Round format"><select required value={JSON.stringify([input.presetId,input.presetVersion])} onChange={event=>{const preset=current.presets.find(row=>JSON.stringify([row.id,row.version])===event.target.value);if(preset)patch({presetId:preset.id,presetVersion:preset.version,...(!selected?{recordPolicy:preset.recordPolicy}:{})});}}>{current.presets.map(row=><option key={JSON.stringify([row.id,row.version])} value={JSON.stringify([row.id,row.version])}>{row.name} · {row.ends} × {row.arrowsPerEnd} arrows</option>)}</select></Field><Field label="Scorekeepers"><select value={String(input.recordPolicy)} disabled={!!selected} onChange={event=>patch({recordPolicy:event.target.value})}><option value="single">One scorekeeper</option><option value="double">Two independent scorekeepers</option></select></Field>{selected&&<p className="hint">Change the scoring method under Round action.</p>}</>:kind==='round-policy'?<><Field label="Scorekeepers"><select value={String(input.policy)} onChange={event=>patch({policy:event.target.value})}><option value="single">One scorekeeper</option><option value="double">Two independent scorekeepers</option></select></Field><p className="notice">This changes the whole round. Published results may need another review.</p></>:<p className="notice">{kind==='round-close'?'Scorers won’t be able to add arrows after you close this round.':'Opening locks the rules. Reopening sends results back for review.'}</p>;
 }}</OperationForm></>}</section>;
}
function TaskIdentityFields({current,input,grant,locked,digitalScoring,patch,onDenied,refreshes,refreshed}:Pick<FormProps,'refreshes'|'refreshed'>&{current:Preparation;input:Record<string,unknown>;grant?:PreparedGrant;locked:boolean;digitalScoring:boolean;patch:(values:Record<string,unknown>)=>void;onDenied:()=>void}){
 const [pages,setPages]=useState<{base:string;accounts:Preparation['accounts'];next:string|null;revision:number;revisions:number[];refresh:number}|null>(null),[loading,setLoading]=useState(false),[error,setError]=useState(''),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 const base=JSON.stringify([current.siteId,current.generation,current.eventId,current.accountsNext]);
 // Keep added pages while the preparation has a revision one of them was asked from or answered with, unless the organizer has refreshed since adding them.
 const added=pages?.base===base&&pages.revisions.includes(current.revision)&&pages.refresh>=refreshed?pages:null;
 const loaded={accounts:[...current.accounts,...(added?.accounts??[])],next:added?added.next:current.accountsNext,revision:added?.revision??current.revision},choices=preparationIdentityChoices(loaded.accounts,current.keepers,{userId:String(input.userId),keeperId:String(input.keeperId)},grant);
 useEffect(()=>setError(''),[current]);
 useEffect(()=>{
  if(!request.current)return;
  // The list changed under a waiting request. Ask again from the new list.
  request.current.abort();request.current=null;setLoading(false);void more();
 },[base,current.revision,loaded.next]);
 useEffect(()=>()=>request.current?.abort(),[]);
 async function more(){if(!loaded.next||request.current||!cooldown.ready())return;const controller=new AbortController();request.current=controller;setLoading(true);setError('');try{
  const page=checkedPreparationAccountPage(await api<unknown>(preparationAccountsPath(current.eventId,loaded.next),{signal:controller.signal}),current,current.eventId,loaded.next,loaded.revision);if(controller.signal.aborted)return;
  setPages({base,accounts:appendPreparationAccounts(loaded.accounts,page).slice(current.accounts.length),next:page.accountsNext,revision:page.revision,revisions:[...added?.revisions??[current.revision],page.revision],refresh:refreshes.current});
 }catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(cause instanceof Error?cause.message:'Account choices are unavailable.');if(cause instanceof ApiFailure&&[401,403].includes(cause.status))onDenied();}}finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setLoading(false);}}
 return <>
  {locked&&grant?<AssignmentDetails grant={grant} current={{...current,accounts:loaded.accounts}} identityOnly/>:<fieldset disabled={locked} className="grid">
   <legend>Account and round</legend>
   <Field label="Assigned to"><select required value={String(input.userId)} onChange={event=>patch({userId:event.target.value})}>
    <option value="">Choose an account</option>
    {choices.accounts.map(account=><option key={account.id} value={account.id}>{account.name}</option>)}
   </select></Field>
   <Field label="Round"><select required value={String(input.roundId)} onChange={event=>patch({roundId:event.target.value})}>
    {current.rounds.map(row=><option key={row.id} value={row.id}>{row.name}</option>)}
   </select></Field>
   <Field label="Scorecard"><select value={String(input.slot)} onChange={event=>patch({slot:event.target.value})}>
    <option value="A">Record A</option><option value="B">Record B</option>
   </select></Field>
   <Field label="Scorekeeper"><select required value={String(input.keeperId)} disabled={digitalScoring} onChange={event=>patch({keeperId:event.target.value})}>
    <option value="">Choose a scorekeeper</option>
    {choices.keepers.map(keeper=><option key={keeper.id} value={keeper.id}>{keeper.name}</option>)}
   </select></Field>
  </fieldset>}
  {loaded.next&&(!locked||!loaded.accounts.some(account=>account.id===input.userId))&&<div className="row"><button type="button" className="btn" disabled={loading||cooldown.seconds>0} onClick={()=>void more()}>Show more accounts</button></div>}
  {loading&&<p role="status">Loading accounts…</p>}
  {error&&<p className="notice error" role="alert">{error}</p>}
 </>;
}
function SelfScoringChoice({draft,current,edit}:{draft:PreparationDraft;current:Preparation;edit:Edit}){
 const regular=useRef<Record<string,unknown>|null>(null);
 const self=draft.input.selfScoring===true;
 const change=(checked:boolean)=>{
  if(checked){
   regular.current=draft.input;
   const round=current.rounds.find(row=>row.id===draft.input.roundId&&row.status!=='closed')??current.rounds.find(row=>row.status!=='closed');
   edit(selfScoringInput({...draft.input,roundId:round?.id??'',slot:round?.recordPolicy==='double'?draft.input.slot:'A'}));
  }else{
   // Switching back must never carry the linked account into a broader role.
   const previous=regular.current?.id===draft.id?regular.current:assignmentInput(undefined,draft.id,current);
   edit({...previous,expiresAt:draft.input.expiresAt});
  }
 };
 if(!current.allowSelfScoring)return self?<div className="row">
  <button className="btn" type="button" onClick={()=>change(false)}>Use regular assignment</button>
 </div>:null;
 return <label className="check-label">
  <input type="checkbox" checked={self} onChange={event=>change(event.target.checked)}/>Self-scoring
 </label>;
}
function SelfScoringFields({draft,current,grant,edit}:{draft:PreparationDraft;current:Preparation;grant?:PreparedGrant;edit:Edit}){
 const input=draft.input;
 const options=current.entries.filter(row=>row.status==='accepted'&&!!row.selfScorerId);
 const selected=options.find(row=>row.id===(input.entryIds as string[])[0]&&row.selfScorerId===input.userId);
 const round=current.rounds.find(row=>row.id===input.roundId);
 const closed=current.eventStatus==='closed'||current.eventStatus==='published';
 return <>
  {grant&&<AssignmentDetails current={current} grant={grant} identityOnly/>}
  {!current.allowSelfScoring?<p className="notice">Self-scoring is off for this event.</p>:
   closed?<p className="notice">Scoring has ended for this event.</p>:
   grant&&!selected?<p className="notice">This archer’s account is no longer linked.</p>:
   !options.length?<p className="notice">No archers in this event can score themselves yet. They first need to join with their club code or a shoot QR code.</p>:
   !grant&&!current.rounds.some(row=>row.status!=='closed')?<p className="notice">No rounds are available.</p>:
   !grant&&<>
    <Field label="Archer"><select required value={selected?.id??''}
      onChange={event=>edit(selfScoringInput(input,options.find(row=>row.id===event.target.value)))}>
     <option value="">Choose an archer</option>
     {options.map(entry=><option key={entry.id} value={entry.id}>{entryLabel(entry)}</option>)}
    </select></Field>
    {(!round||current.rounds.length>1||round.recordPolicy==='double'||input.slot==='B')&&<div className="grid">
     {(!round||current.rounds.length>1)&&<Field label="Round"><select required value={String(input.roundId)} onChange={event=>{
      const next=current.rounds.find(row=>row.id===event.target.value);
      if(next)edit({...input,roundId:next.id,slot:next.recordPolicy==='double'?input.slot:'A'});
     }}>
      {!round&&<option value="">Choose a round</option>}
      {current.rounds.map(row=><option key={row.id} value={row.id} disabled={row.status==='closed'}>{row.name}{row.status==='closed'?' · Closed':''}</option>)}
     </select></Field>}
     {(round?.recordPolicy==='double'||input.slot==='B')&&<Field label="Scorecard"><select value={String(input.slot)} onChange={event=>edit({...input,slot:event.target.value})}>
      <option value="A">Record A</option>
      {round?.recordPolicy==='double'?<option value="B">Record B</option>:input.slot==='B'&&<option value="B" disabled>Record B unavailable</option>}
     </select></Field>}
    </div>}
   </>}
  {current.allowSelfScoring&&!closed&&round?.status==='closed'&&<p className="notice">This round is closed.</p>}
 </>;
}
function Tasks(props:FormProps){
 const {preparation}=props,[selected,setSelected]=useState('');
 const grant=preparation.grants.find(row=>row.id===selected),round=grant?undefined:preparation.rounds.find(row=>row.id===props.open?.roundId);
 // An expired grant cannot be renewed. Recheck even if this tab stays open.
 const [now,setNow]=useState(Date.now);
 useEffect(()=>{
  const next=preparation.grants.reduce((time,item)=>{
   const expires=Date.parse(item.expiresAt);
   return !item.revoked&&expires>now?Math.min(time,expires):time;
  },Infinity);
  if(!Number.isFinite(next))return;
  const timer=window.setTimeout(()=>setNow(Date.now()),Math.min(Math.max(0,next-Date.now()),2_147_483_647));
  return ()=>window.clearTimeout(timer);
 },[preparation,now]);
 async function received(receipt:PreparationReceipt){
  await props.onReceived(receipt);
  if('grant'in receipt.result)setSelected(receipt.result.grant.id);
 }
 return <section className="stack" aria-label="Assignments">
  <Field label="Assignment"><select value={selected} onChange={event=>setSelected(event.target.value)}>
   <option value="">New assignment</option>
   {preparation.grants.map(row=>{
    const round=preparation.rounds.find(item=>item.id===(row.roundId??preparation.eventId));
    return <option key={row.id} value={row.id}>{assignmentName(preparation,row)} · {round?.name??'Round unavailable'} · Record {row.slot}{row.selfScoring?' · Self-scoring':''}{row.revoked?' · Removed':!assignmentActive(row)?' · Expired':''}</option>;
   })}
  </select></Field>
  <OperationForm key={selected||'new-task'} {...props} kind="task-save" id={selected||undefined} draftFor={round?.id} onReceived={received}
   freshInput={id=>({...assignmentInput(grant,id,preparation),...(round?{roundId:round.id}:{})})} label={selected?'Edit assignment':'Assign tasks'}>
   {(draft,edit,current)=>{
    const input=draft.input,actions=input.actions as (keyof typeof taskActionLabels)[],entries=input.entryIds as string[];
    const digitalScoring=input.mode==='digital'&&actions.includes('score'),original=current.grants.find(row=>row.id===draft.id);
    const patch=(values:Record<string,unknown>)=>{
     const next={...input,...values};
     if(!selected&&next.mode==='digital'&&((next.actions as string[]).includes('score')||('userId'in values&&(!input.keeperId||input.keeperId===input.userId))))next.keeperId=next.userId;
     edit(next);
    };
    const ownAccount=digitalScoring?String(input.userId):undefined;
    const self=input.selfScoring===true||original?.selfScoring===true;
    return <>
     {!selected&&<SelfScoringChoice draft={draft} current={current} edit={edit}/>}
     {self?<SelfScoringFields draft={draft} current={current} grant={original} edit={edit}/>:<>
     <TaskIdentityFields current={current} input={input} grant={original} locked={!!selected} digitalScoring={digitalScoring} patch={patch} onDenied={props.onDenied} refreshes={props.refreshes} refreshed={props.refreshed}/>
     {!selected&&<Field label="Scoring method"><select value={String(input.mode)} onChange={event=>patch({mode:event.target.value})}>
      <option value="digital">Digital</option><option value="paper">Paper scorecard</option>
     </select></Field>}
     <fieldset><legend>Tasks</legend>
      {Object.entries(taskActionLabels).map(([action,label])=><label className="check-label" key={action}>
       <input type="checkbox" checked={actions.includes(action as keyof typeof taskActionLabels)} disabled={action==='correct'&&!current.actions.includes('correct')}
        onChange={event=>patch({actions:event.target.checked?[...actions,action]:actions.filter(value=>value!==action)})}/>{label}</label>)}
     </fieldset>
     {!selected&&actions.includes('score')&&<p className="hint">Assigning a scorer locks the rules and starting positions.</p>}
     {(actions.includes('correct')||original?.actions?.includes('correct'))&&!current.actions.includes('correct')&&<p className="notice">You need permission to correct scores to change this assignment.</p>}
     {digitalScoring&&input.keeperId!==input.userId&&<p className="notice error">The scorekeeper needs their own assignment to record scores.</p>}
     <EntryChoices data={current} selected={entries} ownAccount={ownAccount} onChange={entryIds=>patch({entryIds})}/>
     {ownAccount&&current.entries.some(row=>row.selfScorerId===ownAccount)&&<p className="hint">Use Self-scoring for the archer’s own scorecard.</p>}
     </>}
     <div style={{maxWidth:'22rem'}}><Field label="Expires (local time)"><input type="datetime-local" required disabled={!!original&&self&&!canSubmitPreparation(current,draft)} value={localExpiry(String(input.expiresAt))}
      onChange={event=>patch({expiresAt:expiryInstant(event.target.value,original?.expiresAt)})}/></Field></div>
    </>;
   }}
  </OperationForm>
 </section>;
}
function Groups(props:FormProps){
 const {preparation}=props,[selected,setSelected]=useState('');
 const group=preparation.groups.find(row=>row.id===selected);
 async function received(receipt:PreparationReceipt){
  await props.onReceived(receipt);
  if('group'in receipt.result)setSelected(receipt.result.group.id);
 }
 return <section className="stack" aria-label="Groups">
  <Field label="Group"><select value={selected} onChange={event=>setSelected(event.target.value)}>
   <option value="">New group</option>
   {preparation.groups.map(row=><option key={row.id} value={row.id}>{row.name}{row.canEdit?'':' · Locked'}</option>)}
  </select></Field>
  <OperationForm key={selected||'new-group'} {...props} kind="group-save" id={selected||undefined} onReceived={received}
    freshInput={id=>({id,name:group?.name??nextGroupName(preparation.groups),laneId:group?.laneId??null,entryIds:[...(group?.entryIds??[])]})}
    label={selected?'Edit group':'Create group'}>
   {(draft,edit,current)=>{
    const input=draft.input,original=current.groups.find(row=>row.id===draft.id),chosen=input.entryIds as string[],picks=input.expectedAssignments as ArcherPick[]|undefined;
    const pick=(entryIds:string[],earlier=picks)=>{
     const {expectedAssignments,...rest}=input,next=pickArchers(current.entries,entryIds.filter(id=>!original?.entryIds.includes(id)),earlier);
     edit({...rest,entryIds,...(next?{expectedAssignments:next}:{})});
    };
    return <>
     {!selected&&<div style={{maxWidth:'18rem'}}><Field label="Group number"><input type="number" inputMode="numeric" min="1" step="1" required
       value={groupNumber(String(input.name))??''} onChange={event=>edit({...input,name:'Group '+event.target.value})}/></Field></div>}
     {original&&original.entryIds.length>0&&<p className="hint">{original.canEdit?'Move archers out of this group in Starting positions.':'This group is locked for scoring.'}</p>}
     <EntryChoices data={current} selected={chosen} starting requiredIds={original?.entryIds??[]} onChange={entryIds=>pick(entryIds)}/>
     {!draft.submitted&&<MovedArchers moved={movedInDraft(current,draft)} groups={current.groups} lanes={props.data.lanes} leave={id=>pick(chosen.filter(row=>row!==id))} move={id=>pick(chosen,picks?.filter(row=>row.entryId!==id))}/>}
    </>;
   }}
  </OperationForm>
 </section>;
}
function StartingPosition(props:FormProps){
 const {preparation}=props,check=new Set(props.open?.entryIds),affected=preparation.entries.filter(row=>check.has(row.id)),round=preparation.rounds.find(row=>row.id===props.open?.roundId);
 const [selected,setSelected]=useState(()=>affected[0]?.id??'');
 const entry=preparation.entries.find(row=>row.id===selected);
 return <section className="stack" aria-label="Starting positions">
  {affected.length>0&&<p className="notice">{round?round.name+': check ':'Check '}{affected.map(row=>row.name).join(', ')}.</p>}
  <Field label="Archer"><select value={selected} onChange={event=>setSelected(event.target.value)}>
   <option value="">Choose an archer</option>
   {preparation.entries.map(row=><option key={row.id} value={row.id}>{entryLabel(row)}{row.canAssign?'':' · Locked'}</option>)}
  </select></Field>
  {entry&&check.has(entry.id)&&!entry.canAssign&&<p className="hint">This starting position is locked for scoring. An administrator can move the archer in Clubs, under Advanced settings.</p>}
  {entry&&<OperationForm key={entry.id} {...props} kind="entry-starting-assignment" id={entry.id}
    freshInput={()=>({entryId:entry.id,groupId:entry.groupId,laneId:entry.groupId?null:entry.laneId})} label="Starting position">
   {(draft,edit,current)=>{
    const input=draft.input;
    return <Field label="Group"><select value={String(input.groupId??'')} onChange={event=>edit({...input,groupId:event.target.value||null,laneId:null})}>
     <option value="">No group</option>
     {current.groups.map(row=><option key={row.id} value={row.id} disabled={!row.canEdit}>{row.name}{row.canEdit?'':' · Locked'}</option>)}
    </select></Field>;
   }}
  </OperationForm>}
 </section>;
}
export function EventOperations(props:Props){
 const {data,eventId,onDenied,refresh}=props,[preparation,setPreparation]=useState<Preparation|null>(null),[section,setSection]=useState<'rounds'|'tasks'|'groups'|'positions'>(props.open?.part??'rounds'),[loading,setLoading]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[refreshed,setRefreshed]=useState(0),refreshes=useRef(0),request=useRef<AbortController|null>(null),cooldown=useAuthCooldown();
 async function load(){if(!cooldown.ready())return;request.current?.abort();const controller=new AbortController();request.current=controller;setLoading(true);setError('');try{const result=checkedPreparation(await api<unknown>(preparationPath(eventId),{signal:controller.signal}),data,eventId);if(controller.signal.aborted)return;setPreparation(result);setRefreshed(refreshes.current);if(!result.actions.some(action=>['prepare','rule'].includes(action)))setSection('tasks');else if(section==='tasks'&&!result.actions.includes('assign-tasks')||['groups','positions'].includes(section)&&!result.actions.includes('prepare'))setSection('rounds');}catch(cause){if(!controller.signal.aborted){cooldown.failed(cause);setError(cause instanceof Error?cause.message:'Preparation is unavailable.');if(cause instanceof ApiFailure&&[401,403].includes(cause.status)){setPreparation(null);onDenied();}}}finally{if(request.current===controller)request.current=null;if(!controller.signal.aborted)setLoading(false);}}
 useEffect(()=>{void load();return()=>request.current?.abort();},[eventId,data.siteId,data.generation,data.user.id,data.revision]);
 async function received(receipt:PreparationReceipt){setNotice('grant'in receipt.result&&receipt.result.grant.revoked?'Assignment removed.':savedMessage[receipt.kind]);await load();await refresh();}
 useEffect(()=>setNotice(''),[eventId,section]);
 const formProps=preparation?{...props,preparation,refreshes,refreshed,onReceived:received}:null;
 // Messages go below the section buttons, so they can't push a button away as someone taps it.
 return <section className="stack" aria-label="Event preparation" onChangeCapture={()=>setNotice('')}><div className="section-header"><h2>Preparation</h2><button type="button" className="btn" disabled={loading||cooldown.seconds>0} onClick={()=>{refreshes.current++;void load();}}>Refresh preparation</button></div>{preparation&&<nav className="row" aria-label="Preparation sections">{preparation.actions.some(action=>['prepare','rule'].includes(action))&&<button type="button" className="btn" aria-pressed={section==='rounds'} onClick={()=>setSection('rounds')}>Rounds</button>}{preparation.actions.includes('assign-tasks')&&<button type="button" className="btn" aria-pressed={section==='tasks'} onClick={()=>setSection('tasks')}>Assignments</button>}{preparation.actions.includes('prepare')&&<><button type="button" className="btn" aria-pressed={section==='groups'} onClick={()=>setSection('groups')}>Groups</button><button type="button" className="btn" aria-pressed={section==='positions'} onClick={()=>setSection('positions')}>Starting positions</button></>}</nav>}{loading&&<p role="status">Loading preparation…</p>}{error&&<p className="notice error" role="alert">{error}</p>}{notice&&<p className="notice" role="status">{notice}</p>}{preparation&&formProps&&<>{section==='rounds'&&<Rounds {...formProps}/>} {section==='tasks'&&preparation.actions.includes('assign-tasks')&&<Tasks {...formProps}/>} {section==='groups'&&preparation.actions.includes('prepare')&&<Groups {...formProps}/>} {section==='positions'&&preparation.actions.includes('prepare')&&<StartingPosition {...formProps}/>}</>}</section>;
}
