import {describe,expect,it} from 'vitest';
import type {Grant} from '../src/domain/types';
import {canScoreEntry,captureAssignments,independentScoringConflict,scoringAssignmentError,scopedPaperAssignment} from '../src/domain/scoring-assignments';

const now=Date.parse('2026-12-01T00:00:00Z');
const digital:Grant={id:'one',eventId:'shoot',slot:'A',userId:'alice',keeperId:'alice',keeperName:'Alice',
 entryIds:['first','shared'],revoked:false,expiresAt:'2026-12-02T00:00:00Z'};
const paper:Grant={...digital,id:'two',roundId:'shoot',entryIds:['shared','last'],slot:'B',mode:'paper',
 keeperId:'bob',keeperName:'Bob',actions:['score','check-in']};

describe('independent scoring assignments',()=>{
 it('checks only shared entries and scopes, including implicit rounds and default scoring access',()=>{
  expect(independentScoringConflict(digital,paper,'shared',now)).toBe(true);
  for(const entry of ['first','last','other'])expect(independentScoringConflict(digital,paper,entry,now)).toBe(false);
  for(const patch of [{eventId:'other'},{roundId:'other'},{entryIds:['last']},{actions:['correct']},
   {actions:['assign-lane','check-in']},{revoked:true},{expiresAt:new Date(now).toISOString()}] satisfies Partial<Grant>[]){
   const other={...paper,...patch};
   expect(independentScoringConflict(digital,other,'shared',now)).toBe(false);
   for(const scope of ['active','retained'] as const){
    expect(scoringAssignmentError(other,[digital],scope,now)).toBeUndefined();
    expect(scoringAssignmentError(digital,[other],scope,now)).toBeUndefined();
   }
  }
 });
 it('reserves the opposite slot against the original keeper and either crossing of operator and keeper',()=>{
  const first:Grant={...digital,mode:'paper',userId:'helper-a'};
  const second:Grant={...paper,userId:'helper-b'};
  for(const task of [{...second,keeperId:first.keeperId},{...second,userId:first.keeperId},{...second,keeperId:first.userId}]){
   expect(independentScoringConflict(first,task,'shared',now)).toBe(true);
   expect(independentScoringConflict(task,first,'shared',now)).toBe(true);
   for(const scope of ['active','retained'] as const){
    expect(scoringAssignmentError(first,[task],scope,now)).toBeTruthy();
    expect(scoringAssignmentError(task,[first],scope,now)).toBeTruthy();
   }
  }
 });
 it('permits legitimate scribes and keepers on the same slot or separate originals',()=>{
  const first:Grant={...digital,mode:'paper',userId:'scribe'};
  for(const task of [{...paper,userId:'scribe'},{...paper,userId:'bob'},{...first,id:'handoff',userId:'new-scribe'}]){
   expect(independentScoringConflict(first,task,'shared',now)).toBe(false);
   expect(scoringAssignmentError(first,[task],'retained',now)).toBeUndefined();
  }
  expect(scoringAssignmentError(first,[first],'active',now)).toBeUndefined();
  expect(scoringAssignmentError(first,[{...first,id:'other',keeperId:'different'}],'active',now)).toBeTruthy();
 });
 it('keeps task history reservations for original keepers without extending transcription access',()=>{
  for(const inactive of [{revoked:true},{expiresAt:new Date(now).toISOString()}]){
   const other={...paper,userId:'scribe',keeperId:digital.keeperId,...inactive};
   expect(independentScoringConflict(digital,other,'shared',now)).toBe(false);
   expect(scoringAssignmentError(digital,[other],'active',now)).toBeUndefined();
   expect(scoringAssignmentError(digital,[other],'retained',now)).toBeTruthy();
   expect(scoringAssignmentError(digital,[{...paper,...inactive}],'retained',now)).toBeUndefined();
  }
 });
 it('restricts an old conflicting paper task per entry, keeping digital and unrelated tasks intact',()=>{
  const grants=[digital,paper];
  expect(scopedPaperAssignment(paper,grants,now).entryIds).toEqual(['last']);
  expect(scopedPaperAssignment(digital,grants,now)).toBe(digital);
  expect(canScoreEntry(digital,'shared',grants,now)).toBe(true);
  expect(canScoreEntry(paper,'shared',grants,now)).toBe(false);
  expect(canScoreEntry(paper,'last',grants,now)).toBe(true);
  for(const patch of [{eventId:'other'},{roundId:'other'},{slot:'B'},{actions:['correct']},
   {revoked:true},{expiresAt:new Date(now).toISOString()}] satisfies Partial<Grant>[]){
   const others=[{...digital,...patch}];
   expect(scopedPaperAssignment(paper,others,now)).toBe(paper);
   expect(canScoreEntry(paper,'shared',others,now)).toBe(true);
  }
 });
 it('protects original keepers even when their own paper was delegated to a different transcriber',()=>{
  for(const userId of [digital.userId,'helper']){
   const original:Grant={...digital,mode:'paper',userId};
   const grants=[original,paper];
   expect(canScoreEntry(paper,'shared',grants,now)).toBe(false);
   expect(canScoreEntry(original,'shared',grants,now)).toBe(true);
  }
  const pair:Grant[]=[{...digital,mode:'paper',userId:'helper'},{...paper,userId:'helper'}];
  for(const task of pair)expect(canScoreEntry(task,'shared',pair,now)).toBe(true);
 });
});

describe('one keeper scoring their own card and a group',()=>{
 const self:Grant={...digital,id:'my-card',selfScoring:true,mode:'digital',actions:['score'],entryIds:['own']};
 it('shares navigation between the two tasks but keeps the specific assignment on each row',()=>{
  for(const selected of [digital,self]){
   const entries=captureAssignments([digital,self],selected,now);
   expect(entries.size).toBe(3);
   for(const id of digital.entryIds)expect(entries.get(id)).toBe(digital);
   expect(entries.get('own')).toBe(self);
  }
 });
 it('does not pull unrelated, ambiguous, expired, paper or non-scoring assignments into capture',()=>{
  for(const patch of [{userId:'b'},{keeperId:'b'},{slot:'B'},{eventId:'other'},{roundId:'other'},
   {policyDeclarationId:'new'},{mode:'paper'},{selfScoring:undefined},{actions:['correct']},
   {entryIds:['first']},{entryIds:['own','second']},{revoked:true},{expiresAt:new Date(now).toISOString()}] satisfies Partial<Grant>[]){
   const entries=captureAssignments([digital,{...self,...patch}],digital,now);
   expect([...entries.keys()]).toEqual(digital.entryIds);
   expect(entries.get('first')).toBe(digital);
  }
  const assignments=[digital,self,{...digital,id:'other',entryIds:['more']}];
  expect([...captureAssignments(assignments,self,now).keys()]).toEqual(['own']);
  expect(captureAssignments(assignments,{...digital,revoked:true},now).size).toBe(0);
  expect(captureAssignments(assignments,undefined,now).size).toBe(0);
 });
});
