import {activityType,calendarDate,noteReaders,resultState,scoreTotal} from '../labels';
import {useEffect,useRef,useState} from 'react';
import {shootingPlace} from '../shooting-place';
import {useDelayedNotice} from '../DeviceButton';
import {hasShootingOrder} from '../../domain/sorted-import';
import {canScoreEntry} from '../../domain/scoring-assignments';
import {roundIdOf,type Bootstrap,type Entry,type Preset,type Round,type ScoreEnd} from '../../domain/types';
import {analyzeRound,defaultAnalysisMetrics,validateAnalysisMetrics,type AnalysisMetrics,type AnalysisMetricsV2,type RangeAnalysis,type RoundAnalysis} from '../../domain/analysis';
import {entryResult,latestScores,markValue,validateMarks,validateScore,type EndResult} from '../../domain/scoring';
import {scoreContext} from '../../domain/assignments';
import {latestActivity} from '../../domain/coaching';
import {roundPolicy} from '../../domain/rounds';
import type {LocalState,Vault} from '../persistence';
import type {ReviewScope} from '../../domain/review-settings';
import {applyReview,editReview,reviewSettingsKey,reviewView,savedReviewSettings,type ReviewDraft} from '../review-settings';
import {HoldNotice} from './HoldNotice';
import {dateTime,Field} from './shared';
import type {SeasonRound} from '../../domain/season';
import {HistoryCard} from './SeasonOverview';
import {RoundOverview} from './RoundOverview';
import {OriginalCard,arrowText,coachingSource,orderLabels,orderOptions,shotOrderLabel,sourceLabel,viewArrows,type ArrowOrder} from './CoachingOrder';
import './RoundReview.css';

