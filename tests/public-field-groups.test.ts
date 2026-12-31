import {expect,it} from 'vitest';
import {publicEntryHasKnownMarks,publicEntryWithheld,publicStandings,publicStandingsWithDetails} from '../src/domain/public-results';
import {byEntryId,entryResult,latestScores,rankStandingRows,standings,type Standing} from '../src/domain/scoring';
import {capturedEntryProjection} from '../src/domain/assignments';
import {publicationInputs} from './publications-fixture';

// Reference path before indexing. Run each check against the entire field and
// compare the exact public projection, including row order, gaps and ties.
function wholeField(...[entries,scores,preset,policy,roundId,visits,classification]:Parameters<typeof publicStandings>){
 const hidden=new Set(entries.filter(e=>publicEntryWithheld(e,scores,preset,policy,roundId)).map(e=>e.id));
 const unknown=new Set(entries.filter(e=>!publicEntryHasKnownMarks(e,scores,preset,roundId)).map(e=>e.id));
 const visible=latestScores(scores).filter(s=>s.receivedAt&&!hidden.has(s.entryId)&&!unknown.has(s.entryId));
 // Independent of the display helper: a withheld card keeps its captured
 // setup, and an entry without a card shows its only assignment.
 const rows=standings(entries,visible,preset,policy,roundId,visits,classification).map(row=>{
  if(!visits||row.status!=='unscored')return row;
  const entry=entries.find(e=>e.id===row.entryId)!,own=scores.filter(s=>s.entryId===entry.id&&s.eventId===entry.eventId&&s.roundId===roundId);
  const visit=visits.find(v=>v.entryId===entry.id&&v.roundId===roundId);
  const view=own.length?capturedEntryProjection(entry,latestScores(own),visits,roundId):
   {entry:visit?{...entry,distance:visit.distance,unit:visit.unit,face:visit.face,...visit.setup}:entry,contextStatus:'unknown' as const,reason:null};
  return {...row,entry:view.entry,contextStatus:view.contextStatus,contextReason:view.reason,
   divisionKey:view.entry.division?JSON.stringify(['legacy',entry.eventId,roundId,view.entry.division]):''};
 });
 return rankStandingRows(rows,classification).map(row=>({
  entry:row.entry,contextStatus:row.contextStatus,contextReason:row.contextReason,
  divisionKey:row.divisionKey,classificationStatus:row.classificationStatus,
  entryId:row.entryId,total:hidden.has(row.entryId)||unknown.has(row.entryId)?null:row.total,
  status:hidden.has(row.entryId)?'awaiting':unknown.has(row.entryId)?entryResult(row.entry,scores,preset,policy,roundId).status:row.status,
  rank:row.rank,gap:row.gap,tied:row.tied,completeEnds:row.completeEnds,
 }));
}

// The former audience implementation independently evaluated every visible
// row from all raw scores, including the history of its original keepers.
function referenceDetails(...args:Parameters<typeof publicStandings>){
 const [,scores,preset,policy,roundId]=args;
 return new Map(wholeField(...args).map(row=>{
  const ends=row.total===null||row.status==='unscored'?[]:entryResult(row.entry,scores,preset,policy,roundId).ends;
  const received=ends.filter(end=>end.received),last=received.at(-1);
  const receipts=received.flatMap(end=>[end.score?.receivedAt,end.partner?.receivedAt]).filter(Boolean).sort();
  return [row.entryId,{
   lastRecordedEnd:last?.end??null,
   lastEndStatus:last?(last.comparison.status==='agreed'?'valid':last.comparison.status):null,
   lastReceivedAt:receipts.at(-1)??null,
   provisional:ends.some(end=>end.comparison.status==='awaiting'&&end.comparison.scoreAgrees===true)
  }];
 }));
}

const privateDetails={lastRecordedEnd:null,lastEndStatus:null,lastReceivedAt:null,provisional:false};

