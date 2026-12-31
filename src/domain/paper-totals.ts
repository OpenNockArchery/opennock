import type {Preset,ScoreEnd,WrittenTotalRuling} from './types';
import {validateMarks,writtenTotalRulingActive} from './scoring';
export {writtenTotalRulingActive};

/** A ruling applies to the recorded source and the exact arrows reviewed. */
export const writtenTotalRulingApplies=writtenTotalRulingActive;

// Existing paper rulings carry a page reference. A digital ruling has its own
// explicit discriminator so a missing page can never turn it into a valid ruling.
export function makeWrittenTotalRuling(score:ScoreEnd,preset:Preset,details:{actorId:string;at:string;reason:string;id?:string}):WrittenTotalRuling|null{
 const checked=validateMarks(score.marks,preset);
 if(!details.reason.trim()||!Number.isFinite(score.writtenTotal)||!checked.valid||!checked.complete||checked.total===score.writtenTotal)return null;
 const common={id:details.id??`${score.id}:written-total:${score.revision}`,scoreId:score.id,scoreRevision:score.revision,
  actorId:details.actorId,at:details.at,reason:details.reason,presetId:preset.id,presetVersion:preset.version,
  writtenTotal:score.writtenTotal!,calculatedTotal:checked.total,marks:score.marks.map(mark=>({...mark}))};
 if(score.source==='digital'){
  if(score.evidenceId!==undefined||score.evidencePage!==undefined)return null;
  return {...common,source:'digital'};
 }
 if(score.source!=='paper'||!score.evidenceId||typeof score.evidencePage!=='number'||!Number.isSafeInteger(score.evidencePage)||score.evidencePage<=0)return null;
 return {...common,evidenceId:score.evidenceId,evidencePage:score.evidencePage};
}
