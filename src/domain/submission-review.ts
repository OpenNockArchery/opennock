import {z} from 'zod';
import {isClubKey,isClubTimestamp} from './clubs';
import {changedRecordReasons} from './score-rejections';
import {scoreRecordKey,type RecordSlot} from './types';

/** Scores the server kept but did not accept, and what an official decided. */
const key=z.string().refine(isClubKey),positive=z.number().int().positive().safe(),count=z.number().int().nonnegative().safe();
const at=z.string().refine(isClubTimestamp),reason=z.string().trim().min(1).max(2000),outcome=z.enum(['accepted','dismissed']);
const slot=z.enum(['A','B']),source=z.enum(['digital','paper']);

/** The exact record the official compared. Any later change makes it stale. */
export const reviewedHeadSchema=z.object({scoreId:key,revision:positive,version:positive}).strict();
export type ReviewedHead=z.infer<typeof reviewedHeadSchema>;

/** One immutable decision. Its ID is the last kept edit, so concurrent
 * officials contend for the same record and only one can win. */
export const scoreDecisionSchema=z.object({
 id:key,eventId:key,roundId:key,entryId:key,keeperId:key,slot,end:positive,outcome,
 operationIds:z.array(key).min(1).max(5000),submittedBy:key,
 reason,actorId:key,actorName:z.string().min(1).max(200),at,commandId:z.uuid(),
 current:z.array(reviewedHeadSchema).max(20),
 score:z.object({id:key,revision:positive}).strict().optional()
}).strict().refine(value=>value.operationIds.at(-1)===value.id&&new Set(value.operationIds).size===value.operationIds.length&&
 (value.outcome==='accepted')===!!value.score);
export type ScoreDecision=z.infer<typeof scoreDecisionSchema>;

export const submissionInputSchema=z.object({submissionId:key,outcome,current:z.array(reviewedHeadSchema).max(20),reason}).strict();
export type SubmissionInput=z.infer<typeof submissionInputSchema>;
export const submissionResultSchema=z.object({submissionId:key,outcome,score:z.object({id:key,revision:positive}).strict().nullable()}).strict();
export type SubmissionResult=z.infer<typeof submissionResultSchema>;

const versionFields={symbols:z.array(z.string().max(20)).max(100),orderKnown:z.boolean(),outOfOrder:z.boolean(),writtenTotal:z.number().finite().optional(),total:z.number().finite().optional(),source,
 /** Where the archer was shooting, or null when nothing was captured. */
 setup:z.string().max(500).nullable()};
const itemSchema=z.object({
 id:key,roundName:z.string().max(200).nullable(),group:z.string().max(200).nullable(),archer:z.string().max(200).nullable(),archerNumber:z.string().max(200).nullable(),
 end:positive,slot,keeper:z.string().max(200),enteredBy:z.string().max(200).nullable(),clientAt:z.iso.datetime(),receivedAt:z.iso.datetime(),why:z.string().max(500),
 ...versionFields,
 earlier:z.array(z.array(z.string().max(20)).max(100)).max(200),earlierCount:count,
 follows:outcome.nullable(),
 current:z.array(reviewedHeadSchema.extend({keeper:z.string().max(200),receivedAt:z.iso.datetime(),conflict:z.boolean(),...versionFields}).strict()).max(20),
 /** Fewer arrows than the round needs. The rest may still be on the phone. */
 unfinished:z.object({arrows:count,of:positive}).strict().nullable(),setupReview:z.boolean(),
 published:z.boolean(),acceptIssue:z.string().max(500).nullable()
}).strict();
export type SubmissionItem=z.infer<typeof itemSchema>;
export const submissionViewSchema=z.object({siteId:key,generation:positive,revision:count,eventId:key,kind:z.literal('submissions'),
 items:z.array(itemSchema).max(20),total:count,offset:count,more:z.boolean(),scoring:z.boolean()}).strict();
export type SubmissionView=z.infer<typeof submissionViewSchema>;

/** All a scorer learns about their own submission. No current score, archer,
 * event or official is named, because their access may have ended. */
export const submissionOutcomeSchema=z.object({operationId:key,submissionId:key,outcome,reason,at}).strict();
export type SubmissionOutcome=z.infer<typeof submissionOutcomeSchema>;
export const OUTCOME_BATCH=200;

export interface KeptEdit {id:string;actorId:string;deviceId:string;predecessorId:string|null;baseRevision:number;
 eventId:string;roundId?:string;entryId:string;keeperId:string;slot:RecordSlot;end:number}
/** One offline end can be many linked edits. Return each chain oldest first,
 * ending with the arrows the scorer last saw. Unlinked edits stay separate. */
export function keptChains<T extends KeptEdit>(edits:readonly T[]):T[][]{
 const byId=new Map(edits.map(edit=>[edit.id,edit])),parents=new Set<string>();
 const parentOf=(edit:T)=>{
  const parent=edit.predecessorId===null?undefined:byId.get(edit.predecessorId);
  if(parent&&parent.actorId===edit.actorId&&parent.deviceId===edit.deviceId&&parent.eventId===edit.eventId&&parent.slot===edit.slot&&
   scoreRecordKey(parent)===scoreRecordKey(edit)&&edit.baseRevision===parent.baseRevision+1)return parent;
 };
 for(const edit of edits){const parent=parentOf(edit);if(parent)parents.add(parent.id);}
 return edits.filter(edit=>!parents.has(edit.id)).map(leaf=>{
  // baseRevision strictly decreases, so a forged cycle cannot loop.
  const chain=[leaf];for(let parent=parentOf(leaf);parent;parent=parentOf(parent))chain.unshift(parent);
  return chain;
 });
}

/** Plain wording for the stable reasons already stored on receipts. */
export function keptReason(stored:string):string{
 if(stored.startsWith('The scoring grant expired or was revoked.'))return 'The scorer’s access had ended when this score arrived.';
 if(stored.startsWith('You no longer have permission'))return 'The scorer could no longer score this archer.';
 if(/formal correction path|is closed\. An organizer can still correct/.test(stored))return 'The results were already closed or published.';
 if(stored.startsWith('The scoring operation is outside'))return 'This archer wasn’t on the scorer’s assignment.';
 if(stored.startsWith('A keeper cannot enter the other record'))return 'The scorer was also keeping the other record.';
 if(stored.startsWith('An earlier edit to this end'))return 'An earlier edit to this end wasn’t accepted.';
 if(stored.startsWith('The marks do not satisfy'))return 'The arrows don’t fit this round.';
 if(stored.startsWith('The entry is no longer'))return 'The archer was no longer active in this event.';
 if(stored===changedRecordReasons.scan)return 'The original scan had changed.';
 if(stored===changedRecordReasons.setup)return 'The shooting setup had changed.';
 return stored.slice(0,500);
}
