import {originalPageMatches,verifiedCardOrder} from '../../domain/paper-order';
import {sortMarks} from '../../domain/scoring';
import {hasShootingOrder} from '../../domain/sorted-import';
import type {Evidence,Mark,Preset,ScoreEnd} from '../../domain/types';
import {dateTime} from './shared';

export const orderLabels={low:'Low to high',entered:'Entered order',card:'Card order'};
export type ArrowOrder=keyof typeof orderLabels;

// Only use the originals already released to this viewer. Recheck the
// binding, evidence version and individual arrow identities after each sync.
export function coachingSource(record:ScoreEnd,evidence:readonly Evidence[]){
 const item=record.evidenceId?evidence.find(file=>file.id===record.evidenceId):undefined;
 const original=originalPageMatches(record,item)?item:undefined;
 const card=verifiedCardOrder(record,original);
 return {record,original,card};
}
export type CoachingSource=ReturnType<typeof coachingSource>;
const hasInput=({record}:CoachingSource)=>!record.sortedImport&&record.marks.length>0;
export function orderOptions(sources:readonly CoachingSource[],preferred:ArrowOrder){
 const options:ArrowOrder[]=['low'];
 if(sources.some(hasInput))options.push('entered');
 if(sources.some(source=>source.card))options.push('card');
 return {options,value:options.includes(preferred)?preferred:'low' as const};
}

export function viewArrows(source:CoachingSource,preset:Preset,order:ArrowOrder){
 const {record,card}=source;
 const shown=order==='entered'&&hasInput(source)?'entered':order==='card'&&card?'card':'low';
 const marks=shown==='card'?card!.marks:shown==='entered'?record.marks:sortMarks(record.marks,preset,'low');
 const unavailable=shown!==order?orderLabels[order]+' unavailable':record.sortedImport?'Entered order unavailable':undefined;
 return {marks,label:orderLabels[shown],unavailable};
}
export const arrowText=(marks:readonly Mark[])=>marks.map(mark=>mark.symbol||'Blank').join(' · ')||'No arrows yet';
export const sourceLabel=(record:ScoreEnd)=>record.sortedImport?'Imported scores':record.source==='paper'?'Paper':'Digital';
export const shotOrderLabel=(record:ScoreEnd)=>hasShootingOrder(record)?'Shooting order recorded':
 !record.sortedImport&&record.outOfOrder?'Out of order for this end':'Shooting order not recorded';

export function ArrowOrderButtons({name,control,choose}:{name:string;control:ReturnType<typeof orderOptions>;choose:(order:ArrowOrder)=>void}){
 if(control.options.length<2)return null;
 return <div className="order-switch coaching-order-switch" role="group" aria-label={name}>
  {control.options.map(order=><button key={order} type="button" aria-pressed={control.value===order} onClick={()=>choose(order)}>{orderLabels[order]}</button>)}
 </div>;
}
export function OriginalCard({source}:{source:CoachingSource}){
 const {original,card,record}=source;
 if(!original)return null;
 return <div className="coaching-original">
  <a href={'/api/evidence/'+encodeURIComponent(original.id)+'/file'} target="_blank" rel="noreferrer">Open source card · page {record.evidencePage}</a>
  {card&&<small>Card order recorded {dateTime(card.at)}</small>}
 </div>;
}
