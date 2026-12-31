import {z} from 'zod';
import {MAX_ARROWS_PER_END} from '../domain/types';
import {isClassificationDate} from '../domain/classification';
import {sameComparisonViewDefinition,validateComparisonViewDefinition} from '../domain/cohorts';

const key=z.string().min(1).max(200).refine(value=>value.trim()===value,'Stable identities cannot contain surrounding whitespace.');
const name=z.string().trim().min(1).max(200),version=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const date=z.string().refine(isClassificationDate,'A real calendar date is required.');
const reason=z.string().trim().min(1).max(2000);
export const cohortMembershipSchema=z.object({id:key,cohortId:key,archerId:key,effectiveOn:date,member:z.boolean(),sequence:version.max(10000),previousId:key.optional(),actorId:key,at:z.iso.datetime(),reason,requestHash:key}).strict().superRefine((membership,context)=>{
  if(membership.sequence===1?membership.previousId!==undefined:membership.previousId===undefined)context.addIssue({code:'custom',message:'An amendment must identify its predecessor; an original cannot have one.'});
  if(membership.previousId===membership.id)context.addIssue({code:'custom',message:'A declaration cannot be its own predecessor.'});
});
const roundRef=z.object({eventId:key,roundId:key,entryId:key}).strict();
const metricNumber=z.number().finite().min(-1e6).max(1e6);
const shotPosition=z.number().int().min(1).max(MAX_ARROWS_PER_END);
const metricFields={earlierPosition:shotPosition,laterPosition:shotPosition,lowShotThreshold:metricNumber,recoveryTrigger:metricNumber,recoveryTarget:metricNumber,recoveryAcrossEnds:z.boolean(),precision:z.number().int().min(0).max(6)};
const analysisRange=z.object({from:z.number().int().min(1).max(1000),to:z.number().int().min(1).max(1000)}).strict();
export const analysisMetricsSchema=z.discriminatedUnion('algorithmVersion',[
  // Keep the v1 parse order: retained command hashes include this serialized object.
  z.object({algorithmVersion:z.literal('1'),earlierPosition:metricFields.earlierPosition,laterPosition:metricFields.laterPosition,openingEnds:z.number().int().min(1).max(1000),closingEnds:z.number().int().min(1).max(1000),lowShotThreshold:metricFields.lowShotThreshold,recoveryTrigger:metricFields.recoveryTrigger,recoveryTarget:metricFields.recoveryTarget,recoveryAcrossEnds:metricFields.recoveryAcrossEnds,precision:metricFields.precision}).strict(),
  z.object({...metricFields,algorithmVersion:z.literal('2'),ranges:z.object({firstHalf:analysisRange.nullable(),secondHalf:analysisRange.nullable(),opening:analysisRange,closing:analysisRange}).strict(),halfComparison:z.enum(['total','mean-end'])}).strict(),
]);
export const comparisonViewDefinitionSchema=z.object({
  population:z.discriminatedUnion('kind',[z.object({kind:z.literal('club'),clubId:key}).strict(),z.object({kind:z.literal('cohort'),cohortId:key}).strict(),z.object({kind:z.literal('archers'),archerIds:z.array(key).min(1).max(500)}).strict()]),
  from:date,to:date,
  setup:z.object({presetId:key,presetVersion:version.max(1e9),bow:name,distance:z.number().finite().positive().max(1000),unit:z.enum(['m','yd']),face:name}).strict(),
  metrics:analysisMetricsSchema,
  includeProvisional:z.boolean(),doubleOnly:z.boolean(),
  selection:z.discriminatedUnion('kind',[z.object({kind:z.literal('matching')}).strict(),z.object({kind:z.literal('explicit'),rounds:z.array(roundRef).max(2000)}).strict()]),
  display:z.object({tab:z.enum(['archers','rounds']),sort:z.enum(['date-desc','date-asc','archer']),columns:z.array(z.enum(['total','arrowMean','rings','halves','positions','recovery','status','coverage','notes'])).min(1).max(9)}).strict(),
}).strict().superRefine((definition,context)=>{for(const message of validateComparisonViewDefinition(definition))context.addIssue({code:'custom',message});});
const viewRevision=z.object({id:key,version:version.max(200),name,at:z.iso.datetime(),actorId:key,actorName:name,reason,requestHash:key,definition:comparisonViewDefinitionSchema}).strict();
export const comparisonViewSchema=z.object({id:key,name,authorId:key,authorName:name,createdAt:z.iso.datetime(),updatedAt:z.iso.datetime(),revision:version.max(200),definition:comparisonViewDefinitionSchema,history:z.array(viewRevision).min(1).max(200)}).strict().superRefine((view,context)=>{
  const issue=(message:string)=>context.addIssue({code:'custom',message});
  if(view.revision!==view.history.length)issue('The view revision must match its complete history.');
  const ids=new Set<string>();
  for(let index=0;index<view.history.length;index++){
    const item=view.history[index];
    if(item.version!==index+1||ids.has(item.id))issue('View versions must be consecutive with unique revision identities.');
    if(item.actorId!==view.authorId)issue('Only the original author can revise a private comparison view.');
    ids.add(item.id);
  }
  const first=view.history[0],last=view.history.at(-1)!;
  if(first.actorName!==view.authorName||first.at!==view.createdAt||last.at!==view.updatedAt)issue('Author and timestamps must match the retained history.');
  if(last.name!==view.name||!sameComparisonViewDefinition(last.definition,view.definition))issue('The view head must match its latest revision.');
});
