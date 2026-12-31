import {canCheckIn,checkInArchers,checkInCounts} from '../domain/checkin';
import type {EventAction} from '../domain/event-management';
import type {EventOverview} from '../domain/event-overview';
import type {Bootstrap,Event} from '../domain/types';

export interface ReviewChoice {kind:'correction'|'publish'|'submissions';roundId?:string;entryId?:string}
/** Where Preparation opens: the section, the round the link named, and the archers it was about. */
export interface PreparationChoice {part:'rounds'|'tasks'|'groups'|'positions';roundId?:string;entryIds?:string[]}
export type OverviewTarget={section:'registrations'|'check-in'}|{section:'preparation'|'tasks';open:PreparationChoice}|{section:'live';roundId?:string}|{section:'review';review:ReviewChoice};
export interface OverviewItem {id:string;title:string;detail:string;attention:boolean;
 /** null when this person can read the count but not open the section. */
 target:OverviewTarget|null}
const count=(n:number,one:string,many=one+'s')=>n+' '+(n===1?one:many);

/** Check-in readiness for the archers this person can check in. */
export function checkInItem(data:Pick<Bootstrap,'events'|'entries'|'arrivals'|'grants'|'user'>,eventId:string):OverviewItem|null{
 const event=data.events.find(row=>row.id===eventId);if(!event)return null;
 const archers=checkInArchers(event,data.entries.filter(entry=>entry.eventId===eventId&&canCheckIn(data.user,entry,data.grants)),data.arrivals);
 const {total,ready}=checkInCounts(archers);if(!total)return null;
 const begun=event.status==='active'||archers.some(row=>row.arrival?.arrived);
 const open=!['review','closed','published'].includes(event.status);
 const needed=event.checkIn?.required?ready<total:archers.some(row=>row.status==='attention');
 return {id:'check-in',title:'Check-in',detail:`${ready} of ${total} ready`+(event.checkIn?.required?'':' · Optional'),attention:begun&&open&&needed,target:{section:'check-in'}};
}
export function overviewItems(overview:EventOverview,actions:readonly EventAction[],eventStatus:Event['status']):OverviewItem[]{
 const items:OverviewItem[]=[],can=(action:EventAction)=>actions.includes(action),locked=['closed','published'].includes(eventStatus);
 const add=(id:string,title:string,detail:string,attention:boolean,target:OverviewTarget|null)=>items.push({id,title,detail,attention,target});
 const {registrations,groups,scorers=[],scoring,publication=[],lateScores}=overview;
 if(registrations)add('registrations','Registrations',registrations.waiting?registrations.waiting+' waiting':'None waiting',registrations.waiting>0,{section:'registrations'});
 if(groups){
  const loose=groups.groups>0&&groups.ungrouped>0;
  add('groups','Groups',!groups.archers?'No archers yet':!groups.groups?'No groups yet':
   loose?count(groups.ungrouped,'archer has','archers have')+' no group':count(groups.archers,'archer')+' in '+count(groups.groups,'group'),loose&&!locked,can('prepare')?{section:'preparation',open:{part:'groups'}}:null);
 }
 // Name the round only when there is more than one to tell apart.
 const named=new Set([...scorers,...(scoring?.rounds??[]),...publication].map(round=>round.roundId)).size>1;
 const title=(label:string,round:{name:string})=>named?label+' · '+round.name:label;
 const cards=(roundId:string)=>scoring?.rounds.find(round=>round.roundId===roundId)?.cards;
 const complete=(roundId:string)=>{const row=cards(roundId);return !!row&&row.total>0&&row.finished===row.total&&!row.review&&!row.assignment;};
 for(const round of scorers){
  if(!round.archers)continue;
  const names=round.names.join(', ')+(round.missing>round.names.length?' and '+(round.missing-round.names.length)+' more':'');
  add('scorers:'+round.roundId,title('Scorers',round),round.missing?`${names} ${round.missing===1?'needs':'need'} a scorer`:'Every archer has a scorer',round.missing>0&&!locked&&!complete(round.roundId),{section:'tasks',open:{part:'tasks',roundId:round.roundId}});
 }
 for(const {roundId,cards:row,...round} of scoring?.rounds??[]){
  const place:OverviewTarget=can('monitor')?{section:'live',roundId}:{section:'review',review:{kind:'correction',roundId}};
  if(!row){add('scoring:'+roundId,title('Scoring',round),'Too many scores to summarize here',false,place);continue;}
  add('scoring:'+roundId,title('Scoring',round),!row.total?'No archers yet':!row.started?'No scores yet':`${row.finished} of ${count(row.total,'scorecard')} complete`,false,place);
  add('review:'+roundId,title('Score review',round),row.review?count(row.review,'scorecard needs','scorecards need')+' review':'Nothing to review',row.review>0,
   can('correct')?{section:'review',review:{kind:'correction',roundId,...(row.reviewEntryId?{entryId:row.reviewEntryId}:{})}}:place);
  if(row.assignment)add('assignment:'+roundId,title('Positions',round),count(row.assignment,'archer’s position needs','archers’ positions need')+' checking',true,
   can('prepare')?{section:'preparation',open:{part:'positions',roundId,...(row.assignmentEntryIds?{entryIds:row.assignmentEntryIds}:{})}}:place);
 }
 if(scoring&&!scoring.rounds.length&&!publication.some(round=>round.published))add('scoring','Scoring','No round open yet',false,can('prepare')?{section:'preparation',open:{part:'rounds'}}:can('monitor')?{section:'live'}:{section:'review',review:{kind:'correction'}});
 if(lateScores)add('late-scores','Unaccepted scores',lateScores.waiting+(lateScores.more?' or more':'')+' waiting',true,{section:'review',review:{kind:'submissions'}});
 for(const round of publication.filter(round=>!round.published)){
  const ready=complete(round.roundId),closed=round.status==='closed';
  add('publication:'+round.roundId,title('Results',round),ready?'Ready to review and publish':'Not published',ready||closed,{section:'review',review:{kind:'publish',roundId:round.roundId}});
 }
 const published=publication.filter(round=>round.published);
 if(published.length)add('published',published.length===1?title('Results',published[0]):'Results',published.length===1?'Published':count(published.length,'round')+' published',false,
  {section:'review',review:{kind:'publish',...(published.length===1?{roundId:published[0].roundId}:{})}});
 return items;
}
/** False when part of the event was not counted, so the page never claims
 * that nothing needs attention from an incomplete check. */
export const overviewComplete=(overview:EventOverview)=>!overview.scoring||!overview.scoring.more&&overview.scoring.rounds.every(round=>round.cards);
