import {z} from 'zod';
import {assignmentAt} from './assignments';
import {PAPER_CHECK_MAX_ENDS} from './paper-check';
import {originalPageMatches} from './paper-order';
import {scoreRecordKey,type Evidence,type LaneVisit,type ScoreEnd} from './types';

const key=z.string().min(1).max(200).refine(value=>value.trim()===value);
const positive=z.number().int().positive().safe();
export const paperReassignmentSchema=z.object({
 id:z.uuid(),siteId:key,generation:positive,actorId:key,evidenceId:key,evidenceVersion:positive,
 fromEntryId:key,toEntryId:key,
 scores:z.array(z.object({id:key,revision:positive,laneVisitId:key.nullable()}).strict()).min(1).max(PAPER_CHECK_MAX_ENDS),
 reason:z.string().trim().min(1).max(500),reopen:z.string().min(1).max(1024).optional(),
}).strict().refine(r=>r.fromEntryId!==r.toEntryId&&new Set(r.scores.map(s=>s.id)).size===r.scores.length);
export type PaperReassignment=z.infer<typeof paperReassignmentSchema>;

export function canReassignPaperFile(file:Evidence,fromEntryId:string):boolean{
 return file.kind==='scorecard'&&!!file.slot&&!file.cardPart&&!file.extract&&!file.withdrawal&&!file.deletion&&
  file.entryId===fromEntryId&&file.pageCount>0&&file.pages.length===file.pageCount&&
  new Set(file.pages.map(p=>p.page)).size===file.pageCount&&file.pages.every(p=>
   p.page>0&&p.page<=file.pageCount&&p.entryId===fromEntryId&&p.status==='bound'&&!p.linkedPage&&!p.areas);
}
export function canReassignPaperScore(score:ScoreEnd,file:Evidence):boolean{
 return originalPageMatches(score,file)&&!!score.receivedAt&&score.marks.length>0&&scoreRecordKey(score)===score.id&&
  score.revision<Number.MAX_SAFE_INTEGER&&!score.conflict&&!score.contextReview&&!score.sortedImport&&
  !score.orderDeclaration&&!score.writtenTotalRuling&&!score.paperCardOrder;
}

/** Never infer a historical setup from an entry's current defaults or the other archer. */
export function targetVisitId(visits:LaneVisit[],score:ScoreEnd,toEntryId:string):string|null|undefined{
 const resolved=assignmentAt({laneVisits:visits},{...score,entryId:toEntryId});
 if(resolved.status==='ambiguous')return undefined;
 return resolved.status==='resolved'?resolved.visit.id:null;
}

/** Only the entry binding changes. Preserve any sharing restriction, upload and original bytes. */
export function reassignPaperFile<T extends Evidence>(file:T,request:PaperReassignment):T{
 return {...file,entryId:request.toEntryId,pages:file.pages.map(page=>({...page,entryId:request.toEntryId}))};
}

/** Preserve the transcription exactly. A check compared a different pair of
 * records, so it stays in history. The old revision fences off queued edits. */
export function reassignPaperScore(score:ScoreEnd,request:PaperReassignment):{retired:ScoreEnd;moved:ScoreEnd}{
 const ref=request.scores.find(s=>s.id===score.id);
 if(!ref||score.revision!==ref.revision||score.entryId!==request.fromEntryId||score.evidenceId!==request.evidenceId)
  throw new Error('Review the current card before changing the archer.');
 const {paperCheck,visibleCheck,canCheckPaper,laneVisitId,...original}=score;
 const retired:ScoreEnd={...original,marks:[],revision:score.revision+1,lastOperationId:request.id,orderKnown:false,outOfOrder:false};
 delete retired.writtenTotal;
 const moved:ScoreEnd={...original,entryId:request.toEntryId,revision:1,lastOperationId:request.id,
  ...(ref.laneVisitId?{laneVisitId:ref.laneVisitId}:{})};
 moved.id=scoreRecordKey(moved);
 return {retired,moved};
}

export function paperReassignmentReceipt(request:PaperReassignment,ends:number[]){
 const {id,evidenceId,fromEntryId,toEntryId}=request;
 return {id,evidenceId,fromEntryId,toEntryId,ends};
}
