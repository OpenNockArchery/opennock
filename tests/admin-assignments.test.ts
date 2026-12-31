import {createElement,type ComponentProps} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe,expect,it} from 'vitest';
import {AccessForm,GroupForm,SelfScoringField,endedAccess,extendSelfScoring,removeAccess} from '../src/client/views/AdminAssignments';
import {expiryInstant,localExpiry} from '../src/client/event-operations';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap,Grant,Group} from '../src/domain/types';

function fixture(){
 const data:Bootstrap={...createSampleData('admin'),siteId:'admin',generation:1,revision:1,
  user:{id:'private-operator-key',name:'Sam Reader',email:'sam@example.test',roles:['admin']}};
 const eventId=data.events[0].id;
 data.entries.push({...data.entries[0],name:'Other event archer',id:'other',eventId:'other-event'});
 const saved:Grant&{_version:number}={id:'private-assignment-key',userId:data.user.id,keeperId:data.user.id,keeperName:data.user.name,
  actions:['score'],mode:'digital',eventId,roundId:eventId,policyDeclarationId:'private-policy-key',entryIds:[data.entries[0].id],
  slot:'A',revoked:false,expiresAt:'2099-03-10T18:42:36.244Z',_version:3};
 const vault={readDraft:()=>undefined} as unknown as ComponentProps<typeof GroupForm>['vault'],common={data,vault,refresh:async()=>{}};
 const group=(saved?:Group)=>renderToStaticMarkup(createElement(GroupForm,{...common,saved}));
 const access=(saved?:Grant)=>renderToStaticMarkup(createElement(AccessForm,{...common,saved,directory:'ready',users:[data.user],startNew:()=>{}}));
 return {data,saved,group,access};
}
const visible=(html:string)=>html.replace(/<[^>]*>/g,' ');

describe('advanced group and access editors',()=>{
 it('suggests the next unused number for this event and only offers its archers',()=>{
  const {group,data}=fixture(),first=data.groups[0];
  data.groups.push({...first,id:'first',name:'Group 1'},{...first,id:'second',eventId:'elsewhere',name:'Group 2'});
  const html=group();
  expect(html).toMatch(/Group number<\/span><input type="number"[^>]*value="2"/);
  expect(html).toMatch(/<option value="" selected="">No lane<\/option>/);
  expect(html).toContain('Sample Archer 1');
  expect(html).not.toMatch(/Group name|Group starting lane|time slot|Other event archer|multiple=/i);
 });
 it('retains a named group and protects its assigned archers from silent removal',()=>{
  const {group,data}=fixture(),html=group(data.groups[0]);
  expect(html).toContain('Group name');expect(html).toContain('value="'+data.groups[0].name+'"');
  expect(html).not.toContain('Group number');
  expect(html.match(/type="checkbox" disabled="" checked=""/g)).toHaveLength(8);
  expect(group({...data.groups[0],name:'Group 8'})).toMatch(/Group number<\/span><input type="number"[^>]*value="8"/);
 });
 it('defaults to recording scores, without an access removal or a raw timestamp',()=>{
  const {access}=fixture(),html=access();
  expect(html).toContain('Access ends');expect(html).toContain('type="datetime-local"');
  expect(html).toMatch(/<input type="checkbox" checked=""\/><span>Record scores/);
  expect(html).not.toMatch(/Revoke|Remove access|Confirm removal|Original scorer|Other event archer|ISO time|multiple=/i);
  expect(visible(html)).not.toMatch(/private-|example.test|T\d\d:\d\d/);
 });
 it.each(['paper','correction'] as const)('shows the saved original scorer separately on a %s assignment',kind=>{
  const {access,data,saved}=fixture(),original=data.people[0];
  const html=access({...saved,mode:kind==='paper'?'paper':'digital',actions:kind==='correction'?['correct']:['score'],keeperId:original.id,keeperName:original.name});
  expect(html).toMatch(/Original scorer<\/span><select[^>]*disabled=/);
  expect(html).toMatch(/Member<\/span><select[^>]*disabled=/);
  expect(html).toContain('Remove access');expect(html).not.toContain('Confirm removal');
  expect(html).toContain('value="'+localExpiry(saved.expiresAt)+'"');
  expect(expiryInstant(localExpiry(saved.expiresAt),saved.expiresAt)).toBe(saved.expiresAt);
  expect(visible(html)).not.toMatch(/private-|example.test|T\d\d:\d\d/);
 });
 it('bases a removal solely on the stored assignment and revision',()=>{
  const {saved}=fixture(),before=structuredClone(saved);
  const result=removeAccess(saved,Date.parse(saved.expiresAt)-1);
  expect(result).toEqual({...before,revoked:true});
  expect(saved).toEqual(before);
  expect(removeAccess(saved,Date.parse(saved.expiresAt))).toBeUndefined();
  expect(removeAccess({...saved,revoked:true})).toBeUndefined();
 });
 it.each([true,false])('presents an ended assignment as read-only and offers new access (revoked=%s)',revoked=>{
  const {access,saved}=fixture(),ended={...saved,revoked,expiresAt:'2020-01-01T00:00:00.000Z'},html=access(ended);
  expect(endedAccess(ended)).toBe(revoked?'Access removed':'Access expired');
  expect(html).toContain(endedAccess(ended)!);
  expect(html).toMatch(/<fieldset class="assignment-fields" disabled=""/);
  expect(html).toContain('New assignment');
  expect(html).not.toMatch(/Save access|Remove access|Confirm removal/);
 });
});

