import {roundIdOf,type ScoreEnd} from './types';

// The two JSON snapshots share a D1 row with audit and identity metadata.
export const PAPER_CHECK_AUDIT_BYTES=1_900_000;
export const PAPER_CHECK_MAX_ENDS=1000;

/** A reviewer attests to this exact received pair. A check creates an
 * annotated revision of the paper record. It never changes the mark actor,
 * source, order, score receipt time or partner's record. */
export interface PaperCheck {
 id:string;
 actorId:string;
 checkerName:string;
 at:string;
 paperRevision:number;
 otherId:string;
 otherRevision:number;
 evidenceVersion:number;
}

/** The restricted client projection can confirm a check on two already
 * visible records without exposing the reviewer's identity or the original. */
export type VisibleCheck=Pick<PaperCheck,'paperRevision'|'otherId'|'otherRevision'>;

export function paperCheckCurrent(paper:ScoreEnd,other:ScoreEnd):boolean {
 const checked=paper.paperCheck??paper.visibleCheck;
 return !!checked&&paper.source==='paper'&&other.source==='digital'&&!!paper.evidenceId&&!!paper.evidencePage&&
  paper.eventId===other.eventId&&roundIdOf(paper)===roundIdOf(other)&&paper.entryId===other.entryId&&
  paper.end===other.end&&paper.slot!==other.slot&&paper.keeperId!==other.keeperId&&
  !!paper.receivedAt&&!!other.receivedAt&&!paper.conflict&&!other.conflict&&!paper.contextReview&&!other.contextReview&&
  checked.paperRevision===paper.revision&&checked.otherId===other.id&&checked.otherRevision===other.revision;
}
export function needsPaperCheck(a:ScoreEnd,b:ScoreEnd):boolean {
 if(a.source==='paper')return !paperCheckCurrent(a,b);
 if(b.source==='paper')return !paperCheckCurrent(b,a);
 return false;
}
