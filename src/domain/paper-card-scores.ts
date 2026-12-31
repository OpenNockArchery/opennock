import type {PaperCard,PaperCapture} from './paper-card';
import {roundIdOf,type Evidence,type ScoreEnd} from './types';

type RecordRef=Pick<ScoreEnd,'entryId'|'slot'|'keeperId'>;
type ScoreRef=RecordRef&Pick<ScoreEnd,'eventId'|'roundId'>;
type Part=PaperCapture['parts'][number];
export function paperOrigin(item:Evidence,page:number){
 return item.extract?{id:item.extract.originalId,hash:item.extract.originalHash,page:item.extract.page}:
  {id:item.id,hash:item.hash,page};
}
export const paperPageKey=(eventId:string,roundId:string,hash:string,page:number)=>JSON.stringify([eventId,roundId,hash,page]);
export const partKey=(card:PaperCard,part:Part)=>paperPageKey(card.eventId,card.roundId,part.originalHash,part.page);
const matchesKeeper=(card:PaperCard,score:RecordRef)=>card.entryId===score.entryId&&card.slot===score.slot&&
 (card.keeperId===null||card.keeperId===score.keeperId);
const sameRegion=(a:Part,b:Part)=>a.x===b.x&&a.y===b.y&&a.width===b.width&&a.height===b.height&&
 a.sourceWidth===b.sourceWidth&&a.sourceHeight===b.sourceHeight&&a.rotation===b.rotation;

/** A score can use a loose page or one readable, current card. A duplicate
 * on that page is harmless only while its own original covers the same page.
 * A decision about one archer must not discard another archer's card. */
export function scoringCard(score:ScoreRef,evidence:Evidence,page:number,cards:Iterable<PaperCard>,captures:Iterable<PaperCapture>){
 const origin=paperOrigin(evidence,page),versions=new Map<string,Set<string>>(),samePiece=new Set<string>();
 for(const capture of captures){
  if(capture.eventId!==score.eventId||capture.roundId!==roundIdOf(score))continue;
  for(const part of capture.parts){
   if(part.page!==origin.page||part.originalHash!==origin.hash&&part.originalId!==origin.id)continue;
   const matches=versions.get(capture.cardId)??new Set<string>();
   matches.add(capture.id);versions.set(capture.cardId,matches);
   if(!evidence.extract||sameRegion(part,evidence.extract))samePiece.add(capture.cardId);
  }
 }
 let recorded:PaperCard|undefined,identified=false;
 const targets=new Set<string>();
 for(const card of cards){
  if(card.eventId!==score.eventId||card.roundId!==roundIdOf(score)||!versions.has(card.id))continue;
  if(card.entryId!==score.entryId&&(card.entryId!==null||!samePiece.has(card.id)))continue;
  identified=true;
  if(card.status==='excluded')throw Error('This card was excluded. Choose a different scan.');
  if(card.status==='duplicate'){
   if(!card.duplicateOf)throw Error('Choose the original card.');
   targets.add(card.duplicateOf.cardId);
   continue;
  }
  if(!matchesKeeper(card,score))throw Error('Check the archer and original scorer on this card.');
  if(!versions.get(card.id)!.has(card.captureId)||card.status!=='readable')continue;
  if(recorded)throw Error('More than one card matches. Review the cards first.');
  recorded=card;
 }
 if(targets.size&&(!recorded||targets.size!==1||!targets.has(recorded.id)))throw Error('Use the original card instead of a duplicate.');
 if(identified&&!recorded)throw Error('Choose the current, readable scan of this card.');
 return recorded;
}

export const movedCard=(a:PaperCard,b:PaperCard)=>a.entryId!==b.entryId||a.keeperId!==b.keeperId||a.slot!==b.slot;
export const changesSource=(a:PaperCard,b:PaperCard)=>movedCard(a,b)||b.status==='duplicate'||b.status==='excluded'&&a.status!=='excluded';
export const referencedCardMessage='Other scans refer to this card. Keep the original and its current assignment.';

/** Protect every original ever used by the score, including earlier captures
 * and crops. A second upload can point back to the same scored original. */
export function protectsScoredPage(before:PaperCard,after:PaperCard,score:RecordRef,key:string,
 target?:PaperCard,targetCapture?:PaperCapture){
 if(before.entryId!==score.entryId&&after.entryId!==score.entryId)return false;
 if(after.status==='duplicate'&&target?.status==='readable'&&matchesKeeper(target,score)&&targetCapture?.id===target.captureId&&
   targetCapture.parts.some(part=>partKey(target,part)===key))return false;
 return true;
}
