import {describe,expect,it} from 'vitest';
import {makeWrittenTotalRuling} from '../src/domain/paper-totals';
import {canUseCalculated,cardRows,mismatchCount,recordTotals} from '../src/client/paper-card-review';
import {defaultPreset} from '../src/domain/seed';
import type {ScoreEnd} from '../src/domain/types';

const marks=(...symbols:string[])=>symbols.map((symbol,index)=>({symbol,id:'m'+index}));
const at='2026-11-15T09:00:00.000Z';
function record(end:number,slot:'A'|'B'='B',patch:Partial<ScoreEnd>={}):ScoreEnd{
 return {id:slot+end,slot,end,eventId:'event',roundId:'round',entryId:'entry',source:slot==='A'?'digital':'paper',
  actorId:'reviewer',keeperName:'Keeper '+slot,keeperId:'keeper'+slot,revision:2,clientAt:at,receivedAt:at,
  lastOperationId:'op',orderKnown:false,outOfOrder:false,marks:marks('9','8','10'),
  ...(slot==='B'?{evidenceId:'sheet',evidencePage:1,canCheckPaper:true}:{}),...patch};
}
const pair=(end:number,paper:Partial<ScoreEnd>={},digital:Partial<ScoreEnd>={})=>[record(end,'B',paper),record(end,'A',digital)];
const rows=(pairs:ScoreEnd[][],drafts:string[]=[])=>cardRows(record(1),pairs,defaultPreset,3,id=>drafts.includes(id));

describe('Reviewing all visible ends on one paper scorecard',()=>{
 it('groups a single entry and page, in end order, with independent digital keepers',()=>{
  const card=rows([pair(3,{}, {keeperId:'alternate'}),pair(2,{entryId:'other'}),pair(1),
   pair(4,{keeperId:'other'}),pair(5,{slot:'A'}),pair(6,{evidenceId:'other'}),pair(7,{evidencePage:2}),
   pair(8,{eventId:'other'}),pair(9,{roundId:'other'}),[record(10,'A')]]);
  expect(card.map(row=>row.paper.end)).toEqual([1,3]);
  expect(card[1].check).toEqual({paperId:'B3',paperRevision:2,otherId:'A3',otherRevision:2,evidenceVersion:3});
  expect(cardRows(record(1,'B',{evidenceId:undefined}),[pair(1),pair(2)],defaultPreset,3,()=>false)).toEqual([]);
 });
 it('never selects an unauthorized, missing, invalid, ambiguous or incomplete pair',()=>{
  const card=rows([pair(1,{canCheckPaper:false}),[record(2)],pair(3,{writtenTotal:28}),pair(4,{}, {receivedAt:undefined}),
   pair(5,{}, {keeperId:'keeperB'}),[...pair(6),record(6,'A',{keeperId:'extra'})],
   pair(7,{marks:marks('?','','M')}),pair(8,{marks:marks('10','9')})]);
  expect(card.every(row=>!row.check)).toBe(true);
  expect(card[1]).toMatchObject({status:'Digital score unavailable',digital:undefined});
  expect(card[2].status).toBe('1 total mismatch');
  expect(card[3].status).toBe('Incomplete');
  expect(card[4].other).toBeUndefined();
  expect(card[5].other).toBeUndefined();
  expect(card[6].values).toMatchObject({knownCount:1,complete:false});
  expect(card[7].values).toMatchObject({knownCount:2,complete:false});
  expect(cardRows(record(1),[pair(1)],defaultPreset,undefined,()=>false)[0].check).toBeUndefined();
 });
 it('keeps either keeper’s drafts out of the selected ends without hiding them',()=>{
  const card=rows([pair(1),pair(2),pair(3)],['A1','B2']);
  expect(card.map(row=>row.draft)).toEqual([true,true,false]);
  expect(card.map(row=>row.check?.paperId)).toEqual([undefined,undefined,'B3']);
 });
 it('identifies the differing occurrence even when a written total is wrong',()=>{
  const [row]=rows([pair(1,{marks:marks('8','8','8'),writtenTotal:25},{marks:marks('8','9','8')})]);
  expect(row.diff?.count).toBe(1);
  expect(row.status).toBe('1 difference');
  expect([row.values.total,row.otherValues?.total]).toEqual([24,25]);
  expect(row.check).toBeUndefined();
 });
 it('keeps the separate shooting order issue visible for otherwise matching scores',()=>{
  const [row]=rows([pair(1,{orderKnown:true},{orderKnown:true,marks:marks('8','9','10')})]);
  expect(row.orderDiff).toBe(true);
  expect(row.diff?.count).toBe(0);
  expect(row.check?.paperId).toBe('B1');
 });
 it('shows the current checker and reopens only the changed end',()=>{
  const stamp={id:'check',actorId:'reviewer',checkerName:'Sam',at,otherId:'A1',otherRevision:2,paperRevision:2,evidenceVersion:3};
  const [one,two]=rows([pair(1,{paperCheck:stamp}),pair(2,{paperCheck:{...stamp,otherId:'A2'}},{revision:3})]);
  expect(one).toMatchObject({checked:true,status:'Checked by Sam'});
  expect(one.check).toBeUndefined();
  expect(two).toMatchObject({checked:false,check:{paperId:'B2',otherRevision:3}});
  const [partial]=rows([pair(1,{canCheckPaper:false,visibleCheck:{paperRevision:2,otherRevision:2,otherId:'A1'}})]);
  expect(partial.status).toBe('Checked');
  expect(partial.check).toBeUndefined();
 });
});

