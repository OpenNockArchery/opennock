import {describe,expect,it} from 'vitest';
import {correctionSummary,differingArrows} from '../src/client/paper-review';
import {cardSequence,verifiedCardOrder,type PaperCardOrder} from '../src/domain/paper-order';
import {compareEnds,validateMarks} from '../src/domain/scoring';
import {eventReviewFixture} from './event-review-fixture';
import {readScoreHistory} from '../src/server/score-history';
import {get} from '../src/server/db';
import {defaultPreset} from '../src/domain/seed';
import type {ScoreEnd,Evidence} from '../src/domain/types';

const arrows=(...symbols:string[])=>symbols.map((symbol,i)=>({id:String(i+1),symbol}));
const marks=arrows('9','8','9'),at='2026-10-23T16:00:00.000Z';
const paperCardOrder:PaperCardOrder={marks:[marks[1],marks[0],marks[2]],scoreId:'B',scoreRevision:2,
 actorId:'reviewer',at,evidenceId:'page',evidencePage:1,evidenceVersion:3};
const record:ScoreEnd={id:'B',slot:'B',end:8,eventId:'event',entryId:'entry',source:'paper',actorId:'reviewer',
 keeperName:'Alex',keeperId:'alex',revision:2,receivedAt:at,clientAt:at,lastOperationId:'op',orderKnown:false,
 outOfOrder:false,marks,evidenceId:'page',evidencePage:1,paperCardOrder};
const item:Evidence&{_version:number}={id:'page',slot:'B',entryId:'entry',eventId:'event',actorId:'user',kind:'scorecard',
 name:'page.pdf',mimeType:'application/pdf',bytes:10,hash:'0'.repeat(64),pageCount:1,createdAt:at,expiresAt:at,hold:false,keep:true,
 pages:[{page:1,status:'bound',entryId:'entry'}],jobStatus:'complete',_version:3};