it.each(['single','double'] as const)('preserves public standings with a mixed %s field',policy=>{
 const {entries,scores,preset,round,laneVisits}=publicationInputs(12,2);
 const first=scores[0],retry=scores[4],ambiguous=scores[8];
 const input=scores.filter(s=>s.entryId!=='entry-3'&&
  !(s.entryId==='entry-4'&&s.slot==='B'&&s.end===2)&&
  !(s.entryId==='entry-6'&&s.slot==='B'&&policy==='single'));
 for(const score of input){
  if(score.entryId==='entry-5')score.receivedAt='';
  if(score.entryId==='entry-6')score.marks[0].symbol='?';
  if(score.entryId==='entry-7')score.marks[0].symbol='M';
  if(score.entryId==='entry-8'&&score.slot==='B')score.marks[0].symbol='8';
 }
 entries[9].status='withdrawn';
 first.revision=2;
 // A stale edit and an identical retry are harmless. An independent receipt
 // at the same revision must hide the whole entry even if its marks agree.
 input.push({...first,revision:1,marks:[],lastOperationId:'earlier'},structuredClone(retry),
  {...ambiguous,lastOperationId:'another-receipt'},
  {...first,eventId:'other-event',conflict:true},{...first,roundId:'other-round',conflict:true});
 input.reverse();
 const groups=byEntryId(input);
 for(const entry of entries)expect(groups.get(entry.id)??[]).toStrictEqual(input.filter(score=>score.entryId===entry.id));
 for(const visits of [undefined,[],laneVisits]){
  const rows=publicStandings(entries,input,preset,policy,round.id,visits);
  expect(rows).toStrictEqual(wholeField(entries,input,preset,policy,round.id,visits));
  const live=publicStandingsWithDetails(entries,input,preset,policy,round.id,visits);
  expect(live.rows).toStrictEqual(rows);
  expect(live.details).toStrictEqual(referenceDetails(entries,input,preset,policy,round.id,visits));
  for(const i of [2,3,4,5,6])expect(live.details.get(entries[i].id)).toStrictEqual(privateDetails);
  expect(live.details.get(entries[7].id)).toMatchObject({lastRecordedEnd:2,lastEndStatus:'valid'});
  expect(live.details.get(entries[8].id)).toMatchObject({lastEndStatus:'disputed',provisional:false});
  const row=(index:number)=>rows.find(item=>item.entryId===entries[index].id);
  expect(row(0)).toMatchObject({total:20,status:'valid'});
  expect(row(1)).toMatchObject({total:18,status:'valid'});
  for(const i of [2,4,5])expect(row(i)).toMatchObject({total:null,status:'awaiting',rank:null,gap:null});
  expect(row(3)).toMatchObject({total:null,status:'unscored'});
  expect(row(6)).toMatchObject({total:null,rank:null,status:policy==='single'?'partial':'awaiting'});
  expect(row(7)).toMatchObject({total:0,status:'valid'});
  expect(row(8)).toMatchObject({status:'disputed',rank:null});
 }
});

it('separates the latest paper receipt from the last end and hides both when a partner undoes a mark',()=>{
 const {entries,scores,preset,round,laneVisits}=publicationInputs(1,2);
 const [digital,paper]=scores;
 paper.source='paper';paper.evidenceId='private-page';paper.evidencePage=1;
 paper.receivedAt='2026-11-22T14:45:00.000Z';
 const read=()=>{
  const result=publicStandingsWithDetails(entries,scores,preset,'double',round.id,laneVisits);
  expect(result.details).toStrictEqual(referenceDetails(entries,scores,preset,'double',round.id,laneVisits));
  return result.details.get(entries[0].id);
 };
 const expected={lastRecordedEnd:2,lastEndStatus:'valid',lastReceivedAt:paper.receivedAt,provisional:true};
 expect(read()).toStrictEqual(expected);
 paper.visibleCheck={paperRevision:1,otherId:digital.id,otherRevision:1};
 expect(read()).toStrictEqual({...expected,provisional:false});
 digital.marks=[];digital.revision++;
 expect(read()).toStrictEqual(privateDetails);
});

it('keeps a received miss visible beside unknown arrows on a partially completed single card',()=>{
 const {entries,scores,preset,round}=publicationInputs(1,2);
 const input=scores.filter(s=>s.slot==='A');
 preset.arrowsPerEnd=3;
 input[0].marks=[{id:'first',symbol:'M'},{id:'unknown',symbol:'?'}];
 input[1].marks=[];
 const live=publicStandingsWithDetails(entries,input,preset,'single',round.id);
 expect(live.rows[0]).toMatchObject({total:0,status:'partial'});
 expect(live.details.get(entries[0].id)).toStrictEqual({
  lastRecordedEnd:2,lastEndStatus:'awaiting',lastReceivedAt:input[1].receivedAt,provisional:false
 });
 input[0].marks.shift();
 const blank=publicStandingsWithDetails(entries,input,preset,'single',round.id);
 expect(blank.rows[0]).toMatchObject({total:null,status:'partial',rank:null});
 expect(blank.details.get(entries[0].id)).toStrictEqual(privateDetails);
});

it('matches an independent full-field read when groups share lanes and other events reuse entry IDs',()=>{
 const {entries,scores,preset,round,laneVisits}=publicationInputs(30,3);
 const visits=laneVisits.map((visit,i)=>({...visit,groupId:'group-'+Math.floor(i/4),laneId:i%2?'north':null}));
 visits.push({...visits[0],eventId:'another-shoot'},{...visits[1],roundId:'another-round'});
 const records=[...scores,{...scores[0],eventId:'another-shoot',revision:9,conflict:true},
  {...scores[1],roundId:'another-round',revision:9,conflict:true},
  {...scores[7],revision:scores[7].revision+1,contextReview:{expectedVisitId:null,reason:'Check the group change for this end.'}},
  {...scores[10],marks:[]}].reverse();
 const original:Standing[]=entries.map(entry=>{
  const view=capturedEntryProjection(entry,latestScores(records),visits,round.id);
  const divisionKey=view.entry.division?JSON.stringify(['legacy',entry.eventId,round.id,view.entry.division]):'';
  return {...entryResult(entry,records,preset,'double',round.id),entry:view.entry,
   contextStatus:view.contextStatus,contextReason:view.reason,divisionKey,classificationStatus:'legacy',
   rank:null,gap:null,tied:false};
 });
 const actual=standings(entries,records,preset,'double',round.id,visits);
 expect(actual).toStrictEqual(rankStandingRows(original));
 expect(actual.find(row=>row.entryId===entries[0].id)).toMatchObject({status:'valid',contextStatus:'known'});
 expect(actual.some(row=>row.status==='invalid')).toBe(true);
 expect(actual.some(row=>row.contextStatus==='review')).toBe(true);
});
