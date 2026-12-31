import {expect,it} from 'vitest';
import type {LaneVisit} from '../src/domain/types';
import {shootingPlace,visitChoice} from '../src/client/shooting-place';

const data={
 groups:[{id:'archers',eventId:'shoot',name:'Group 6',laneId:'current',entryIds:['a']}],
 lanes:[
  {id:'early',name:'Lane 4',distance:18,unit:'m' as const,face:'40 cm'},
  {id:'current',name:'Lane 7',distance:25,unit:'m' as const,face:'60 cm'}
 ]
};
const group:LaneVisit={id:'setup',groupId:'archers',laneId:null,entryId:'a',eventId:'shoot',firstEnd:1,lastEnd:3,
 distance:18,unit:'m',face:'40 cm',actorId:'manager',at:'2026-10-20T01:02:03Z'};

it('shows a numbered group without borrowing its current lane',()=>{
 expect(shootingPlace(data,group)).toBe('Group 6');
 expect(visitChoice(data,group)).toBe('Group 6 · 18 m · 40 cm');
});
it('distinguishes repeat visits and preserves the original lane and distance',()=>{
 const old={...group,laneId:'early'};
 expect(visitChoice(data,{...old,sequence:3})).toBe('Group 6 · Lane 4 · 18 m · 40 cm · Visit 3');
 expect(visitChoice(data,{...old,sequence:1})).not.toEqual(visitChoice(data,{...old,sequence:3}));
});
it('distinguishes an individual, a lane alone, and an unavailable reference',()=>{
 expect(shootingPlace(data,{...group,groupId:null})).toBe('Individual');
 expect(shootingPlace(data,{...group,groupId:null,laneId:'early'})).toBe('Lane 4');
 expect(shootingPlace(data,{...group,eventId:'other'})).toBe('Unknown group');
 expect(shootingPlace(data,{...group,laneId:'removed'})).toBe('Group 6 · Unknown lane');
});
