import type {FieldDefinition,ProfileFieldValue} from '../domain/classification';
import type {PublicationSummary} from '../domain/publications';
import {roundPolicy,roundPreset,roundsForEvent} from '../domain/rounds';
import {displayStandings,standings,validateScore,type EndResult,type EntryResult,type Standing} from '../domain/scoring';
import {hasShootingOrder} from '../domain/sorted-import';
import {roundIdOf,type Bootstrap,type Entry,type Event,type Person,type Preset,type Round,type ScoreEnd} from '../domain/types';
import {csv,type ArchiveFile} from './archive';
import {eventStanding} from './event-hold';
import {entryState,roundState} from './labels';

type Publication={id:string;at:string;results:(Standing|PublicationSummary)[]};
/** The current records in a club export. Deleted ones are never in here. */
export type ClubCollections=Pick<Bootstrap,'people'|'events'|'rounds'|'presets'|'entries'|'scores'|'laneVisits'|'classificationSchemes'|'classificationAssignments'|'fieldDefinitions'|'profileFieldValues'>&{publications?:Publication[]};
type Cell=string|number|boolean|null|undefined;
type ClubRound={event:Event;round:Round;preset?:Preset;scores:ScoreEnd[];rows:Standing[];double:boolean};

// Older phones don’t have Map.groupBy.
function groupBy<T>(items:readonly T[],key:(item:T)=>string){
 const groups=new Map<string,T[]>();
 for(const item of items){const id=key(item),group=groups.get(id);if(group)group.push(item);else groups.set(id,[item]);}
 return groups;
}
const yes=(value:boolean)=>value?'Yes':'No';
const known=(row:Pick<EntryResult,'ends'>)=>row.ends.some(end=>end.score?.marks.some(mark=>mark.symbol!==''&&mark.symbol!=='?'));

/** Two columns can’t share a name, or a spreadsheet can’t tell them apart. */
function columns(names:string[]){
 const seen=new Map<string,number>();
 return names.map(name=>{const count=(seen.get(name)??0)+1;seen.set(name,count);return count>1?`${name} (${count})`:name;});
}

function rounds(data:ClubCollections):ClubRound[]{
 const byRound=groupBy(data.scores,score=>JSON.stringify([score.eventId,roundIdOf(score)]));
 const byEvent=groupBy(data.entries,entry=>entry.eventId),visits=groupBy(data.laneVisits??[],visit=>visit.eventId);
 return [...data.events].sort((a,b)=>a.date.localeCompare(b.date)||a.name.localeCompare(b.name)||a.id.localeCompare(b.id)).flatMap(event=>
  roundsForEvent(data,event).map(round=>{
   const preset=roundPreset(data,round),entries=byEvent.get(event.id)??[],scores=byRound.get(JSON.stringify([event.id,round.id]))??[];
   const setup={round,assignments:data.classificationAssignments??[],schemes:data.classificationSchemes??[]},policy=roundPolicy(round),lanes=visits.get(event.id)??[];
   // The same rows as the Results page.
   const rows=preset?displayStandings(standings(entries,scores,preset,policy,round.id,lanes,setup),entries,scores,lanes,round.id,setup):[];
   return {event,round,preset,scores,rows,double:policy==='double'};
  }));
}

function fieldText(field:FieldDefinition|undefined,value:ProfileFieldValue['value']):Cell{
 if(value===null||value===undefined)return '';
 if(typeof value==='boolean')return yes(value);
 return field?.type==='choice'?field.options.find(option=>option.id===value)?.label??String(value):value;
}
function archers(data:ClubCollections):ArchiveFile{
 const people=[...data.people].sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
 const extra=[...new Set(people.flatMap(person=>Object.keys(person.fields??{})))].sort();
 const definitions=data.fieldDefinitions??[],values=new Map<string,ProfileFieldValue>();
 for(const value of data.profileFieldValues??[]){
  const key=JSON.stringify([value.personId,value.fieldId]),current=values.get(key);
  if(!current||value.fieldVersion>current.fieldVersion||value.fieldVersion===current.fieldVersion&&value.at>current.at)values.set(key,value);
 }
 const fields=[...new Set([...values.values()].map(value=>value.fieldId))].map(id=>
  ({id,name:definitions.filter(field=>field.id===id).sort((a,b)=>b.version-a.version)[0]?.name??id})).sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id));
 const entered=groupBy(data.entries,entry=>entry.archerId);
 return {path:'spreadsheets/archers.csv',body:csv(columns(['Archer','Member ID','Bows','Events entered',...extra,...fields.map(field=>field.name),'Archer ID']),people.map((person:Person)=>
  [person.name,person.externalId,person.bowTypes?.join(', '),new Set(entered.get(person.id)?.map(entry=>entry.eventId)).size,...extra.map(key=>person.fields?.[key]),
   ...fields.map(({id})=>{const value=values.get(JSON.stringify([person.id,id]));return value&&fieldText(definitions.find(field=>field.id===id&&field.version===value.fieldVersion),value.value);}),person.id]))};
}

function events(all:ClubRound[],data:ClubCollections):ArchiveFile{
 return {path:'spreadsheets/events.csv',body:csv(['Event','Date','Time zone','Event status','Round','Round status','Results','Scoring format','Ends','Arrows in an end','Distance','Unit','Target face','Records for each end','Archers entered','Event ID','Round ID'],
  all.map(({event,round,preset,double})=>[event.name,event.date,event.timezone,eventStanding(event),round.name,roundState(round.status),round.publication?'Published '+round.publication.at.slice(0,10):'Not published',
   preset?.name,preset?.ends,preset?.arrowsPerEnd,preset?.distance,preset?.unit,preset?.face,double?2:1,data.entries.filter(entry=>entry.eventId===event.id).length,event.id,round.id]))};
}

