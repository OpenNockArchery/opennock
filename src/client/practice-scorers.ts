import {z} from 'zod';
import {isClubKey} from '../domain/clubs';
import type {ShootSetupPlan} from './shoot-setup';

const id=z.string().refine(isClubKey);
const row=z.object({personId:id,selfScorerId:id.optional(),blockedScorerId:id.optional()}).strict();
const receipt=z.object({
 siteId:id,generation:z.number().int().safe().nonnegative(),actor:id,
 scorerIds:z.array(id).max(3),people:z.array(row).min(1).max(100)
}).strict();
export type PracticeScorerRequest={siteId:string;generation:number;actor:string;personIds:string[];scorerIds:string[]};
export type PracticeScorers=ReadonlyMap<string,z.infer<typeof row>>;
export type CheckScorers=(request:PracticeScorerRequest)=>Promise<unknown>;

export function checkedPracticeScorers(input:unknown,request:PracticeScorerRequest):PracticeScorers {
 const result=receipt.safeParse(input);
 const invalid=()=>new Error('Couldn’t check the scorers. Refresh and try again.');
 if(!result.success)throw invalid();
 const {siteId,generation,actor,people,scorerIds}=result.data;
 if(siteId!==request.siteId||generation!==request.generation||actor!==request.actor||
   scorerIds.length!==request.scorerIds.length||scorerIds.some((s,i)=>s!==request.scorerIds[i])||
   people.length!==request.personIds.length||new Set(scorerIds).size!==scorerIds.length||
   new Set(request.personIds).size!==people.length)throw invalid();
 const seen=new Set<string>();
 for(const [i,{personId,selfScorerId,blockedScorerId}] of people.entries()){
  if(personId!==request.personIds[i]||blockedScorerId&&(selfScorerId||!scorerIds.includes(blockedScorerId)))throw invalid();
  const linked=selfScorerId??blockedScorerId;
  if(linked){
   if(seen.has(linked))throw invalid();
   seen.add(linked);
  }
 }
 return new Map(people.map(p=>[p.personId,p]));
}

// Derive the check from the exact, retryable commands, including drafts saved
// before guided self-scoring. A retry must never turn a team assignment into
// permission to score one's own entry or silently switch the other way.
export async function checkPlannedScorers(plan:ShootSetupPlan,check:CheckScorers){
 const entries=new Map<string,string>();
 let policy=false;
 for(const step of plan.steps){
  if(step.kind==='registration'&&'entryId' in step.body.definition)entries.set(step.body.definition.entryId,step.body.definition.personId);
  if(step.kind==='configuration'&&'allowSelfScoring' in step.body.definition)policy=step.body.definition.allowSelfScoring===true;
 }
 const request={siteId:plan.siteId,generation:plan.generation,actor:plan.actorId,
  personIds:[...new Set(entries.values())],scorerIds:plan.scorers.map(s=>s.id)};
 const links=checkedPracticeScorers(await check(request),request);
 let self=false;
 const changed=()=>new Error('A scoring assignment changed. Check who will score each card.');
 for(const step of plan.steps){
  if(step.kind!=='preparation'||step.body.kind!=='task-save')continue;
  const grant=step.body.input;
  if(!('userId' in grant)||grant.userId!==grant.keeperId||!grant.entryIds.length)throw changed();
  for(const entryId of grant.entryIds){
   const link=links.get(entries.get(entryId)??'');
   if(!link||link.blockedScorerId===grant.userId)throw changed();
   if(link.selfScorerId===grant.userId){
    if(!policy||!grant.selfScoring||grant.entryIds.length!==1||grant.mode!=='digital'||
      grant.actions.length!==1||grant.actions[0]!=='score')throw changed();
    self=true;
   }else if(grant.selfScoring||!request.scorerIds.includes(grant.userId))throw changed();
  }
 }
 if(self!==policy)throw changed();
}
