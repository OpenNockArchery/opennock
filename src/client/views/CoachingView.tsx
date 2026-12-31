import {archerNames,noteReaders,roundState} from '../labels';
import {ScorecardCopies} from './ScorecardCopies';
import {shootingPlace} from '../shooting-place';
import {useCallback,useEffect,useMemo,useState} from 'react';
import {flushSync} from 'react-dom';
import type {ProgressSetup} from '../../domain/coaching';
import {SeasonOverview} from './SeasonOverview';
import {contextId,yearRange,seasonHistory,isSeasonRound,progressAccess,progressRestricted,type ReviewTarget} from '../../domain/season';
import {ReadingAnchor} from './ReadingAnchor';
import {roundIdOf,type Bootstrap,type LaneVisitSetup,type ScoreEnd} from '../../domain/types';
import {capturedDivision,scoreContext} from '../../domain/assignments';
import {ClassificationHistory,ProfileFields} from './ClassificationView';
import {roundsForEvent,roundPreset,roundPolicy} from '../../domain/rounds';
import {RoundReview,canReadReceivedEnd,type ReviewFreshness} from './RoundReview';
import {ArrowOrderButtons,OriginalCard,arrowText,coachingSource,orderOptions,shotOrderLabel,sourceLabel,viewArrows,type ArrowOrder} from './CoachingOrder';
import {entryResult,latestScores,type EndResult} from '../../domain/scoring';
import {PracticeComparison,type ComparisonScope} from './PracticeComparison';
import {TeamTracker} from './TeamTracker';
import {Vault} from '../persistence';
import {CoachingNotes} from './CoachingNotes';
import {CoachingGoals,RoundActivity} from './CoachingGoals';
import {Field,dateTime} from './shared';
import './Clubs.css';
import type {ViewProps} from './shared';
function CapturedContext({data,score}:{data:Bootstrap;score:ScoreEnd}){
 const context=scoreContext(data,score),entry=data.entries.find(row=>row.id===score.entryId);
 const division=context.status==='resolved'&&(entry?capturedDivision(entry,context.setup.division):context.setup.division);
 return <div>{context.status==='resolved'?<p>{shootingPlace(data,context.visit)} · {context.setup.bow} · {division?division+' · ':''}{context.setup.distance} {context.setup.unit} · {context.setup.face}</p>:<p className="muted">{context.reason}</p>}{score.contextReview&&<p className="notice">{score.contextReview.reason}</p>}</div>;
}
function endSummary(result:EndResult|undefined,double:boolean){
 if(!result?.score)return 'No arrows yet';
 const {comparison,total,partner,complete}=result;
 if(comparison.status==='invalid')return 'Check this end';
 if(comparison.status==='disputed')return 'Arrows differ';
 if(!complete)return 'End in progress';
 if(comparison.status==='awaiting'){
  if(comparison.scoreAgrees)return 'Paper check pending';
  return double||partner?'Waiting for both scores':'Waiting to sync';
 }
 const points=total+(total===1?' point':' points');
 if(!partner)return points;
 return points+(comparison.orderAgrees===false?' · Shooting order differs':' · Scores match');
}
function ContextHistory({data,scores}:{data:Bootstrap;scores:ScoreEnd[]}){
 const setupName=(score:ScoreEnd,setup:LaneVisitSetup)=>{
  const entry=data.entries.find(row=>row.id===score.entryId);
  return [setup.bow,entry?capturedDivision(entry,setup.division):setup.division].filter(Boolean).join(' · ');
 };
 return <section className="panel stack"><h2>Recorded shooting history</h2><div className="table-wrap"><table aria-label="Recorded shooting history"><thead><tr><th>End / record</th><th>Group / lane</th><th>Bow / division</th><th>Shooting line / face</th><th>Context status</th></tr></thead><tbody>{[...scores].sort((a,b)=>a.end-b.end||a.slot.localeCompare(b.slot)).map(score=>{const context=scoreContext(data,score);return <tr key={score.id}><td>{score.end} · {score.slot}</td><td>{context.visit?shootingPlace(data,context.visit):'Unknown'}</td><td>{context.status==='resolved'?setupName(score,context.setup):'Not captured'}</td><td>{context.status==='resolved'?`${context.setup.distance} ${context.setup.unit} · ${context.setup.face}`:'Not captured'}</td><td>{score.contextReview?'Needs context review':context.status==='resolved'?'Captured':context.reason}</td></tr>;})}</tbody></table></div>{!scores.length&&<p className="muted">No received records for this entry and round.</p>}</section>;
}
// Phones show one section at a time. Every section stays mounted, so typing and choices survive a switch.
type Section='season'|'round'|'notes'|'setup'|'compare'|'team'|'goals';
const sectionOf=(id:string):Section|undefined=>({
 'progress-overview':'season','round-review':'round','round-overview':'round','round-worksheet':'round','round-diagnostics':'round',
 'end-detail':'notes','round-notes':'notes','practice-comparison':'compare','team-tracker':'team','progress-goals':'goals',
} as Record<string,Section>)[id];
function scrollTo(id:string){
 requestAnimationFrame(()=>{
  const el=document.getElementById(id);
  el?.focus({preventScroll:true});
  el?.scrollIntoView({block:'start'});
 });
}
export function CoachingView({data,refresh,vault,freshness,initial}:ViewProps&{vault:Vault;freshness?:ReviewFreshness;initial?:ReviewTarget}) {
 const coach=data.user.roles.includes('admin')||data.user.roles.includes('coach'),people=data.people.filter(person=>progressAccess(data,person)),names=archerNames(people,data.entries);
 const [archerId,setArcherId]=useState(initial?.archerId??people[0]?.id??''),[entryId,setEntryId]=useState(initial?.entryId??''),[roundId,setRoundId]=useState(initial?.roundId??''),[end,setEnd]=useState(initial?.end??1),[arrowOrder,setArrowOrder]=useState<ArrowOrder>('low');
 const [season,setSeason]=useState<ComparisonScope>();
 const [compareScope,setCompareScope]=useState<ComparisonScope>();
 const changeSeason=useCallback((next?:ComparisonScope)=>{setSeason(next);setCompareScope(undefined);},[]);
 const [goalFocus,setGoalFocus]=useState<{archerId:string;id:string;setup?:ProgressSetup}>();
 const [section,setSection]=useState<Section>(initial?'round':'season');
 const [listing,setListing]=useState(false);
 const jump=useCallback((id:string)=>{const next=sectionOf(id);if(next)setSection(next);scrollTo(id);},[]);
 const review=(selected:ReviewTarget,destination='round-review')=>{
  setArcherId(selected.archerId);setEntryId(selected.entryId);setRoundId(selected.roundId);setEnd(selected.end);jump(destination);
 };
 useEffect(()=>{if(initial)jump('round-review');},[initial]);
 // Browser Back between links on this page returns to the section they were in.
 useEffect(()=>{
  const follow=()=>{const id=location.hash.slice(1),next=sectionOf(id);if(next&&next!==section)jump(id);};
  window.addEventListener('hashchange',follow);return ()=>window.removeEventListener('hashchange',follow);
 },[section]);
 const person=people.find(p=>p.id===archerId)??people[0],personId=person?.id??'',entries=data.entries.filter(e=>e.archerId===personId),entry=entries.find(e=>e.id===entryId)??entries[0],event=data.events.find(e=>e.id===entry?.eventId);
 // A note belongs to one end or round. List them so nobody has to guess which.
 const notes=data.notes.flatMap(note=>{
  const roundId=roundIdOf(note),of=entries.find(e=>e.id===note.entryId&&e.eventId===note.eventId),round=of&&roundsForEvent(data,data.events.find(e=>e.id===of.eventId)!).find(r=>r.id===roundId);
  return of&&round&&!data.coachingRestrictions?.some(r=>r.entryId===of.id&&r.eventId===of.eventId&&r.roundId===roundId)?[{note,entry:of,round}]:[];
 }).sort((a,b)=>b.note.updatedAt.localeCompare(a.note.updatedAt));
 const eventRounds=event?roundsForEvent(data,event):[],selectedRound=eventRounds.find(r=>r.id===roundId)??eventRounds[0],preset=selectedRound?roundPreset(data,selectedRound):undefined;
 const history=useMemo(()=>seasonHistory(data,personId),[data,personId]);
 const card=history?.rows.find(r=>r.eventId===entry?.eventId&&r.entryId===entry?.id&&r.roundId===selectedRound?.id);
 function compareRound(){
  if(card?.setup&&card.occurredOn){
   const range=season&&card.occurredOn>=season.from&&card.occurredOn<=season.through
    ?{from:season.from,through:season.through}:yearRange(Number(card.occurredOn.slice(0,4)));
   setCompareScope({archerId:personId,...range,mode:season?.mode??'all',setup:contextId(card.setup)});
  }else setCompareScope(undefined);
  jump('practice-comparison');
 }
 const restriction=entry&&selectedRound?data.coachingRestrictions?.find(r=>r.entryId===entry.id&&r.eventId===entry.eventId&&r.roundId===selectedRound.id):undefined;
 const endRecords=entry&&selectedRound?latestScores(data.scores.filter(score=>score.eventId===entry.eventId&&score.entryId===entry.id&&roundIdOf(score)===selectedRound.id&&score.end===end)):[];
 const endRestricted=!!restriction&&!!entry&&!!selectedRound&&!!preset&&!canReadReceivedEnd(data,entry,selectedRound,preset,end,true);
 const detail=!endRestricted&&entry&&selectedRound&&preset?entryResult(entry,endRecords,preset,roundPolicy(selectedRound),selectedRound.id).ends.find(e=>e.end===end):undefined;
 const sources=[detail?.score,detail?.partner].filter((record):record is ScoreEnd=>!!record?.receivedAt)
  .map(record=>coachingSource(record,data.evidence));
 const order=orderOptions(sources,arrowOrder);
 const current=!entry&&['round','notes','setup'].includes(section)?'season':section;
 const part=(...names:Section[])=>({className:'progress-part','data-part':names.join(' '),'data-current':names.includes(current)||undefined});
 const sections:[Section,string][]=[['season','Season'],...(entry?[['round','Round'],['notes','Notes'],['setup','Round setup']] as [Section,string][]:[]),
  ['compare','Compare'],['team',coach?'Team tracker':'Saved comparisons'],['goals','Goals']];
 return <ReadingAnchor revision={data.revision} scope={JSON.stringify([data.siteId,data.generation,data.user.id,personId,entry?.id,selectedRound?.id,end])}><div className="stack progress-page"
  onClick={e=>{
   // Show the section before the browser follows the link into it.
   const link=(e.target as Element).closest('a[href^="#"]'),next=link&&sectionOf(link.getAttribute('href')!.slice(1));
   if(next)flushSync(()=>setSection(next));
  }}
  onFocus={e=>{
   const names=e.target.closest<HTMLElement>('[data-part]')?.dataset.part?.split(' ') as Section[]|undefined;
   if(names&&!names.includes(current))setSection(names[0]);
  }}>
 <header className="progress-heading" id="progress-overview" tabIndex={-1}>
  <div>{person&&<p className="eyebrow">{coach?'Coaching and progress':'My progress'}</p>}<h1>{person?person.name+' · Progress':coach?'Coaching and progress':'My progress'}</h1></div>
  {!!people.length&&<Field label="Archer"><select value={personId} onChange={e=>{setArcherId(e.target.value);setEntryId('');setRoundId('');setEnd(1);}}>{people.map(p=><option key={p.id} value={p.id}>{names.get(p.id)}</option>)}</select></Field>}
 </header>
 {!person&&<p className="panel">Your permitted archers and recorded scores will appear here.</p>}
 {person&&<nav className="club-nav progress-sections" aria-label="Coaching sections">
  {sections.map(([id,label])=><button key={id} type="button" aria-pressed={current===id} onClick={()=>setSection(id)}>{label}</button>)}
 </nav>}
 <div {...part('season')}>{person&&<SeasonOverview onSeason={changeSeason} history={history} key={person.id} data={data} archerId={person.id} vault={vault}
  openRound={(row,n=1)=>review({archerId:person.id,entryId:row.entryId,roundId:row.roundId,end:n})}
  goals={(id,setup)=>{setGoalFocus({archerId:person.id,id:id??'',setup});jump('progress-goals');}}/>}</div>
 {person&&<nav className="progress-nav" aria-label="Progress views">
  {entry&&<button onClick={()=>jump('round-review')}>Review a round</button>}
  <button onClick={()=>{setCompareScope(undefined);jump('practice-comparison');}}>Practice comparison</button>
  <button onClick={()=>jump('team-tracker')}>{coach?'Team tracker':'Saved comparisons'}</button>
  <button onClick={()=>jump('progress-goals')}>Goals and evidence</button>
 </nav>}
 <div {...part('notes')}>{!!notes.length&&<details className="panel progress-notes" onToggle={e=>setListing(e.currentTarget.open)}><summary>Find a note · {notes.length}</summary>
  {listing&&notes.map(({note,entry,round})=><article key={note.id}><p>{note.text}</p>
   <small className="muted">{data.events.find(e=>e.id===entry.eventId)?.name} · {round.name} · {entry.bow} · {note.authorName} · {noteReaders(note)}</small>
   <button type="button" className="season-back" onClick={()=>review({archerId:personId,entryId:entry.id,roundId:round.id,end:note.end??1},note.end?'end-detail':'round-notes')}>Open {note.end?'end '+note.end:'round'} note</button></article>)}
 </details>}</div>
 <div {...part('round','notes','setup')}>{entry&&<section className="progress-review panel stack" id="round-review" tabIndex={-1}>
  <div className="row spread"><h2>Choose a round</h2><button className="season-back" onClick={()=>jump('progress-overview')}>Back to progress</button></div>
  <div className="grid"><Field label="Individual entry"><select value={entry?.id??''} onChange={e=>{setEntryId(e.target.value);setRoundId('');setEnd(1);}}>{entries.map(e=><option key={e.id} value={e.id}>{data.events.find(v=>v.id===e.eventId)?.name} · {e.bow} · #{e.archerNumber}</option>)}</select></Field><Field label="Individual round"><select value={selectedRound?.id??''} onChange={e=>{setRoundId(e.target.value);setEnd(1);}}>{eventRounds.map(r=><option key={r.id} value={r.id}>{r.name} · {roundState(r.status)}</option>)}</select></Field></div>
  {selectedRound&&!restriction&&<ScorecardCopies data={data} entry={entry} roundId={selectedRound.id}/>}
 </section>}</div>
 <div {...part('setup')}>{event&&selectedRound&&<RoundActivity key={`${event.id}:${selectedRound.id}`} data={data} eventId={event.id} round={selectedRound} refresh={refresh} vault={vault}/>}</div>
 <div {...part('round','notes','setup')}>{restriction&&<p className="notice" role="status" aria-label="Coaching privacy restriction">{restriction.reason}</p>}</div>
 <div {...part('round')}>{entry&&selectedRound&&preset&&<RoundReview compare={compareRound} openNotes={n=>{setEnd(n);jump('end-detail');}} card={card&&isSeasonRound(card)?card:undefined} key={`${entry.eventId}:${selectedRound.id}:${entry.id}`} data={data} entry={entry} round={selectedRound} preset={preset} vault={vault} selectedEnd={end} onSelectEnd={setEnd} restricted={!!restriction} freshness={freshness}/>}</div>
 <div {...part('setup')}>{entry&&selectedRound&&!restriction&&<section className="panel stack"><ClassificationHistory data={data} assignments={(data.classificationAssignments??[]).filter(a=>a.entryId===entry.id&&a.roundId===selectedRound.id).sort((a,b)=>b.sequence-a.sequence)}/><p className="muted">Reviewed classification and captured shooting history are separate. The original bow, shooting line and target face remain recorded below.</p></section>}
 {entry&&selectedRound&&!restriction&&<ContextHistory data={data} scores={data.scores.filter(score=>score.entryId===entry.id&&roundIdOf(score)===selectedRound.id)}/>}</div>
 <div {...part('notes')}>{entry&&event&&selectedRound&&preset&&<section className="panel stack" id="end-detail" tabIndex={-1}>
  <div className="row spread"><h2>End detail</h2>
   {!endRestricted&&<strong>{endSummary(detail,roundPolicy(selectedRound)==='double')}</strong>}
  </div>
  <div className="end-order-row">
   <Field label="End"><select value={end} onChange={e=>setEnd(Number(e.target.value))}>
    {Array.from({length:preset.ends},(_,i)=><option key={i+1} value={i+1}>{i+1}</option>)}
   </select></Field>
   <ArrowOrderButtons name="End detail order" control={order} choose={setArrowOrder}/>
  </div>
  {endRestricted?<p className="notice">Both scorers need to finish and sync this end.</p>:<>
   {sources.map(source=>{
    const s=source.record,arrows=viewArrows(source,preset,order.value);
    return <article key={s.id} className="coaching-end-source" aria-label={'Record '+s.slot+' · '+s.keeperName}>
     <div className="row spread"><strong>Record {s.slot} · {s.keeperName}</strong><span>{sourceLabel(s)}</span></div>
     <div className="row spread coaching-values"><span>{arrows.label}</span><strong>{arrowText(arrows.marks)}</strong></div>
     {arrows.unavailable&&<small>{arrows.unavailable}</small>}
     <CapturedContext data={data} score={s}/>
     <p className="muted">{shotOrderLabel(s)} · Received {dateTime(s.receivedAt)}</p>
     <OriginalCard source={source}/>
    </article>;
   })}
   {detail?.comparison.status==='invalid'&&<p className="notice">{detail.comparison.reasons.join(' ')}</p>}
  </>}
 <CoachingNotes key={`${event.id}:${selectedRound.id}:${entry.id}:${end}`} data={data} scope={{entryId:entry.id,eventId:event.id,roundId:selectedRound.id,end}} vault={vault} refresh={refresh} blocked={endRestricted}/></section>}
 {entry&&event&&selectedRound&&<section className="panel stack" id="round-notes" tabIndex={-1}><CoachingNotes key={`${event.id}:${selectedRound.id}:${entry.id}:round`} data={data} scope={{entryId:entry.id,eventId:event.id,roundId:selectedRound.id,end:null}} vault={vault} refresh={refresh} blocked={!!restriction}/></section>}</div>
 <div {...part('compare')}>{person&&<PracticeComparison data={data} vault={vault} scope={compareScope??season} history={history} onReview={selected=>review({...selected,end:1})}/>}</div>
 <div {...part('team')}><div id="team-tracker" tabIndex={-1}><TeamTracker data={data} vault={vault} refresh={refresh} initialArcherId={personId} freshness={freshness}
  onOpenArcher={id=>{setArcherId(id);setEntryId('');setRoundId('');setEnd(1);jump('progress-overview');}}
  onOpenRound={(selected,n=1,destination)=>review({...selected,end:n},destination)}/></div></div>
 <div {...part('goals')}><div id="progress-goals" tabIndex={-1}>{personId&&(progressRestricted(data,personId)?<section className="panel"><h2>Goals unavailable</h2><p className="notice">Goals will return when both scores are in.</p></section>:<CoachingGoals focus={goalFocus?.archerId===personId?goalFocus:undefined} key={personId} data={data} archerId={personId} entry={entry} round={selectedRound} refresh={refresh} vault={vault}/>)}</div></div>
 <div {...part('season')}>{(data.fieldDefinitions??[]).some(f=>f.placement!=='entry')&&<ProfileFields data={data} vault={vault} refresh={refresh}/>}</div></div></ReadingAnchor>;
}
