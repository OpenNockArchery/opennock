import {isClassificationDate} from './classification';
import {evaluateGoal,progressRecords,type Goal,type ProgressRecord,type ProgressSetup} from './coaching';
import {roundIdOf,type Bootstrap,type Person} from './types';

export type SeasonSelection={from:string;through:string;mode:'all'|'double';setup:string};
export type SeasonRound=ProgressRecord&{achievement:NonNullable<ProgressRecord['achievement']>;occurredOn:string;setup:ProgressSetup;format:NonNullable<ProgressRecord['format']>};
export function isSeasonRound(row:ProgressRecord):row is SeasonRound{
 return !!row.achievement&&!!row.setup&&!!row.format&&!!row.occurredOn;
}
export type ReviewTarget={archerId:string;entryId:string;roundId:string;end:number};

// Visibility in the scoring roster by itself never confers progress access.
export function progressAccess(data:Bootstrap,person:Person){
 const {roles,id}=data.user;
 return roles.includes('admin')||roles.includes('coach')&&(
  person.coachIds.includes(id)||data.cohorts.some(c=>c.coachIds.includes(id)&&c.archerIds.includes(person.id))
 )||roles.includes('participant')&&person.guardianIds.includes(id);
}
export function progressRestricted(data:Bootstrap,personId:string){
 const ids=new Set(data.entries.filter(e=>e.archerId===personId).map(e=>e.id));
 return !!data.coachingRestrictions?.some(r=>ids.has(r.entryId));
}
export function contextId(c:ProgressSetup){
 return JSON.stringify([c.presetId,c.presetVersion,c.bow,c.distance,c.unit,c.face]);
}
export function seasonHistory(data:Bootstrap,archerId:string){
 const person=data.people.find(p=>p.id===archerId);
 if(!person||!progressAccess(data,person)||progressRestricted(data,archerId))return null;
 const rows=progressRecords(data,archerId).sort((a,b)=>(a.occurredOn??'').localeCompare(b.occurredOn??'')||a.id.localeCompare(b.id));
 const order={score:0,activity:1,process:2};
 const goals=data.goals.filter(g=>g.archerId===archerId)
  .sort((a,b)=>order[a.type]-order[b.type]||a.due.localeCompare(b.due)||a.id.localeCompare(b.id));
 const years=new Set<number>([new Date().getFullYear()]);
 for(const r of rows)if(r.occurredOn)years.add(Number(r.occurredOn.slice(0,4)));
 for(const goal of goals)for(const date of [goal.startsOn,goal.due])if(date&&isClassificationDate(date))years.add(Number(date.slice(0,4)));
 return {person,rows,goals,years:[...years].sort((a,b)=>b-a)};
}
export type SeasonHistory=NonNullable<ReturnType<typeof seasonHistory>>;
export function yearRange(year:number){
 const y=String(year).padStart(4,'0');
 return {from:y+'-01-01',through:y+'-12-31'};
}
export function initialSeason(history:SeasonHistory):SeasonSelection{
 const latest=history.rows.at(-1)?.occurredOn;
 return {...yearRange(latest?Number(latest.slice(0,4)):new Date().getFullYear()),mode:'all',setup:''};
}
export function validSeason(s:SeasonSelection){
 return !!s&&isClassificationDate(s.from)&&isClassificationDate(s.through)&&s.from<=s.through
  &&(s.mode==='all'||s.mode==='double')&&typeof s.setup==='string';
}

function matchGoal(g:Goal,choice:SeasonSelection,key:string){
 if(!g.startsOn||g.startsOn>choice.through||g.due<choice.from)return false;
 return g.type!=='score'||!!g.criteria&&(!key||contextId(g.criteria)===key);
}

/** Filters never change a declared target, dates or evidence units. A double-only
 * preview shows a subset of eligible score evidence. Activity is independent. */
export function selectSeason(data:Bootstrap,history:SeasonHistory,choice:SeasonSelection){
 if(!validSeason(choice))return null;
 const rows=history.rows.filter(r=>r.occurredOn&&r.occurredOn>=choice.from&&r.occurredOn<=choice.through);
 const contexts=new Map<string,{setup:ProgressSetup;format:NonNullable<ProgressRecord['format']>}>();
 for(const r of rows)if(r.setup&&r.format)contexts.set(contextId(r.setup),{setup:r.setup,format:r.format});
 const latest=[...rows].reverse().find(r=>r.achievement&&r.setup)??[...rows].reverse().find(r=>r.setup);
 const key=choice.setup||(latest?.setup?contextId(latest.setup):'');
 const inSetup=rows.filter(r=>r.setup&&contextId(r.setup)===key);
 const included=inSetup.filter((r):r is SeasonRound=>isSeasonRound(r)&&(choice.mode==='all'||r.policy==='double'));
 const best=included.reduce<SeasonRound|null>((prev,row)=>!prev||row.achievement.value>prev.achievement.value?row:prev,null);
 const last=included.at(-1);
 const doubleIds=new Set(history.rows.filter(r=>r.policy==='double'&&r.achievement).map(r=>r.id));
 const goals=history.goals.filter(g=>matchGoal(g,choice,key)).map(goal=>{
  const progress=evaluateGoal(goal,data);
  const preview=choice.mode==='double'&&goal.type==='score'&&!goal.criteria?.doubleOnly;
  const values=progress.included.filter(r=>!preview||doubleIds.has(r.id)).map(r=>r.value);
  const value=preview?(values.length?Math.max(...values):null):progress.value;
  return {goal,value,preview,count:values.length};
 });
 const references=new Set(inSetup.filter(r=>choice.mode==='all'||r.policy==='double').map(r=>r.id));
 const note=data.notes.filter(n=>references.has(JSON.stringify([n.eventId,roundIdOf(n),n.entryId])))
  .sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||b.id.localeCompare(a.id))[0];
 const excluded=[...rows.filter(r=>!r.setup||contextId(r.setup)===key).flatMap(row=>{
  const reason=row.reason??(choice.mode==='double'&&row.policy!=='double'?'Single record outside the double-only filter.':null);
  return reason?[{row,reason}]:[];
 }),...history.rows.filter(r=>!r.occurredOn).map(row=>({row,reason:row.reason??'Activity date unavailable.'}))];
 return {contexts,key,context:contexts.get(key),included,best,last,goals,note,excluded};
}
export type SeasonReport=NonNullable<ReturnType<typeof selectSeason>>;
