import {describe,expect,it} from 'vitest';
import {sortedRow,sortedFileLimit} from '../src/client/sorted-scores';
import {defaultPreset as preset} from '../src/domain/seed';
import {analyzeRound} from '../src/domain/analysis';
import {compareEnds,latestScores} from '../src/domain/scoring';
import {importOriginError} from '../src/domain/sorted-import';
import type {ScoreEnd,ScoreOperation} from '../src/domain/types';

const csv='End,Arrow 1,Arrow 2,Arrow 3,Total\r\n';
const marks=['M','9','10'].map((symbol,i)=>({id:'mark-'+i,symbol}));
const time='2026-12-01T09:45:00.000Z';
const record:ScoreEnd={eventId:'event',entryId:'archer',end:1,keeperId:'author',slot:'A',source:'paper',marks,
 id:'paper',keeperName:'Alex',actorId:'scribe',clientAt:time,receivedAt:time,revision:1,lastOperationId:'first',
 orderKnown:false,outOfOrder:false,sortedImport:true,evidenceId:'sheet',evidencePage:1};

describe('sorted paper scores',()=>{
 it('reads only the requested end, retains equal-value symbols and a mismatched written total',()=>{
  expect(sortedRow('\uFEFF'+csv+'5,"10",X,9,30\r\n1,8,8,8,24\r\n',preset,5)).toEqual({symbols:['10','X','9'],total:29,writtenTotal:30});
  expect(sortedRow('M 9 10',preset,3)).toEqual({symbols:['M','9','10'],total:19});
  expect(sortedRow('End\tArrow 1\tArrow 2\tArrow 3\n2\t8\t?\tX',preset,2)).toEqual({symbols:['8','?','X']});
  expect(sortedRow('M,M,M',preset,1).total).toBe(0);
  expect(sortedRow(csv+'1,?,8,9,0',preset,1)).toEqual({symbols:['?','8','9'],writtenTotal:0});
 });
 it.each(['M,,10','9,10,8','M,9','8,9,10,27','8,9,10\n9,9,9','M,0,10','8,9,=1+9','8,9,"10',
    csv+'2,8,9,10,27',csv+'1,8,9,10,27\n1,8,9,10,27',csv+'1,8,9,10,-1',csv+'1,8,9,10,1e2',
    'End,Arrow 1,Arrow 3,Arrow 2\n1,8,9,10'])('rejects ambiguous, incomplete or unrecognized input %#',value=>{
  expect(()=>sortedRow(value,preset,1)).toThrow();
 });
 it('limits input size before parsing',()=>{
  expect(()=>sortedRow(' '.repeat(sortedFileLimit+1),preset,1)).toThrow(/128 KB/);
 });
 it('uses the round values, even when the symbols look numeric',()=>{
  const custom={...preset,marks:preset.marks.map(m=>m.symbol==='9'?{...m,points:13}:m)};
  expect(()=>sortedRow('8,9,10',custom,1)).toThrow(/sorted/);
  expect(sortedRow('8,10,9',custom,1).total).toBe(31);
 });
 it('rejects new imports with the wrong shape or a declared sequence',()=>{
  const op:ScoreOperation={...record,kind:'marks',siteId:'here',generation:1,deviceId:'device',grantId:'task',baseRevision:0,predecessorId:null};
  expect(importOriginError(undefined,op,preset)).toBeNull();
  for(const patch of [{marks:marks.slice(0,2)},{marks:[marks[1],marks[0],marks[2]]},{source:'digital' as const},{evidencePage:undefined},
    {orderKnown:true},{outOfOrder:true},{kind:'order' as const},{kind:'sequence' as const},{kind:'undo' as const},{predecessorId:'other'}])
   expect(importOriginError(undefined,{...op,...patch},preset)).toBeTruthy();
 });
 it('counts points but never turns a sorted score into shot positions, even with an old contradictory flag',()=>{
  const stale={...record,orderKnown:true};
  const analysis=analyzeRound([stale],preset);
  expect(analysis.orderCoverage).toMatchObject({ends:0,arrows:0});
  expect(analysis.orderSources).toEqual([]);
  expect(analysis.knownArrows).toBe(3);
  expect(analysis.excludedEnds[0]).toMatchObject({end:1,reason:'Shooting order not recorded.'});
  const partner:ScoreEnd={...record,id:'b',keeperId:'other',slot:'B',source:'digital',marks:marks.slice().reverse(),
   sortedImport:undefined,orderKnown:true,evidenceId:undefined,evidencePage:undefined};
  expect(compareEnds(stale,partner,preset)).toMatchObject({status:'agreed',scoreAgrees:true,orderAgrees:null});
  const pair=analyzeRound([stale,partner],preset,{recordPolicy:'double'});
  expect(pair.orderSources).toEqual([{end:1,keeperId:partner.keeperId,source:'digital',independentlyVerified:false}]);
  expect(latestScores([record,{...record,sortedImport:undefined}])[0].conflict).toBe(true);
 });
});
