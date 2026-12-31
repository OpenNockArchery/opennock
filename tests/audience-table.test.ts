import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach,describe,expect,it,vi} from 'vitest';
import type {AudienceResultRow,AudienceResults} from '../src/domain/audiences';
import {AudienceTable} from '../src/client/views/AudienceView';
import {VenueDisplay} from '../src/client/views/VenueDisplay';

function row(key:string,division:string,rank:number|null,extra:Partial<AudienceResultRow>={}):AudienceResultRow{
 return {key,rank,total:rank===null?null:10-rank,gap:rank===null?null:rank-1,tied:false,completeEnds:1,expectedEnds:2,lastRecordedEnd:1,
  archerNumber:key,identity:'Archer '+key,bow:'Recurve',divisionKey:division&&'key-'+division,divisionPath:division?division.split(' / '):[],
  status:'partial',participationStatus:'accepted',classificationStatus:'assigned',lastEndStatus:null,myEntry:false,...extra};
}
const table=(rows:AudienceResultRow[])=>renderToStaticMarkup(createElement(AudienceTable,{rows,followed:new Set(['02']),onFollow:()=>{}}));
/** Headings and entries in reading order. */
const order=(html:string)=>[...html.matchAll(/<th scope="rowgroup" colSpan="5">([^<]*)|data-row-key="([^"]*)"/g)].map(match=>match[1]??match[2]);

describe('spectator standings',()=>{
 it('names each division where its ranking starts, including the first',()=>{
  const html=table([row('01','Junior',1),row('02','Junior',2),row('03','Senior / Women',1),row('04','',null)]);
  expect(order(html)).toEqual(['Junior','01','02','Senior › Women','03','Awaiting division','04']);
  // Each heading belongs to its own row group.
  expect(html.match(/<tbody>/g)).toHaveLength(3);
  expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
 });
 it('adds no heading when one division is visible',()=>{
  expect(order(table([row('01','Junior',1),row('02','Junior',2)]))).toEqual(['01','02']);
  expect(order(table([row('04','',null)]))).toEqual(['04']);
  expect(order(table([]))).toEqual([]);
 });
 it('names a division again when withdrawn entries follow the ranked field',()=>{
  const out={participationStatus:'withdrawn'} as const;
  expect(order(table([row('01','Junior',1),row('02','Senior',1),row('03','Junior',null,out),row('04','Junior',null,out)])))
   .toEqual(['Junior','01','Senior','02','Junior','03','04']);
 });
});

describe('venue progress',()=>{
 afterEach(()=>vi.unstubAllGlobals());
 it('counts divisions, not the pages inside one',()=>{
  vi.stubGlobal('innerWidth',1440);vi.stubGlobal('innerHeight',900);
  const rows=[...Array.from({length:12},(_,i)=>row('1'+i,'Junior',i+1)),row('30','Senior',1),row('40','',null)];
  const data={event:{key:'event',name:'Autumn Indoor',status:'active'},mode:'live',identity:'numbers',rounds:[],round:null,rows,accessVersion:1,
   lastReceivedAt:null,display:{pageSize:4,dwellSeconds:10,reducedMotion:false}} as unknown as AudienceResults;
  const html=renderToStaticMarkup(createElement(VenueDisplay,{data,round:'',onRound:()=>{},refresh:()=>{},checking:false,checkedAt:null,delayed:false,error:'',online:true}));
  expect(html).toContain('Page 1 of 3');expect(html).toContain('Division 1 of 3');
  expect(html).toMatch(/<progress aria-label="Division progress" value="1" max="3"/);
 });
});