/** Whether one end can be relied on. Uses the same comparison as the Results page. */
function endStatus(score:ScoreEnd,preset:Preset|undefined,end:EndResult|undefined){
 if(!preset||!end||end.comparison.status==='invalid')return 'Needs review';
 const checked=validateScore(score,preset);
 if(!checked.valid)return 'Needs review';
 if(end.comparison.status==='disputed')return 'Disputed';
 if(!checked.complete)return 'Incomplete';
 if(end.comparison.status==='awaiting')return end.partner?'Waiting for a check':'Waiting for the second record';
 return 'Complete';
}
function scores(all:ClubRound[],entries:Map<string,Entry>):ArchiveFile{
 const across=all.reduce((most,{preset,scores})=>scores.reduce((count,score)=>Math.max(count,score.marks.length),Math.max(most,scores.length?preset?.arrowsPerEnd??0:0)),0);
 const rows=all.flatMap(({event,round,preset,scores,rows,double})=>{
  const standing=new Map(rows.map(row=>[row.entryId,row])),place=new Map(rows.map((row,i)=>[row.entryId,i]));
  const sharing=groupBy(scores,score=>JSON.stringify([score.entryId,score.end]));
  return [...scores].sort((a,b)=>(place.get(a.entryId)??Infinity)-(place.get(b.entryId)??Infinity)||a.entryId.localeCompare(b.entryId)||a.end-b.end||a.slot.localeCompare(b.slot)||a.id.localeCompare(b.id)).map((score):Cell[]=>{
   const row=standing.get(score.entryId),entry=row?.entry??entries.get(score.entryId),checked=preset&&validateScore(score,preset);
   const two=double||sharing.get(JSON.stringify([score.entryId,score.end]))!.length>1;
   return [event.name,event.date,round.name,entry?.name,entry?.archerNumber,entry?.bow,entry?.division,score.end,two?score.slot:'',
    // A blank arrow wasn’t entered. It’s never a miss or a zero.
    ...Array.from({length:across},(_,i)=>score.marks[i]?.symbol),
    checked?.knownCount?checked.total:null,endStatus(score,preset,row?.ends.find(end=>end.end===score.end)),
    score.sortedImport?'Sorted by value':hasShootingOrder(score)?'As shot':'As entered',score.keeperName,score.source==='paper'?'Paper':'Digital',score.writtenTotal,score.receivedAt,score.revision,
    event.id,round.id,score.entryId,score.id];
  });
 });
 return {path:'spreadsheets/scores.csv',body:csv(['Event','Date','Round','Archer','Archer number','Bow','Division','End','Record',...Array.from({length:across},(_,i)=>`Arrow ${i+1}`),
  'End total','End status','Arrow order','Scorekeeper','Source','Total written on card','Received','Version','Event ID','Round ID','Entry ID','Record ID'],rows)};
}

const unofficial:Record<EntryResult['status'],string>={unscored:'No scores',partial:'Unofficial, incomplete',awaiting:'Unofficial, waiting for the second record or a check',
 disputed:'Unofficial, disputed',invalid:'Unofficial, needs review',valid:'Unofficial'};
function results(all:ClubRound[],data:ClubCollections):ArchiveFile{
 const publications=new Map(data.publications?.map(item=>[item.id,item]));
 const rows=all.flatMap(({event,round,preset,rows,scores})=>{
  if(round.status==='draft'&&!scores.length)return [];
  const publication=round.publication&&publications.get(round.publication.snapshotId),frozen=new Map(publication?.results.map(row=>[row.entryId,row]));
  return rows.map((row):Cell[]=>{
   const published=frozen.get(row.entryId),{entry}=row;
   // Only a published, accepted and visible result is ever called official.
   const official=published?.entry.status==='accepted'&&published.status==='valid'&&!('visibility' in published&&published.visibility.withheld)?published:undefined;
   const total=known(row)?row.total:null;
   const notes=[row.contextReason,official&&total!==official.total?'The scores have changed since this was published.':'',round.publication&&!publication?'The published results are missing.':''];
   return [event.name,event.date,eventStanding(event),round.name,entry.name,entry.archerNumber,entry.bow,entry.division,entry.distance||null,entry.unit??preset?.unit,entry.face??preset?.face,entryState(entry.status),
    official?'Official':unofficial[row.status],official?.total,official?.rank,official?.rank?yes(official.tied):'',total,row.rank,row.completeEnds,preset?.ends,notes.filter(Boolean).join(' '),
    official&&publication?publication.at:'',event.id,round.id,row.entryId];
  });
 });
 return {path:'spreadsheets/results.csv',body:csv(['Event','Date','Event status','Round','Archer','Archer number','Bow','Division','Distance','Unit','Target face','Archer status',
  'Result','Official total','Official place','Official tie','Current total','Current place (unofficial)','Ends complete','Ends in round','Note','Published','Event ID','Round ID','Entry ID'],rows)};
}

export function clubSpreadsheets(data:ClubCollections):ArchiveFile[]{
 const all=rounds(data);
 return [archers(data),events(all,data),scores(all,new Map(data.entries.map(entry=>[entry.id,entry]))),results(all,data)];
}
