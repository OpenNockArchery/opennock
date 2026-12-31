import {roundIdOf,type Evidence} from './types';
import type {PaperCapture,PaperCard} from './paper-card';
import type {CardExtract,CardPart} from './card-extract';

export function cardPartGroup(file:Evidence){
 const {cardId,captureId}=file.cardPart!;
 return JSON.stringify([file.eventId,roundIdOf(file),file.entryId,file.slot,cardId,captureId]);
}
export function cardPartId(file:Evidence){
 return JSON.stringify([cardPartGroup(file),file.cardPart!.number]);
}

/** Reviewing other pages can advance a file's version without changing its
 * pixels. The issued region must still be the exact area the organizer saw. */
export function sameCardArea(part:CardExtract,copy:CardExtract){
 return copy.originalId===part.originalId&&copy.originalHash===part.originalHash&&
  copy.originalVersion>=part.originalVersion&&copy.page===part.page&&copy.rotation===part.rotation&&
  copy.sourceWidth===part.sourceWidth&&copy.sourceHeight===part.sourceHeight&&
  copy.x===part.x&&copy.y===part.y&&copy.width===part.width&&copy.height===part.height;
}
export function matchesPart(file:Evidence,card:PaperCard|undefined,capture:PaperCapture|undefined,issuing:boolean){
 const ref=file.cardPart,copy=file.extract;
 if(file.withdrawal||!ref||!copy||!card||!capture||!file.entryId||!file.slot||file.kind!=='scorecard'||file.deletion||
    card.status!=='readable'||card.id!==ref.cardId||card.captureId!==ref.captureId||
    card.revision<ref.revision||issuing&&card.revision!==ref.revision||
    card.entryId!==file.entryId||card.slot!==file.slot||card.eventId!==file.eventId||card.roundId!==roundIdOf(file)||
    capture.id!==ref.captureId||capture.cardId!==card.id||capture.eventId!==card.eventId||
    capture.roundId!==card.roundId||capture.parts.length!==ref.total||ref.total<2)return false;
 const part=capture.parts[ref.number-1];
 return !!part&&sameCardArea(part,copy);
}
export function issuedFrom(source:Evidence|undefined,file:Evidence){
 if(!source||!file.extract)return false;
 const current=source.pages.find(p=>p.page===file.extract!.page);
 return source.id===file.extract.originalId&&source.hash===file.extract.originalHash&&
  source.kind==='scorecard'&&!source.extract&&!source.deletion&&source.eventId===file.eventId&&
  roundIdOf(source)===roundIdOf(file)&&(!source.entryId||source.entryId===file.entryId)&&
  (!source.slot||source.slot===file.slot)&&!!current&&['pending','bound','split'].includes(current.status)&&
  (!current.entryId||current.entryId===file.entryId);
}
export function samePart(a:CardPart|undefined,b:CardPart|undefined){
 return a?.cardId===b?.cardId&&a?.captureId===b?.captureId&&a?.revision===b?.revision&&
  a?.number===b?.number&&a?.total===b?.total;
}
