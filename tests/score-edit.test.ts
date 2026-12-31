import {describe,expect,it} from 'vitest';
import {scoreEditError} from '../src/domain/score-edit';
import type {ScoreEnd,ScoreOperation} from '../src/domain/types';

const head:ScoreEnd={id:'record',eventId:'event',roundId:'round',entryId:'entry',keeperId:'keeper',keeperName:'Keeper',slot:'A',end:1,marks:[{id:'a',symbol:'9'},{id:'b',symbol:'8'}],revision:1,lastOperationId:'first',orderKnown:true,outOfOrder:false,source:'digital',actorId:'keeper',clientAt:'2026-11-22T00:00:00.000Z',receivedAt:'2026-11-22T00:00:01.000Z',writtenTotal:17};
const operation=(patch:Partial<ScoreOperation>):ScoreOperation=>({id:'next',siteId:'site',generation:1,deviceId:'device',grantId:'grant',eventId:'event',roundId:'round',entryId:'entry',keeperId:'keeper',slot:'A',end:1,baseRevision:1,predecessorId:'first',marks:head.marks,orderKnown:true,outOfOrder:false,kind:'sequence',source:'digital',clientAt:'2026-11-22T00:00:02.000Z',writtenTotal:17,...patch});

describe('exact-head score corrections',()=>{
 it('permits one stable-identity deletion while preserving survivor order',()=>{
  expect(scoreEditError(head,operation({kind:'delete',marks:[head.marks[1]]}))).toBeNull();
  expect(scoreEditError(head,operation({kind:'delete',marks:[head.marks[1],head.marks[0]]}))).toContain('exactly one');
  expect(scoreEditError(head,operation({kind:'delete',marks:[{id:'a',symbol:'10'}]}))).toContain('preserve every surviving mark');
 });
 it('permits only a permutation of existing IDs with their original symbols',()=>{
  expect(scoreEditError(head,operation({kind:'sequence',marks:[head.marks[1],head.marks[0]]}))).toBeNull();
  expect(scoreEditError(head,operation({kind:'sequence',marks:[{id:'a',symbol:'10'},head.marks[1]]}))).toContain('only reorder');
  expect(scoreEditError(head,operation({kind:'sequence',marks:[head.marks[0],{id:'new',symbol:'8'}]}))).toContain('only reorder');
 });
 it('requires an existing record and preserves order flags and written total',()=>{
  expect(scoreEditError(undefined,operation({kind:'delete',marks:[head.marks[0]]}))).toContain('existing received record');
  expect(scoreEditError(head,operation({kind:'sequence',orderKnown:false}))).toContain('order flags');
  expect(scoreEditError(head,operation({kind:'sequence',writtenTotal:18}))).toContain('written total');
 });
});
