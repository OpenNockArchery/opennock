import {roundIdOf,type Evidence,type Mark,type ScoreEnd} from './types';

/** Observation of the original page. Never a shooting order declaration. */
export type PaperCardOrder={
 marks:Mark[];
 scoreId:string;
 scoreRevision:number;
 actorId:string;
 at:string;
 evidenceId:string;
 evidencePage:number;
 evidenceVersion:number;
};
type Original=Evidence&{_version?:number};

type PageBinding=Pick<ScoreEnd,'source'|'evidenceId'|'evidencePage'|'entryId'|'slot'|'eventId'|'roundId'>;
export function originalPageMatches(score:PageBinding,item:Original|undefined):item is Original{
 return !!item&&score.source==='paper'&&!!score.evidencePage&&item.id===score.evidenceId&&item.kind==='scorecard'&&!item.deletion&&!item.cardPart&&
  item.eventId===score.eventId&&roundIdOf(item)===roundIdOf(score)&&item.slot===score.slot&&
  (!item.entryId||item.entryId===score.entryId)&&item.pages.some(p=>p.page===score.evidencePage&&p.status==='bound'&&p.entryId===score.entryId);
}

/** A queued local edit may outlive an evidence review. Never silently bind
 * it to a reissued page or an image that has since been withdrawn. */
export function currentTranscriptionPage(context:PageBinding,viewed:Original,current:Original|undefined){
 return !!current&&!current.withdrawal&&!current.sharingPaused&&current.id===viewed.id&&current.hash===viewed.hash&&
  current._version===viewed._version&&originalPageMatches(context,current);
}

/** A record edited after review can retain the page sequence only if its exact
 * arrows survive. A later return to the same values must not resurrect it. */
export function cardOrderMatches(score:ScoreEnd,order:PaperCardOrder){
 if(score.source!=='paper'||score.id!==order.scoreId||order.scoreRevision>score.revision||
  score.evidenceId!==order.evidenceId||score.evidencePage!==order.evidencePage||!score.marks.length||
  order.marks.length!==score.marks.length)return false;
 const marks=new Map(score.marks.map(mark=>[mark.id,mark.symbol]));
 return marks.size===score.marks.length&&order.marks.every(mark=>marks.get(mark.id)===mark.symbol&&marks.delete(mark.id));
}

// A fresh deployment changes the private storage key and the aggregate
// version. Only contiguous, validated key-only copies preserve the page review.
export function restoredPageVersions(item:Evidence,version:number){
 const move=item.restoredPageVersions;
 return {from:move?.through===version?move.from:version,through:version+1};
}

export function verifiedCardOrder(score:ScoreEnd,item:Original|undefined):PaperCardOrder|undefined{
 const order=score.paperCardOrder;
 if(!order||!cardOrderMatches(score,order)||!originalPageMatches(score,item))return;
 if(order.evidenceVersion===item._version)return order;
 const move=item.restoredPageVersions;
 if(move&&move.through===item._version&&move.from<=order.evidenceVersion&&order.evidenceVersion<move.through)return order;
}

/** Match occurrences individually. The two 9s on a sheet stay two arrows.
 * Unknown and blank are distinct values. The source can never add points. */
export function cardSequence(marks:Mark[],symbols:string[]):Mark[]|undefined{
 if(!marks.length||marks.length!==symbols.length)return;
 const available=marks.slice(),ordered:Mark[]=[];
 for(const symbol of symbols){
  const index=available.findIndex(mark=>mark.symbol===symbol);
  if(index<0)return;
  ordered.push(available.splice(index,1)[0]);
 }
 return ordered;
}
