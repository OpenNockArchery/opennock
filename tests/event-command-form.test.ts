import {createElement,type ComponentProps} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {EventCommandForm,type EventDraftBase} from '../src/client/views/EventCommandForm';

type Editor=ComponentProps<typeof EventCommandForm<EventDraftBase>>['editor'];
function alerts(rejection:string|undefined,error:string){
 const editor:Editor={value:{id:'open',commandId:'command',expectedVersion:1,reason:'',submitted:{},rejection},draft:{saving:false,saved:true,error:''},busy:null,pending:true,stale:false,error,notice:'',reviewed:false,disabled:true,reviewDescription:'',
  setReviewed:()=>{},edit:async()=>{},submit:async()=>{},reviewCurrent:async()=>{},cooldown:{seconds:0}};
 const html=renderToStaticMarkup(createElement(EventCommandForm<EventDraftBase>,{editor,label:'Change',reviewText:'',submitLabel:'Save',children:null}));
 return [...html.matchAll(/role="alert">([^<]*)</g)].map(match=>match[1]);
}
describe('a refused event change',()=>{
 it('says why once, now and after the form is opened again',()=>{
  expect(alerts('The event changed.','The event changed.')).toEqual(['The event changed.']);
  expect(alerts('The event changed.','')).toEqual(['The event changed.']);
 });
 it('still shows a different problem beside it, and one without a refusal',()=>{
  expect(alerts('The event changed.','No connection.')).toEqual(['The event changed.','No connection.']);
  expect(alerts(undefined,'No connection.')).toEqual(['No connection.']);
 });
});