describe('paper score review',()=>{
 it('marks only the excess occurrence, even when the two records use different orders',()=>{
  const left=arrows('10','9','8'),right=arrows('9','9','8');
  expect(differingArrows(left,right)).toEqual({a:new Set(['1']),b:new Set(['1']),count:1});
  expect(differingArrows(left,[left[1],left[2],left[0]]).count).toBe(0);
  expect(differingArrows(left,left.slice(0,1)).count).toBe(2);
  expect(differingArrows(arrows('10'),arrows('X')).count).toBe(1);
 });
 it('keeps blanks, unclear arrows and misses distinct in every display order',()=>{
  const values=arrows('','M','?');
  expect(cardSequence(values,['?','','M'])).toEqual([values[2],values[0],values[1]]);
  expect(cardSequence(values,['M','M','?'])).toBeUndefined();
  expect(validateMarks(values,defaultPreset)).toMatchObject({complete:false,knownCount:1,unknownCount:2});
  expect(differingArrows(values,arrows('M','M','M')).count).toBe(2);
 });
 it('names each corrected arrow by entered position with the total it changes',()=>{
  const summary=(...after:string[])=>correctionSummary(marks,arrows(...after),defaultPreset);
  expect(summary('9','8','10')).toEqual(['arrow 3: 9 → 10','total 26 → 27']);
  expect(summary('8','8','10')).toEqual(['arrow 1: 9 → 8','arrow 3: 9 → 10','total stays 26']);
  expect(summary('8','9','9')).toEqual(['arrow 1: 9 → 8','arrow 2: 8 → 9','total stays 26']);
  expect(correctionSummary(arrows('10'),arrows('X'),{...defaultPreset,arrowsPerEnd:1})).toEqual(['arrow 1: 10 → X','total stays 10']);
  expect(summary('9','8','9')).toEqual([]);
 });
 it('names added, removed, blank and unclear arrows without inventing a total',()=>{
  expect(correctionSummary(marks.slice(0,2),marks,defaultPreset)).toEqual(['arrow 3: 9 added','total incomplete → 26']);
  expect(correctionSummary(marks,marks.slice(0,2),defaultPreset)).toEqual(['arrow 3: 9 removed','total 26 → incomplete']);
  expect(correctionSummary(arrows('9','','?'),arrows('9','?',''),defaultPreset)).toEqual(['arrow 2: Blank → ?','arrow 3: ? → Blank','total stays incomplete']);
  const named={...defaultPreset,marks:[...defaultPreset.marks,{symbol:'Blank',points:1,tieOrder:21}]};
  expect(correctionSummary(arrows('','9','9'),arrows('Blank','9','9'),named)[0]).toBe('arrow 1: (Blank) → Blank');
  const both={...named,marks:[...named.marks,{symbol:'(Blank)',points:2,tieOrder:22}]};
  expect(correctionSummary(arrows('','9','9'),arrows('(Blank)','9','9'),both)[0]).toBe('arrow 1: ((Blank)) → (Blank)');
 });
 it('requires a matching page, version, binding, identity and every original arrow',()=>{
  expect(verifiedCardOrder(record,item)).toEqual(paperCardOrder);
  expect(cardSequence(marks,['8','9','9'])).toEqual(paperCardOrder.marks);
  expect(cardSequence(marks,['8','9','8'])).toBeUndefined();
  expect(verifiedCardOrder(record,undefined)).toBeUndefined();
  for(const patch of [{_version:4},{slot:'A' as const},{id:'copy'},{entryId:'other'},{roundId:'other'},
    {pages:[{page:1,status:'excluded' as const,entryId:'entry'}]},{deletion:{id:'request',requestedAt:at}}]){
   expect(verifiedCardOrder(record,{...item,...patch})).toBeUndefined();
  }
  for(const patch of [{revision:1},{source:'digital' as const},{evidencePage:2},{marks:[marks[0],marks[0],marks[2]]},
   {marks:arrows('10','8','9')},{marks:[...marks.slice(0,2),{...marks[2],id:'new'}]}]){
   expect(verifiedCardOrder({...record,...patch},item)).toBeUndefined();
  }
 });
 it('preserves independent order on a sequence-only change without supplying shooting order',()=>{
  const reordered={...record,revision:3,marks:[marks[2],marks[0],marks[1]]};
  expect(verifiedCardOrder(reordered,item)).toEqual(paperCardOrder);
  const other:ScoreEnd={...record,id:'A',slot:'A',keeperId:'staff',source:'digital',orderKnown:true,paperCardOrder:undefined};
  expect(compareEnds(other,reordered,defaultPreset)).toMatchObject({scoreAgrees:true,orderAgrees:null});
 });
});

describe('private score history',()=>{
 it('pages earlier revisions and never adopts a previous slot, keeper, entry, round or generation',async()=>{
  const f=await eventReviewFixture(),base=f.score('A');
  for(let revision=2;revision<=27;revision++){
   const before=await get<ScoreEnd>(f.db,1,'scores',base.id);
   const body:ScoreEnd={...base,revision,lastOperationId:'op-'+revision};
   if(revision===3)body.slot='B';
   if(revision===6)body.keeperId='someone-else';
   if(revision===9)body.entryId='different-entry';
   if(revision===12)body.roundId='different-round';
   if(revision===14)body.end=2;
   await f.seed([{collection:'scores',id:base.id,before,body}]);
  }
  const current={...base,revision:27};
  const first=await readScoreHistory(f.db,1,current);
  expect(first.rows).toHaveLength(20);expect(first.next).toBeGreaterThan(0);
  const second=await readScoreHistory(f.db,1,current,first.next!);
  expect(second.next).toBeNull();
  const revisions=[...first.rows,...second.rows].map(row=>row.revision);
  expect(revisions).toEqual(Array.from({length:27},(_,i)=>27-i).filter(i=>![3,6,9,12,14].includes(i)));
  expect((await readScoreHistory(f.db,1,base)).rows.map(s=>s.revision)).toEqual([1]);
  expect((await readScoreHistory(f.db,2,current)).rows).toHaveLength(0);
  await expect(readScoreHistory(f.db,1,current,0)).rejects.toThrow();
 });
});
