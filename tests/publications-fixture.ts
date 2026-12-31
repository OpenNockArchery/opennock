import {createSampleData} from '../src/domain/seed';
import {scoreRecordKey,type Entry,type LaneVisit,type Preset,type Round,type ScoreEnd} from '../src/domain/types';

export function publicationInputs(count=3,ends=2){
 const sample=createSampleData('synthetic'),base=sample.entries[0],event=sample.events.find(event=>event.id===base.eventId)!;
 const at='2026-11-22T12:00:00.000Z',preset:Preset={...sample.presets.find(preset=>preset.id===event.presetId)!,id:'published-rules',version:1,ends,arrowsPerEnd:1,recordPolicy:'double'};
 const round:Round={id:'published-round',eventId:event.id,name:'Published round',ordinal:2,presetId:preset.id,presetVersion:1,status:'open',sealedAt:at,policyDeclarations:[{id:'double-policy',policy:'double',kind:'initial',effectiveAt:at,actorId:'owner',scope:'whole-round'}]};
 const entries:Entry[]=Array.from({length:count},(_,i)=>({...base,id:`entry-${i}`,archerNumber:String(i+1),name:`Synthetic archer ${i}`,groupId:null,laneId:null,division:i%3?'Open':'Barebow',status:'accepted'}));
 const laneVisits:LaneVisit[]=entries.map(entry=>({id:`visit-${entry.id}`,eventId:event.id,roundId:round.id,entryId:entry.id,groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:entry.distance,unit:entry.unit??'m',face:entry.face??preset.face,at,actorId:'owner',setup:{bow:entry.bow,division:entry.division,archerNumber:entry.archerNumber}}));
 const scores:ScoreEnd[]=entries.flatMap((entry,i)=>Array.from({length:ends},(_,end)=>['A','B'].map((slot,j)=>{const body={eventId:event.id,roundId:round.id,entryId:entry.id,keeperId:`keeper-${i%25}-${j}`,keeperName:`Keeper ${i%25}-${j}`,slot:slot as 'A'|'B',end:end+1,marks:[{id:`mark-${end}`,symbol:i%2?'9':'10'}],revision:1,lastOperationId:`operation-${i}-${end}-${slot}`,orderKnown:true,outOfOrder:false,source:'digital' as const,actorId:'owner',clientAt:at,receivedAt:at,laneVisitId:`visit-${entry.id}`,policyDeclarationId:'double-policy'};return {id:scoreRecordKey(body),...body};})).flat());
 return {sample,event,at,preset,round,entries,laneVisits,scores};
}

