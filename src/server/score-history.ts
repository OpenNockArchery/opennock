import type {ScoreEnd} from '../domain/types';
import {roundIdOf} from '../domain/types';
import type {ScoreHistoryPage,ScoreHistoryRow} from '../domain/score-history';

const pageSize=20;

// Apply before pagination, including a caller-supplied cursor. A newly
// captured end can reuse a key but cannot inherit the earlier card history.
export const currentScoreHistory=`NOT EXISTS(SELECT 1 FROM journal retirement
  WHERE retirement.generation=j.generation AND retirement.collection='scores' AND retirement.entity_id=j.entity_id
    AND retirement.deleted=1 AND retirement.seq>j.seq)`;

/**
 * Callers must authorize the current score and this keeper’s history first.
 * Never return a conflict submission, another keeper’s submission, an entire
 * audit record, or an account identifier. Read a bounded journal page, including
 * earlier revisions of a restored score even when user details are unavailable.
 */
export async function readScoreHistory(db:D1Database,generation:number,score:ScoreEnd,before?:number,showChecker=false,canReadEarlier?:(id:string,page:number)=>boolean,showReassignment=false):Promise<ScoreHistoryPage>{
 const beforeSeq=before===undefined?Number.MAX_SAFE_INTEGER:before;
 if(!Number.isSafeInteger(beforeSeq)||beforeSeq<1)throw Error('Invalid history cursor.');
 const page=await db.prepare(`WITH history AS MATERIALIZED (
   SELECT seq,body,mutation_id,generation FROM journal j
   WHERE generation=? AND collection='scores' AND entity_id=? AND deleted=0 AND seq<?
    AND ${currentScoreHistory}
    AND json_extract(body,'$.id')=? AND json_extract(body,'$.entryId')=?
    AND json_extract(body,'$.eventId')=? AND COALESCE(json_extract(body,'$.roundId'),json_extract(body,'$.eventId'))=?
    AND json_extract(body,'$.end')=? AND json_extract(body,'$.keeperId')=?
    AND json_extract(body,'$.slot')=? AND json_extract(body,'$.revision')<=?
    -- Flagging an existing record as disputed does not record another score.
    AND json_extract(body,'$.conflict') IS NOT 1
   ORDER BY seq DESC LIMIT ?
  )
  SELECT h.seq,h.body,
    COALESCE((SELECT json_extract(identity.body,'$.name') FROM journal identity
     WHERE identity.generation=h.generation AND identity.collection='identities' AND identity.deleted=0
      AND identity.entity_id=COALESCE(a.actor_id,json_extract(h.body,'$.actorId')) AND identity.seq<=h.seq
     ORDER BY identity.seq DESC LIMIT 1), CASE WHEN h.generation=1 THEN u.name END) AS actor,
    a.kind,a.reason,a.at,
    move.at AS movedAt,move.reason AS moveReason,
    CASE WHEN move.actor_id IS NOT NULL THEN COALESCE(
     (SELECT json_extract(reviewer.body,'$.name') FROM journal reviewer
       WHERE reviewer.generation=h.generation AND reviewer.collection='identities' AND reviewer.deleted=0
        AND reviewer.entity_id=move.actor_id AND reviewer.seq<=h.seq ORDER BY reviewer.seq DESC LIMIT 1),
     CASE WHEN h.generation=1 THEN (SELECT name FROM "user" WHERE id=move.actor_id) END)
    END AS movedBy,
    CASE WHEN a.kind='paper-source-change' THEN json_extract(a.after_json,'$.request.from.evidenceId') END AS previousFile,
    CASE WHEN a.kind='paper-source-change' THEN json_extract(a.after_json,'$.request.from.page') END AS previousPage
  FROM history h
  LEFT JOIN audit a ON a.generation=h.generation AND a.mutation_id=h.mutation_id
   AND a.entry_id=? AND (
    (a.kind IN ('score-marks','score-undo','score-order','score-delete','score-sequence','score-correction')
     AND a.actor_id=json_extract(h.body,'$.actorId') AND json_extract(a.after_json,'$.id')=?
     AND json_extract(a.after_json,'$.lastOperationId')=json_extract(h.body,'$.lastOperationId'))
    -- The scorer stays the author. This audit names the official who accepted it.
    OR (a.kind='submission-accepted' AND json_extract(a.after_json,'$.id')=?
     AND json_extract(a.after_json,'$.lastOperationId')=json_extract(h.body,'$.lastOperationId'))
    OR (a.kind='paper-source-change' AND a.actor_id=json_extract(a.after_json,'$.request.actorId')
     AND EXISTS(SELECT 1 FROM json_each(a.after_json,'$.scores') updated
      WHERE json_extract(updated.value,'$.id')=json_extract(h.body,'$.id')
       AND json_extract(updated.value,'$.revision')=json_extract(h.body,'$.revision'))))
  LEFT JOIN audit move ON ?=1 AND move.generation=h.generation AND move.mutation_id=h.mutation_id
    AND move.kind='paper-reassignment' AND move.entry_id=json_extract(h.body,'$.entryId')
    AND move.actor_id=json_extract(move.after_json,'$.request.actorId')
    AND json_extract(move.after_json,'$.request.id')=json_extract(h.body,'$.lastOperationId')
    AND json_extract(move.after_json,'$.request.evidenceId')=json_extract(h.body,'$.evidenceId')
  LEFT JOIN "user" u ON u.id=COALESCE(a.actor_id,json_extract(h.body,'$.actorId'))
  ORDER BY h.seq DESC`).bind(generation,score.id,beforeSeq,score.id,score.entryId,score.eventId,roundIdOf(score),score.end,score.keeperId,score.slot,score.revision,pageSize+1,score.entryId,score.id,score.id,Number(showReassignment))
  .all<{seq:number;body:string;actor:string|null;kind:string|null;reason:string|null;at:string|null;previousPage:number|null;previousFile:string|null;movedAt:string|null;movedBy:string|null;moveReason:string|null}>();
 const rows=page.results.slice(0,pageSize).map<ScoreHistoryRow>(row=>{
  const record=JSON.parse(row.body) as ScoreEnd;
  const changed=row.kind==='paper-source-change';
  const visible=changed&&showChecker&&row.previousFile&&row.previousPage&&canReadEarlier?.(row.previousFile,row.previousPage);
  return {revision:record.revision,source:record.source,...(record.sortedImport?{sortedImport:true}:{}),slot:record.slot,keeper:record.keeperName,
   actor:changed&&!visible?null:row.actor,at:changed&&row.at?row.at:record.receivedAt,kind:row.kind??'score-received',
   ...(showReassignment&&row.movedAt&&row.moveReason?{reassignment:{actor:row.movedBy,at:row.movedAt,reason:row.moveReason}}:{}),
   ...(changed&&visible&&row.previousPage?{previousPage:row.previousPage}:{}),
   ...(record.paperCheck?.paperRevision===record.revision?{kind:'paper-check',...(showChecker?{checker:record.paperCheck.checkerName,checkedAt:record.paperCheck.at}:{})}:{}),symbols:record.marks.map(m=>m.symbol),
   ...(record.writtenTotalRuling?.scoreRevision===record.revision?{acceptedTotal:record.writtenTotalRuling.calculatedTotal}:{}),
   reason:row.kind==='score-correction'||row.kind==='submission-accepted'||changed&&visible?row.reason:null,writtenTotal:record.writtenTotal,evidencePage:record.evidencePage};
 });
 return {rows,next:page.results.length>pageSize?page.results[pageSize-1].seq:null};
}
