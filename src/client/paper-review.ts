import {validateMarks} from '../domain/scoring';
import type {Mark,Preset} from '../domain/types';

/** Compare multisets, even while showing entered or observed order. Match
 * same-position occurrences first, so duplicates don't hide the extra arrow. */
export function differingArrows(left:readonly Mark[],right:readonly Mark[]){
 const a=new Set(left.map(mark=>mark.id)),b=new Set(right.map(mark=>mark.id));
 left.forEach((mark,i)=>{
  if(mark.symbol===right[i]?.symbol){a.delete(mark.id);b.delete(right[i].id);}
 });
 for(const mark of left){
  if(!a.has(mark.id))continue;
  const match=right.find(other=>b.has(other.id)&&other.symbol===mark.symbol);
  if(match){a.delete(mark.id);b.delete(match.id);}
 }
 return {a,b,count:Math.max(a.size,b.size)};
}

/** Name each changed arrow by its entered position, whatever order is on screen. */
export function correctionSummary(before:readonly Mark[],after:readonly Mark[],preset:Preset):string[]{
 // A format may use Blank as a scoring value of its own.
 let empty='Blank';while(preset.marks.some(mark=>mark.symbol===empty))empty='('+empty+')';
 const name=(mark:Mark)=>mark.symbol||empty;
 const changes=Array.from({length:Math.max(before.length,after.length)},(_,i)=>{
  const from=before[i],to=after[i],label='arrow '+(i+1)+': ';
  if(!from)return label+name(to)+' added';
  if(!to)return label+name(from)+' removed';
  return from.symbol===to.symbol?'':label+name(from)+' → '+name(to);
 }).filter(Boolean);
 if(!changes.length)return [];
 const [old,next]=[before,after].map(marks=>{
  const result=validateMarks([...marks],preset);
  return result.complete?String(result.total):'incomplete';
 });
 return [...changes,'total '+(old===next?'stays '+next:old+' → '+next)];
}
