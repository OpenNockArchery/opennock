import {photoSubjects} from '../domain/photo-evidence';
import {roundIdOf,scoreRecordKey,type Bootstrap,type ScoreEnd} from '../domain/types';
import type {LocalState} from './persistence';

export type PendingRound={eventId:string;roundId:string};
type Scope={eventId:string;roundId?:string;entryId:string};
type End=Scope&Pick<ScoreEnd,'end'|'slot'>;
type ReviewData={data:Bootstrap;pendingRounds:PendingRound[]};
const roundKey=(r:{eventId:string;roundId?:string})=>JSON.stringify([r.eventId,roundIdOf(r)]);
const entryKey=(r:Scope)=>JSON.stringify([r.eventId,roundIdOf(r),r.entryId]);

/** Derive the read-only view for the rest of the app. Scoring and delivery
 * keep the original saved records. A receipt can arrive before the refresh
 * that replaces the cached partner's record, including across a restart. */
export function reviewAccess({bootstrap:data,records,outbox}:Pick<LocalState,'bootstrap'|'records'|'outbox'>):ReviewData{
 const original={data,pendingRounds:[]};
 const local=Object.values(records);
 if(!local.length&&!outbox.length)return original;
 const heads=new Map(data.scores.map(s=>[scoreRecordKey(s),s]));
 const independent=new Set((data.rounds??[]).filter(r=>r.policyDeclarations.some(d=>d.policy==='double')).map(r=>roundKey({eventId:r.eventId,roundId:r.id})));
 for(const event of data.events)if(event.recordPolicy==='double'&&!data.rounds?.some(r=>r.eventId===event.id&&r.id===event.id))independent.add(roundKey({eventId:event.id}));
 const restrictions=new Map((data.coachingRestrictions??[]).map(r=>[entryKey(r),r]));
 const slots=new Map<string,Set<string>>();
 for(const s of data.scores){
  const key=entryKey(s),seen=slots.get(key)??new Set<string>();
  seen.add(s.slot);slots.set(key,seen);
 }
 const held=new Map<string,Set<number>>(),rounds=new Map<string,PendingRound>(),affectedEntries=new Set<string>();
 function hold(s:End){
  const key=entryKey(s);
  if(!independent.has(roundKey(s))&&!restrictions.has(key)&&!slots.get(key)?.has(s.slot==='A'?'B':'A'))return;
  const scope={eventId:s.eventId,roundId:roundIdOf(s)};
  rounds.set(roundKey(s),scope);
  affectedEntries.add(JSON.stringify([s.eventId,s.entryId]));
  const ends=held.get(key)??new Set<number>();
  ends.add(s.end);held.set(key,ends);
  restrictions.set(key,{...scope,entryId:s.entryId,reason:'Sync your changes to compare both scores.'});
 }
 for(const {operation} of outbox)hold(operation);
 for(const {score,status} of local){
  const head=heads.get(scoreRecordKey(score));
  if(status!=='received'||!head?.receivedAt||head.slot!==score.slot||head.revision!==score.revision||
    !head.lastOperationId||head.lastOperationId!==score.lastOperationId)hold(score);
 }
 if(!held.size)return original;
 const people=new Set(data.entries.filter(e=>affectedEntries.has(JSON.stringify([e.eventId,e.id]))).map(e=>e.archerId));
 const visible={...data,coachingRestrictions:[...restrictions.values()],
  scores:data.scores.filter(s=>!held.get(entryKey(s))?.has(s.end)),
  notes:data.notes.filter(n=>{
   const ends=held.get(entryKey(n));
   return !ends||n.end!=null&&!ends.has(n.end);
  }),
  goals:data.goals.filter(g=>!people.has(g.archerId)),
  goalEvidence:data.goalEvidence?.filter(g=>!people.has(g.archerId)),
  evidence:data.evidence.filter(item=>{
   if(!rounds.has(roundKey(item)))return true;
   if(item.kind==='photo'){
    const subjects=photoSubjects(item,data);
    if(!subjects)return false;
    return !subjects.some(subject=>{
     const ends=held.get(entryKey({...item,entryId:subject.entryId}));
     return ends&&[...ends].some(end=>end>=subject.firstEnd&&end<=subject.lastEnd);
    });
   }
   // Keep a transcriber's own page available for further input. A partner's
   // page can contain multiple ends or archers, so check all its bindings.
   const affected=[item.entryId,...item.pages.map(page=>page.entryId)].filter((id):id is string=>!!id&&held.has(entryKey({...item,entryId:id})));
   return affected.every(id=>data.grants.some(g=>g.userId===data.user.id&&g.mode==='paper'&&g.slot===item.slot&&
    !g.revoked&&Date.parse(g.expiresAt)>Date.now()&&roundKey(g)===roundKey(item)&&g.entryIds.includes(id)));
  }),
 };
 return {data:visible,pendingRounds:[...rounds.values()]};
}
