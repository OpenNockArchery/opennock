import {describe,expect,it} from 'vitest';
import type {AudienceResultRow,AudienceResults} from '../src/domain/audiences';
import {startRotation} from '../src/client/audience-rotation';
import {canShowSpectatorQr,fitRotation,leadHistory,leaders,pageDetails,spectatorToken,venueCapacity} from '../src/client/venue-standings';

function row(key:string,rank:number|null,total:number|null,extra:Partial<AudienceResultRow>={}):AudienceResultRow{
 return {key,rank,total,gap:rank===1?0:rank===2?2:null,tied:false,completeEnds:1,expectedEnds:2,lastRecordedEnd:1,
  archerNumber:key,identity:'Archer '+key,bow:'Recurve',divisionKey:'junior',divisionPath:['Junior'],
  status:'partial',participationStatus:'accepted',classificationStatus:'assigned',lastEndStatus:null,myEntry:false,...extra};
}
const field=[row('01',1,9),row('02',2,7)];
const received=[row('02',1,15,{lastRecordedEnd:2}),row('01',2,9,{gap:6})];

describe('venue summary',()=>{
 it('distinguishes an unscored entry, a miss and a tie',()=>{
  expect(leaders([row('01',null,null)])).toEqual({first:[],next:null,lead:null});
  expect(leaders([row('01',1,0)]).first[0].total).toBe(0);
  expect(leaders([row('01',1,9,{tied:true}),row('02',1,9,{tied:true})]).lead).toBe(0);
 });
 it('requires a witnessed overtake, dropping it when the gap changes',()=>{
  const previous=leadHistory(field),changed=leadHistory(received,previous);
  expect(changed.changes.get('junior')).toMatchObject({key:'02',behind:2,ahead:6,end:2});
  expect(leadHistory([...received],changed).changes.size).toBe(1);
  expect(leadHistory([received[0],row('01',2,14,{gap:1})],changed).changes.size).toBe(0);
  expect(leadHistory(received).changes.size).toBe(0);
  for(const next of [
   [received[0]], // permission removal
   [{...received[0],tied:true},received[1]],
   [{...received[0],lastRecordedEnd:1},received[1]], // correction
   [received[0],{...received[1],total:7}], // simultaneous correction
   [{...received[0],divisionKey:'senior'},received[1]]
  ])expect(leadHistory(next,previous).changes.size).toBe(0);
 });
 it('keeps all pages in sequence when the screen shrinks',()=>{
  const roster=Array.from({length:23},(_,i)=>({key:String(i),divisionKey:i<18?'A':null}));
  const old={...startRotation(roster,9),index:1};
  const size=venueCapacity(1050,591);
  expect(size).toBe(6);
  const fitted=fitRotation(old,size);
  expect(fitted.index).toBe(2);
  expect(fitted.pages.flatMap(p=>p.rowKeys)).toEqual(roster.map(r=>r.key));
  expect(pageDetails(fitted.pages,2)).toEqual({division:1,divisions:2,page:3,pages:4,range:'10–15',count:18});
  expect(pageDetails(fitted.pages,4)).toMatchObject({division:2,range:'1–5'});
  expect(fitRotation(fitted,9)).toBe(fitted);
  expect(venueCapacity(1920,1080)).toBeGreaterThanOrEqual(6);
  expect(venueCapacity(800,500)).toBeGreaterThanOrEqual(1);
  expect(venueCapacity(1200,300)).toBe(1);
  // A notice needs room of its own, and a long note needs more.
  const plain=venueCapacity(1920,1080),short=venueCapacity(1920,1080,{state:'paused'}),long=venueCapacity(1920,1080,{state:'paused',note:'Wait here. '.repeat(25)});
  expect(short).toBeLessThan(plain);expect(long).toBeLessThan(short);expect(long).toBeGreaterThanOrEqual(1);
 });
});

describe('spectator QR',()=>{
 const origin='https://club.example',token='synthetic-public-token';
 const link=origin+'/?public='+token+'&audience=spectator';
 it('only accepts an unambiguous spectator link on this origin',()=>{
  expect(spectatorToken(link,origin)).toBe(token);
  for(const wrong of [link.replace('spectator','venue'),link.replace('club','another'),link+'&public=two',
   link.replace('/?','/other?'),link+'#extra',link.replace('club','user@club'),link.replace(token,'bad/slug'),token])
   expect(spectatorToken(wrong,origin)).toBeNull();
 });
 it('requires active matching event and access scope, with no name disclosure on a numbers board',()=>{
  const venue={audience:'venue',identity:'numbers',generation:3,accessVersion:6,event:{key:'match'}} as AudienceResults;
  const viewer:AudienceResults={...venue,audience:'spectator'};
  expect(canShowSpectatorQr(venue,viewer)).toBe(true);
  expect(canShowSpectatorQr({...venue,identity:'names'},viewer)).toBe(true);
  expect(canShowSpectatorQr(venue,{...viewer,identity:'names'})).toBe(false);
  expect(canShowSpectatorQr(venue,{...viewer,accessVersion:5})).toBe(false);
  expect(canShowSpectatorQr(venue,{...viewer,generation:4})).toBe(false);
  expect(canShowSpectatorQr(venue,{...viewer,event:{...viewer.event,key:'different'}})).toBe(false);
  expect(canShowSpectatorQr(venue,venue)).toBe(false);
 });
});
