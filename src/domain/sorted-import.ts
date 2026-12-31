import type {Mark,Preset,ScoreEnd,ScoreOperation} from './types';

/** An import may preserve the values and a photo, but a sort cannot recover
 * the order in which arrows were entered or shot. */
export function hasShootingOrder(score:Pick<ScoreEnd,'sortedImport'|'orderKnown'|'outOfOrder'>):boolean {
 return !score.sortedImport&&score.orderKnown&&!score.outOfOrder;
}

export function sortedImportError(marks:Mark[],preset:Preset):string|null {
 if(marks.length!==preset.arrowsPerEnd)return 'Expected '+preset.arrowsPerEnd+' arrows for this end.';
 const values=new Map(preset.marks.map(mark=>[mark.symbol,mark.points]));
 let direction=0,prior:number|undefined;
 for(const {symbol} of marks){
  if(symbol==='?')continue;
  const value=values.get(symbol);
  if(value===undefined)return 'Use the values on this scorecard. Enter ? for an unreadable arrow.';
  if(prior!==undefined&&value!==prior){
   const step=Math.sign(value-prior);
   if(direction&&direction!==step)return 'Use scores sorted from low to high or high to low.';
   direction=step;
  }
  prior=value;
 }
 return null;
}

export function importOriginError(current:ScoreEnd|undefined,op:ScoreOperation,preset:Preset):string|null {
 if(current&&current.sortedImport!==op.sortedImport)return 'The source of this score changed. Review the original end.';
 if(!op.sortedImport)return null;
 if(op.source!=='paper'||!op.evidenceId||!op.evidencePage)return 'Choose the original scorecard and page.';
 if(op.orderKnown||op.outOfOrder||op.orderDeclaration||op.kind==='sequence'||op.kind==='order')
  return 'Sorted scores have no recorded shooting order.';
 if(current)return null;
 if(op.kind!=='marks'||op.baseRevision!==0||op.predecessorId!==null)return 'Import scores into an empty end.';
 return sortedImportError(op.marks,preset);
}
