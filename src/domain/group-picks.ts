import {z} from 'zod';

/** Where an archer was when a group form picked them. A later change elsewhere needs a decision before saving. */
const id=z.string().min(1).max(200),pick=z.object({entryId:id,groupId:id.nullable(),laneId:id.nullable()}).strict();
export type ArcherPick=z.infer<typeof pick>;
export const picksSchema=z.array(pick).max(1000);
interface Placed {id:string;groupId?:string|null;laneId?:string|null}
const placed=({id,groupId,laneId}:Placed):ArcherPick=>({entryId:id,groupId:groupId||null,laneId:groupId?null:laneId||null});

/** Archers already picked keep where they were then. */
export function pickArchers(entries:readonly Placed[],added:readonly string[],earlier:readonly ArcherPick[]=[]):ArcherPick[]|undefined{
 const picks=added.flatMap(id=>{const entry=entries.find(entry=>entry.id===id);return earlier.find(row=>row.entryId===id)??(entry?placed(entry):[]);});
 return picks.length?picks:undefined;
}
/** Picked archers who have been given another group or lane since. Those already in this group need nothing. */
export function movedSince<T extends Placed>(entries:readonly T[],groupId:string,chosen:readonly string[],picks:readonly ArcherPick[]=[]):T[]{
 return entries.filter(entry=>{
  const pick=chosen.includes(entry.id)&&entry.groupId!==groupId&&picks.find(row=>row.entryId===entry.id),now=placed(entry);
  return pick&&(pick.groupId!==now.groupId||pick.laneId!==now.laneId);
 });
}
export const movedMessage=(moved:readonly {name?:string}[])=>moved.length===1&&moved[0].name?`${moved[0].name} was assigned somewhere else. Review the group before saving.`:`${moved.length} archers were assigned somewhere else. Review the group before saving.`;
