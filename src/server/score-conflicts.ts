import type {ScoreEnd,ScoreOperation} from '../domain/types';
import {roundIdOf} from '../domain/types';
import type {ConflictPage} from '../domain/score-history';
import {currentScoreHistory} from './score-history';

// Called only after checking correction rights for this exact record.
// Match the committed conflict marker to the submitting operation, never
// another end, another keeper, an unaccepted edit or a prior dispute.
export async function readConflicts(db:D1Database,generation:number,score:ScoreEnd,version:number,before=Number.MAX_SAFE_INTEGER):Promise<ConflictPage>{
 const limit=20;
 const result=await db.prepare(`SELECT j.seq,o.body,o.received_at
  FROM journal j JOIN operations o ON o.generation=j.generation AND o.mutation_id=j.mutation_id
  WHERE j.generation=? AND j.collection='scores' AND j.entity_id=? AND j.deleted=0 AND j.seq<?
   AND ${currentScoreHistory}
   AND json_extract(j.body,'$.conflict')=1 AND json_extract(j.body,'$.revision')=?
   AND json_extract(j.body,'$.lastOperationId')=? AND o.status='conflict' AND o.entry_id=?
  ORDER BY j.seq DESC LIMIT ?`).bind(generation,score.id,before,score.revision,score.lastOperationId,score.entryId,limit+1)
  .all<{seq:number;body:string;received_at:string}>();
 if(!result.success)throw Error('Could not load the scoring conflict.');
 const alternatives=result.results.slice(0,limit).map(row=>{
  const op=JSON.parse(row.body) as ScoreOperation;
  if(op.eventId!==score.eventId||roundIdOf(op)!==roundIdOf(score)||op.entryId!==score.entryId||
    op.keeperId!==score.keeperId||op.slot!==score.slot||op.end!==score.end||op.source!==score.source||
    op.evidenceId!==score.evidenceId||op.evidencePage!==score.evidencePage)throw Error('The saved end could not be verified.');
  return {symbols:op.marks.map(m=>m.symbol),at:row.received_at,orderKnown:op.orderKnown,outOfOrder:op.outOfOrder,
   ...(op.writtenTotal===undefined?{}:{writtenTotal:op.writtenTotal})};
 });
 return {scoreId:score.id,revision:score.revision,version,alternatives,next:result.results.length>limit?result.results[limit-1].seq:null};
}
