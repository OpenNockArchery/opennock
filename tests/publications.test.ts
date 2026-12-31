import {describe,expect,it} from 'vitest';
import {standings} from '../src/domain/scoring';
import {canonicalPublicationJSON,publicationPartDigest,rankPublicationSummaries,summarizePublicationStanding,PUBLICATION_PART_MAX_BYTES,PUBLICATION_MANIFEST_MAX_BYTES,type PublicationPart} from '../src/domain/publications';
import {publicationPartSchema,publicationV2Schema} from '../src/server/validation';
import type {ClassificationAssignment,ClassificationScheme} from '../src/domain/classification';

import {publicationInputs} from './publications-fixture';

describe('bounded frozen publication domain',()=>{
 it('re-ranks 8,000 records and 200 entries exactly like the full evaluator within row budgets',async()=>{
  const f=publicationInputs(200,20),reference=standings(f.entries,f.scores,f.preset,'double',f.round.id,f.laneVisits);
  const parts:PublicationPart[]=f.entries.map(entry=>({schemaVersion:1,id:`part-${entry.id}`,publicationId:'publication',eventId:f.event.id,roundId:f.round.id,entryId:entry.id,sourceRevision:1,entry,scores:f.scores.filter(score=>score.entryId===entry.id),laneVisits:f.laneVisits.filter(visit=>visit.entryId===entry.id),classificationAssignments:[],result:{...standings([entry],f.scores,f.preset,'double',f.round.id,f.laneVisits)[0],rank:null,gap:null,tied:false}}));
  const actual=rankPublicationSummaries(parts.map(part=>summarizePublicationStanding(part.result,f.preset,f.round)));
  expect(actual).toEqual(reference.map(row=>summarizePublicationStanding(row,f.preset,f.round)));
  for(const part of parts){expect(publicationPartSchema.safeParse(part).success).toBe(true);expect(new TextEncoder().encode(JSON.stringify(part)).byteLength).toBeLessThan(PUBLICATION_PART_MAX_BYTES);}
  const manifest={schemaVersion:2,evaluatorVersion:1,id:'publication',eventId:f.event.id,roundId:f.round.id,at:f.at,actorId:'owner',sourceRevision:1,round:f.round,policyDeclarations:f.round.policyDeclarations,preset:f.preset,results:actual,parts:await Promise.all(parts.map(async part=>({id:part.id,entryId:part.entryId,hash:await publicationPartDigest(part)})))};
  expect(publicationV2Schema.safeParse(manifest).success).toBe(true);expect(new TextEncoder().encode(JSON.stringify(manifest)).byteLength).toBeLessThan(PUBLICATION_MANIFEST_MAX_BYTES);
 });
 it('preserves ancestor classification display order and ties across separately evaluated parts',()=>{
  const f=publicationInputs(4),scheme:ClassificationScheme={id:'scheme',version:1,eventId:f.event.id,name:'Order',referenceDate:'2026-11-22',bindings:[],nodes:[{id:'later',parentId:null,label:'A later',order:2,conditions:[]},{id:'first',parentId:null,label:'Z first',order:0,conditions:[]},{id:'leaf2',parentId:'later',label:'Division',order:0,conditions:[]},{id:'leaf1',parentId:'first',label:'Division',order:0,conditions:[]}]};
  const round={...f.round,classificationPolicy:{id:scheme.id,version:1}},assignments:ClassificationAssignment[]=f.entries.map((entry,i)=>({id:`assignment-${i}`,eventId:f.event.id,roundId:round.id,entryId:entry.id,scheme:round.classificationPolicy,sequence:1,divisionId:i%2?'leaf1':'leaf2',path:i%2?['Z first','Division']:['A later','Division'],status:'eligible',issues:[],values:[],setup:{bow:entry.bow,distance:entry.distance,unit:entry.unit??'m',face:entry.face??f.preset.face},actorId:'owner',at:f.at,reason:'Original',requestHash:'synthetic'}));
  const classification={round,assignments,schemes:[scheme]},reference=standings(f.entries,f.scores,f.preset,'double',round.id,f.laneVisits,classification);
  const pieces=f.entries.map(entry=>summarizePublicationStanding(standings([entry],f.scores,f.preset,'double',round.id,f.laneVisits,classification)[0],f.preset,round));
  expect(rankPublicationSummaries(pieces,classification)).toEqual(reference.map(row=>summarizePublicationStanding(row,f.preset,round)));
  expect(reference[0].entry.division).toBe('Z first / Division');
 });
 it.each(['partner-missing','unknown','disputed','unscored'] as const)('freezes %s visibility without making hidden time or end summaries available',kind=>{
  const f=publicationInputs(1),scores=kind==='unscored'?[]:f.scores.filter(score=>kind!=='partner-missing'||score.slot==='A').map(score=>({...score,marks:[{id:'mark',symbol:kind==='unknown'?'?':kind==='disputed'&&score.slot==='B'?'9':'10'}]}));
  const row=standings(f.entries,scores,f.preset,'double',f.round.id,f.laneVisits)[0],summary=summarizePublicationStanding(row,f.preset,f.round);
  expect('ends' in summary).toBe(false);
  if(kind==='partner-missing')expect(summary.visibility.withheld).toBe(true);
  if(kind==='unknown'||kind==='unscored')expect(summary.visibility.knownMarks).toBe(false);
  if(kind!=='disputed'){expect(summary.visibility.lastRecordedEnd).toBeNull();expect(summary.visibility.lastReceivedAt).toBeNull();}
 });
 it('canonicalizes keys but preserves sequence and rejects unknown fields',async()=>{
  expect(canonicalPublicationJSON({b:1,a:{d:2,c:3}})).toBe(canonicalPublicationJSON({a:{c:3,d:2},b:1}));
  expect(canonicalPublicationJSON([1,2])).not.toBe(canonicalPublicationJSON([2,1]));
  const f=publicationInputs(1),part:PublicationPart={schemaVersion:1,id:'part',publicationId:'publication',eventId:f.event.id,roundId:f.round.id,entryId:f.entries[0].id,sourceRevision:1,entry:f.entries[0],scores:f.scores,laneVisits:f.laneVisits,classificationAssignments:[],result:standings(f.entries,f.scores,f.preset,'double',f.round.id,f.laneVisits)[0]};
  expect(await publicationPartDigest(part)).toMatch(/^[a-f0-9]{64}$/);expect(publicationPartSchema.safeParse({...part,unrecognized:true}).success).toBe(false);
  expect(publicationPartSchema.safeParse({...part,scores:part.scores.map(score=>({...score,unrecognized:true}))}).success).toBe(false);
 });
});
