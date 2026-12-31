import {describe,it,expect} from 'vitest';
import type {AudienceResultRow} from '../src/domain/audiences';
import {audienceErrorMessage,audienceInformationMessage,audienceStatusLabels} from '../src/client/audience-presentation';

const row=(changes:Partial<AudienceResultRow>={}):AudienceResultRow=>({key:'entry',archerNumber:'1',identity:'Archer 1',bow:'Recurve',divisionKey:'division',divisionPath:['Open'],total:20,rank:1,gap:0,tied:false,completeEnds:1,expectedEnds:2,status:'valid',participationStatus:'accepted',classificationStatus:'eligible',lastRecordedEnd:1,lastEndStatus:'valid',myEntry:false,...changes});

describe('audience status wording',()=>{
 it('does not expose comparison or last-end validation states',()=>{
  for(const status of ['valid','invalid','disputed'] as const)for(const lastEndStatus of ['valid','invalid','disputed'] as const){
   expect(audienceStatusLabels(row({status,lastEndStatus}))).toEqual({state:null,classification:null});
  }
 });

 it.each([
  ['withdrawn','Withdrawn'],['dns','Did not start'],['dnf','Did not finish'],['disqualified','Disqualified'],
 ] as const)('uses plain wording for %s participation', (participationStatus,state)=>{
  expect(audienceStatusLabels(row({participationStatus})).state).toBe(state);
 });

 it('preserves participation and unranked classification explanations',()=>{
  expect(audienceStatusLabels(row({participationStatus:'withdrawn',classificationStatus:'conflict'}))).toEqual({state:'Withdrawn',classification:'Unranked: division pending'});
  expect(audienceStatusLabels(row({participationStatus:'disqualified',classificationStatus:'unknown'}))).toEqual({state:'Disqualified',classification:'Unranked: division pending'});
  expect(audienceStatusLabels(row({participationStatus:'dnf',classificationStatus:'ineligible'}))).toEqual({state:'Did not finish',classification:'Unranked: not eligible'});
 });

 it('maps failures without exposing backend text while preserving access distinctions',()=>{
  expect(audienceErrorMessage(new Error('keeper comparison failed: invalid historical rule'))).toBe('Results are temporarily unavailable. Try refreshing shortly.');
  expect(audienceErrorMessage({status:401,message:'private details'})).toContain('unavailable');
  expect(audienceErrorMessage({status:403,message:'private details'})).toContain('access');
  expect(audienceErrorMessage({status:404,message:'private details'})).toContain('unavailable');
  expect(audienceInformationMessage()).toBe('Scores are not available for this view yet. Results appear when the organizer shares them.');
 });
});
