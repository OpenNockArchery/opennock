import type {Bootstrap,Evidence} from './types';
import {roundIdOf} from './types';
import {findRound,roundPolicy,roundPreset} from './rounds';
import {entryResult} from './scoring';
import {photoSubjects} from './photo-evidence';

export const PHOTO_RETENTION_MS=30*24*60*60*1000;
export type PhotoRetentionData=Pick<Bootstrap,'events'|'rounds'|'presets'|'entries'|'laneVisits'|'lanes'|'scores'>&Partial<Pick<Bootstrap,'groups'>>;
/** A current, closed scoring session is the only expiry anchor. Reopening
 * suspends expiry; its next closure starts a new thirty-day window. */
export function photoRetention(photo:Evidence,data:PhotoRetentionData):{expiresAt:string|null;holdReason:string|null}{
 if(photo.kind!=='photo')return {expiresAt:null,holdReason:null};
 if(photo.deletion)return {expiresAt:photo.expiresAt,holdReason:null};
 const round=findRound(data,photo),closed=round?.status==='closed'&&round.closedAt?Date.parse(round.closedAt):NaN;
 const expiresAt=Number.isFinite(closed)?new Date(closed+PHOTO_RETENTION_MS).toISOString():null;
 if(photo.hold)return {expiresAt,holdReason:'Held for review'};
 const subjects=photoSubjects(photo,data),preset=round&&roundPreset(data,round);
 if(!subjects||!round||!preset)return {expiresAt,holdReason:'Photo context needs review'};
 if(photo.jobStatus==='review'||photo.jobStatus==='failed')return {expiresAt,holdReason:'Held for review'};
 for(const subject of subjects){
  const records=data.scores.filter(score=>score.eventId===photo.eventId&&roundIdOf(score)===round.id&&score.entryId===subject.entryId&&score.end>=subject.firstEnd&&score.end<=subject.lastEnd);
  if(records.some(score=>score.conflict||score.contextReview))return {expiresAt,holdReason:'Held while scores are reviewed'};
  const result=entryResult({id:subject.entryId,eventId:photo.eventId},records,preset,roundPolicy(round),round.id);
  if(result.ends.some(end=>end.end>=subject.firstEnd&&end.end<=subject.lastEnd&&['disputed','invalid'].includes(end.comparison.status)))return {expiresAt,holdReason:'Held while scores are reviewed'};
 }
 return {expiresAt,holdReason:null};
}
