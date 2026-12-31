import {describe,expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import {photoContextSchema,photoSubjects,resolvePhotoContext,type PhotoContext} from '../src/domain/photo-evidence';
import {photoEntryName,photoOptions,type PhotoChoice} from '../src/client/photo-selection';
import {photoRetention} from '../src/domain/photo-retention';
import type {Bootstrap,Evidence,Grant,LaneVisit} from '../src/domain/types';

function setup(){
 const seed=createSampleData(),eventId=seed.events[0].id;
 const entries=seed.entries.slice(0,4).map((entry,i)=>({...entry,archerNumber:String(8+i),laneId:null,groupId:i===3?'seven':'six'}));
 const laneVisits=entries.map((entry,i):LaneVisit=>({
  id:'a'+i,entryId:entry.id,eventId,groupId:entry.groupId,laneId:null,kind:'assignment',
  distance:18,unit:'m',face:'40cm',firstEnd:1,lastEnd:null,sequence:1,at:'2026-03-01T12:00:00.000Z',actorId:'admin'
 }));
 const data:Bootstrap={...seed,siteId:'test',generation:1,revision:1,
  user:{id:'admin',name:'Test',email:'test@example.test',roles:['admin']},laneVisits,entries,
  groups:['six','seven'].map((id,i)=>({eventId,id,laneId:null,name:'Group '+(6+i),entryIds:entries.filter(e=>e.groupId===id).map(e=>e.id)}))};
 const scope={eventId,roundId:eventId};
 const context={kind:'group',groupId:'six',end:2,assignmentIds:['a0','a2']} satisfies PhotoContext;
 const choice:PhotoChoice={mode:'group',end:'2',place:'six',ids:context.assignmentIds};
 const options=(override:Partial<PhotoChoice>={})=>photoOptions(data,eventId,eventId,10,{...choice,...override});
 const upload=(override:Partial<typeof context>={})=>resolvePhotoContext({...context,...override},scope,data);
 const retained=()=>photoSubjects({...scope,photoContext:context},data);
 return {data,context,choice,scope,options,upload,retained};
}
describe('Photos by group number',()=>{
 it('offers the group in archer number order without inventing a lane, visit or target',()=>{
  const {data,options,context,upload}=setup();
  data.entries.reverse();
  const view=options();
  expect(view.visits).toEqual([]);
  expect(view.targetPossible).toBe(false);
  expect(view.groupPossible).toBe(true);
  expect(view.members.map(m=>m.entry.archerNumber)).toEqual(['8','9','10']);
  expect(view.choices.map(c=>c.place.name)).toEqual(['Group 6']);
  expect(view.context).toEqual(context);
  expect(upload()?.map(s=>s.entryId)).toEqual([data.laneVisits[0].entryId,data.laneVisits[2].entryId]);
  for(const end of ['','0','1.5','11'])expect(options({end}).context).toBeUndefined();
  expect(options({ids:['a1']}).context).toBeUndefined();
 });
 it('rejects the wrong group, event, round, unassigned entrants and repeated identities',()=>{
  const {data,context,scope,upload}=setup();
  for(const ids of [['a0'],['a0','a0'],['a0','a3'],['a0','unknown']])expect(upload({assignmentIds:ids})).toBeNull();
  expect(photoContextSchema.safeParse({...context,assignmentIds:Array.from({length:101},(_,i)=>String(i))}).success).toBe(false);
  expect(photoContextSchema.safeParse({...context,laneId:'extra'}).success).toBe(false);
  expect(upload({end:11})).toBeNull();
  expect(upload({groupId:'seven'})).toBeNull();
  expect(resolvePhotoContext(context,{...scope,roundId:'elsewhere'},data)).toBeNull();
  data.groups[0].eventId='other';expect(upload()).toBeNull();
  data.groups[0].eventId=scope.eventId;
  data.laneVisits[0].groupId=null;expect(upload()).toBeNull();
  data.laneVisits[0].groupId='six';
  data.laneVisits[2].entryId=data.laneVisits[0].entryId;expect(upload()).toBeNull();
 });
 it('stops a stale three-person selection instead of silently uploading the remaining two',()=>{
  const {data,context,options,upload,retained}=setup();
  const original=retained();
  expect(original).toHaveLength(2);
  const [first]=data.laneVisits;
  data.laneVisits.push({...first,id:'new',sequence:2,previousVisitId:first.id,firstEnd:2,groupId:'seven'});
  const state=options({ids:['a0','a1','a2']});
  expect(state.stale).toBe(true);expect(state.context).toBeUndefined();
  expect(state.choices.map(c=>c.place.id)).toEqual(['six','seven']);
  expect(upload()).toBeNull();
  expect(upload({end:1})).toEqual(original!.map(s=>({...s,firstEnd:1,lastEnd:1})));
  expect(options({end:'1'}).context).toEqual({...context,end:1});
  expect(retained()).toEqual(original);
  data.laneVisits.shift();expect(retained()).toBeNull();
 });
 it('distinguishes two bows with the number and bow on the selected end',()=>{
  const {data,scope}=setup();
  const [one,two]=data.entries;
  one.name=two.name='Alex';one.bow=two.bow='Compound';
  const visit={...data.laneVisits[0],setup:{bow:'Recurve',archerNumber:'42',division:'Open'}};
  expect(photoEntryName(data.entries,scope.eventId,one.id,visit)).toBe('Alex · #42 · Recurve');
  expect(photoEntryName(data.entries,scope.eventId,two.id)).toBe('Alex · #9 · Compound');
  expect(photoEntryName(data.entries,'other',one.id,visit)).toBe('Archer');
 });
 it('keeps a photo on hold if the group history cannot be read',()=>{
  const {data,scope,context}=setup();
  const photo={...scope,kind:'photo',photoContext:context,jobStatus:'complete'} as Evidence;
  expect(photoRetention(photo,data).holdReason).toBeNull();
  data.groups=[];expect(photoRetention(photo,data).holdReason).toBe('Photo context needs review');
 });
 it('offers a shared target only where two actual visits overlap, including a pair starting later',()=>{
  const {data,options}=setup();
  const [one,two,three]=data.laneVisits;
  for(const v of [one,two,three])v.laneId=data.lanes[0].id;
  one.kind='visit';one.lastEnd=3;two.kind='visit';two.firstEnd=4;
  expect(options().targetPossible).toBe(false);
  three.kind='visit';three.firstEnd=5;
  const target={mode:'target' as const,place:data.lanes[0].id,ids:['a1','a2']};
  expect(options(target).targetPossible).toBe(true);
  expect(options(target).context).toBeUndefined();
  expect(options({...target,end:'5'}).context).toEqual({kind:'target',laneId:target.place,end:5,visitIds:target.ids});
 });
 it('limits even an admin with an active scoring assignment to their assigned entries',()=>{
  const {data,scope,options}=setup();
  const grant:Grant={id:'active',userId:data.user.id,keeperId:'one',keeperName:'One',...scope,slot:'A',revoked:false,
   entryIds:data.entries.slice(0,2).map(e=>e.id),expiresAt:'2999-01-01T00:00:00Z'};
  data.grants=[grant];
  expect(options().context).toBeUndefined();
  expect(options().members.map(m=>m.visit.id)).toEqual(['a0','a1']);
  grant.entryIds.pop();expect(options().groupPossible).toBe(false);
 });
});
