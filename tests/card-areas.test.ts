import {describe,expect,it} from 'vitest';
import type {Evidence} from '../src/domain/types';
import type {CardExtract} from '../src/domain/card-extract';
import {areaBounds,areaConflict,areasCurrent,overlappingAreas,pendingEvidenceCount,reviewAreas} from '../src/domain/card-areas';
import {editablePageSchema,evidencePageSchema} from '../src/domain/evidence-pages';
import {splitReviewIssue} from '../src/server/validation';

const crop:CardExtract={originalId:'sheet',originalHash:'a'.repeat(64),originalVersion:1,page:1,
 rotation:0,sourceWidth:300,sourceHeight:150,x:0,y:0,width:100,height:150};
const page={page:1,status:'split' as const,areas:{count:3,copyIds:['a','b','c']}};
const sheet:Evidence={id:'sheet',kind:'scorecard',entryId:null,slot:'A',eventId:'event',mimeType:'application/pdf',
 hash:crop.originalHash,name:'Scores.pdf',hold:false,keep:false,expiresAt:null,pageCount:1,pages:[page],jobStatus:'complete',
 actorId:'admin',createdAt:'2026-12-01T00:00:00.000Z',bytes:1};
const [a,b,c]=page.areas.copyIds.map((id,index):Evidence=>({...sheet,id,mimeType:'image/png',hash:id.repeat(63)+'0',
 entryId:id,extract:{...crop,x:index*100},pages:[{page:1,status:'bound',entryId:id}]}));
const stopped:Evidence={...b,withdrawal:{at:'2026-12-03T00:00:00.000Z',reason:'wrong-archer',actorId:'admin',originalVersion:2}};
const earlier:Evidence={...sheet,pages:[{page:1,status:'pending'}]};
const entries=new Map(['a','b','c'].map(id=>[id,'event']));
describe('areas on a shared scorecard',()=>{
 it('aligns portrait and landscape outlines with an unrotated or turned page',()=>{
  const box={...crop,x:30,y:45,width:60,height:60};
  for(const [turn,x,y,width,height] of [[0,.1,.3,.2,.4],[90,.3,.1,.4,.2],[180,.7,.3,.2,.4],[270,.3,.7,.4,.2]] as const){
   const rotated=areaBounds(box,turn);
   for(const key of ['x','y','width','height'] as const)expect(rotated[key]).toBeCloseTo(({x,y,width,height})[key]);
   const w=turn%180?150:300,h=turn%180?300:150;
   const again=areaBounds({...box,rotation:turn,x:x*w,y:y*h,width:width*w,height:height*h,sourceWidth:w,sourceHeight:h});
   for(const key of ['x','y','width','height'] as const)expect(again[key]).toBeCloseTo(areaBounds(box)[key]);
  }
 });
 it('permits touching edges but catches a single-pixel overlap, even for another orientation',()=>{
  const turned={...crop,rotation:90 as const,sourceWidth:150,sourceHeight:300,x:0,y:100,width:150,height:100};
  expect(overlappingAreas(crop,turned)).toBe(false);
  expect(overlappingAreas(crop,{...turned,y:99})).toBe(true);
  expect(overlappingAreas(crop,{...turned,y:99,page:2})).toBe(false);
  expect(areaConflict([a,b,c])).toBeUndefined();
  expect(areaConflict([a,b,{...c,extract:{...crop,x:199}}])).toMatch(/2 and 3 overlap/);
  expect(areaConflict([a,b,{...c,hash:a.hash}])).toMatch(/same image/);
 });
 it('separates drafts from approved snapshots and requires each active copy exactly once',()=>{
  const incomplete={...page,areas:{count:0,copyIds:[]}};
  expect(editablePageSchema.safeParse(incomplete).success).toBe(true);
  expect(evidencePageSchema.safeParse(incomplete).success).toBe(false);
  expect(evidencePageSchema.safeParse({...page,status:'bound'}).success).toBe(false);
  expect(evidencePageSchema.safeParse({...page,areas:{count:3,copyIds:['a','b','b']}}).success).toBe(false);
  expect(reviewAreas(sheet,1,[c,a,stopped,b])).toEqual([a,b,c]);
  expect(areasCurrent(page,[a,b,c])).toBe(true);
  expect(areasCurrent(page,[a,{...b,id:'changed'},c])).toBe(false);
  expect(areasCurrent(page,[a,c])).toBe(false);
 });
 it('reopens the review if any area is added, withdrawn or replaced, even at the same count',()=>{
  expect(pendingEvidenceCount([sheet,a,c,b])).toBe(0);
  expect(pendingEvidenceCount([sheet,a,c,stopped])).toBe(1);
  expect(pendingEvidenceCount([sheet,a,b,c,{...c,id:'d'}])).toBe(1);
  const replacement={...b,id:'new'};
  expect(pendingEvidenceCount([sheet,a,c,stopped,replacement])).toBe(1);
  const checked={...sheet,pages:[{...page,areas:{count:3,copyIds:['a','c','new']}}]};
  expect(pendingEvidenceCount([checked,a,c,stopped,replacement])).toBe(0);
 });
 it('requires fresh approval and retains a valid historical review without a recorded count',()=>{
  const old={...sheet,pages:[{page:1,status:'split' as const}]};
  expect(splitReviewIssue(earlier,old,1,[a,b,c],entries,true)).toBeUndefined();
  expect(splitReviewIssue(earlier,old,1,[a,b,c],entries)).toBeTruthy();
  expect(splitReviewIssue(sheet,old,2,[a,b,c],entries,true)).toBeTruthy();
  expect(splitReviewIssue(earlier,sheet,1,[a,b,c],entries)).toBeUndefined();
  expect(splitReviewIssue(earlier,sheet,1,[a,b,{...c,extract:{...crop,x:199}}],entries)).toMatch(/overlap/);
  expect(splitReviewIssue(earlier,sheet,1,[a,b,{...c,extract:{...c.extract!,originalVersion:2}}],entries)).toBeTruthy();
  expect(splitReviewIssue(earlier,sheet,1,[a,b,{...c,extract:{...c.extract!,originalId:'similar'}}],entries)).toBeTruthy();
 });
});
