import {z} from 'zod';
import {roundIdOf,type Evidence} from './types';

const id=z.string().min(1).max(200);
const pageNumber=z.number().int().positive().max(200);
export const pageLinkSchema=z.object({
 evidenceId:id,page:pageNumber,version:z.number().int().positive().safe(),
}).strict();
export const areaReviewSchema=z.object({
 count:z.number().int().min(0).max(200),copyIds:z.array(id).max(200),
}).strict();
export const editablePageSchema=z.object({
 areas:areaReviewSchema.optional(),
 page:pageNumber,status:z.enum(['pending','bound','split','excluded','duplicate','replaced']),
 entryId:id.optional(),note:z.string().max(2000).optional(),linkedPage:pageLinkSchema.optional(),
}).strict();
export const evidencePageSchema=editablePageSchema.refine(value=>!value.areas||
 value.status==='split'&&value.areas.count>=2&&value.areas.count===value.areas.copyIds.length&&
 new Set(value.areas.copyIds).size===value.areas.count).refine(value=>value.status==='replaced'?!!value.linkedPage:!value.linkedPage||value.status==='duplicate');
export type EvidencePage=z.infer<typeof evidencePageSchema>;
export type PageLink=z.infer<typeof pageLinkSchema>;
export type VersionedFile=Evidence&{_version?:number};

export function needsLink(status:EvidencePage['status']){
 return status==='replaced'||status==='duplicate';
}
export function needsPageReview(page:EvidencePage){
 return page.status==='pending'||page.status==='bound'&&!page.entryId||needsLink(page.status)&&!page.linkedPage;
}
export function pageCounts(pages:readonly EvidencePage[]){
 const counts={pending:0,bound:0,split:0,duplicate:0,replaced:0,excluded:0,reviewed:0};
 for(const page of pages){
  if(needsPageReview(page))counts.pending++;
  else{counts[page.status]++;counts.reviewed++;}
 }
 return counts;
}
export function isPageReview(item:Evidence){
 return item.pages.some(page=>!!page.linkedPage||page.status==='replaced');
}
export function pageFile(file:Evidence){
 return file.kind==='scorecard'&&!file.deletion&&!file.extract&&file.pageCount>0&&file.pages.length===file.pageCount&&
  new Set(file.pages.map(p=>p.page)).size===file.pageCount&&file.pages.every(p=>p.page>0&&p.page<=file.pageCount);
}

export function samePageLink(a:PageLink|undefined,b:PageLink|undefined){
 return a?.evidenceId===b?.evidenceId&&a?.page===b?.page&&a?.version===b?.version;
}

// A page always points straight to a retained original. Never follow a chain
// and never infer the archer, record or shooting order from a similar image.
export function usablePage(source:Evidence,page:EvidencePage,file:Evidence,target:EvidencePage){
 return file.eventId===source.eventId&&roundIdOf(file)===roundIdOf(source)&&file.slot!==null&&
  (!source.slot||file.slot===source.slot)&&target.status==='bound'&&!!target.entryId&&
  (!file.entryId||file.entryId===target.entryId)&&(!source.entryId||source.entryId===target.entryId)&&
  (!page.entryId||page.entryId===target.entryId)&&
  (file.id!==source.id||page.page!==target.page)&&
  (page.status!=='replaced'||file.hash!==source.hash||page.page!==target.page);
}

/** Called at the same point in both live review and archive replay. A new
 * reference pins the version seen in the picker. A later review note or
 * restore can advance that version without moving the retained page. */
export function pageLinkIssue(previous:Evidence|undefined,item:Evidence,version:number,
 resolve:(id:string)=>VersionedFile|undefined,entries:ReadonlyMap<string,string>){
 if(!pageFile(item))return 'Check the pages on this scorecard.';
 for(const page of item.pages){
  const ref=page.linkedPage;
  if(!needsLink(page.status)){
   if(ref)return 'Only a duplicate or a replaced page can refer to another page.';
   continue;
  }
  if(!ref)return 'Choose the page to keep for page '+page.page+'.';
  const target:VersionedFile|undefined=ref.evidenceId===item.id?item:resolve(ref.evidenceId);
  const current=ref.evidenceId===item.id?version:target?._version;
  const retained=target?.pages.find(p=>p.page===ref.page);
  const prior=previous?.pages.find(p=>p.page===page.page);
  const unchanged=prior?.status===page.status&&samePageLink(prior.linkedPage,ref)&&prior.entryId===page.entryId&&previous?.slot===item.slot;
  if(!target||target.id!==ref.evidenceId||!pageFile(target)||!current||ref.version>current||!unchanged&&ref.version!==current||
   !retained||!usablePage(item,page,target,retained)||!item.slot||!page.entryId||entries.get(page.entryId)!==item.eventId)
   return 'Check the page to keep for page '+page.page+'. Choose an assigned page for the same archer and record.';
 }
}

/** Once another upload references a page, its file and archer must remain
 * reachable. Metadata and unrelated pages can still be reviewed. */
export function keptPageIssue(item:Evidence,incoming:Iterable<Evidence>){
 for(const source of incoming)for(const page of source.pages){
  const ref=page.linkedPage;
  if(!ref||ref.evidenceId!==item.id||source.id===item.id)continue;
  const kept=item.pages.find(p=>p.page===ref.page);
  if(!kept||!pageFile(item)||!usablePage(source,page,item,kept))
   return 'Another scan refers to page '+ref.page+'. Update that review first.';
 }
}

// Compare the original file and page even when an upload has a new ID or
// was cropped from a second copy. A duplicate may legitimately point to an
// identical upload, but only the retained page can supply another score.
export function originalKey(file:Evidence){
 return JSON.stringify([file.eventId,roundIdOf(file),file.extract?.originalHash??file.hash]);
}
export function aliasIssue(item:Evidence,others:Iterable<Evidence>){
 if(item.kind!=='scorecard')return;
 const key=originalKey(item);
 const pages=new Map(item.pages.map(p=>[item.extract?.page??p.page,p]));
 const conflict=(a:EvidencePage,b:EvidencePage,file:Evidence)=>{
  const ref=a.linkedPage;
  if(!ref)return false;
  if(b.linkedPage)return ref.evidenceId!==b.linkedPage.evidenceId||ref.page!==b.linkedPage.page;
  if(b.status!=='bound'&&b.status!=='split')return false;
  return ref.evidenceId!==file.id||ref.page!==b.page;
 };
 for(const other of others){
  if(other.kind!=='scorecard'||item.id===other.id||originalKey(other)!==key)continue;
  for(const page of other.pages){
   const number=other.extract?.page??page.page;
   const own=pages.get(number);
   if(own&&(conflict(own,page,other)||conflict(page,own,item)))
    return 'This page appears in another upload. Keep one copy and mark the others as duplicates.';
  }
 }
}