describe('self-scoring in advanced settings',()=>{
 it('leaves the new-event option off and keeps an existing choice visible during the host check',()=>{
  const field=(allowed:boolean,eventId?:string)=>renderToStaticMarkup(createElement(SelfScoringField,
   {siteId:'site',generation:1,eventId,allowed,change:()=>{}}));
  expect(field(false)).toContain('Allow self-scoring');
  expect(field(false)).not.toMatch(/checked=|disabled=/);
  expect(field(true,'saved')).toContain('checked=""');
  expect(field(true,'saved')).toContain('disabled=""');
 });
 it('points to Events for new self-scoring without offering a second account picker or self-scoring switch',()=>{
  const {access,data}=fixture();
  expect(access()).not.toContain('Preparation → Assignments');
  data.events[0].allowSelfScoring=true;
  const html=access();
  expect(html).toContain('For self-scoring, open the event and choose Preparation → Assignments.');
  expect(html).not.toContain('Allow self-scoring');
  expect(html.match(/<span>Member<\/span>/g)).toHaveLength(1);
 });
 it('locks the member, record, task set and all archers while allowing an active assignment to be extended or removed',()=>{
  const {access,data,saved}=fixture();
  data.events[0].allowSelfScoring=true;
  const grant={...saved,selfScoring:true as const},html=access(grant);
  expect(html).toContain('Self-scoring');
  expect(html).toContain('<fieldset disabled=""><legend>Tasks</legend>');
  expect(html.split('<legend>Archers</legend>')[1].match(/type="checkbox" disabled=/g)).toHaveLength(9);
  expect(html.match(/<select[^>]*disabled=/g)).toHaveLength(5);
  expect(html).not.toMatch(/type="datetime-local"[^>]*disabled/);
  expect(html).toMatch(/<button class="btn primary">Save access/);
  expect(html).toContain('Remove access');
  const newEnd='2099-04-01T22:32:14.124Z';
  expect(extendSelfScoring(grant,newEnd,data.events[0])).toEqual({...grant,expiresAt:newEnd});
  expect(removeAccess(grant)).toEqual({...grant,revoked:true});
  expect(extendSelfScoring(saved,newEnd,data.events[0])).toBeUndefined();
  expect(extendSelfScoring(grant,newEnd,{...data.events[0],id:'other'})).toBeUndefined();
  expect(extendSelfScoring(grant,'2020-01-02T00:00:00Z',data.events[0])).toBeUndefined();
  expect(extendSelfScoring(grant,newEnd,data.events[0],Date.parse(grant.expiresAt))).toBeUndefined();
  expect(extendSelfScoring({...grant,revoked:true},newEnd,data.events[0])).toBeUndefined();
 });
 it.each([false,undefined])('keeps removal available without extending self-scoring when the event policy is %s',allowSelfScoring=>{
  const {access,data,saved}=fixture(),grant={...saved,selfScoring:true as const};
  data.events[0].allowSelfScoring=allowSelfScoring;
  const html=access(grant);
  expect(html).toContain('Self-scoring is off');
  expect(html).toMatch(/type="datetime-local"[^>]*disabled/);
  expect(html).toContain('disabled="">Save access');
  expect(html).toContain('class="btn remove">Remove access');
  expect(extendSelfScoring(grant,'2099-04-01T20:31:00Z',data.events[0])).toBeUndefined();
 });
});