describe('compare the totals of both keepers independently',()=>{
 const rule=(score:ScoreEnd)=>({...score,writtenTotalRuling:makeWrittenTotalRuling(score,defaultPreset,
  {actorId:'reviewer',at,reason:'Checked all three arrows.'})!});
 it('shows both errors even when two digital keepers entered identical marks and totals',()=>{
  const first=record(1,'A',{writtenTotal:28}),second=record(1,'A',{id:'second',keeperId:'another',slot:'B',writtenTotal:28});
  const totals=[first,second].map(score=>recordTotals(score,defaultPreset));
  expect(mismatchCount(totals)).toBe('2 total mismatches');
  for(const total of totals)expect(total).toMatchObject({label:'Entered total',declared:28,calculated:27,mismatch:true});
  const ruled=recordTotals(rule(first),defaultPreset);
  expect(ruled).toMatchObject({ruled:true,mismatch:false,declared:28,calculated:27});
  expect(mismatchCount([ruled,totals[1]])).toBe('1 total mismatch');
  expect(mismatchCount([ruled,recordTotals(rule(second),defaultPreset)])).toBe('');
 });
 it('keeps a mixed card open until both same-value mistakes are resolved',()=>{
  const [paper,digital]=pair(1,{writtenTotal:28},{writtenTotal:28});
  const [before]=rows([[digital,paper]]);
  expect(before.status).toBe('2 total mismatches');
  expect(before.diff?.count).toBe(0);
  expect(before.totals.label).toBe('Written total');
  expect(before.otherTotals?.label).toBe('Entered total');
  expect(before.check).toBeUndefined();
  const [partial]=rows([[paper,rule(digital)]]);
  expect(partial.status).toBe('1 total mismatch');
  expect(partial.check).toBeUndefined();
  const [ready]=rows([[rule(paper),rule(digital)]]);
  expect(ready.errors).toBe('');
  expect(ready.check?.paperId).toBe(paper.id);
  expect(ready.checked).toBe(false);
 });
 it('shows differences and total errors separately and never computes an unknown arrow as zero',()=>{
  const [different,incomplete]=rows([
   pair(1,{writtenTotal:28},{writtenTotal:28,marks:marks('9','8','9')}),
   pair(2,{writtenTotal:17,marks:marks('9','8','?')},{writtenTotal:17,marks:marks('9','8','?')})]);
  expect(different.status).toBe('1 difference');
  expect(different.errors).toBe('2 total mismatches');
  expect(incomplete.errors).toBe('');
  expect(incomplete.totals.calculated).toBeNull();
  expect(incomplete.otherTotals?.calculated).toBeNull();
  expect(incomplete.check).toBeUndefined();
 });
 it('reopens the affected total on a changed arrow even if the calculated sum is unchanged',()=>{
  const reviewed=rule(record(1,'A',{writtenTotal:0}));
  expect(recordTotals(reviewed,defaultPreset)).toMatchObject({declared:0,calculated:27,ruled:true});
  expect(recordTotals({...reviewed,marks:marks('9','9','9')},defaultPreset).mismatch).toBe(true);
  expect(recordTotals({...reviewed,marks:marks('M','M','M')},defaultPreset)).toMatchObject({declared:0,calculated:0,mismatch:false,ruled:false});
 });
 it('allows a complete digital total without a page and requires an available original on paper',()=>{
  expect(canUseCalculated('digital',1,0)).toBe(true);
  expect(canUseCalculated('digital',0,1,undefined,undefined,false)).toBe(true);
  expect(canUseCalculated('digital',5,6,'other-card',1)).toBe(false);
  expect(canUseCalculated('paper',5,6)).toBe(false);
  expect(canUseCalculated('paper',5,6,'sheet',1,false)).toBe(false);
  expect(canUseCalculated('paper',5,6,'sheet',1,true)).toBe(true);
  for(const source of ['digital','paper'] as const){
   const evidence=source==='paper'?'sheet':undefined,page=evidence?1:undefined;
   expect(canUseCalculated(source,0,null,evidence,page)).toBe(false);
   expect(canUseCalculated(source,undefined,10,evidence,page)).toBe(false);
   expect(canUseCalculated(source,10,10,evidence,page)).toBe(false);
  }
 });
});