export interface ReviewFreshness {online:boolean;interruptedSince:number|null;lastCheckedAt:string|null}
/** This exact-end exception never unlocks round aggregates or other ends. */
export function canReadReceivedEnd(data:Bootstrap,entry:Entry,round:Round,preset:Preset,end:number,restricted:boolean){
 if(!restricted)return true;
 const records=latestScores(data.scores.filter(score=>score.eventId===entry.eventId&&roundIdOf(score)===round.id&&score.entryId===entry.id&&score.end===end));
 return records.length===2&&records[0].keeperId!==records[1].keeperId&&records[0].slot!==records[1].slot&&records.every(score=>!!score.receivedAt&&!score.conflict&&validateMarks(score.marks,preset).complete)&&records.some(score=>data.grants.some(grant=>grant.userId===data.user.id&&grant.eventId===score.eventId&&roundIdOf(grant)===roundIdOf(score)&&grant.keeperId===score.keeperId&&grant.slot===score.slot&&canScoreEntry(grant,score.entryId,data.grants)));
}
const numeric=(value:number|null|undefined,precision:number)=>value==null?'Unavailable':value.toFixed(precision);
const difference=(value:number|null|undefined,precision:number)=>value==null?'Pending':`${value>0?'+':''}${value.toFixed(precision)}`;
const percentage=(count:number,total:number,precision:number)=>total?`${(count/total*100).toFixed(precision)}%`:'Unavailable';
type Settings={applied:AnalysisMetrics;draft:AnalysisMetricsV2;source:'canonical'|'A'|'B';order:ArrowOrder};
type LocalEdit=Pick<Settings,'draft'|'source'|'order'>;
function useReviewSettings(vault:Vault,data:Bootstrap,scope:ReviewScope,preset:Preset){
 const key=reviewSettingsKey(data,scope),stored=vault.readDraft<ReviewDraft&{entered?:boolean}>(key);
 const view=reviewView(stored,savedReviewSettings(data,scope),preset);
 // An edit shows at once. It leaves this overlay when its encrypted save finishes.
 const overlay=useRef<Partial<LocalEdit>>({}),shownKey=useRef(key),sequence=useRef(0);
 if(shownKey.current!==key){shownKey.current=key;overlay.current={};}
 const [saving,setSaving]=useState(false),[applying,setApplying]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 const settings:Settings={applied:view.applied,draft:view.form,source:stored?.source??'canonical',order:(stored?.order as ArrowOrder|undefined)??(stored?.entered?'entered':'low'),...overlay.current};
 async function persist(change:(draft:ReviewDraft|undefined,state:LocalState)=>ReviewDraft,confirmation:string){
  const turn=++sequence.current;setSaving(true);setError('');setMessage('');
  try{
   await vault.mutate(state=>{(state.drafts??={})[key]=change(state.drafts[key] as ReviewDraft|undefined,state);});
   if(turn===sequence.current){overlay.current={};setSaving(false);setMessage(confirmation);}
  }catch(error){if(turn===sequence.current){setSaving(false);setError(error instanceof Error?error.message:String(error));}}
 }
 const edit=(patch:Partial<LocalEdit>,confirmation='Review settings saved on this device.')=>{
  overlay.current={...overlay.current,...patch};
  const changes=overlay.current;
  void persist((local,state)=>editReview(local,savedReviewSettings(state.bootstrap,scope),preset,changes),confirmation);
 };
 function use(metrics:AnalysisMetrics,chosen=false,fromAccount=false){
  const issues=validateAnalysisMetrics(metrics,preset);
  // The account's copy goes through the same format review as before.
  if(issues.length&&!fromAccount){setError(issues.join(' '));return;}
  const {source,order}=settings;
  setApplying(true);
  void persist((local,state)=>({...applyReview(state.bootstrap,scope,preset,local,metrics,view,chosen),source,order}),
   chosen?'These settings are now used for this round.':'Diagnostic definitions applied and saved on this device.').finally(()=>setApplying(false));
 }
 const apply=()=>use(settings.draft),choose=(metrics:AnalysisMetrics,fromAccount:boolean)=>use(metrics,true,fromAccount);
 const resetDraft=()=>edit({draft:defaultAnalysisMetrics(preset)},'Current format defaults saved in the draft. Apply diagnostic definitions to use them.');
 return {settings,choices:view.choices,onlyHere:view.onlyHere,edit,apply,choose,resetDraft,saving,applying,error,message};
}
const rangeText=(range:{from:number;to:number}|null)=>range?`Ends ${range.from}–${range.to}`:'None';
/** Plain labels for the settings that can differ between two choices. */
function settingRows(m:AnalysisMetrics):[string,string][]{
 return [['Earlier position',String(m.earlierPosition)],['Later position',String(m.laterPosition)],
  ['Low-shot threshold',String(m.lowShotThreshold)],['Recovery trigger',String(m.recoveryTrigger)],['Recovery target',String(m.recoveryTarget)],
  ['Recovery across ends',m.recoveryAcrossEnds?'Yes':'No'],['Decimal places',String(m.precision)],
  ...(m.algorithmVersion==='2'?[['First half',rangeText(m.ranges.firstHalf)],['Second half',rangeText(m.ranges.secondHalf)],
   ['Opening',rangeText(m.ranges.opening)],['Closing',rangeText(m.ranges.closing)],
   ['Compare halves by',m.halfComparison==='total'?'Total':'Mean end score']] as [string,string][]
   :[['Opening',m.openingEnds+' ends'],['Closing',m.closingEnds+' ends']] as [string,string][])];
}
function SettingsChoices({local}:{local:ReturnType<typeof useReviewSettings>}){
 if(!local.choices.length)return null;
 const options=[{label:'This device',action:'Keep this device’s settings',metrics:local.settings.applied},
  ...local.choices.map((choice,index)=>choice.from==='account'
   ?{label:'Your account',action:'Use your account’s settings',metrics:choice.metrics}
   :{label:'Before your password changed',action:'Use the settings from before your password changed'+(local.choices.slice(0,index).some(c=>c.from==='earlier')?' ('+(index+1)+')':''),metrics:choice.metrics})];
 const values=options.map(option=>new Map(settingRows(option.metrics)));
 const names=[...new Set(values.flatMap(map=>[...map.keys()]))].filter(name=>new Set(values.map(map=>map.get(name))).size>1);
 return <section className="panel stack review-choice" aria-label="Choose analysis settings">
  <h2>Choose analysis settings</h2>
  <p>You have different settings saved for this round. Pick the ones to use. This page uses this device’s until you choose.</p>
  <table><thead><tr><th scope="col">Setting</th>{options.map(option=><th scope="col" key={option.action}>{option.label}</th>)}</tr></thead>
   <tbody>{names.map(name=><tr key={name}><th scope="row">{name}</th>{values.map((map,index)=><td key={options[index].action}>{map.get(name)??'—'}</td>)}</tr>)}</tbody></table>
  <div className="row">{options.map(option=><button type="button" className="btn" key={option.action} disabled={local.saving} onClick={()=>local.choose(option.metrics,option.label==='Your account')}>{option.action}</button>)}</div>
  {local.error&&<p className="error" role="alert">{local.error}</p>}
 </section>;
}
type Props={compare:()=>void;openNotes:(end:number)=>void;data:Bootstrap;card?:SeasonRound;entry:Entry;round:Round;preset:Preset;vault:Vault;selectedEnd:number;onSelectEnd:(end:number)=>void;restricted:boolean;freshness?:ReviewFreshness};
export function RoundReview({compare,openNotes,data,card,entry,round,preset,vault,selectedEnd,onSelectEnd,restricted,freshness}:Props){
 const [viewCard,setViewCard]=useState(false);
 useEffect(()=>{if(!card||restricted)setViewCard(false);},[!!card,restricted]);
 const delayed=useDelayedNotice(freshness?.interruptedSince??null);
 const local=useReviewSettings(vault,data,{eventId:entry.eventId,roundId:round.id,entryId:entry.id},preset),issues=validateAnalysisMetrics(local.settings.applied,preset),metrics=issues.length?defaultAnalysisMetrics(preset):local.settings.applied;
 const received=latestScores(data.scores.filter(score=>score.entryId===entry.id&&score.eventId===entry.eventId&&roundIdOf(score)===round.id&&!!score.receivedAt));
 const analysis=analyzeRound(received,preset,{entryId:entry.id,eventId:entry.eventId,roundId:round.id,archerId:entry.archerId,laneVisits:data.laneVisits,recordPolicy:roundPolicy(round),restricted,metrics,explainRecovery:true});
 const allowed=received.filter(score=>canReadReceivedEnd(data,entry,round,preset,score.end,restricted)),lastReceived=allowed.reduce<string|null>((latest,score)=>!latest||score.receivedAt>latest?score.receivedAt:latest,null),activity=latestActivity(data.activityDeclarations??[],{eventId:entry.eventId,roundId:round.id});
 const result=entryResult(entry,received,preset,roundPolicy(round),round.id),top=Math.max(...preset.marks.map(mark=>mark.points)),topLabel=top===10&&preset.marks.some(mark=>mark.symbol==='X'&&mark.points===10)?'10 including X':preset.marks.some(mark=>mark.symbol==='X'&&mark.points===top)?'Top ring including X':'Top ring';
 // A later ruling can change the policy without removing earlier records.
 // Never use a hidden score to decide which controls to show.
 const multiple=round.policyDeclarations.some(d=>d.policy==='double')||allowed.some(record=>record.slot==='B');
 const settings=multiple?local.settings:{...local.settings,source:'canonical' as const};
 const visible=new Set(allowed);
 const choices=orderOptions(result.ends.flatMap(end=>{
  const source=selectedSource(end,settings.source);
  return source&&visible.has(source)&&!showsShots(source,end,preset)?[coachingSource(source,data.evidence)]:[];
 }),settings.order);
 const setup=analysis.context.status==='known'&&analysis.context.segments[0]?.setup;
 const inspect=(n:number)=>{
  onSelectEnd(n);
  requestAnimationFrame(()=>{
   const row=document.querySelector<HTMLElement>('#round-worksheet tr[aria-current="true"] button');
   row?.focus({preventScroll:true});row?.scrollIntoView({block:'center'});
  });
 };
 const eventName=data.events.find(e=>e.id===round.eventId)?.name;
 const receipt=<>Last received {dateTime(lastReceived)}{delayed&&(freshness?.online?' · Sync delayed. Showing saved records.':' · Offline. Showing saved records.')}</>;
 return <section className="stack" aria-label="Individual round review">
 <HoldNotice hold={data.events.find(e=>e.id===round.eventId)?.hold}/>
 <div className="panel review-header">
  <header>
   <div className="row spread">
    <h2>Round review · {entry.name}</h2>
    {!restricted&&card&&<button className="score-link" onClick={()=>setViewCard(true)}>View round scorecard</button>}
    <p role="status" aria-label="Round review freshness" title={freshness?.lastCheckedAt?'Last checked '+dateTime(freshness.lastCheckedAt):undefined}>
     {receipt}
    </p>
   </div>
   <p>{eventName} · {round.name} · {activity.status==='resolved'?`${activityType(activity.declaration.environment)} · ${calendarDate(activity.declaration.occurredOn)}`:'Activity type and actual date not declared'}
    {!restricted&&<> · {setup?`${setup.bow} · ${setup.distance} ${setup.unit} · ${setup.face}`:analysis.context.reason??'Captured shooting setup unavailable'}</>}
   </p>
   <p>{preset.name} · {preset.ends} ends × {preset.arrowsPerEnd} arrows · {roundPolicy(round)==='double'?'Two records':'Single record'}</p>
   <nav aria-label="Round review sections">
    {!restricted&&<a href="#round-overview">Overview</a>}
    <a href="#round-worksheet">All ends</a><a href="#round-diagnostics">Analysis</a>
    <a href="#practice-comparison" onClick={event=>{event.preventDefault();compare();}}>Practice comparison</a>
    <a href="#end-detail">Selected end and notes</a>{restricted&&<a href="#round-notes">Round notes</a>}
   </nav>
  </header>
  {!restricted&&viewCard&&card&&<HistoryCard data={data} row={card} close={()=>setViewCard(false)} open={n=>{setViewCard(false);inspect(n);}}/>}
  {!restricted&&<RoundOverview analysis={analysis} preset={preset} ends={result.ends} precision={metrics.precision} selectedEnd={selectedEnd} select={inspect}/>}
 </div>
 {issues.length>0&&<p className="notice">Saved diagnostic definitions require review: {issues.join(' ')}. Current format defaults are shown until valid settings are explicitly applied.</p>}
 <SettingsChoices local={local}/>
 <DiagnosticControls local={local} preset={preset}/>
 <section className="panel stack" id="round-worksheet" aria-label="Received end worksheet">
  <header>
   <div className="row spread"><h2>Received end worksheet</h2><strong>Selected end {selectedEnd}</strong></div>
   <p><strong>{entry.name}</strong> · {eventName} · {round.name}</p>
   <p className="review-definition">{receipt}</p>
  </header>
  {(multiple||choices.options.length>1)&&<div className="grid">
   {multiple&&<Field label="Worksheet record source">
    <select value={settings.source} disabled={local.saving} onChange={e=>local.edit({source:e.target.value as Settings['source']})}>
     <option value="canonical">Scoring record (A if available)</option><option value="A">Record A</option><option value="B">Record B</option>
    </select>
   </Field>}
   {choices.options.length>1&&<Field label="When shooting order is unknown">
    <select value={choices.value} disabled={local.saving} onChange={e=>local.edit({order:e.target.value as ArrowOrder})}>
     {choices.options.map(value=><option value={value} key={value}>{orderLabels[value]}</option>)}
    </select>
   </Field>}
  </div>}
  {settings.source!=='canonical'&&<p className="review-definition">Analysis uses the scoring record.</p>}
 <p className="review-definition">Highlighted arrows scored {metrics.lowShotThreshold} points or fewer ({preset.marks.filter(mark=>mark.points<=metrics.lowShotThreshold).map(mark=>mark.symbol).join(', ')||'no marks in this format'}).</p>{restricted?<p className="notice">You can review each end once both scores sync.</p>:<p>{result.receivedEnds}/{preset.ends} ends received · {result.completeEnds}/{preset.ends} ends complete · {analysis.knownArrows}/{analysis.expectedArrows} valid received arrows · {result.ends.filter(end=>end.received&&!end.complete).length} partially recorded ends.</p>}
 <Worksheet data={data} entry={entry} round={round} preset={preset} result={result.ends} settings={{...settings,order:choices.value}} metrics={metrics} selectedEnd={selectedEnd} onSelectEnd={onSelectEnd} openNotes={openNotes} restricted={restricted} topLabel={topLabel}/></section>
 <Diagnostics inspect={inspect} data={data} analysis={analysis} preset={preset} metrics={metrics} topLabel={topLabel}/>
 </section>;
}
function DiagnosticControls({local,preset}:{local:ReturnType<typeof useReviewSettings>;preset:Preset}){
 const d=local.settings.draft,edit=(patch:Partial<AnalysisMetricsV2>)=>local.edit({draft:{...d,...patch}}),range=(key:keyof AnalysisMetricsV2['ranges'],part:'from'|'to',value:number)=>{const current=d.ranges[key];if(current)edit({ranges:{...d.ranges,[key]:{...current,[part]:value}}});};
 return <details className="panel" id="review-definitions"><summary>Diagnostic definitions and ranges</summary><form className="stack" aria-label="Individual diagnostic definitions" onSubmit={e=>{e.preventDefault();local.apply();}}><p>Edits stay on this device until you apply them. Applied settings are saved to your account for this round, and only you can see them in the app. These definitions do not edit the scoring rules or other archers' reviews. Calculations retain full precision; display uses the chosen decimal places.</p><fieldset className="stack" disabled={local.applying}><legend>How these metrics are calculated</legend><div className="grid">{([['earlierPosition','Diagnostic earlier position'],['laterPosition','Diagnostic later position'],['lowShotThreshold','Diagnostic low-shot threshold'],['recoveryTrigger','Diagnostic recovery trigger'],['recoveryTarget','Diagnostic recovery target'],['precision','Diagnostic decimal places']] as const).map(([key,label])=><Field label={label} key={key}><input type="number" value={d[key]} min={key==='precision'?0:['earlierPosition','laterPosition'].includes(key)?1:undefined} max={key==='precision'?6:undefined} required onChange={e=>edit({[key]:Number(e.target.value)})}/></Field>)}</div><div className="grid">{([['firstHalf','First half'],['secondHalf','Second half'],['opening','Opening'],['closing','Closing']] as const).map(([key,label])=>d.ranges[key]?<fieldset key={key}><legend>{label} range</legend><Field label={`${label} start end`}><input type="number" min="1" max={preset.ends} value={d.ranges[key]!.from} required onChange={e=>range(key,'from',Number(e.target.value))}/></Field><Field label={`${label} finish end`}><input type="number" min="1" max={preset.ends} value={d.ranges[key]!.to} required onChange={e=>range(key,'to',Number(e.target.value))}/></Field></fieldset>:<p key={key}>{label}: unavailable for a one-end format.</p>)}</div><Field label="Half comparison method"><select value={d.halfComparison} onChange={e=>edit({halfComparison:e.target.value as 'total'|'mean-end'})}><option value="total">Compare complete equal-length range totals</option><option value="mean-end">Normalize complete ranges by mean end score</option></select></Field><label><input type="checkbox" checked={d.recoveryAcrossEnds} onChange={e=>edit({recoveryAcrossEnds:e.target.checked})}/>Recovery may cross consecutive comparable ends with known order</label></fieldset><div className="row"><button disabled={local.saving} type="submit">Apply diagnostic definitions</button><button disabled={local.saving||local.applying} type="button" onClick={local.resetDraft}>Use defaults for current format</button></div><p role="status" aria-label="Diagnostic settings status">{local.saving?'Saving encrypted review settings…':local.message||'Current applied definitions are shown below.'}</p>{local.onlyHere&&<p className="notice">These settings are only on this device. Apply them again to save them to your account.</p>}{local.error&&!local.choices.length&&<p className="error" role="alert">{local.error}</p>}</form></details>;
}

