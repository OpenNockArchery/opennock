import {HTTPException} from 'hono/http-exception';
import type {Cohort,Round,Preset} from '../domain/types';
import {latestMembership,type CohortMembership,type ComparisonView,type ComparisonViewDefinition} from '../domain/cohorts';
import {validateAnalysisMetrics} from '../domain/analysis';
import {cohortSchema} from './cohort-metadata-schema';
import {cohortMembershipSchema,comparisonViewSchema} from './cohorts-schema';

interface HistoryRow {collection:string;entity_id:string;version:number;deleted:number;body:string}
const fail=(message:string):never=>{throw new HTTPException(400,{message});};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
const definition=(c:Cohort)=>({name:c.name,archerIds:c.archerIds,coachIds:c.coachIds});
/** Resolve references at capture time, rather than accepting references to future rows. */
export function validateCohortHistory(journal:readonly HistoryRow[]){
 const cohorts=new Map<string,{body:Cohort;version:number}>(),memberships=new Map<string,CohortMembership>(),views=new Map<string,ComparisonView>();
 const membershipScopes=new Map<string,CohortMembership[]>();
 const clubs=new Set<string>(),people=new Set<string>(),entries=new Map<string,{eventId:string;archerId:string}>(),rounds=new Map<string,Round>(),rules=new Map<string,Preset>();
 function references(d:ComparisonViewDefinition){
  const preset=rules.get(JSON.stringify([d.setup.presetId,d.setup.presetVersion]));
  if(!preset||validateAnalysisMetrics(d.metrics,preset).length)fail('A comparison references missing scoring rules or unavailable metric ranges.');
  if(d.population.kind==='cohort'?!cohorts.has(d.population.cohortId):d.population.kind==='club'?!clubs.has(d.population.clubId):d.population.archerIds.some(id=>!people.has(id)))fail('A comparison references a missing or future population.');
  if(d.selection.kind==='explicit'&&d.selection.rounds.some(ref=>{const entry=entries.get(ref.entryId),round=rounds.get(ref.roundId);return !entry||!round||entry.eventId!==ref.eventId||round.eventId!==ref.eventId;}))fail('A comparison references a missing, future or unrelated round.');
 }
 for(const row of journal){
  const item=JSON.parse(row.body);
  if(row.collection==='clubs'){if(row.deleted)clubs.delete(item.id);else clubs.add(item.id);}
  if(row.collection==='people'){if(row.deleted)people.delete(item.id);else people.add(item.id);}
  if(row.collection==='entries'){if(row.deleted)entries.delete(item.id);else entries.set(item.id,item);}
  if(row.collection==='rounds'){if(row.deleted)rounds.delete(item.id);else rounds.set(item.id,item);}
  if(row.collection==='presets'){const key=JSON.stringify([item.id,item.version]);if(row.deleted)rules.delete(key);else rules.set(key,item);}
  if(row.collection==='cohorts'){
   if(row.deleted||!cohortSchema.safeParse(item).success)fail('A coaching team was deleted or has invalid history.');
   const cohort=item as Cohort,old=cohorts.get(cohort.id);
   if(cohort.archerIds.some(id=>!people.has(id)))fail('A coaching team references missing or future archers.');
   if(cohort.history){
    if(cohort.revision!==row.version||row.version!==(old?.version??0)+1)fail('Coaching team scope history is missing or out of order.');
    if(old?.body.history){if(cohort.history.length!==old.body.history.length+1||!same(cohort.history.slice(0,-1),old.body.history))fail('An earlier coaching team scope was rewritten.');}
    else if(old){const legacy=cohort.history[0];if(cohort.history.length!==2||!legacy.legacy||legacy.version!==old.version||!same(legacy.definition,definition(old.body)))fail('A legacy team scope was not preserved.');}
    else if(cohort.history.length!==1||cohort.history[0].legacy)fail('A coaching team is missing its original scope.');
   }else if(old?.body.history)fail('Versioned coaching team history was removed.');
   cohorts.set(cohort.id,{body:cohort,version:row.version});
  }
  if(row.collection==='cohortMemberships'){
   if(row.deleted||row.version!==1||memberships.has(item.id)||!cohortMembershipSchema.safeParse(item).success)fail('Immutable cohort membership history was changed or repeated.');
   const membership=item as CohortMembership;
   if(!cohorts.has(membership.cohortId)||!people.has(membership.archerId))fail('A membership references a missing or future team or archer.');
   const scope=JSON.stringify([membership.cohortId,membership.archerId]),history=membershipScopes.get(scope)??[],previous=history.at(-1);
   if(membership.sequence!==history.length+1||membership.previousId!==previous?.id||previous&&membership.effectiveOn<previous.effectiveOn)fail('Cohort membership is missing, forked or retroactively rewritten.');
   memberships.set(membership.id,membership);
   history.push(membership);membershipScopes.set(scope,history);
  }
  if(row.collection==='comparisonViews'){
   if(row.deleted||!comparisonViewSchema.safeParse(item).success)fail('A saved comparison has invalid or deleted definition history.');
   const view=item as ComparisonView,old=views.get(view.id);
   if(view.revision!==row.version||row.version!==(old?.revision??0)+1||view.history.length!==row.version)fail('A saved comparison is missing a definition revision.');
   if(old&&(!same([old.id,old.authorId,old.authorName,old.createdAt],[view.id,view.authorId,view.authorName,view.createdAt])||!same(view.history.slice(0,-1),old.history)))fail('A comparison identity or earlier definition was rewritten.');
   if(view.history.some(h=>h.actorId!==view.authorId))fail('A comparison revision belongs to a different author.');
   references(view.definition);views.set(view.id,view);
  }
 }
 for(const history of membershipScopes.values())if(latestMembership(history,history[0]).status!=='resolved')fail('Cohort membership is missing, forked or retroactively rewritten.');
}
