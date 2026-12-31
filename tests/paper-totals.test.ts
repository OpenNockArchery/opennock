import {describe,expect,it} from 'vitest';
import type {Mark,ScoreEnd} from '../src/domain/types';
import {makeWrittenTotalRuling,writtenTotalRulingActive} from '../src/domain/paper-totals';
import {validateScore} from '../src/domain/scoring';
import {defaultPreset} from '../src/domain/seed';
import {scoreSchema} from '../src/server/validation';

const preset={...defaultPreset,ends:1};
const marks=(...symbols:string[]):Mark[]=>symbols.map((symbol,index)=>({id:`arrow-${index}`,symbol}));
const paperScore=(changes:Partial<ScoreEnd>={}):ScoreEnd=>({id:'score-paper',eventId:'event',roundId:'round',entryId:'entry',keeperId:'keeper',keeperName:'Keeper',slot:'A',end:1,marks:marks('10','9','8'),revision:2,lastOperationId:'correction-command',orderKnown:true,outOfOrder:false,source:'paper',actorId:'official',clientAt:'2026-11-22T10:00:00Z',receivedAt:'2026-11-22T10:00:00Z',writtenTotal:28,evidenceId:'evidence',evidencePage:3,...changes});

describe('end total rulings',()=>{
 it('retains the written total and binds an accepted calculated total to the corrected score revision',()=>{
  const score=paperScore(),ruling=makeWrittenTotalRuling(score,preset,{id:'command',actorId:'official',at:'2026-11-22T10:01:00Z',reason:'Recounted the bound original card.'});
  expect(ruling).toMatchObject({id:'command',scoreId:score.id,scoreRevision:2,actorId:'official',presetId:preset.id,presetVersion:preset.version,writtenTotal:28,calculatedTotal:27,evidenceId:'evidence',evidencePage:3,marks:score.marks});
  const ruled={...score,writtenTotalRuling:ruling!};
  expect(ruled.writtenTotal).toBe(28);
  expect(writtenTotalRulingActive(ruled,preset)).toBe(true);
  expect(validateScore(ruled,preset)).toMatchObject({valid:true,complete:true,total:27});
  expect(scoreSchema.safeParse(ruled).success).toBe(true);
  expect(scoreSchema.safeParse({...score,marks:marks('10','9','')}).success).toBe(true);
 });

 it('retains an entered zero on a digital record and rejects altered sources, missing reasons and changed arrows',()=>{
  const score=paperScore({source:'digital',writtenTotal:0,evidenceId:undefined,evidencePage:undefined});
  const details={actorId:'official',at:'2026-11-22T10:01:00Z',reason:'Confirmed the arrow values with the scorer.'};
  const ruling=makeWrittenTotalRuling(score,preset,details)!;
  expect(ruling).toMatchObject({source:'digital',writtenTotal:0,calculatedTotal:27});
  expect(ruling).not.toHaveProperty('evidenceId');
  const reviewed={...score,writtenTotalRuling:ruling};
  expect(writtenTotalRulingActive(reviewed,preset)).toBe(true);
  expect(scoreSchema.safeParse(reviewed).success).toBe(true);
  expect(makeWrittenTotalRuling(score,preset,{...details,reason:' '})).toBeNull();
  expect(makeWrittenTotalRuling({...score,evidencePage:1},preset,details)).toBeNull();
  expect(writtenTotalRulingActive({...reviewed,source:'paper'},preset)).toBe(false);
  expect(writtenTotalRulingActive({...reviewed,marks:marks('9','9','9')},preset)).toBe(false);
  expect(writtenTotalRulingActive({...reviewed,writtenTotal:1},preset)).toBe(false);
 });

 it('keeps a ruling active for sequence-only reordering while retaining its original order',()=>{
  const score=paperScore(),ruling=makeWrittenTotalRuling(score,preset,{id:'command',actorId:'official',at:'2026-11-22T10:01:00Z',reason:'Checked the card.'})!,ruled={...score,writtenTotalRuling:ruling};
  expect(writtenTotalRulingActive({...ruled,orderKnown:false,outOfOrder:true},preset)).toBe(true);
  const reordered={...ruled,marks:[...score.marks].reverse()};
  expect(writtenTotalRulingActive(reordered,preset)).toBe(true);
  expect(reordered.writtenTotalRuling?.marks).toEqual(score.marks);
  expect(validateScore(reordered,preset)).toMatchObject({valid:true,complete:true});
 });

 it('invalidates a ruling when mark identity, symbol, count, source evidence or pinned preset changes',()=>{
  const score=paperScore(),ruling=makeWrittenTotalRuling(score,preset,{id:'command',actorId:'official',at:'2026-11-22T10:01:00Z',reason:'Checked the card.'})!,ruled={...score,writtenTotalRuling:ruling};
  expect(writtenTotalRulingActive({...ruled,marks:marks('9','9','9')},preset)).toBe(false);
  expect(writtenTotalRulingActive({...ruled,marks:score.marks.slice(1)},preset)).toBe(false);
  expect(writtenTotalRulingActive({...ruled,marks:[{...score.marks[0],id:'replacement'},...score.marks.slice(1)]},preset)).toBe(false);
  expect(writtenTotalRulingActive({...ruled,marks:[{...score.marks[0],symbol:'9'},...score.marks.slice(1)]},preset)).toBe(false);
  expect(writtenTotalRulingActive({...ruled,marks:[score.marks[0],score.marks[0],score.marks[2]]},preset)).toBe(false);
  expect(writtenTotalRulingActive({...ruled,evidencePage:4},preset)).toBe(false);
  expect(writtenTotalRulingActive({...ruled,evidenceId:'replacement'},preset)).toBe(false);
  expect(writtenTotalRulingActive({...ruled,revision:1},preset)).toBe(false);
  expect(writtenTotalRulingActive(ruled,{...preset,version:preset.version+1})).toBe(false);
  expect(writtenTotalRulingActive({...ruled,source:'digital'},preset)).toBe(false);
 });

 it('matches duplicate-valued marks by their distinct stable IDs, not value counts alone',()=>{
  const score=paperScore({marks:[{id:'first-nine',symbol:'9'},{id:'second-nine',symbol:'9'},{id:'eight',symbol:'8'}],writtenTotal:27});
  const ruling=makeWrittenTotalRuling(score,preset,{id:'duplicate-values',actorId:'official',at:'2026-11-22T10:01:00Z',reason:'Checked duplicate values on the card.'})!;
  const ruled={...score,writtenTotalRuling:ruling};
  const reordered={...ruled,marks:[score.marks[1],score.marks[2],score.marks[0]]};
  expect(writtenTotalRulingActive(reordered,preset)).toBe(true);
  expect(reordered.writtenTotalRuling?.marks).toEqual(score.marks);
  expect(writtenTotalRulingActive({...ruled,marks:[{id:'first-nine',symbol:'9'},{id:'first-nine',symbol:'9'},{id:'eight',symbol:'8'}]},preset)).toBe(false);
  expect(writtenTotalRulingActive({...ruled,marks:[{id:'first-nine',symbol:'9'},{id:'replacement-nine',symbol:'9'},{id:'eight',symbol:'8'}]},preset)).toBe(false);
 });

 it('cannot rule on incomplete, invalid, matching-total or inconsistent source records',()=>{
  expect(makeWrittenTotalRuling(paperScore({marks:marks('10','9','?')}),preset,{id:'c',actorId:'a',at:'2026-11-22T10:01:00Z',reason:'Review'})).toBeNull();
  expect(makeWrittenTotalRuling(paperScore({marks:marks('10','9','invalid')}),preset,{id:'c',actorId:'a',at:'2026-11-22T10:01:00Z',reason:'Review'})).toBeNull();
  expect(makeWrittenTotalRuling(paperScore({writtenTotal:27}),preset,{id:'c',actorId:'a',at:'2026-11-22T10:01:00Z',reason:'Review'})).toBeNull();
  expect(makeWrittenTotalRuling(paperScore({source:'digital'}),preset,{id:'c',actorId:'a',at:'2026-11-22T10:01:00Z',reason:'Review'})).toBeNull();
  expect(makeWrittenTotalRuling(paperScore({evidencePage:0}),preset,{id:'c',actorId:'a',at:'2026-11-22T10:01:00Z',reason:'Review'})).toBeNull();
  expect(makeWrittenTotalRuling(paperScore({evidencePage:-1}),preset,{id:'c',actorId:'a',at:'2026-11-22T10:01:00Z',reason:'Review'})).toBeNull();
  const unruled=paperScore();expect(validateScore(unruled,preset).valid).toBe(false);
 });
});