function selectedSource(end:EndResult,slot:Settings['source']){
 return slot==='canonical'?end.score:[end.score,end.partner].find(record=>record?.slot===slot);
}
function showsShots(source:ScoreEnd,end:EndResult,preset:Preset){
 return hasShootingOrder(source)&&!source.conflict&&end.comparison.status!=='invalid'&&end.comparison.status!=='disputed'&&
  end.comparison.orderAgrees!==false&&validateScore(source,preset).valid;
}
function Worksheet({data,entry,round,preset,result,settings,metrics,selectedEnd,onSelectEnd,openNotes,restricted,topLabel}:{data:Bootstrap;entry:Entry;round:Round;preset:Preset;result:EndResult[];settings:Settings;metrics:AnalysisMetrics;selectedEnd:number;onSelectEnd:(end:number)=>void;openNotes:(end:number)=>void;restricted:boolean;topLabel:string}){
 const [expandedEnd,setExpandedEnd]=useState<number|null>(null);
 let running=0,runningKnown=0,partial=false;
 const top=Math.max(...preset.marks.map(mark=>mark.points));
 const rows=result.map(end=>{
  const readable=canReadReceivedEnd(data,entry,round,preset,end.end,restricted);
  if(!readable)return {end:end.end,restricted:true as const};
  const records=[end.score,end.partner].filter((score):score is ScoreEnd=>!!score),source=selectedSource(end,settings.source),validation=source?validateScore(source,preset):undefined;
  const ordered=!!source&&showsShots(source,end,preset);
  const arrows=source&&!ordered?viewArrows(coachingSource(source,data.evidence),preset,settings.order):undefined;
  const values=source&&validation?.valid?source.marks.map(mark=>({symbol:mark.symbol,value:markValue(mark.symbol,preset)})).filter((mark):mark is {symbol:string;value:number}=>mark.value!==null):[];
  running+=values.reduce((sum,mark)=>sum+mark.value,0);runningKnown+=values.length;
  if(!validation?.complete||end.comparison.status!=='agreed')partial=true;
  return {end:end.end,restricted:false as const,source,records,validation,ordered,arrows,endResult:end,total:values.length?values.reduce((sum,mark)=>sum+mark.value,0):null,running:runningKnown?running:null,partial,top:values.filter(mark=>mark.value===top).length,x:values.filter(mark=>mark.symbol==='X').length,miss:values.filter(mark=>mark.symbol==='M').length,low:values.filter(mark=>mark.value<=metrics.lowShotThreshold).length,notes:data.notes.filter(note=>note.entryId===entry.id&&note.eventId===entry.eventId&&roundIdOf(note)===round.id&&note.end===end.end)};
 });
 function symbol(mark:string|undefined){
  const value=mark?markValue(mark,preset):null;
  return <strong className={value!==null&&value<=metrics.lowShotThreshold?'flagged-arrow':undefined}>{mark===undefined?'—':mark||'Blank'}</strong>;
 }
 return <div className="worksheet-frame">
  <table className="round-review-worksheet" aria-label="Received end worksheet">
   <thead><tr><th>End</th><th>Arrows</th><th>End total</th><th>Running total</th><th>{topLabel}</th><th>X</th><th>Misses</th><th>Low</th><th>Record and order</th><th>Observations</th></tr></thead>
   {rows.map(row=>{
    const number=<th scope="row"><button type="button" onClick={()=>onSelectEnd(row.end)}>End {row.end}</button></th>;
    const current=row.end===selectedEnd?'true':undefined;
    if(row.restricted)return <tbody key={row.end}><tr aria-current={current}>{number}
     <td colSpan={9} data-label="Privacy">Waiting for both scores.</td>
    </tr></tbody>;
    const {source,validation,endResult}=row;
    const expanded=expandedEnd===row.end,sourceId="review-sources-"+row.end;
    const status=endResult.comparison.status;
    const state=status==='agreed'?(endResult.partner?'Scores agree':'Single record')
     :status==='awaiting'?(endResult.comparison.scoreAgrees?'Paper check pending':validation?.complete?'Awaiting second record':'Incomplete'):status==='invalid'?'Invalid record':'Disputed';
    const order=row.ordered?endResult.comparison.orderAgrees===true?'Order agrees':'In order'
     :endResult.comparison.orderAgrees===false?'Conflicting order':source&&hasShootingOrder(source)?'Order excluded':source?shotOrderLabel(source):'';
    return <tbody key={row.end}><tr aria-current={current}>
     {number}
     <td data-label="Arrow evidence">
      {!source?<span>Not received</span>:row.ordered?
       <div className="review-shots" data-arrows={preset.arrowsPerEnd} aria-label={`End ${row.end} actual shooting sequence`}>
        {Array.from({length:preset.arrowsPerEnd},(_,i)=><div key={i}><span>Shot {i+1}</span>{symbol(source.marks[i]?.symbol)}</div>)}
       </div>:<>
        <small>{row.arrows?.label}</small>
        <div className="review-marks" data-arrows={row.arrows?.marks.length}>{row.arrows?.marks.map(mark=><span key={mark.id}>{symbol(mark.symbol)}</span>)}
         {source.marks.length<preset.arrowsPerEnd&&<span>{preset.arrowsPerEnd-source.marks.length} pending</span>}
        </div>
        {row.arrows?.unavailable&&<small>{row.arrows.unavailable}</small>}
       </>}
     </td>
     <td data-label="End total">{row.total===null?'Pending':(validation?.complete?'':'Partial ')+scoreTotal(row.total,metrics.precision)}
      {validation&&!validation.complete&&<small>{validation.knownCount}/{preset.arrowsPerEnd} arrows</small>}
     </td>
     <td data-label="Running total">{restricted?'Pending':row.running===null?'Pending':(row.partial?'Partial ':'')+scoreTotal(row.running,metrics.precision)}</td>
     <td data-label={topLabel}>{row.total===null?'—':row.top}</td>
     <td data-label="X">{row.total===null?'—':row.x}</td>
     <td data-label="Misses">{row.total===null?'—':row.miss}</td>
     <td data-label="Low flag">{row.total===null?'—':row.low?<strong className="flagged-arrow">Yes · {row.low}</strong>:'No'}</td>
     <td data-label="Record / order / source">
      {!source?<span>Awaiting received source</span>:<>
       <div>{state} · {order}</div>
       <button type="button" className="review-source-toggle" aria-label={'Source and shooting context for end '+row.end}
        aria-expanded={expanded} aria-controls={expanded?sourceId:undefined} onClick={()=>setExpandedEnd(expanded?null:row.end)}>
        {recordCaption(source,round)}
       </button>
      </>}
     </td>
     <td data-label="Observations">
      {row.notes.map(note=><article key={note.id}><p>{note.text}</p><small>{note.kind??'observation'} · {note.authorName} · {dateTime(note.updatedAt)} · {noteReaders(note)}</small></article>)}
      <button type="button" onClick={()=>openNotes(row.end)} aria-label={'Review end '+row.end+' notes'}>{row.notes.length?'Review notes':'End notes'}</button>
     </td>
    </tr>
    {source&&expanded&&<tr className="review-source-row"><td colSpan={10}>
     <div id={sourceId} role="region" aria-label={'Sources for end '+row.end} className="review-source-records">
      {row.records.map(record=><SourceEvidence key={record.id} record={record} data={data} preset={preset} round={round}/>)}
     </div>
    </td></tr>}
    </tbody>;
   })}
  </table>
 </div>;
}
function recordCaption(record:ScoreEnd,round?:Round){
 const original=round?.policyDeclarations.find(d=>d.id===record.policyDeclarationId)?.policy;
 const showSlot=record.slot==='B'||!round||(original??roundPolicy(round))==='double';
 return [showSlot?'Record '+record.slot:null,record.keeperName,sourceLabel(record)].filter(Boolean).join(' · ');
}
export function SourceEvidence({record,data,preset,round}:{record:ScoreEnd;data:Bootstrap;preset:Preset;round?:Round}){
 const context=scoreContext(data,record),validation=validateScore(record,preset);
 const source=coachingSource(record,data.evidence);
 return <article>
  <strong>{recordCaption(record,round)}</strong>
  <p>{shotOrderLabel(record)} · {validation.complete?'Complete':validation.valid?'Partial':'Invalid'}</p>
  <small>Received {dateTime(record.receivedAt)}</small>
  <div className="review-source-orders">
   {record.sortedImport?<p>Entered order unavailable</p>:<p>Entered order <strong>{arrowText(record.marks)}</strong></p>}
   {source.card&&<p>Card order <strong>{arrowText(source.card.marks)}</strong></p>}
   <OriginalCard source={source}/>
  </div>
  <p>{context.status==='resolved'?`${context.setup.bow} · ${context.setup.distance} ${context.setup.unit} · ${context.setup.face} · ${shootingPlace(data,context.visit)}`:context.reason}</p>
  {validation.errors.map(error=><p className="notice" key={error}>{error}</p>)}
 </article>;
}
function rangeCoverage(range:RangeAnalysis|null){return range?`Ends ${range.from}–${range.to} · ${range.completeEnds}/${range.expectedEnds} complete ends · ${range.knownArrows}/${range.expectedArrows} known arrows${range.complete?'':' · Partial range'}`:'No half range exists for this format.';}
function Diagnostics({data,analysis:a,preset,metrics,topLabel,inspect}:{inspect:(n:number)=>void;data:Bootstrap;analysis:RoundAnalysis;preset:Preset;metrics:AnalysisMetrics;topLabel:string}){
 const precision=metrics.precision;
 if(a.restricted)return <section className="panel stack" id="round-diagnostics"><h2>Individual analysis unavailable</h2><p className="notice">Analysis will appear when both scorers finish the round.</p></section>;
 const halfFirst=a.halves.first,halfSecond=a.halves.second,closingDifference=a.opening.complete&&a.closing.complete&&a.context.comparable&&a.opening.mean!==null&&a.closing.mean!==null?a.closing.mean-a.opening.mean:null;
 const rows=[
  ['Average arrow score',numeric(a.arrowMean,precision),`${a.knownArrows?a.total:'Pending'} received points / ${a.knownArrows} valid received arrows; ${a.expectedArrows} planned arrows`],
  [`Position ${a.pairedPosition.laterPosition} minus ${a.pairedPosition.earlierPosition}`,difference(a.pairedPosition.difference,precision),`${a.pairedPosition.pairs} eligible paired ends · later mean ${numeric(a.pairedPosition.laterMean,precision)} minus earlier mean ${numeric(a.pairedPosition.earlierMean,precision)}${a.pairedPosition.laterPosition>preset.arrowsPerEnd?' · Position unavailable in this format':''}`],
  ['First-half score',halfFirst?halfFirst.knownArrows?`${halfFirst.complete?'':'Partial '}${scoreTotal(halfFirst.total,precision)}`:'Pending':'Unavailable',rangeCoverage(halfFirst)],
  ['Second-half score',halfSecond?halfSecond.knownArrows?`${halfSecond.complete?'':'Partial '}${scoreTotal(halfSecond.total,precision)}`:'Pending':'Unavailable',rangeCoverage(halfSecond)],
  ['Second half minus first half',difference(a.halves.difference,precision),`${a.halves.unit} · ${a.halves.comparison==='mean-end'?'Normalized by the mean score per complete end':'Compared complete equal-length totals'}. ${a.halves.reason??'Both named ranges are complete and comparable.'}`],
  ['Opening mean end score',numeric(a.opening.mean,precision),rangeCoverage(a.opening)],
  ['Closing mean end score',numeric(a.closing.mean,precision),rangeCoverage(a.closing)],
  ['Closing minus opening mean',difference(closingDifference,precision),closingDifference===null?'Both explicitly selected ranges must be complete and comparable.':'Points per end; each named range is complete.'],
  ['End-score range',a.endRange===null?'Unavailable':scoreTotal(a.endRange,precision),`${a.endStatistics.includedEnds} complete comparable end totals; maximum minus minimum`],
  ['End-score population standard deviation',numeric(a.endStandardDeviation,precision),`${a.endStatistics.includedEnds} included end totals; population definition (divide by included count)`],
  ['Low arrows',a.knownArrows?String(a.lowShotCount):'Pending',`Arrows worth ≤${metrics.lowShotThreshold} points / ${a.knownArrows} valid received arrows; independent of shooting order`],
 ];
 const notes=data.notes.filter(n=>n.eventId===a.eventId&&n.entryId===a.entryId&&roundIdOf(n)===a.roundId);
 const endNotes=notes.filter(n=>n.end);
 const possible=a.expectedArrows*Math.max(...preset.marks.map(m=>m.points));
 const ringTotals:[string,number][]=[[topLabel,a.topRingCount],['X',a.xCount],['Misses',a.missCount]];
 const excluded=a.excludedEnds.filter(e=>a.orderSources.every(source=>source.end!==e.end));
 const {successes,opportunities,rate}=a.recovery;
 function editDefinitions(){
  const panel=document.querySelector<HTMLDetailsElement>('#review-definitions');
  if(panel){panel.open=true;panel.querySelector('summary')?.focus({preventScroll:true});panel.scrollIntoView({block:'start'});}
 }
 return <section className="panel stack" id="round-diagnostics" aria-label="Individual round diagnostics">
  <header><div><p className="tracker-muted">{data.entries.find(e=>e.eventId===a.eventId&&e.id===a.entryId)?.name} · {data.events.find(e=>e.id===a.eventId)?.name} · {data.rounds?.find(item=>item.id===a.roundId&&item.eventId===a.eventId)?.name??'Round 1'}</p><h2>Individual analysis <span className="badge">{resultState(a.status)}</span></h2></div><button onClick={editDefinitions}>Edit definitions</button></header>
  <div className="diagnostic-head">
   <div><strong>{a.knownArrows?a.total+' / '+possible:'Pending'}</strong><p>{a.complete?'Received total':'Partial total'} · {a.knownArrows}/{a.expectedArrows} arrows</p></div>
   <div className={a.orderCoverage.ends!==a.orderCoverage.expectedEnds?'partial-order':''}>
    <strong>Shooting order · {a.orderCoverage.ends}/{a.orderCoverage.expectedEnds} ends</strong>
    <p>{a.orderCoverage.arrows}/{a.orderCoverage.expectedArrows} ordered arrows · All valid scores retained</p>
   </div>
  </div>
  {!a.complete&&<p className="notice">Only received arrows contribute to the partial total. Empty positions remain open.</p>}
  {a.context.reason&&<p className="notice">{a.context.reason}</p>}
  <div className="diagnostic-grid">
   <div>
    <h3>Round diagnostics</h3>
    <table className="round-diagnostic-table" aria-label="Round diagnostics">
     <thead><tr><th>Measure</th><th>Value</th><th>Coverage and definition</th></tr></thead>
     <tbody>{rows.map(([measure,value,coverage])=><tr key={measure}>
      <th scope="row">{measure}</th><td data-label="Value">{value}</td><td data-label="Coverage and definition">{coverage}</td>
     </tr>)}</tbody>
    </table>
   </div>
   <aside aria-label="Shot analysis">
    <section><h3>Average by shot</h3>
     <dl className="diagnostic-position">{a.shotPositions.map(item=><div key={item.position}>
      <dt>Shot {item.position}</dt><dd>{item.mean===null?'—':numeric(item.mean,precision)}</dd><dd>{item.arrows} arrows</dd>
     </div>)}</dl>
     <p>Only arrows with known order count here. Paired differences use ends with both positions.</p>
     {excluded.slice(0,3).map(e=><p className="diagnostic-exclusion" key={e.end}>End {e.end} · {e.reason}</p>)}
     {excluded.length>3&&<p>{excluded.length-3} more exclusions in order sources.</p>}
    </section>
    <section><h3>Arrow counts</h3>
     <dl>{ringTotals.map(([name,count])=><div key={name}><dt>{name}</dt>
      <dd>{count} / {a.knownArrows}</dd><dd>{percentage(count,a.knownArrows,precision)}</dd></div>)}</dl>
     <p>Misses count toward the total number of valid arrows. {a.expectedArrows-a.knownArrows} arrows unknown or unreceived.</p>
    </section>
    <section aria-label="Recovery"><h3>Recovery</h3>
     <div className="diagnostic-rate"><strong>{rate===null?'Unavailable':numeric(rate*100,precision)+'%'}</strong>
      <span>{successes} {successes===1?'success':'successes'} / {opportunities} eligible {opportunities===1?'opportunity':'opportunities'}</span></div>
     <p>After a score of {metrics.recoveryTrigger} or less, the very next arrow must score {metrics.recoveryTarget} or more.</p>
     <p>{metrics.recoveryAcrossEnds?'The next end counts only if the shooting setup and lane visit stay the same.':'Only shots in the same end count.'} Unknown shots and excluded ends break the sequence.</p>
    </section>
   </aside>
  </div>
  <section className="diagnostic-trace" aria-label="Recovery details">
   <h3>Recovery details</h3>
   {!opportunities&&<p>No qualifying arrow had a known next shot.</p>}
   {a.recoveryDetails?.map(pair=><button key={pair.end+'-'+pair.position} onClick={()=>inspect(pair.end)}>
    <strong>{pair.success?'Success':'Below target'}</strong>
    <span>End {pair.end} · shot {pair.position} ({pair.symbol}) → End {pair.nextEnd} · shot {pair.nextPosition} ({pair.nextSymbol})</span>
   </button>)}
   <div>
    {!!endNotes.length&&<button onClick={()=>inspect(endNotes[0].end!)}>{endNotes.length} end {endNotes.length===1?'note':'notes'}</button>}
    <a href="#round-notes">Round notes ({notes.length-endNotes.length})</a>
   </div>
  </section>
  <p className="muted">Values are rounded to {precision} decimal places after calculation. Score patterns alone cannot establish causes.</p>
  <details><summary>Order sources and exclusions</summary>{a.orderSources.map(source=><p key={source.end}>End {source.end}: {data.scores.find(score=>score.eventId===a.eventId&&score.keeperId===source.keeperId&&score.entryId===a.entryId&&roundIdOf(score)===a.roundId&&score.end===source.end)?.keeperName??'Keeper'} · {source.source} · {source.independentlyVerified?'independent order agreement':'declared sequence from this source; independent order agreement unavailable'}</p>)}{a.excludedEnds.map(end=><p key={end.end}>End {end.end}: {end.reason}</p>)}</details><details><summary>Arrow distribution and coverage</summary><p>{Object.entries(a.ringCounts).map(([symbol,count])=>`${symbol}: ${count}`).join(' · ')}</p><p>{a.expectedArrows-a.knownArrows} planned arrows remain unreceived or unknown.</p></details><details><summary>Shooting segments</summary><div className="table-wrap"><table aria-label="Shooting segments"><thead><tr><th>Ends</th><th>Captured setup</th><th>Received total</th><th>Coverage</th></tr></thead><tbody>{a.context.segments.map((segment,index)=><tr key={index}><td>{segment.from}–{segment.to}</td><td>{segment.setup?`${segment.setup.bow} · ${segment.setup.distance} ${segment.setup.unit} · ${segment.setup.face}`:'Not captured'}{segment.reason&&<p>{segment.reason}</p>}</td><td>{segment.knownArrows?segment.total:'Pending'}</td><td>{segment.recordedEnds} recorded ends · {segment.knownArrows} known arrows · {segment.status}</td></tr>)}</tbody></table></div></details></section>;
}
