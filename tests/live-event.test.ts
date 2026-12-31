import {describe,expect,it} from 'vitest';
import {liveRows} from '../src/domain/live-event';
import {roundsForEvent} from '../src/domain/rounds';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap,LaneVisit,ScoreEnd} from '../src/domain/types';

const at='2026-12-10T18:30:00Z';
function fixture(){
 const data:Bootstrap={...createSampleData(),siteId:'sample',generation:1,revision:1,user:{id:'reviewer',email:'reviewer@example.test',name:'Reviewer',roles:['admin']}};
 const event=data.events[0],entry=data.entries[0],round=roundsForEvent(data,event)[0],preset=data.presets[0];
 const group=data.groups[0];
 const another={...group,name:'Group 12',id:'g12',entryIds:[data.entries[1].id]};
 group.name='Group 2';group.entryIds=group.entryIds.filter(id=>id!==data.entries[1].id);
 data.entries[1].groupId=another.id;
 data.groups=[group,another];
 const visit:LaneVisit={id:'v1',entryId:entry.id,eventId:event.id,firstEnd:1,lastEnd:null,sequence:1,at,actorId:'organizer',
  groupId:group.id,laneId:group.laneId,unit:'m',distance:18,face:'40 cm',setup:{division:'Open',bow:'Recurve',archerNumber:'1'}};
 const score:ScoreEnd={id:'score',eventId:event.id,entryId:entry.id,keeperId:'keeper',keeperName:'Alex',slot:'A',end:1,revision:1,
  laneVisitId:visit.id,marks:['8','7','9'].map((symbol,i)=>({id:String(i),symbol})),lastOperationId:'record',orderKnown:false,
  outOfOrder:false,source:'digital',actorId:'keeper',clientAt:at,receivedAt:at};
 data.laneVisits=[visit];
 return {data,entry,group,another,visit,score,round,rows:()=>liveRows(data,round,preset)};
}
describe('live scoring groups',()=>{
 it('uses group numbers even when two groups share a lane or no lane exists',()=>{
  const {rows,data,group,another,visit}=fixture();
  expect(rows().slice(0,2).map(r=>[r.group,r.lane,r.assignmentIssue])).toEqual([
   ['Group 2','Sample lane 1',false],['Group 12','Sample lane 1',false]
  ]);
  data.lanes=[];group.laneId=another.laneId=visit.laneId=null;
  expect(rows().slice(0,2).map(r=>[r.group,r.lane,r.assignmentIssue])).toEqual([
   ['Group 2',null,false],['Group 12',null,false]
  ]);
 });
 it('reports conflicting assignments for the same entry without picking a group',()=>{
  const {data,another,rows,visit}=fixture();
  data.laneVisits.push({...visit,id:'another',groupId:another.id});
  expect(rows()[0]).toMatchObject({group:null,lane:null,assignmentIssue:true});
 });
 it('changes group after the completed end and retains the recorded bow, distance and score',()=>{
  const {data,another,score,visit,rows}=fixture();
  data.laneVisits.push({...visit,id:'v2',sequence:2,firstEnd:2,previousVisitId:visit.id,groupId:another.id,laneId:null,distance:20,
   setup:{bow:'Compound',division:'Senior',archerNumber:'6'}});
  data.scores.push({...score,marks:score.marks.slice(0,2)});
  expect(rows()[0]).toMatchObject({group:'Group 2',bow:'Recurve',distance:'18 m',state:'partial',total:15});
  data.scores=[score];
  expect(rows()[0]).toMatchObject({group:'Group 12',bow:'Compound',lane:null,distance:'20 m',total:24,assignmentIssue:false});
  expect(score.laneVisitId).toBe(visit.id);expect(visit.setup?.bow).toBe('Recurve');
 });
 it('keeps unsent, unknown and zero results distinct and never infers arrival from scoring',()=>{
  const {data,rows,score}=fixture();
  data.scores.push({...score,receivedAt:''});
  expect(rows()[0]).toMatchObject({state:'empty',arrived:false,total:null,receivedAt:null});
  data.scores=[{...score,marks:score.marks.map(m=>({...m,symbol:'?'}))}];
  expect(rows()[0]).toMatchObject({arrived:false,total:null,complete:0});
  data.scores=[{...score,marks:score.marks.map(m=>({...m,symbol:'M'}))}];
  expect(rows()[0]).toMatchObject({state:'received',total:0,complete:1,arrived:false});
 });
 it('does not add two keepers together or discard differences with the same total',()=>{
  const {data,rows,score,round}=fixture();
  round.policyDeclarations[0].policy='double';
  data.scores=[score];
  expect(rows()[0]).toMatchObject({state:'provisional',total:24});
  data.scores.push({...score,id:'other',slot:'B',keeperId:'second',marks:score.marks.map(m=>({...m,symbol:'8'}))});
  expect(rows()[0]).toMatchObject({state:'mismatch',total:24});
 });
});
