import {z} from 'zod';
import type {Bootstrap,Evidence,LaneVisit} from './types';
import {roundIdOf} from './types';
import {findRound,roundPreset} from './rounds';
import {assignmentAt} from './assignments';

const key=z.string().min(1).max(100);
const sharedIds=z.array(key).min(2).max(100).refine(ids=>new Set(ids).size===ids.length);
export const photoContextSchema=z.discriminatedUnion('kind',[
 z.object({kind:z.literal('end'),entryId:key,end:z.number().int().positive().max(1000),visitId:key.optional()}).strict(),
 z.object({kind:z.literal('visit'),visitId:key}).strict(),
 z.object({kind:z.literal('target'),laneId:key,end:z.number().int().positive().max(1000),visitIds:sharedIds}).strict(),
 z.object({kind:z.literal('group'),groupId:key,end:z.number().int().positive().max(1000),assignmentIds:sharedIds}).strict(),
]);
export type PhotoContext=z.infer<typeof photoContextSchema>;
export interface PhotoSubject {entryId:string;firstEnd:number;lastEnd:number}
export type PhotoContextData=Pick<Bootstrap,'events'|'rounds'|'presets'|'entries'|'laneVisits'|'lanes'>&Partial<Pick<Bootstrap,'groups'>>;

function scopedVisit(data:PhotoContextData,visitId:string,eventId:string,roundId:string){
 const visit=data.laneVisits.find(value=>value.id===visitId);
 if(!visit||visit.eventId!==eventId||roundIdOf(visit)!==roundId)return undefined;
 // A prepared starting assignment is not evidence of an actual shooting visit.
 if(visit.kind==='assignment')return undefined;
 const entry=data.entries.find(value=>value.id===visit.entryId&&value.eventId===eventId);
 return entry?visit:undefined;
}
/** Effective historical interval, capped by a recorded successor movement. */
export function photoVisitBounds(data:Pick<PhotoContextData,'laneVisits'>,visit:LaneVisit,maxEnd:number):[number,number]|null{
 const first=visit.firstEnd;
 if(!Number.isSafeInteger(first)||first<1||!Number.isSafeInteger(maxEnd)||maxEnd<first)return null;
 let last=visit.lastEnd??maxEnd;
 if(!Number.isSafeInteger(last)||last<first||last>maxEnd)return null;
 const children=data.laneVisits.filter(candidate=>candidate.previousVisitId===visit.id);
 if(children.length>1)return null;
 if(children.length===1){
  const child=children[0];
  if(child.eventId!==visit.eventId||roundIdOf(child)!==roundIdOf(visit)||child.entryId!==visit.entryId||!Number.isSafeInteger(child.firstEnd)||child.firstEnd<=first||child.firstEnd>maxEnd)return null;
  const sequence=visit.sequence,childSequence=child.sequence;
  const followsLegacyPredecessor=sequence===undefined&&childSequence===1;
  const followsSequencedPredecessor=Number.isSafeInteger(sequence)&&Number.isSafeInteger(childSequence)&&childSequence===sequence!+1;
  if(!followsLegacyPredecessor&&!followsSequencedPredecessor)return null;
  last=Math.min(last,child.firstEnd-1);
 }
 return first<=last?[first,last]:null;
}

/** Resolve a submitted association against current event, pinned rules and visit history. */
export function resolvePhotoContext(context:PhotoContext,event:{eventId:string;roundId:string},data:PhotoContextData){
 return resolveSubjects(context,event,data,'upload');
}
function resolveSubjects(context:PhotoContext,event:{eventId:string;roundId:string},data:PhotoContextData,mode:'upload'|'saved'):PhotoSubject[]|null{
 const parsed=photoContextSchema.safeParse(context);if(!parsed.success)return null;
 const round=findRound(data,{eventId:event.eventId,roundId:event.roundId}),preset=round&&roundPreset(data,round);
 if(!data.events.some(value=>value.id===event.eventId)||!round||round.eventId!==event.eventId||!preset)return null;
 if(parsed.data.kind==='end'){
  const value=parsed.data,entry=data.entries.find(item=>item.id===value.entryId&&item.eventId===event.eventId);
  if(!entry||value.end>preset.ends)return null;
  if(value.visitId){const visit=scopedVisit(data,value.visitId,event.eventId,event.roundId),bounds=visit&&photoVisitBounds(data,visit,preset.ends);if(!visit||visit.entryId!==entry.id||!bounds||value.end<bounds[0]||value.end>bounds[1])return null;}
  return [{entryId:entry.id,firstEnd:value.end,lastEnd:value.end}];
 }
 if(parsed.data.kind==='visit'){
  const visit=scopedVisit(data,parsed.data.visitId,event.eventId,event.roundId),bounds=visit&&photoVisitBounds(data,visit,preset.ends);
  return visit&&bounds?[{entryId:visit.entryId,firstEnd:bounds[0],lastEnd:bounds[1]}]:null;
 }
 if(parsed.data.kind==='group'){
  // A group assignment identifies a participant on this end. It makes no
  // claim about a physical target, a visit to a lane or who shot an arrow.
  const {groupId,end,assignmentIds}=parsed.data;
  if(end>preset.ends||!data.groups?.some(group=>group.eventId===event.eventId&&group.id===groupId))return null;
  const entries=new Set<string>();
  for(const id of assignmentIds){
   const selected=data.laneVisits.find(v=>v.id===id);
   if(!selected||selected.groupId!==groupId||selected.eventId!==event.eventId||roundIdOf(selected)!==event.roundId||
    !Number.isSafeInteger(selected.firstEnd)||selected.firstEnd<1||selected.firstEnd>end||
    selected.lastEnd!==null&&(!Number.isSafeInteger(selected.lastEnd)||selected.lastEnd<end||selected.lastEnd>preset.ends)||
    entries.has(selected.entryId)||!data.entries.some(e=>e.eventId===event.eventId&&e.id===selected.entryId))return null;
   // Resolve once at upload. A later move, including a same-end correction,
   // cannot transfer a saved photo to the new members of this group.
   if(mode==='upload'){
    const effective=assignmentAt(data,{...event,entryId:selected.entryId,end});
    if(effective.status!=='resolved'||effective.visit.id!==id)return null;
   }
   entries.add(selected.entryId);
  }
  return Array.from(entries,entryId=>({entryId,firstEnd:end,lastEnd:end}));
 }
 const value=parsed.data,lane=data.lanes.find(item=>item.id===value.laneId);
 if(!lane||value.end>preset.ends)return null;
 const visits=value.visitIds.map(id=>scopedVisit(data,id,event.eventId,event.roundId));
 if(visits.some(visit=>!visit)||visits.some(visit=>{const bounds=photoVisitBounds(data,visit!,preset.ends);return !bounds||visit!.laneId!==value.laneId||value.end<bounds[0]||value.end>bounds[1];}))return null;
 const entryIds=visits.map(visit=>visit!.entryId);
 if(new Set(entryIds).size!==entryIds.length||new Set(entryIds).size<2)return null;
 return entryIds.map(entryId=>({entryId,firstEnd:value.end,lastEnd:value.end}));
}

/** Fail closed for malformed or unassociated new photos; legacy photos return null. */
export function photoSubjects(evidence:Pick<Evidence,'eventId'|'roundId'|'photoContext'>,data:PhotoContextData):PhotoSubject[]|null{
 if(evidence.photoContext===undefined)return null;
 return resolveSubjects(evidence.photoContext,{eventId:evidence.eventId,roundId:roundIdOf(evidence)},data,'saved');
}
