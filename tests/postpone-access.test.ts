import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {buildHoldCommand,checkedHoldAccess,checkedHoldReceipt,holdDraft,offeredAccess,sameAccess} from '../src/client/event-hold';
import {PostponeAccess} from '../src/client/views/PostponeAccess';
import {EXTEND_MAX,type EndingAccess,type HoldAccess} from '../src/domain/event-hold';

const scope={siteId:'site',generation:1},date='2027-01-09',dayEnds='2027-01-10T07:59:59.000Z',until='2027-01-11T07:59:59.000Z';
const row=(id:string,extra:Partial<EndingAccess>={}):EndingAccess=>({id,version:2,name:'Sam '+id,round:'Round 1',archers:4,actions:['score'],selfScoring:false,expiresAt:'2027-01-02T01:00:00.000Z',status:'extend',...extra});
const access=(assignments:EndingAccess[],extra:Partial<HoldAccess>={}):HoldAccess=>({...scope,revision:9,eventId:'open',date,timezone:'America/Los_Angeles',dayEnds,until,ending:assignments.length,canExtend:true,assignments,...extra});
const show=(found:HoldAccess|undefined,state:object={})=>renderToStaticMarkup(createElement(PostponeAccess,{found,failed:false,loading:false,retry:()=>{},offer:found&&offeredAccess(found),checked:false,onChange:()=>{},...state}));

describe('what an organizer reads before postponing',()=>{
 it('names each scorer, when they lose access where the event is held, and leaves the choice off',()=>{
  const html=show(access([row('a',{actions:['check-in']}),row('b',{selfScoring:true,archers:1,round:'Afternoon'}),row('c',{actions:['score','correct']})]));
  for(const text of ['Sam a','Round 1 · 4 archers','Afternoon · Own card','<span>Check in archers</span>','<span>Record scores</span>','<span>Record scores, Correct scores</span>','These assignments end before Jan 9 is over','Extend all of these tasks to the end of Jan 10','The extra day lets phones that reconnect late send their scores.','If you leave this off, their access still ends at the times above.'])expect(html).toContain(text);
  expect(html).toMatch(/Ends Jan 1, 5:00\sPM/);expect(html).toContain('type="checkbox"');expect(html).not.toContain('checked=""');
 });
 it('keeps access that can’t be extended apart, and offers nothing for it',()=>{
  const html=show(access([row('a',{status:'ended'}),row('b',{status:'review'}),row('c',{status:'corrections'})]));
  for(const text of ['Access already ended. Make a new assignment','Can’t be extended.','Correct records'])expect(html).toContain(text);
  expect(html).not.toContain('checkbox');
  expect(offeredAccess(access([row('a',{status:'ended'}),row('b')]))).toEqual({until,assignments:[{id:'b',expectedVersion:2}]});
 });
 it('says who can extend it when this organizer can’t',()=>{
  const html=show(access([],{ending:3,canExtend:false}));
  expect(html).toContain('3 scoring assignments end');expect(html).toContain('An administrator, or an organizer with “Assign event tasks”, can extend them.');expect(html).not.toContain('checkbox');
 });
 it('is clear when nobody is affected, too many are, or the check fails',()=>{
  expect(show(access([]))).toContain('No scoring access ends before');
  const many=Array.from({length:EXTEND_MAX+1},(_value,index)=>row('n'+index));
  expect(show(access(many))).toContain('Extend these in Preparation.');expect(show(access(many))).not.toContain('checkbox');
  expect(show(undefined,{failed:true})).toContain('nobody’s access changes');
 });
});
describe('the command that keeps scorers’ access',()=>{
 const event={id:'open',version:4},extendAccess=offeredAccess(access([row('a'),row('b')]))!;
 it('carries the list only with a new date',()=>{
  const input=(patch:object)=>buildHoldCommand({...holdDraft(event),extendAccess,...patch},scope,'open').input;
  expect(input({action:'postpone',newDate:date})).toEqual({action:'postpone',expectedVersion:4,newDate:date,extendAccess});
  expect(input({action:'postpone'})).toEqual({action:'postpone',expectedVersion:4});
  for(const action of ['pause','resume'])expect(input({action,newDate:date})).toEqual({action,expectedVersion:4});
 });
 it('believes only an answer that extended exactly that many',()=>{
  const command=buildHoldCommand({...holdDraft(event),action:'postpone',newDate:date,extendAccess},scope,'open');
  const receipt=(extended?:number)=>({...scope,revision:12,eventId:'open',commandId:command.commandId,kind:'event-hold',submitted:command,result:{hold:{state:'postponed',newDate:date},date,version:5,...(extended?{extended}:{})}});
  expect(checkedHoldReceipt(receipt(2),scope,command).result.extended).toBe(2);
  for(const extended of [undefined,1,3])expect(()=>checkedHoldReceipt(receipt(extended),scope,command)).toThrow('Couldn’t confirm this');
 });
 it('accepts a check only for this event and day, and notices any change since',()=>{
  const found=access([row('a')]);expect(checkedHoldAccess(found,scope,'open',date)).toEqual(found);
  for(const changed of [{siteId:'other'},{generation:2},{eventId:'other'},{date:'2027-01-10'},{ending:2},{canExtend:false}])expect(()=>checkedHoldAccess({...found,...changed},scope,'open',date)).toThrow();
  expect(sameAccess(offeredAccess(found),offeredAccess(access([row('a')])))).toBe(true);
  for(const next of [access([row('a',{version:3})]),access([row('a'),row('b')]),access([])])expect(sameAccess(offeredAccess(found),offeredAccess(next))).toBe(false);
 });
});
