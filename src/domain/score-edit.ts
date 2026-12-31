import type {ScoreEnd,ScoreOperation} from './types';
import {sameOrderDeclarationRef} from './shooting-order';

/** Validate a destructive correction against the exact record head. The operation
 * carries the proposed post-state; surviving marks keep their stable identities. */
export function scoreEditError(current:ScoreEnd|undefined,operation:ScoreOperation):string|null {
 if(operation.kind!=='delete'&&operation.kind!=='sequence')return null;
 if(!current)return 'This correction requires an existing received record.';
 if(operation.orderKnown!==current.orderKnown||operation.outOfOrder!==current.outOfOrder||operation.writtenTotal!==current.writtenTotal)
  return 'This correction cannot change order flags or the written total.';
 if(!sameOrderDeclarationRef(operation.orderDeclaration,current.orderDeclaration))
  return 'This correction cannot change the captured shooting-order declaration.';
 const prior=new Map(current.marks.map(mark=>[mark.id,mark.symbol]));
 const next=new Map(operation.marks.map(mark=>[mark.id,mark.symbol]));
 if(operation.kind==='delete'){
  if(prior.size!==current.marks.length||next.size!==operation.marks.length||current.marks.length!==operation.marks.length+1)
   return 'Delete must remove exactly one existing mark.';
  const removed=current.marks.filter(mark=>!next.has(mark.id));
  if(removed.length!==1||operation.marks.some(mark=>prior.get(mark.id)!==mark.symbol))return 'Delete must preserve every surviving mark.';
  const survivors=current.marks.filter(mark=>mark.id!==removed[0].id);
  if(survivors.some((mark,index)=>operation.marks[index]?.id!==mark.id))return 'Delete must preserve the surviving mark order.';
  return null;
 }
 if(prior.size!==current.marks.length||next.size!==operation.marks.length||current.marks.length!==operation.marks.length||
   operation.marks.some(mark=>!prior.has(mark.id)||prior.get(mark.id)!==mark.symbol))return 'Sequence correction must only reorder the existing marks.';
 return null;
}
