import {z} from 'zod';
import type {CardExtract} from './card-extract';
import type {EvidencePage} from './evidence-pages';
import {roundIdOf,type Evidence} from './types';

export const withdrawalReason=z.enum(['wrong-archer','wrong-area','duplicate']);
export const withdrawalSchema=z.object({
 reason:withdrawalReason,originalVersion:z.number().int().positive().safe(),actorId:z.string().min(1).max(200),at:z.iso.datetime(),
}).strict();
export type Withdrawal=z.infer<typeof withdrawalSchema>;

/** Express a crop on the displayed page. Coordinates are fractions of the
 * page, so a rotated scan and a smaller rendering use the same outline. */
export function areaBounds(area:CardExtract,rotation:CardExtract['rotation']=0){
 let x=area.x/area.sourceWidth,y=area.y/area.sourceHeight;
 let width=area.width/area.sourceWidth,height=area.height/area.sourceHeight;
 for(let n=(rotation-area.rotation+360)%360;n>0;n-=90){
  [x,y,width,height]=[1-y-height,x,height,width];
 }
 return {x,y,width,height};
}

export function reviewAreas(item:Evidence,page:number,copies:readonly Evidence[]){
 return copies.filter(copy=>{
  const area=copy.extract;
  return area&&area.originalId===item.id&&area.originalHash===item.hash&&area.page===page&&
   copy.id!==item.id&&copy.hash!==item.hash&&!copy.deletion&&!copy.withdrawal&&copy.kind==='scorecard'&&
   copy.mimeType==='image/png'&&copy.jobStatus==='complete'&&copy.eventId===item.eventId&&roundIdOf(copy)===roundIdOf(item)&&
   !!copy.entryId&&!!copy.slot&&(!item.slot||item.slot===copy.slot)&&copy.pageCount===1&&copy.pages.length===1&&
   copy.pages[0].page===1&&copy.pages[0].status==='bound'&&copy.pages[0].entryId===copy.entryId;
 }).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
}

export function overlappingAreas(a:CardExtract,b:CardExtract){
 if(a.originalHash!==b.originalHash||a.page!==b.page)return false;
 const p=areaBounds(a),q=areaBounds(b);
 // Adjacent rectangles can have a roundoff error after a turn.
 return Math.min(p.x+p.width,q.x+q.width)-Math.max(p.x,q.x)>1e-10&&
  Math.min(p.y+p.height,q.y+q.height)-Math.max(p.y,q.y)>1e-10;
}

export function areaConflict(files:readonly Evidence[]){
 if(files.length>200)return 'A page can have up to 200 areas.';
 if(new Set(files.map(file=>file.entryId)).size<2)return 'Save a copy for each archer on this page.';
 for(let i=0;i<files.length;i++){
  for(let j=0;j<i;j++){
   const a=files[j],b=files[i];
   if(a.hash===b.hash)return 'Areas '+(j+1)+' and '+(i+1)+' show the same image. Check both copies.';
   if(overlappingAreas(a.extract!,b.extract!))return 'Areas '+(j+1)+' and '+(i+1)+' overlap. Check both copies.';
  }
 }
}

export function areasCurrent(page:EvidencePage,files:readonly Evidence[]){
 const set=page.areas;
 return !!set&&set.count===files.length&&set.copyIds.length===files.length&&files.every((f,i)=>f.id===set.copyIds[i]);
}

export function pendingAreas(item:Evidence,page:EvidencePage,copies:readonly Evidence[]){
 if(page.status!=='split')return false;
 const files=reviewAreas(item,page.page,copies);
 return !areasCurrent(page,files)||!!areaConflict(files);
}

/** A later release or withdrawal changes the set the organizer reviewed.
 * Keep the signed-off page and recount the outstanding work separately. */
export function pendingEvidenceCount(files:readonly Evidence[]){
 const copies=new Map<string,Evidence[]>();
 for(const file of files)if(file.extract){
  const key=file.extract.originalId,list=copies.get(key)??[];
  list.push(file);copies.set(key,list);
 }
 return files.filter(file=>file.jobStatus!=='complete'||file.pages.some(page=>
  pendingAreas(file,page,copies.get(file.id)??[]))).length;
}
