import {z} from 'zod';
import {PAPER_CHECK_MAX_ENDS} from './paper-check';
import type {PaperCard,PaperCapture} from './paper-card';
import {paperOrigin as origin,scoringCard} from './paper-card-scores';
import {roundIdOf,type Evidence,type Event,type Round,type ScoreEnd} from './types';

const key=z.string().min(1).max(200).refine(value=>value.trim()===value);
const positive=z.number().int().positive().safe();
const page=z.object({evidenceId:key,page:positive.max(200),version:positive}).strict();
export type PaperPageRef=z.infer<typeof page>;
export const paperSourceChangeSchema=z.object({
 id:z.uuid(),siteId:key,generation:positive,actorId:key,from:page,to:page,
 scores:z.array(z.object({id:key,revision:positive}).strict()).min(1).max(PAPER_CHECK_MAX_ENDS),
 reason:z.string().trim().min(1).max(500),reopen:z.string().min(1).max(1024).optional(),
}).strict().refine(input=>new Set(input.scores.map(score=>score.id)).size===input.scores.length);
export type PaperSourceChange=z.infer<typeof paperSourceChangeSchema>;
export type PaperLink={cardId:string;revision:number;captureId:string};

/** Only reopen the publication the reviewer actually saw. Another device
 * may have closed or published the round without editing these scores. */
export function paperReopening(event:Event,round:Round):string|undefined{
 if(!round.publication&&round.status!=='closed'&&event.status!=='published'&&event.status!=='closed')return;
 return JSON.stringify([round.id,round.status,round.closedAt,round.publication?.snapshotId,round.publication?.revision,
  event.status,event.publication?.revision,event.publication?.at]);
}

export function distinctPaperPages(from:Evidence,page:number,to:Evidence,toPage:number){
 if(page===toPage&&from.hash===to.hash)return false;
 const a=origin(from,page),b=origin(to,toPage);
 return a.page!==b.page||a.id!==b.id&&a.hash!==b.hash;
}

/** The new page has not been checked. Neither a decision on a written total
 * nor an observation of card order transfers to a different source. Mark IDs,
 * original recorder, receipt, visit and shooting sequence are unchanged. */
export function changePaperSource(score:ScoreEnd,to:PaperPageRef):ScoreEnd{
 const edited={...score,revision:score.revision+1,evidenceId:to.evidenceId,evidencePage:to.page};
 delete edited.paperCheck;
 delete edited.paperCardOrder;
 delete edited.writtenTotalRuling;
 return edited;
}

/** Match by the retained original and page, including crops and repeated
 * uploads. A replacement must be the current capture for this particular
 * card. A loose upload can also be linked to the first identified card.
 * Shared pages may have several subjects. Never guess among matches. */
export function paperChangeLink(score:ScoreEnd,from:Evidence,to:Evidence,toPage:number,
 cards:Iterable<PaperCard>,captures:Iterable<PaperCapture>):PaperLink|undefined{
 const available=[...cards],history=[...captures];
 scoringCard(score,to,toPage,available,history);
 const old=origin(from,score.evidencePage!),next=origin(to,toPage);
 const prior=new Set<string>(),current=new Map<string,Set<string>>();
 const matches=(part:PaperCapture['parts'][number],target:ReturnType<typeof origin>)=>
  (part.originalId===target.id||part.originalHash===target.hash)&&part.page===target.page;
 for(const capture of history){
  if(capture.eventId!==score.eventId||capture.roundId!==roundIdOf(score))continue;
  if(capture.parts.some(part=>matches(part,old)))prior.add(capture.cardId);
  if(capture.parts.some(part=>matches(part,next))){
   const versions=current.get(capture.cardId)??new Set<string>();
   versions.add(capture.id);current.set(capture.cardId,versions);
  }
 }
 let link:PaperLink|undefined;
 const targets=new Set<string>();
 for(const card of available){
  if(card.eventId!==score.eventId||card.roundId!==roundIdOf(score)||card.entryId!==score.entryId||
     !prior.has(card.id)&&!current.has(card.id))continue;
  if(card.status==='duplicate'){
   if(!card.duplicateOf)throw Error('Choose the original card.');
   targets.add(card.duplicateOf.cardId);
   continue;
  }
  if(card.slot!==score.slot||card.keeperId!==null&&card.keeperId!==score.keeperId)
   throw Error('Check the record and original scorer on the paper card.');
  if(link)throw Error('More than one paper card matches. Review the cards first.');
  if(!current.get(card.id)?.has(card.captureId))
   throw Error('Choose Replace scan on this paper card first, then select its new page.');
  if(card.status!=='readable')throw Error('Check that the replacement scan is readable first.');
  link={cardId:card.id,revision:card.revision,captureId:card.captureId};
 }
 if(targets.size&&(!link||targets.size!==1||!targets.has(link.cardId)))throw Error('Use the original card instead of a duplicate.');
 return link;
}
