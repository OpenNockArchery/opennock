import {createElement,type ComponentProps,type FunctionComponent} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it,vi} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {EventHold} from '../src/domain/event-hold';
import type {Bootstrap} from '../src/domain/types';
import {AccessForm,GroupForm} from '../src/client/views/AdminAssignments';
import {CheckInView} from '../src/client/views/CheckInView';
import {MovementView} from '../src/client/views/MovementView';
import {ResultsView} from '../src/client/views/ResultsView';
import {RoundEditor} from '../src/client/views/RoundEditor';

// These forms need a browser's saved work. The rest of Results renders without one.
vi.mock('../src/client/views/AudienceSettings',()=>({AudienceSettingsEditor:()=>null,AudienceLink:()=>null}));
vi.mock('../src/client/views/MissingDivisions',()=>({MissingDivisions:()=>null}));
const NOTE='Lightning nearby. Wait in the clubhouse.';
const hold:EventHold={state:'paused',note:NOTE,at:'2026-09-01T10:00:00.000Z',actorId:'operator'};
function screens(roles:Bootstrap['user']['roles'],value?:EventHold){
 const data:Bootstrap={...createSampleData('admin'),siteId:'admin',generation:1,revision:1,user:{id:'operator',name:'Sam Reader',email:'sam@example.test',roles}};
 if(value)data.events[0].hold=value;
 const vault={readDraft:()=>undefined,snapshot:()=>({})} as unknown as ComponentProps<typeof ResultsView>['vault'];
 const show=<P extends object>(view:FunctionComponent<P>,props:object)=>renderToStaticMarkup(createElement(view as unknown as FunctionComponent<Record<string,unknown>>,{data,refresh:async()=>{},vault,busy:false,save:async()=>{},...props}));
 return {show,data,waiting:[{eventId:data.events[0].id,roundId:data.events[0].id}]};
}
const notices=(html:string)=>(html.match(/aria-label="Event status"/g)??[]).length;

describe('an event that is not going ahead says so wherever it is worked on',()=>{
 const all:[string,Bootstrap['user']['roles'],(on:ReturnType<typeof screens>)=>string][]=[
  ['Check-in',['admin'],on=>on.show(CheckInView,{})],
  ['Check-in for an event official',['scorer'],on=>on.show(CheckInView,{})],
  ['the organizer’s Results',['admin'],on=>on.show(ResultsView,{})],
  ['the organizer’s Results while scores are waiting',['admin'],on=>on.show(ResultsView,{pendingRounds:on.waiting})],
  ['an archer’s Results while scores are waiting',['participant'],on=>on.show(ResultsView,{pendingRounds:on.waiting})],
  ['Groups & lanes',['admin'],on=>on.show(MovementView,{})],
  ['Rounds',['admin'],on=>on.show(RoundEditor,{})],
  ['Groups',['admin'],on=>on.show(GroupForm,{})],
  ['Scoring access',['admin'],on=>on.show(AccessForm,{users:[on.data.user],directory:'ready',startNew:()=>{}})]
 ];
 it.each(all)('%s',(_name,roles,view)=>{
  const held=view(screens(roles,hold));
  expect(notices(held)).toBe(1);expect(held).toContain('Paused');expect(held).toContain(NOTE);
  // Nothing is added while the event runs normally.
  expect(notices(view(screens(roles)))).toBe(0);
 });
});
