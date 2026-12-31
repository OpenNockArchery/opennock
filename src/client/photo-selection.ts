import {assignmentAt} from '../domain/assignments';
import {photoVisitBounds,resolvePhotoContext,type PhotoContext} from '../domain/photo-evidence';
import {assignmentActive,canScoreEntry} from '../domain/scoring-assignments';
import {grantAllows,roundIdOf,type Bootstrap,type Entry,type LaneVisit} from '../domain/types';

export type PhotoChoice={mode:PhotoContext['kind'];end:string;place:string;ids:string[]};
export const emptyPhotoChoice=(mode:PhotoChoice['mode']='end'):PhotoChoice=>({mode,end:'1',place:'',ids:[]});
type Place={id:string;name:string};
type PersonAtEnd={visit:LaneVisit;entry:Entry};
type Shared={place:Place;members:PersonAtEnd[]};

export function photoEntryDetail(entry:Entry,visit?:LaneVisit){
 const {archerNumber,bow}=visit?.setup??entry;
 return [archerNumber&&'#'+archerNumber,bow].filter(Boolean).join(' · ');
}

export function photoEntryName(entries:readonly Entry[],eventId:string,entryId:string,visit?:LaneVisit){
 const entry=entries.find(e=>e.id===entryId&&e.eventId===eventId);
 if(!entry)return 'Archer';
 const sameName=entries.some(e=>e.id!==entry.id&&e.eventId===eventId&&e.name===entry.name);
 return sameName?[entry.name,photoEntryDetail(entry,visit)].filter(Boolean).join(' · '):entry.name;
}

function sharedChoices(people:PersonAtEnd[],places:Place[],key:'groupId'|'laneId'):Shared[]{
 const byPlace=new Map<string,PersonAtEnd[]>();
 for(const person of people){
  const id=person.visit[key];if(!id)continue;
  const list=byPlace.get(id)??[];
  list.push(person);byPlace.set(id,list);
 }
 return places.flatMap(place=>{
  const members=byPlace.get(place.id);
  return members&&members.length>=2?[{place,members}]:[];
 }).sort((a,b)=>a.place.name.localeCompare(b.place.name,undefined,{numeric:true}));
}

/** Keep the actual assignment ID for every ticked name. A refresh that
 * changes one of them must never quietly reduce or replace the selection. */
export function photoOptions(data:Bootstrap,eventId:string,roundId:string,maxEnd:number,choice:PhotoChoice,now=Date.now()){
 const {mode,ids,place}=choice,end=Number(choice.end);
 const validEnd=Number.isSafeInteger(end)&&end>=1&&end<=maxEnd;
 const grants=data.grants.filter(g=>g.userId===data.user.id&&g.eventId===eventId&&roundIdOf(g)===roundId&&
  assignmentActive(g,now)&&grantAllows(g,'score'));
 const unrestricted=data.user.roles.includes('admin')&&!grants.length;
 const entries=data.entries.filter(e=>e.eventId===eventId&&(unrestricted||grants.some(g=>canScoreEntry(g,e.id,data.grants,now))));
 entries.sort((a,b)=>a.archerNumber.localeCompare(b.archerNumber,undefined,{numeric:true})||a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
 const byId=new Map(entries.map(e=>[e.id,e]));
 const history=new Map<string,LaneVisit[]>(),visits:PersonAtEnd[]=[],eligible:PersonAtEnd[]=[];
 for(const visit of data.laneVisits){
  const entry=byId.get(visit.entryId);
  if(visit.eventId!==eventId||roundIdOf(visit)!==roundId||!entry)continue;
  const list=history.get(entry.id)??[];
  list.push(visit);history.set(entry.id,list);
 }
 const atEnd:PersonAtEnd[]=[];
 for(const entry of entries){
  const laneVisits=history.get(entry.id)??[];
  const current=validEnd?assignmentAt({laneVisits},{eventId,roundId,entryId:entry.id,end}):undefined;
  if(current?.status==='resolved')atEnd.push({entry,visit:current.visit});
  for(const visit of laneVisits){
   if(visit.kind==='assignment'||visit.supersededAt)continue;
   const bounds=photoVisitBounds({laneVisits},visit,maxEnd);
   if(!bounds)continue;
   visits.push({entry,visit});
   if(bounds[0]<=end&&end<=bounds[1]&&current?.status==='resolved'&&current.visit.id===visit.id)eligible.push({entry,visit});
  }
 }
 const groups=sharedChoices(atEnd,data.groups.filter(g=>g.eventId===eventId),'groupId');
 const targets=sharedChoices(eligible,data.lanes,'laneId');
 const choices=mode==='group'?groups:targets;
 const members=choices.find(item=>item.place.id===place)?.members??[];
 const stale=(mode==='group'||mode==='target')&&ids.some(id=>!members.some(person=>person.visit.id===id));
 let context:PhotoContext|undefined;
 if(mode==='end'&&validEnd&&byId.has(place))context={kind:'end',entryId:place,end};
 if(mode==='visit'&&visits.some(value=>value.visit.id===place))context={kind:'visit',visitId:place};
 if(!stale&&ids.length>=2&&ids.length<=100&&validEnd){
  if(mode==='group')context={kind:'group',groupId:place,end,assignmentIds:ids};
  if(mode==='target')context={kind:'target',laneId:place,end,visitIds:ids};
 }
 if(context&&!resolvePhotoContext(context,{eventId,roundId},data))context=undefined;
 // A group can first shoot together later in the round. Intersect their
 // actual ranges, so sequential users of a lane never create a shared target.
 function pairInRound(key:'groupId'|'laneId',places:Place[]){
  const allowed=new Set(places.map(place=>place.id));
  const ranges:{id:string;start:number;last:number}[]=[];
  for(const [entryId,laneVisits] of history){
   for(const v of laneVisits){
    const id=v[key];
    if(!id||!allowed.has(id)||v.supersededAt||key==='laneId'&&v.kind==='assignment')continue;
    const next=laneVisits.find(other=>other.previousVisitId===v.id);
    const last=Math.min(v.lastEnd??maxEnd,next?next.firstEnd-1:maxEnd);
    if(v.firstEnd>last||key==='laneId'&&!photoVisitBounds({laneVisits},v,maxEnd))continue;
    const effective=assignmentAt({laneVisits},{entryId,eventId,roundId,end:v.firstEnd});
    if(effective.status==='resolved'&&effective.visit.id===v.id)ranges.push({id,start:v.firstEnd,last});
   }
  }
  const through=new Map<string,number>();
  for(const {id,start,last} of ranges.sort((a,b)=>a.start-b.start)){
   if((through.get(id)??0)>=start)return true;
   through.set(id,last);
  }
  return false;
 }
 const groupPossible=groups.length>0||pairInRound('groupId',data.groups.filter(g=>g.eventId===eventId));
 const targetPossible=targets.length>0||pairInRound('laneId',data.lanes);
 return {entries,visits,choices,members,groupPossible,targetPossible,stale,validEnd,context};
}
