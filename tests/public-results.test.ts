import {expect,it} from 'vitest';
import {createSampleData} from '../src/domain/seed';
import type {ScoreEnd} from '../src/domain/types';
import {publicStandings} from '../src/domain/public-results';

it('withholds unfinished double-record values from anonymous totals, ranks and gaps',()=>{
  const data=createSampleData('public'),entries=data.entries.slice(0,2),preset={...data.presets[0],ends:1};
  const score=(entryIndex:number,slot:'A'|'B',symbols:string[]):ScoreEnd=>({id:`${entryIndex}-${slot}`,eventId:entries[entryIndex].eventId,entryId:entries[entryIndex].id,keeperId:slot,keeperName:slot,slot,end:1,marks:symbols.map((symbol,i)=>({id:String(i),symbol})),revision:1,lastOperationId:'op',orderKnown:false,outOfOrder:false,source:'digital',actorId:slot,clientAt:'2026-11-21T00:00:00Z',receivedAt:'2026-11-21T00:00:01Z'});
  const scores=[score(0,'A',['10','10','10']),score(0,'B',['10']),score(1,'A',['9','8','7']),score(1,'B',['7','8','9'])];
  let rows=publicStandings(entries,scores,preset,'double');
  expect(rows.find(r=>r.entryId===entries[0].id)).toMatchObject({total:null,rank:null,gap:null,status:'awaiting',completeEnds:0});
  expect(rows.find(r=>r.entryId===entries[1].id)).toMatchObject({total:24,rank:1,gap:0,status:'valid'});
  scores[1]=score(0,'B',['10','10','10']);
  rows=publicStandings(entries,scores,preset,'double');
  expect(rows.find(r=>r.entryId===entries[0].id)).toMatchObject({total:30,rank:1,status:'valid'});
  expect(rows.find(r=>r.entryId===entries[1].id)).toMatchObject({total:24,rank:2,gap:6});
  scores[1].receivedAt='';
  expect(publicStandings(entries,scores,preset,'double').find(r=>r.entryId===entries[0].id)?.total).toBeNull();
  expect(publicStandings(entries,scores,preset,'single').find(r=>r.entryId===entries[0].id)?.total).toBeNull();
  expect(publicStandings(entries,scores.filter(s=>s.slot==='A'),preset,'single').find(r=>r.entryId===entries[0].id)?.total).toBe(30);
});

it('keeps unknown-only received values unranked while a real miss and known partial retain numeric scores',()=>{
 const data=createSampleData('public'),preset={...data.presets[0],ends:1,arrowsPerEnd:2,recordPolicy:'single' as const};
 const entries=[0,1,2,3].map(index=>({...data.entries[0],id:String(index),archerNumber:String(index),division:'Open'}));
 const symbols=[[],['?'],['M','M'],['8','?']];
 const scores:ScoreEnd[]=entries.map((entry,index)=>({id:`score-${index}`,eventId:entry.eventId,entryId:entry.id,keeperId:'keeper',keeperName:'Keeper',slot:'A',end:1,marks:symbols[index].map((symbol,i)=>({id:String(i),symbol})),revision:1,lastOperationId:'op',orderKnown:false,outOfOrder:false,source:'digital',actorId:'keeper',clientAt:'2026-11-21T00:00:00Z',receivedAt:'2026-11-21T00:00:01Z'}));
 const rows=publicStandings(entries,scores,preset,'single');
 for(const entryId of ['0','1'])expect(rows.find(row=>row.entryId===entryId)).toMatchObject({total:null,rank:null,gap:null,tied:false,status:'partial'});
 expect(rows.find(row=>row.entryId==='2')).toMatchObject({total:0,rank:2,gap:8,tied:false,status:'valid'});
 expect(rows.find(row=>row.entryId==='3')).toMatchObject({total:8,rank:1,gap:0,tied:false,status:'partial'});
 const noKnownPartial=publicStandings(entries.slice(0,3),scores.slice(0,3),preset,'single');
 expect(noKnownPartial.find(row=>row.entryId==='2')).toMatchObject({total:0,rank:1,gap:0,tied:false});
});
