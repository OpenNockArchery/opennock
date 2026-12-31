import type {EntryResult} from '../domain/scoring';
import type {Entry,Event,Person,Round} from '../domain/types';
import type {ActivityEnvironment} from '../domain/coaching';

/** Wording for stored states. The stored values, API and exports keep their own names. */
const events:Record<Event['status'],string>={draft:'Draft',active:'In progress',review:'In review',published:'Published',closed:'Closed'};
const rounds:Record<Round['status'],string>={draft:'Draft',open:'Open',closed:'Closed'};
const entries:Record<Entry['status'],string>={
 accepted:'Accepted',withdrawn:'Withdrawn',dns:'Did not start',dnf:'Did not finish',disqualified:'Disqualified'
};
const results:Record<EntryResult['status'],string>={
 unscored:'No scores',partial:'In progress',awaiting:'Awaiting second record',disputed:'Disputed',valid:'Complete',invalid:'Needs review'
};
const activities:Record<ActivityEnvironment,string>={practice:'Practice',competition:'Competition',unknown:'Activity type unknown'};
// A newer server can send a state this app does not know yet. Show it as it is.
const label=(labels:Record<string,string>)=>(value:string)=>Object.hasOwn(labels,value)?labels[value]:value;

export const eventState=label(events);
export const roundState=label(rounds);
export const entryState=label(entries);
export const resultState=label(results);
export const activityType=label(activities);

function calendar(date:string,options:Intl.DateTimeFormatOptions){
 const day=new Date(date+'T12:00:00Z');
 return Number.isNaN(day.getTime())?date:day.toLocaleDateString(undefined,{...options,timeZone:'UTC'});
}
/** A stored calendar date, in the reader's own format. It never shifts with the time zone. */
export const calendarDate=(date:string)=>calendar(date,{month:'short',day:'numeric',year:'numeric'});
export const shortDate=(date:string)=>calendar(date,{month:'short',day:'numeric'});

/** A score total is a whole number unless the scoring format has part points. Averages keep their decimals. */
export const scoreTotal=(value:number,precision:number)=>Number.isInteger(value)?String(value):value.toFixed(precision);

type NamedArcher=Pick<Person,'id'|'name'>&Partial<Pick<Person,'bowTypes'>>;
/** Archer names for a list. Only people who share a name get more: their bows, then their numbers. */
export function archerNames(people:readonly NamedArcher[],entries:readonly Pick<Entry,'archerId'|'archerNumber'>[]=[]):Map<string,string>{
 const labels=new Map(people.map(person=>[person.id,person.name]));
 const shared=()=>{
  const seen=new Map<string,number>();
  for(const label of labels.values())seen.set(label,(seen.get(label)??0)+1);
  return people.filter(person=>seen.get(labels.get(person.id)!)!>1);
 };
 const numbers=(person:NamedArcher)=>[...new Set(entries.filter(entry=>entry.archerId===person.id).map(entry=>'#'+entry.archerNumber))];
 for(const detail of [(person:NamedArcher)=>person.bowTypes??[],numbers])
  for(const person of shared()){const words=detail(person).join(', ');if(words)labels.set(person.id,labels.get(person.id)+' · '+words);}
 // Nothing else tells them apart, so number them.
 const counts=new Map<string,number>();
 for(const person of shared()){const label=labels.get(person.id)!,count=(counts.get(label)??0)+1;counts.set(label,count);if(count>1)labels.set(person.id,label+' ('+count+')');}
 return labels;
}

/** Explains why a partly shot end is missing from a count of finished ends. */
export function startedEnd(row:{completeEnds:number;lastRecordedEnd:number|null;lastEndStatus:string|null}){
 return row.lastRecordedEnd!==null&&row.lastRecordedEnd>row.completeEnds&&!['valid','disputed','invalid',null].includes(row.lastEndStatus)
  ?'End '+row.lastRecordedEnd+' started':'';
}
/** Who can read a note, besides administrators. */
export const noteReaders=(note:{side?:'archer'|'coach';shared?:true})=>note.side==='archer'?'Shared with coaches':note.shared?'Shared with archer':'Private';
