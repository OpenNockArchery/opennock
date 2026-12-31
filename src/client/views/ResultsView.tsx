import {SourceLinks} from '../SourceLinks';
import {entryState,resultState,roundState,startedEnd} from '../labels';
import {BarChart3} from 'lucide-react';
import './EventEmpty.css';
import {useMemo,useState} from 'react';
import {roundIdOf} from '../../domain/types';
import {roundsForEvent,roundPreset,roundPolicy} from '../../domain/rounds';
import {displayStandings,standings,type Standing} from '../../domain/scoring';
import {post} from '../api';
import type {Vault} from '../persistence';
import {AudienceView} from './AudienceView';
import {AudienceLink,AudienceSettingsEditor} from './AudienceSettings';
import {HoldNotice} from './HoldNotice';
import {MissingDivisions} from './MissingDivisions';
import {Field,Feedback,useAction,dateTime,download} from './shared';
import type {ViewProps} from './shared';
type DisplayStanding=Pick<Standing,'entryId'|'entry'|'rank'|'tied'|'completeEnds'|'status'|'gap'>&{ends?:Standing['ends'];total:number|null;contextStatus?:Standing['contextStatus'];contextReason?:string|null;divisionKey?:string;classificationStatus?:Standing['classificationStatus']};
function started(row:DisplayStanding){
 const last=row.entry.status==='accepted'?row.ends?.filter(end=>end.received).at(-1):undefined;
 return last?startedEnd({completeEnds:row.completeEnds,lastRecordedEnd:last.end,lastEndStatus:last.comparison.status==='agreed'?'valid':last.comparison.status}):'';
}
function ResultsTable({rows,identity='names'}:{rows:DisplayStanding[];identity?:'names'|'numbers'}) {return <div className="table-wrap result-standings"><table aria-label="Round standings"><thead><tr><th>Rank</th><th>Archer</th><th>Division</th><th>Score</th><th>Ends</th><th>State</th><th>Gap</th></tr></thead><tbody>{rows.map(r=><tr key={r.entry.id}><td data-label="Rank">{r.rank??'—'}{r.tied?' =':''}</td><td data-label="Archer">{identity==='numbers'?'Archer '+r.entry.archerNumber:r.entry.name}<small className="muted"> · {r.entry.bow}</small></td><td data-label="Division">{r.entry.division||'Unclassified'}</td><td data-label="Score">{r.status==='unscored'||r.total===null?'—':r.total}</td><td data-label="Ends">{r.completeEnds}</td><td data-label="State"><span className="badge">{r.entry.status==='accepted'?resultState(r.status):entryState(r.entry.status)}</span>{started(r)&&<small className="muted"> · {started(r)}</small>}{r.classificationStatus&&r.classificationStatus!=='legacy'&&r.classificationStatus!=='eligible'&&<small className="muted"> · Classification {r.classificationStatus}; unranked</small>}{r.contextReason&&<small className="muted"> · {r.contextReason}</small>}</td><td data-label="Gap">{r.gap??'—'}</td></tr>)}</tbody></table></div>;}
type ResultsProps=ViewProps&{vault:Vault;onOpen?:(destination:'shooting'|'setup'|'events')=>void};
export function ResultsView({data,refresh,vault,onOpen,pendingRounds}:ResultsProps) {
 const [search,setSearch]=useState('');
 const [eventId,setEventId]=useState(data.events[0]?.id??''),[roundId,setRoundId]=useState(''),[division,setDivision]=useState('');
 const action=useAction(refresh),event=data.events.find(e=>e.id===eventId)??data.events[0],rounds=event?roundsForEvent(data,event):[],round=rounds.find(r=>r.id===roundId)??rounds[0],preset=round?roundPreset(data,round):undefined;
 const publishing=useAction(refresh);
 const entries=data.entries.filter(e=>e.eventId===event?.id),policy=round?roundPolicy(round):undefined;
 const rows=useMemo(()=>preset&&round?standings(entries,data.scores,preset,policy,round.id,data.laneVisits,{round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]}):[],[entries,data.scores,data.laneVisits,data.classificationAssignments,data.classificationSchemes,preset,policy,round]);
 // Publication and its download keep the captured rows. This is for reading.
 const shown=useMemo(()=>round?displayStandings(rows,entries,data.scores,data.laneVisits,round.id,{round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]}):[],[rows,entries,data.scores,data.laneVisits,data.classificationAssignments,data.classificationSchemes,round]);
 const admin=data.user.roles.includes('admin'),receipt=data.scores.filter(s=>s.eventId===event?.id&&roundIdOf(s)===round?.id).map(s=>s.receivedAt).sort().at(-1);
 if(!event)return <div className="stack">
  <h1>Results</h1>
  <section className="panel event-empty">
   <BarChart3 aria-hidden="true" size={24}/>
   <h2>No event results yet</h2>
   {onOpen&&<div className="row">
    <button className="btn primary" onClick={()=>onOpen('shooting')}>View my shooting</button>
    {admin&&<button className="btn" onClick={()=>onOpen('setup')}>Set up a practice</button>}
   </div>}
  </section>
 </div>;
 const pending=pendingRounds?.filter(r=>r.eventId===event.id);
 const waitForScores=<p className="notice" role="status">Sync your changes to see results.</p>;
 const eventField=<Field label="Results event">
  <select value={event.id} onChange={e=>{setEventId(e.target.value);setSearch('');setRoundId('');setDivision('');}}>
   {data.events.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
  </select>
 </Field>;
 if(!admin&&data.user.roles.includes('participant'))return <div className="stack">
  <h1>Results</h1>{eventField}
  {pending?.length?<><HoldNotice hold={event.hold}/>{waitForScores}</>:<AudienceView key={`${data.user.id}:${event.id}`} endpoint={`/api/events/${encodeURIComponent(event.id)}/results`} audience="participant" accountId={data.user.id} siteId={data.siteId}/>}
 </div>;
 const divisions=new Map(shown.filter(r=>r.divisionKey).map(r=>[r.divisionKey,r.entry.division]));
 const filter=divisions.has(division)?division:'';
 const visible=shown.filter(r=>(!filter||r.divisionKey===filter)&&[r.entry.name,r.entry.archerNumber,r.entry.bow].some(value=>String(value).toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())));
 const accepted=rows.filter(r=>r.entry.status==='accepted');
 const unscored=accepted.filter(r=>r.status!=='valid'),unclear=accepted.filter(r=>r.status==='valid'&&r.contextStatus!=='known');
 const unranked=accepted.filter(r=>r.status==='valid'&&r.contextStatus==='known'&&(!r.entry.division||!!round?.classificationPolicy&&r.classificationStatus!=='eligible'));
 const needsReview=unscored.length+unclear.length+unranked.length;
 const blockers=[[unscored.length,'needs complete, agreed scores','need complete, agreed scores'],[unclear.length,'needs its shooting setup checked','need their shooting setup checked'],
  [unranked.length,...(round?.classificationPolicy?['needs a division under this round’s rules','need a division under this round’s rules']:['needs a division','need a division'])]]
  .flatMap(([count,one,many])=>count?[`${count} ${count===1?one:many}.`]:[]);
 const openEvents=onOpen&&(admin||data.hasEventAccess)&&<button className="btn" onClick={()=>onOpen('events')}>Open events</button>;
 return <div className="stack">
  <h1>Results</h1>
  <div className="row">
   {eventField}
   {round&&<Field label="Results round">
    <select value={round.id} onChange={e=>{setRoundId(e.target.value);setDivision('');setSearch('');}}>
     {rounds.map(r=><option value={r.id} key={r.id}>{r.name}</option>)}
    </select>
   </Field>}
   {divisions.size>0&&<Field label="Division filter">
    <select value={filter} onChange={e=>setDivision(e.target.value)}>
     <option value="">All divisions</option>{[...divisions].map(([key,label])=><option key={key} value={key}>{label}</option>)}
    </select>
   </Field>}
   <button className="btn" onClick={()=>void action.run(refresh,'Results refreshed.')} disabled={action.busy}>Refresh</button>
  </div>
  <HoldNotice hold={event.hold}/>
  {pending?.some(r=>r.roundId===round?.id)?waitForScores:round&&preset?<><section className="panel stack">
   <div className="row"><h2>{event.name} · {round.name}</h2><span className="badge">{round.publication?'Published':roundState(round.status)}</span></div>
   <p>{preset.name}{preset.name.includes(preset.ends+' × '+preset.arrowsPerEnd)?'':' · '+preset.ends+' × '+preset.arrowsPerEnd+' arrows'} · {policy==='double'?'Double scoring':'Single record'}</p>
   {round.publication&&<p className="notice">Official round snapshot published {dateTime(round.publication.at)}.</p>}
   {rows.length?<><p className="muted">{entries.length} {entries.length===1?'entry':'entries'} · {receipt?'Last score received '+dateTime(receipt):'No scores yet'}</p>
    <Field label="Find an entry"><input type="search" placeholder="Name, archer number or bow" value={search} onChange={e=>setSearch(e.target.value)}/></Field>
    {visible.length?<ResultsTable rows={visible}/>:<div className="row">
     <p>No matching entries.</p><button className="btn" onClick={()=>{setDivision('');setSearch('');}}>Clear filters</button>
    </div>}
   </>:<div className="row"><p>{admin?'Register archers in Events to see them here.':'No entries for this round yet.'}</p>{openEvents}</div>}
  </section>
  {admin&&<section className="panel stack" aria-label="Official publication">
   <h2>Official publication</h2>
   {!round.publication&&<>
    {!accepted.length&&<p>There are no accepted entries to publish.</p>}
    {needsReview>0&&<><p>{needsReview} {needsReview===1?'entry needs':'entries need'} review before publication.</p><ul>{blockers.map(text=><li key={text}>{text}</li>)}</ul></>}
    {!round.classificationPolicy&&<MissingDivisions key={event.id} missing={needsReview>0} data={data} vault={vault} eventId={event.id} onSaved={async message=>{await refresh();publishing.setMessage(message);}}/>}
   </>}
   <Feedback action={publishing}/>
   <div className="row">
    <button className="btn primary" disabled={publishing.busy||!!round.publication||!accepted.length||needsReview>0} onClick={()=>void publishing.run(()=>post('/api/publish',{eventId:event.id,roundId:round.id}),'Official round snapshot published.')}>Publish official results</button>
    <button className="btn" onClick={()=>download(`results-${event.id}-${round.id}.json`,JSON.stringify({event,round,preset,standings:rows},null,2))}>Download result snapshot</button>
   </div>
  </section>}
  {admin&&<>
   <AudienceSettingsEditor key={`settings:${event.id}`} data={data} event={event} vault={vault} refresh={refresh}/>
   <div className="grid">
    <AudienceLink key={`spectator:${event.id}`} data={data} event={event} audience="spectator" vault={vault} refresh={refresh}/>
    <AudienceLink key={`venue:${event.id}`} data={data} event={event} audience="venue" vault={vault} refresh={refresh}/>
   </div>
  </>}
  </>:<section className="panel event-empty">
   <h2>{round?'No scoring format yet':'No rounds yet'}</h2>
   {admin&&<p>{round?'Choose a format for this round in Events.':'Add a round in Events to start scoring.'}</p>}
   {openEvents}
  </section>}
  <Feedback action={action}/>
 </div>;
}
export function PublicResultsView({token,audience}:{token:string;audience:'spectator'|'venue'}) {return <main><AudienceView key={`${audience}:${token}`} endpoint={`/api/public/${encodeURIComponent(token)}?audience=${audience}`} audience={audience} initialRound={new URLSearchParams(location.search).get('round')??''}/>{audience==='spectator'&&<p className="source-links public"><SourceLinks/></p>}</main>;}
