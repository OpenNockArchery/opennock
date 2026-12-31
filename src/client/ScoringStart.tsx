import {useEffect,useState} from 'react';
import {ShootCodes,type Joined} from './views/ShootCodes';
import {ArrowRight, Flag, ChevronRight, FileSpreadsheet, LockKeyhole, BowArrow, UserRoundPlus, ClipboardList, BookmarkPlus, type LucideIcon} from 'lucide-react';
import {destinationIcons} from './destination-icons';
import {grantAllows} from '../domain/types';
import {holdStateLabels} from './event-hold';
import './Home.css';
import type {Bootstrap,HealthResponse} from '../domain/types';
import {api} from './api';

export type ScoringStartDestination='home'|'score'|'shooting'|'quick'|'setup'|'events'|'people'|'import'|'coaching'|'results'|'health';

type Props={data:Bootstrap;onOpen:(destination:ScoringStartDestination)=>void};

/** The server decides whether this club can take an import. Until it says so, or offline, show nothing. */
function ImportLink({onOpen}:Pick<Props,'onOpen'>){
 const [offered,setOffered]=useState(false);
 useEffect(()=>{
  const request=new AbortController();
  api<HealthResponse>('/api/health',{signal:request.signal}).then(health=>{
   if(!request.signal.aborted)setOffered(health.status!=='limited'&&health.canImport);
  }).catch(()=>{});
  return ()=>request.abort();
 },[]);
 return offered&&<p className="home-import">Moving from another Open Nock site? <button onClick={()=>onOpen('health')}>Import a club</button></p>;
}

export function Home({data,selection,onOpen,onPractice}:Props&{onPractice:(archers:Joined[]|'card')=>void;selection:{eventId?:string;groupId?:string;end?:number}}){
 const admin=data.user.roles.includes('admin'),coach=admin||data.user.roles.includes('coach');
 const empty=admin&&!data.events.length&&!data.people.length&&!data.entries.length;
 const assigned=data.events.filter(e=>data.grants.some(g=>g.eventId===e.id&&g.userId===data.user.id&&g.mode!=='paper'&&!g.revoked&&Date.parse(g.expiresAt)>Date.now()&&grantAllows(g,'score')));
 const current=assigned.find(e=>e.id===selection.eventId),event=current??assigned[0];
 const group=current&&data.groups.find(g=>g.eventId===current.id&&g.id===selection.groupId);
 const shortcut=(label:string,icon:LucideIcon,dest:ScoringStartDestination|'card')=>{
  const Icon=icon;
  return <button onClick={()=>dest==='card'?onPractice('card'):dest==='quick'?onPractice([]):onOpen(dest)}><Icon size={20}/>{label}<ChevronRight size={18}/></button>;
 };
 return <section className="home-page" aria-labelledby="home-title">
  <div className="home-top"><h1 id="home-title">Home</h1>
   <ShootCodes data={data} home onAdd={onPractice}/>
  </div>
  {event&&<section className="home-round">
   <div><h2>{event.name}</h2>{(event.hold||current)&&<p>{event.hold&&<strong>{holdStateLabels[event.hold.state]}</strong>}{event.hold&&current&&' · '}{current&&<>{group?.name&&group.name+' · '}End {selection.end??1}</>}</p>}</div>
   <button className="btn" onClick={()=>onOpen('score')}>{current?'Resume scoring':'Open scoring'} <ArrowRight size={17}/></button>
  </section>}
  <div className={coach?'home-actions':'home-actions home-pair'}>
   <section>
    <h2><LockKeyhole size={18}/>Personal</h2>
    {shortcut('Start quick practice',destinationIcons.quick,'quick')}
    {shortcut('View my shooting',destinationIcons.shooting,'shooting')}
    {shortcut('Save a scorecard',BookmarkPlus,'card')}
   </section>
   <section>
    <h2><Flag size={18}/>Events</h2>
    {admin&&shortcut('Set up a practice',ClipboardList,'setup')}
    {(admin||data.hasEventAccess)&&shortcut('Open events',destinationIcons.events,'events')}
    {shortcut('View results',destinationIcons.results,'results')}
   </section>
   {(admin||coach)&&<section>
    <h2><BowArrow size={18}/>Archers</h2>
    {admin&&shortcut('Add archer',UserRoundPlus,'people')}
    {admin&&shortcut('Import roster',FileSpreadsheet,'import')}
    {coach&&shortcut('Open coaching',destinationIcons.coaching,'coaching')}
   </section>}
  </div>
  {empty&&<ImportLink key={data.siteId+' '+data.generation+' '+data.revision} onOpen={onOpen}/>}
 </section>;
}

export function ScoringStart({data,onOpen}:Props){
 return <section className="panel stack scoring-start">
  <h1>No scoring assignments</h1>
  <div className="row">
   <button className="btn primary" onClick={()=>onOpen('quick')}>Start quick practice</button>
   {data.user.roles.includes('admin')&&<button className="btn" onClick={()=>onOpen('setup')}>Set up a practice</button>}
   <button className="btn" onClick={()=>onOpen('home')}>Back to home</button>
  </div>
 </section>;
}
