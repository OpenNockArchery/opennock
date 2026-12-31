import {roundIdOf,type Preset,type ScoreEnd} from '../domain/types';
import {paperCheckCurrent} from '../domain/paper-check';
import {compareEnds,sortMarks,validateMarks} from '../domain/scoring';
import {writtenTotalRulingApplies} from '../domain/paper-totals';
import {differingArrows} from './paper-review';

/** Audit each source against its own arrows. Two identical entered totals
 * can both be wrong, and one keeper’s ruling must never settle the other. */
export function recordTotals(score:ScoreEnd,preset:Preset,values=validateMarks(score.marks,preset)){
 const declared=score.writtenTotal;
 const calculated=values.complete?values.total:null;
 const differs=declared!==undefined&&calculated!==null&&declared!==calculated;
 const ruled=differs&&writtenTotalRulingApplies(score,preset);
 return {declared,calculated,differs,ruled,mismatch:differs&&!ruled,
  label:score.source==='paper'?'Written total':'Entered total'};
}
export type RecordTotals=ReturnType<typeof recordTotals>;

export function mismatchCount(totals:(RecordTotals|undefined)[]){
 const n=totals.filter(t=>t?.mismatch).length;
 return n===1?'1 total mismatch':n?n+' total mismatches':'';
}

export function canUseCalculated(source:ScoreEnd['source'],declared:number|undefined,calculated:number|null,
 evidenceId?:string,evidencePage?:number,ready=true){
 return Number.isFinite(declared)&&calculated!==null&&Number.isFinite(calculated)&&calculated!==declared&&
  (source==='digital'?evidenceId===undefined&&evidencePage===undefined:
   !!evidenceId&&Number.isSafeInteger(evidencePage)&&evidencePage!>0&&ready);
}

export function checkInput(paper:ScoreEnd,other:ScoreEnd,evidenceVersion:number){
 return {paperId:paper.id,paperRevision:paper.revision,otherId:other.id,otherRevision:other.revision,evidenceVersion};
}
export type CheckInput=ReturnType<typeof checkInput>;

function sameCard(score:ScoreEnd,anchor:ScoreEnd){
 return score.source==='paper'&&score.eventId===anchor.eventId&&roundIdOf(score)===roundIdOf(anchor)&&
  score.entryId===anchor.entryId&&score.keeperId===anchor.keeperId&&score.slot===anchor.slot&&
  score.evidenceId===anchor.evidenceId&&score.evidencePage===anchor.evidencePage;
}

/** Start with the same authorized, current groups as the individual editor.
 * A missing partner might be private. Don't look up a second record elsewhere
 * or infer which other ends were meant to be on this particular page. */
export function cardRows(anchor:ScoreEnd,groups:Iterable<ScoreEnd[]>,preset:Preset,
 evidenceVersion:number|undefined,hasDraft:(id:string)=>boolean){
 const rows=[];
 if(anchor.source==='paper'&&anchor.evidenceId&&anchor.evidencePage){
  for(const group of groups){
   const paper=group.find(s=>sameCard(s,anchor));
   if(!paper)continue;
   const digital=group.length===2?group.find(s=>s.source==='digital'&&s.slot!==paper.slot&&s.keeperId!==paper.keeperId):undefined;
   const comparison=compareEnds(paper,digital,preset);
   const marks=sortMarks(paper.marks,preset),other=digital&&sortMarks(digital.marks,preset);
   const diff=other&&differingArrows(marks,other);
   const draft=hasDraft(paper.id)||!!digital&&hasDraft(digital.id);
   const values=validateMarks(marks,preset),otherValues=other&&validateMarks(other,preset);
   const totals=recordTotals(paper,preset,values),otherTotals=digital&&recordTotals(digital,preset,otherValues);
   const errors=mismatchCount([totals,otherTotals]);
   const match=comparison.status==='agreed'&&!errors;
   const checked=!!digital&&match&&paperCheckCurrent(paper,digital);
   const check=digital&&match&&paper.canCheckPaper&&!checked&&!draft&&evidenceVersion?
    checkInput(paper,digital,evidenceVersion):undefined;
   const status=group.length>2?'Check records':!digital?'Digital score unavailable':
    diff?.count?diff.count===1?'1 difference':diff.count+' differences':
    errors?errors:comparison.status==='invalid'?'Check records':!match?'Incomplete':
    checked?paper.paperCheck?'Checked by '+paper.paperCheck.checkerName:'Checked':
    paper.paperCheck?'Check again':'Match';
   rows.push({paper,digital,marks,other,diff,draft,match,checked,check,status,errors,
    values,otherValues,totals,otherTotals,orderDiff:comparison.orderAgrees===false});
  }
 }
 return rows.sort((a,b)=>a.paper.end-b.paper.end);
}
export type CardRow=ReturnType<typeof cardRows>[number];
