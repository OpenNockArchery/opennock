import {z} from 'zod';
import {reviewedPublicationInputSchema} from '../domain/publication-review';
import {isClubKey} from '../domain/clubs';
import {correctionViewSchema,publicationViewSchema,audienceViewSchema,reviewScoreSchema,publicationResultSchema,audienceProjectionSchema,correctionInputSchema,publicationInputSchema,audienceOperationSettingsSchema,audienceOperationLinkSchema,type CorrectionView,type PublicationView,type AudienceView} from '../domain/event-review';
import {canonicalEventValue,type EventScope} from './event-commands';
import {submissionInputSchema,submissionResultSchema,submissionViewSchema,type SubmissionInput,type SubmissionResult,type SubmissionView} from '../domain/submission-review';
import type {EventCommand,EventCommandReceipt} from '../server/event-command';
export type {CorrectionView,PublicationView,AudienceView};
export type ReviewOperationKind='correction'|'publish'|'publish-reviewed'|'audience-settings'|'audience-link'|'submission';
export function buildReviewCommand(scope:EventScope,eventId:string,kind:string,commandId:string,input:unknown){
 const envelope=z.object({commandId:z.uuid(),eventId:z.string().refine(isClubKey),expectedGeneration:z.number().int().positive().safe(),kind:z.enum(['correction','publish','publish-reviewed','audience-settings','audience-link'])}).strict().safeParse({commandId,eventId,expectedGeneration:scope.generation,kind});
 if(!envelope.success)throw new Error('The event command identity is invalid. Keep the original draft and review this event.');
 const schema=envelope.data.kind==='correction'?correctionInputSchema:envelope.data.kind==='publish'?publicationInputSchema:envelope.data.kind==='publish-reviewed'?reviewedPublicationInputSchema:envelope.data.kind==='audience-settings'?audienceOperationSettingsSchema:audienceOperationLinkSchema,fields=schema.safeParse(input);
 if(!fields.success)throw new Error('Review the event fields and enter a reason before submitting this change.');
 return {...envelope.data,input:fields.data};
}
export function buildSubmissionCommand(scope:EventScope,eventId:string,commandId:string,input:SubmissionInput){
 const checked=submissionInputSchema.safeParse(input);
 if(!checked.success)throw new Error('Enter a reason before you decide.');
 return {commandId,eventId,expectedGeneration:scope.generation,kind:'submission' as const,input:checked.data};
}
export type ReviewReceipt=EventCommandReceipt<unknown,z.infer<typeof reviewScoreSchema>|z.infer<typeof publicationResultSchema>|z.infer<typeof audienceProjectionSchema>|SubmissionResult>;
function fail():never{throw new Error('The event operation response could not be verified. Your original draft and command are retained.');}
function parse<T>(schema:z.ZodType<T>,input:unknown){const value=schema.safeParse(input);if(!value.success)return fail();return value.data;}
function bound<T extends EventScope&{eventId:string}>(value:T,scope:EventScope,eventId:string){if(value.siteId!==scope.siteId||value.generation!==scope.generation||value.eventId!==eventId)fail();return value;}
const unique=(rows:{id:string}[])=>new Set(rows.map(row=>row.id)).size===rows.length;
export function checkedReviewView(input:unknown,scope:EventScope,eventId:string,kind:'correction'|'publish',selection?:{roundId?:string;entryId?:string}):CorrectionView|PublicationView{
 const value=bound(parse(z.discriminatedUnion('kind',[correctionViewSchema,publicationViewSchema]),input),scope,eventId);
 if(value.kind!==kind||!unique(value.rounds))fail();
 if(value.kind==='correction'){
  if(!unique(value.entries)||!unique(value.records)||!unique(value.visits)||value.selected&&(value.selected.roundId!==selection?.roundId||value.selected.entryId!==selection?.entryId||!value.rounds.some(round=>round.id===value.selected!.roundId))||!value.selected&&(value.records.length||value.visits.length)||value.records.some(record=>record.entryId!==value.selected?.entryId||record.roundId!==value.selected?.roundId))fail();
 }else if(value.selectedRoundId!==(selection?.roundId??null)||!!value.preview!==!!value.selectedRoundId||value.selectedRoundId&&!value.rounds.some(round=>round.id===value.selectedRoundId)||value.preview&&value.preview.snapshotRevision!==value.revision)fail();
 return value;
}
export function checkedReviewAudience(input:unknown,scope:EventScope,eventId:string):AudienceView{return bound(parse(audienceViewSchema,input),scope,eventId);}
export function checkedSubmissions(input:unknown,scope:EventScope,eventId:string):SubmissionView{
 const value=bound(parse(submissionViewSchema,input),scope,eventId);
 if(!unique(value.items)||value.total<value.items.length)fail();
 return value;
}
export function checkedReviewReceipt(input:unknown,scope:EventScope,command:EventCommand):ReviewReceipt{
 const key=z.string().refine(isClubKey),integer=z.number().int().nonnegative().safe(),fields={siteId:key,generation:integer.min(1),revision:integer.min(1),eventId:key,commandId:z.uuid(),kind:z.string(),submitted:z.object({commandId:z.uuid(),eventId:key,expectedGeneration:integer.min(1),kind:z.string(),input:z.unknown()}).strict()};
 const value=bound(parse(z.object({...fields,result:z.unknown()}).strict(),input),scope,command.eventId);
 if(value.generation!==command.expectedGeneration||value.commandId!==command.commandId||value.kind!==command.kind||canonicalEventValue(value.submitted)!==canonicalEventValue(command))fail();
 const original=command.input as Record<string,unknown>;
 if(command.kind==='correction'){
  const result=parse(reviewScoreSchema,value.result);
  if(result.id!==original.scoreId||result.revision!==Number(original.expectedVersion)+1||canonicalEventValue(result.marks)!==canonicalEventValue(original.marks)||result.orderKnown!==original.orderKnown||result.outOfOrder!==original.outOfOrder||result.laneVisitId!==original.laneVisitId||result.conflict||result.contextReview||!result.canCorrect)fail();
  if(result.writtenTotalRulingActive&&!result.writtenTotalRuling)fail();
  if(original.writtenTotalAction===undefined&&result.writtenTotalRuling&&(result.writtenTotalRuling.id===command.commandId||result.writtenTotalRuling.scoreRevision>Number(original.expectedVersion)))fail();
  if(original.writtenTotalAction==='accept-calculated'){
   const ruling=result.writtenTotalRuling;
   if(!result.writtenTotalRulingActive||!ruling||ruling.id!==command.commandId||ruling.scoreId!==result.id||
      ruling.scoreRevision!==result.revision||ruling.reason!==original.reason||ruling.writtenTotal!==result.writtenTotal||
      ruling.calculatedTotal!==result.calculatedTotal||ruling.writtenTotal===ruling.calculatedTotal||
      canonicalEventValue(ruling.marks)!==canonicalEventValue(result.marks))fail();
   if('source' in ruling){
    if(result.source!=='digital'||result.evidenceId!==undefined||result.evidencePage!==undefined)fail();
   }else if(result.source!=='paper'||ruling.evidenceId!==result.evidenceId||ruling.evidencePage!==result.evidencePage)fail();
  }else if(original.writtenTotalAction==='clear-ruling'&&result.writtenTotalRuling!==undefined)fail();
  return {...value,result};
 }
 if(command.kind==='publish'||command.kind==='publish-reviewed'){
  const result=parse(publicationResultSchema,value.result);if(result.roundId!==original.roundId||result.roundVersion!==Number(original.expectedVersion)+1||result.sourceRevision!==(command.kind==='publish-reviewed'?original.sourceRevision:original.expectedRevision)||value.revision<=result.sourceRevision)fail();return {...value,result};
 }
 if(command.kind==='submission'){
  const result=parse(submissionResultSchema,value.result),input=parse(submissionInputSchema,original);
  if(result.submissionId!==input.submissionId||result.outcome!==input.outcome||!!result.score!==(input.outcome==='accepted')||
   result.score&&input.current.length&&(result.score.id!==input.current[0].scoreId||result.score.revision!==input.current[0].revision+1))fail();
  return {...value,result};
 }
 if(!['audience-settings','audience-link'].includes(command.kind))fail();
 const result=parse(audienceProjectionSchema,value.result);if(result.version!==Number(original.expectedVersion)+1)fail();
 if(command.kind==='audience-settings'){
  for(const name of ['participantLive','spectatorLive','venueLive','spectatorIdentity','venueIdentity','settings'] as const)if(canonicalEventValue(result[name])!==canonicalEventValue(original[name]))fail();
 }else{const audience=original.audience;if(audience!=='spectator'&&audience!=='venue')fail();const enabled=original.action==='replace';if(result.settings[audience==='spectator'?'spectatorSharing':'venueSharing']!==enabled||!!result[audience==='spectator'?'spectatorToken':'venueToken']!==enabled)fail();}
 return {...value,result};
}
export const reviewPath=(eventId:string,mode:'review'|'audience'|'submissions')=>'/event-management/'+encodeURIComponent(eventId)+'/operations/'+mode;
