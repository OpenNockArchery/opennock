import {z} from 'zod';
import {assignmentAt,isEmptyLegacyVisit} from './assignments';
import {isClubKey} from './clubs';
import {roundIdOf,type Entry,type LaneVisit,type Round} from './types';

export const DIVISION_PAGE=50;
const key=z.string().refine(isClubKey),division=z.string().trim().min(1).max(200),integer=z.number().int().nonnegative().safe();
export const addDivisionInputSchema=z.object({
 entries:z.array(z.object({entryId:key,division,expectedVersion:integer.min(1)}).strict()).min(1).max(DIVISION_PAGE)
  .refine(rows=>new Set(rows.map(row=>row.entryId)).size===rows.length),
 afterScoring:z.boolean(),reason:z.string().trim().min(1).max(2000),
}).strict();
export type AddDivisionInput=z.infer<typeof addDivisionInputSchema>;
export const addDivisionResultSchema=z.object({entries:z.array(z.object({entryId:key,division,version:integer.min(1)}).strict()).max(DIVISION_PAGE)}).strict();
export type AddDivisionResult=z.infer<typeof addDivisionResultSchema>;
/** ready: this account can add it. ask: someone with more access must. withheld:
 * finish your own independent record first. mixed: the captured setups disagree. */
export const missingDivisionSchema=z.object({id:key,name:z.string(),archerNumber:z.string(),bow:z.string(),version:integer.min(1),
 known:z.string().nullable(),scored:z.boolean(),status:z.enum(['ready','ask','withheld','mixed'])}).strict();
export type MissingDivision=z.infer<typeof missingDivisionSchema>;
/** Filling a blank and correcting what was filled are separate, separately audited decisions. */
export const DIVISION_CHANGES={'add-division':'division-added','correct-division':'division-corrected'} as const;
export type DivisionChange=keyof typeof DIVISION_CHANGES;
/** captured: the shooting setup or registration already names a division. published:
 * official results include this entry. rules: the event's division rules decide. */
export const addedDivisionSchema=z.object({id:key,name:z.string(),archerNumber:z.string(),bow:z.string(),version:integer.min(1),
 division,scored:z.boolean(),status:z.enum(['ready','ask','withheld','captured','published','rules'])}).strict();
export type AddedDivision=z.infer<typeof addedDivisionSchema>;
export const missingDivisionsSchema=z.object({siteId:key,generation:integer.min(1),revision:integer,eventId:key,
 entries:z.array(missingDivisionSchema).max(DIVISION_PAGE),more:z.boolean(),divisions:z.array(z.string()).max(200),
 // Divisions added after acceptance, which may still be corrected.
 added:z.array(addedDivisionSchema).max(DIVISION_PAGE),moreAdded:z.boolean()}).strict();
export type MissingDivisions=z.infer<typeof missingDivisionsSchema>;

/** Published rounds stay as published. A round with division rules is classified by those rules. */
export const plainOpenRounds=<T extends Round>(rounds:readonly T[])=>rounds.filter(round=>!round.classificationPolicy&&!round.publication);

/** The setups that count for one round: those with scores, and those the next arrows would use. */
function usedVisits(entry:Entry,round:Round,laneVisits:readonly LaneVisit[],scoredVisitIds:ReadonlySet<string>){
 const visits=laneVisits.filter(visit=>visit.entryId===entry.id&&visit.eventId===entry.eventId&&roundIdOf(visit)===round.id&&!isEmptyLegacyVisit(visit));
 return {visits,used:visits.filter(visit=>scoredVisitIds.has(visit.id)||(()=>{
  const current=assignmentAt({laneVisits:visits},{eventId:entry.eventId,roundId:round.id,entryId:entry.id,end:visit.firstEnd});
  return current.status==='resolved'&&current.visit.id===visit.id;
 })())};
}
/** Named divisions in the setups themselves. They always win, so an added division can no longer differ. */
export const capturedDivisions=(entry:Entry,rounds:readonly Round[],laneVisits:readonly LaneVisit[],scoredVisitIds:ReadonlySet<string>)=>
 [...new Set(rounds.filter(round=>!round.classificationPolicy).flatMap(round=>usedVisits(entry,round,laneVisits,scoredVisitIds).used.map(visit=>visit.setup?.division??'')).filter(name=>name.trim()))].sort();

/** Null when nothing is missing. Otherwise every recorded name; one name is the only value that may fill the gap. */
export function divisionGap(entry:Entry,rounds:readonly Round[],laneVisits:readonly LaneVisit[],scoredVisitIds:ReadonlySet<string>):{known:string[]}|null{
 const open=plainOpenRounds(rounds);
 if(entry.status!=='accepted'||entry.divisionAdded||!open.length)return null;
 let blank=false;const known=new Set<string>();
 const record=(value:string)=>{if(value.trim())known.add(value);else blank=true;};
 for(const round of open){
  const {visits,used}=usedVisits(entry,round,laneVisits,scoredVisitIds);
  for(const visit of used)if(visit.setup)record(visit.setup.division);
  // Preparing this round copies the entry's own division.
  if(!visits.length)record(entry.division);
 }
 if(entry.division.trim())known.add(entry.division);
 return blank?{known:[...known].sort()}:null;
}
