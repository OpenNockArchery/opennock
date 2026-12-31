import type {Bootstrap,LaneVisit} from '../domain/types';

type Places=Pick<Bootstrap,'groups'|'lanes'>;
type Position=Pick<LaneVisit,'groupId'|'laneId'|'eventId'>;

/** Use only the group and optional lane recorded for this visit. Looking up
 * the group's current lane would move earlier scores with the group. */
export function shootingPlace(data:Places,visit:Position):string{
 const group=visit.groupId?data.groups.find(g=>g.eventId===visit.eventId&&g.id===visit.groupId)?.name??'Unknown group':null;
 const lane=visit.laneId?data.lanes.find(l=>l.id===visit.laneId)?.name??'Unknown lane':null;
 return [group,lane].filter(Boolean).join(' · ')||'Individual';
}

export function visitChoice(data:Places,visit:LaneVisit):string{
 return [shootingPlace(data,visit),visit.distance+' '+visit.unit,visit.face,visit.sequence?'Visit '+visit.sequence:null]
  .filter(Boolean).join(' · ');
}
