export interface RotationRow {key:string;divisionKey:string|null}
export interface RotationPage {key:string;divisionKey:string|null;rowKeys:string[]}
export interface Rotation {pages:RotationPage[];index:number;cycle:number}
export function startRotation(rows:readonly RotationRow[],pageSize:number,cycle=1):Rotation {
  const groups=new Map<string|null,string[]>();
  for(const row of rows){const keys=groups.get(row.divisionKey)??[];if(!keys.includes(row.key))keys.push(row.key);groups.set(row.divisionKey,keys);}
  const ordered=[...groups].sort(([a],[b])=>a===null?1:b===null?-1:0),pages:RotationPage[]=[];
  for(const [divisionKey,keys]of ordered)for(let offset=0;offset<keys.length;offset+=Math.max(1,pageSize))pages.push({key:JSON.stringify([cycle,divisionKey,offset]),divisionKey,rowKeys:keys.slice(offset,offset+Math.max(1,pageSize))});
  return {pages,index:0,cycle};
}
/** Freeze membership/order for a cycle; permission and division removals take effect now. */
export function reconcileRotation(rotation:Rotation,rows:readonly RotationRow[]):Rotation {
  const byKey=new Map(rows.map(row=>[row.key,row]));
  return {...rotation,pages:rotation.pages.map(page=>({...page,rowKeys:page.rowKeys.filter(key=>byKey.has(key)&&byKey.get(key)!.divisionKey===page.divisionKey)}))};
}
export function advanceRotation(rotation:Rotation,rows:readonly RotationRow[],pageSize:number,direction=1):Rotation {
  const current=reconcileRotation(rotation,rows),next=current.index+direction;
  if(!current.pages.length||next>=current.pages.length)return startRotation(rows,pageSize,current.cycle+1);
  if(next<0)return {...current,index:Math.max(0,current.pages.length-1)};
  return {...current,index:next};
}
