import {describe,expect,it} from 'vitest';
import {checkedEventList,configurationDefinition,type EventProjection} from '../src/client/event-commands';
import {calendarDate} from '../src/client/labels';
import {buildHoldCommand,checkedHoldReceipt,eventStanding,eventWhen,holdChoices,holdDraft,holdTitle} from '../src/client/event-hold';
import {eventHoldSchema,holdActions,holdFollows,HOLD_STATES} from '../src/domain/event-hold';
import {schemas} from '../src/server/validation';

const scope={siteId:'site',generation:1},event:EventProjection={id:'open',version:4,name:'Open',date:'2026-12-12',timezone:'UTC',presetId:'p',presetVersion:1,recordPolicy:'single',status:'active'};
const at='2026-12-12T10:00:00.000Z',actorId='owner';

describe('what people read about a held event',()=>{
 it('leaves a running event as it was',()=>{
  expect([eventWhen(event),eventStanding(event)]).toEqual([calendarDate('2026-12-12'),'In progress']);
  expect(holdDraft(event)).toMatchObject({action:'pause',expectedVersion:4,note:'',newDate:''});
 });
 it('names each state, and never shows a day that no longer applies',()=>{
  const held=(hold:EventProjection['hold'],status:EventProjection['status']='active')=>{const row={...event,status,hold};return [eventWhen(row),eventStanding(row),holdTitle(hold!)];};
  expect(held({state:'paused'})).toEqual([calendarDate('2026-12-12'),'Paused','Paused']);
  expect(held({state:'cancelled'})).toEqual([calendarDate('2026-12-12'),'Cancelled','Cancelled']);
  expect(held({state:'postponed'})).toEqual(['New date to be announced','Postponed','Postponed. New date to be announced.']);
  expect(holdTitle({state:'postponed',newDate:'2027-01-09'})).toMatch(/^Postponed to .*2027/);
  expect(eventWhen({...event,date:'2027-01-09',hold:{state:'postponed',newDate:'2027-01-09'}})).toBe(calendarDate('2027-01-09'));
  expect(held({state:'cancelled'},'published')[1]).toBe('Published · Cancelled');
 });
 it('reads lists with and without the notice, and never mixes it into event details',()=>{
  const row=(extra:object)=>({...scope,revision:9,canCreate:false,events:[{event:{id:'open',name:'Open',date:'2026-12-12',status:'active',version:4,...extra},actions:[],canRequest:false}]});
  expect(checkedEventList(row({}),scope).events[0].event).not.toHaveProperty('hold');
  expect(checkedEventList(row({hold:{state:'paused',note:'Rain'}}),scope).events[0].event.hold).toEqual({state:'paused',note:'Rain'});
  expect(()=>checkedEventList(row({hold:{state:'paused',actorId}}),scope)).toThrow();
  expect(configurationDefinition({...event,hold:{state:'paused'}})).toEqual(configurationDefinition(event));
 });
});

describe('the command an official sends',()=>{
 const draft=(patch:object)=>({...holdDraft(event),...patch});
 it('sends only what each choice needs',()=>{
  const input=(patch:object)=>buildHoldCommand(draft(patch),scope,'open').input;
  const typed={note:' Rain ',newDate:'2027-01-09',reason:'Storm'};
  expect(input({action:'pause',...typed})).toEqual({action:'pause',expectedVersion:4,note:'Rain'});
  expect(input({action:'postpone',...typed})).toEqual({action:'postpone',expectedVersion:4,note:'Rain',newDate:'2027-01-09'});
  expect(input({action:'postpone'})).toEqual({action:'postpone',expectedVersion:4});
  expect(input({action:'cancel',...typed})).toEqual({action:'cancel',expectedVersion:4,note:'Rain',reason:'Storm'});
  expect(input({action:'resume',...typed})).toEqual({action:'resume',expectedVersion:4});
  expect(input({action:'restore',...typed})).toEqual({action:'restore',expectedVersion:4,reason:'Storm'});
  for(const action of ['cancel','restore'])expect(()=>input({action,reason:' '})).toThrow('Give a reason.');
 });
 it('accepts only the answer to that command',()=>{
  const command=buildHoldCommand(draft({action:'postpone',newDate:'2027-01-09'}),scope,'open');
  const receipt={...scope,revision:12,eventId:'open',commandId:command.commandId,kind:'event-hold',submitted:command,result:{hold:{state:'postponed',newDate:'2027-01-09'},date:'2027-01-09',version:5}};
  expect(checkedHoldReceipt(receipt,scope,command).result.version).toBe(5);
  for(const changed of [{siteId:'other'},{eventId:'other'},{commandId:crypto.randomUUID()},{submitted:{...command,kind:'other'}},{result:{...receipt.result,version:6}},{result:{...receipt.result,hold:null}},{result:{...receipt.result,date:'2026-12-12'}}])
   expect(()=>checkedHoldReceipt({...receipt,...changed},scope,command)).toThrow('Couldn’t confirm this');
 });
});

describe('allowed changes',()=>{
 it('restores a cancelled event before anything else, and only then',()=>{
  expect(holdActions('cancelled')).toEqual(['restore']);
  expect([undefined,'paused','postponed'].map(state=>holdActions(state as never))).toEqual([['pause','postpone','cancel'],['resume','pause','postpone','cancel'],['resume','postpone','cancel']]);
  expect(holdChoices({state:'paused'})).toEqual(['pause','postpone','cancel']);
  expect(holdFollows('postponed','paused')).toBe(false);expect(holdFollows('cancelled','paused')).toBe(false);
  expect(holdFollows(undefined,undefined)).toBe(false);for(const state of HOLD_STATES){expect(holdFollows(undefined,state)).toBe(true);expect(holdFollows(state,undefined)).toBe(true);}
 });
 it('validates a stored notice strictly while accepting events without one',()=>{
  const stored={...event,participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'};
  expect(schemas.events.safeParse(stored).success).toBe(true);
  expect(schemas.events.safeParse({...stored,hold:{state:'paused',at,actorId}}).success).toBe(true);
  for(const hold of [{state:'delayed',at,actorId},{state:'paused',at},{state:'paused',at,actorId,newDate:'2027-01-09'},{state:'paused',at:'today',actorId},{state:'paused',at,actorId,note:''},{state:'paused',at,actorId,extra:1}]){
   expect(eventHoldSchema.safeParse(hold).success).toBe(false);expect(schemas.events.safeParse({...stored,hold}).success).toBe(false);
  }
 });
});
