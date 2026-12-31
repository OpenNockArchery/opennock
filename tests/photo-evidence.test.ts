import {describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {evidenceUploadCanonical,evidenceUploadSchema} from '../src/domain/evidence-upload';
import {photoContextSchema,photoSubjects,photoVisitBounds,resolvePhotoContext,type PhotoContext} from '../src/domain/photo-evidence';
import type {Bootstrap,Entry,LaneVisit,Round} from '../src/domain/types';

function fixture():Bootstrap{
 const sample=createSampleData('photo-context'),event=sample.events[0],round:Round={id:'round-one',eventId:event.id,name:'Round 1',ordinal:1,presetId:sample.presets[0].id,presetVersion:1,status:'open',policyDeclarations:[{id:'policy',policy:'single',kind:'initial',effectiveAt:'2026-01-01T00:00:00.000Z',actorId:'admin',scope:'whole-round'}]},entries=sample.entries.slice(0,3).map((entry,index)=>({...entry,id:`entry-${index+1}`} as Entry));
 const laneId=sample.lanes[0].id,visits:LaneVisit[]=entries.map((entry,index)=>({id:`visit-${index+1}`,eventId:event.id,roundId:round.id,entryId:entry.id,groupId:'group',laneId:index===2?'other-lane':laneId,firstEnd:1,lastEnd:5,distance:18,unit:'m',face:'40 cm',at:'2026-01-01T00:00:00.000Z',actorId:'admin',...(index===0?{supersededAt:'2026-01-02T00:00:00.000Z'}:{})}));
 return {...sample,siteId:'site',generation:1,revision:1,user:{id:'admin',name:'Admin',email:'admin@example.test',roles:['admin']},entries,rounds:[round],laneVisits:visits};
}

describe('target-photo context',()=>{
 it('resolves an end only inside its event, pinned round and selected visit range',()=>{
  const data=fixture(),scope={eventId:data.events[0].id,roundId:'round-one'},entryId=data.entries[0].id;
  expect(resolvePhotoContext({kind:'end',entryId,end:3,visitId:'visit-1'},scope,data)).toEqual([{entryId,firstEnd:3,lastEnd:3}]);
  expect(resolvePhotoContext({kind:'end',entryId,end:6,visitId:'visit-1'},scope,data)).toBeNull();
  expect(resolvePhotoContext({kind:'end',entryId:'missing',end:3},scope,data)).toBeNull();
  expect(resolvePhotoContext({kind:'end',entryId,end:3,visitId:'visit-2'},scope,data)).toBeNull();
  expect(resolvePhotoContext({kind:'end',entryId,end:3},{eventId:'other-event',roundId:'round-one'},data)).toBeNull();
 });

 it('resolves a visit to its end range and accepts historical superseded visits',()=>{
  const data=fixture(),entryId=data.entries[0].id;
  expect(resolvePhotoContext({kind:'visit',visitId:'visit-1'},{eventId:data.events[0].id,roundId:'round-one'},data)).toEqual([{entryId,firstEnd:1,lastEnd:5}]);
  expect(resolvePhotoContext({kind:'visit',visitId:'visit-1'},{eventId:data.events[0].id,roundId:data.events[0].id},data)).toBeNull();
  const assignment={...data,laneVisits:data.laneVisits.map(visit=>visit.id==='visit-1'?{...visit,kind:'assignment' as const}:visit)};
  expect(resolvePhotoContext({kind:'visit',visitId:'visit-1'},{eventId:data.events[0].id,roundId:'round-one'},assignment)).toBeNull();
  expect(resolvePhotoContext({kind:'end',entryId,end:1,visitId:'visit-1'},{eventId:data.events[0].id,roundId:'round-one'},assignment)).toBeNull();
 });

 it('caps a historical visit at its immediate successor without shifting its identity',()=>{
  const data=fixture(),eventId=data.events[0].id,roundId='round-one',prior=data.laneVisits[0],child={...data.laneVisits[1],entryId:prior.entryId,firstEnd:3,sequence:2,previousVisitId:prior.id},history={...data,laneVisits:data.laneVisits.map(visit=>visit.id===prior.id?{...visit,sequence:1}:visit.id===child.id?child:visit)};
  expect(photoVisitBounds(history,history.laneVisits[0],data.presets[0].ends)).toEqual([1,2]);
  expect(resolvePhotoContext({kind:'visit',visitId:prior.id},{eventId,roundId},history)).toEqual([{entryId:prior.entryId,firstEnd:1,lastEnd:2}]);
  const legacyParent={...prior,sequence:undefined},legacyChild={...child,sequence:1},legacyHistory={...data,laneVisits:data.laneVisits.map(visit=>visit.id===prior.id?legacyParent:visit.id===child.id?legacyChild:visit)};
  expect(resolvePhotoContext({kind:'visit',visitId:prior.id},{eventId,roundId},legacyHistory)).toEqual([{entryId:prior.entryId,firstEnd:1,lastEnd:2}]);
  expect(resolvePhotoContext({kind:'end',entryId:prior.entryId,end:3,visitId:prior.id},{eventId,roundId},history)).toBeNull();
  expect(resolvePhotoContext({kind:'target',laneId:prior.laneId!,end:3,visitIds:[prior.id,data.laneVisits[2].id]},{eventId,roundId},history)).toBeNull();
  const competing={...history,laneVisits:[...history.laneVisits,{...child,id:'competing-child',sequence:2}]};
  expect(resolvePhotoContext({kind:'visit',visitId:prior.id},{eventId,roundId},competing)).toBeNull();
  const sameEnd={...history,laneVisits:history.laneVisits.map(visit=>visit.id===child.id?{...child,firstEnd:1}:visit)};
  expect(resolvePhotoContext({kind:'visit',visitId:prior.id},{eventId,roundId},sameEnd)).toBeNull();
 });

 it('requires target context visits to be distinct, same-lane entries covering that end',()=>{
  const data=fixture(),eventId=data.events[0].id,roundId='round-one',laneId=data.lanes[0].id,context:PhotoContext={kind:'target',laneId,end:3,visitIds:['visit-1','visit-2']};
  expect(resolvePhotoContext(context,{eventId,roundId},data)).toEqual(data.entries.slice(0,2).map(entry=>({entryId:entry.id,firstEnd:3,lastEnd:3})));
  expect(resolvePhotoContext({...context,visitIds:['visit-1','visit-1']},{eventId,roundId},data)).toBeNull();
  expect(resolvePhotoContext({...context,visitIds:['visit-1','visit-3']},{eventId,roundId},data)).toBeNull();
  const assignment={...data,laneVisits:data.laneVisits.map(visit=>visit.id==='visit-2'?{...visit,kind:'assignment' as const}:visit)};
  expect(resolvePhotoContext(context,{eventId,roundId},assignment)).toBeNull();
  expect(resolvePhotoContext({...context,laneId:'missing'},{eventId,roundId},data)).toBeNull();
  expect(resolvePhotoContext({...context,end:6},{eventId,roundId},data)).toBeNull();
 });

 it('fails closed for malformed or legacy-unassociated retention subjects',()=>{
  const data=fixture(),photo={kind:'photo' as const,eventId:data.events[0].id,roundId:'round-one'};
  expect(photoSubjects(photo,data)).toBeNull();
  expect(photoSubjects({...photo,photoContext:{kind:'target',laneId:'bad',end:1,visitIds:[]} as never},data)).toBeNull();
  expect(photoContextSchema.safeParse({kind:'target',laneId:'lane',end:1,visitIds:['same','same']}).success).toBe(false);
 });

 it('binds context into new command identity while preserving legacy canonical hashes',async()=>{
  const data=fixture(),legacy=evidenceUploadSchema.parse({id:'command',siteId:'site',generation:1,actorId:'admin',eventId:data.events[0].id,roundId:'round-one',entryId:null,slot:null,kind:'photo',name:'target.png',bytes:1,hash:'a'.repeat(64)}),withContext=evidenceUploadSchema.parse({...legacy,photoContext:{kind:'end',entryId:data.entries[0].id,end:1}});
  expect(evidenceUploadCanonical(legacy)).toBe(JSON.stringify(['command','site',1,'admin',data.events[0].id,'round-one',null,null,'photo','target.png',1,'a'.repeat(64)]));
  expect(evidenceUploadCanonical(withContext)).not.toBe(evidenceUploadCanonical(legacy));
  expect(evidenceUploadSchema.safeParse({...legacy,photoContext:{kind:'target',laneId:'lane',end:1,visitIds:[]}}).success).toBe(false);
 });
});
