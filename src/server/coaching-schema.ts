import {z} from 'zod';
import {isClassificationDate} from '../domain/classification';
import {goalDefinition,sameGoalDefinition,validateGoalDefinition} from '../domain/coaching';

const key=z.string().min(1).max(200).refine(value=>value.trim()===value,'Stable identities cannot contain surrounding whitespace.');
const name=z.string().trim().min(1).max(200);
const version=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const revision=version.max(200);
const date=z.string().refine(isClassificationDate,'A real calendar date is required.');
const reason=z.string().trim().min(1).max(2000);
const unit=z.string().min(1).max(80).refine(value=>value.trim()===value);
const goalType=z.enum(['score','activity','process']);
const target=z.number().finite().positive().max(1e9);
const criteria=z.object({presetId:key,presetVersion:version,bow:name,distance:z.number().finite().positive().max(1000),unit:z.enum(['m','yd']),face:name,environments:z.array(z.enum(['practice','competition'])).min(1).max(2),doubleOnly:z.boolean()}).strict();

export const goalDefinitionSchema=z.object({type:goalType,target,startsOn:date,due:date,text:z.string().max(2000),criteria:criteria.optional(),activitySource:z.literal('declared').optional(),unit:unit.optional()}).strict().superRefine((definition,context)=>{
  for(const message of validateGoalDefinition(definition))context.addIssue({code:'custom',message});
});
const goalRevision=z.object({id:key,version:revision,at:z.iso.datetime(),actorId:key,actorName:name,reason,requestHash:key,definition:goalDefinitionSchema}).strict();
export const goalSchema=z.object({
  id:key,archerId:key,type:goalType,target,due:z.string().max(50),text:z.string().max(2000),authorId:key,createdAt:z.iso.datetime(),
  startsOn:date.optional(),criteria:criteria.optional(),activitySource:z.literal('declared').optional(),unit:unit.optional(),
  revision:revision.optional(),updatedAt:z.iso.datetime().optional(),authorName:name.optional(),history:z.array(goalRevision).min(1).max(200).optional(),
}).strict().superRefine((goal,context)=>{
  const issue=(message:string)=>context.addIssue({code:'custom',message});
  if(goal.history===undefined&&goal.revision===undefined){
    if(goal.startsOn!==undefined||goal.criteria!==undefined||goal.activitySource!==undefined||goal.unit!==undefined||goal.type==='process')issue('Defined goals require revision history.');
    return;
  }
  if(!goal.history||goal.revision===undefined||goal.revision!==goal.history.length||!goal.updatedAt||!goal.authorName){issue('A versioned goal requires complete head and revision history.');return;}
  const ids=new Set<string>(),first=goal.history[0];
  for(let index=0;index<goal.history.length;index++){
    const item=goal.history[index];
    if(item.version!==index+1||ids.has(item.id))issue('Goal versions must form one ordered history with unique revision identities.');
    if(item.actorId!==goal.authorId)issue('Only the original author can revise a goal.');
    ids.add(item.id);
    if(item.definition.type!==first.definition.type||item.definition.activitySource!==first.definition.activitySource||item.definition.unit!==first.definition.unit)issue('Goal type, evidence source, and unit cannot change.');
  }
  const last=goal.history.at(-1)!;
  if(first.actorId!==goal.authorId||first.actorName!==goal.authorName||first.at!==goal.createdAt||last.at!==goal.updatedAt)issue('Goal author and timestamps must match its revision history.');
  const parsed=goalDefinitionSchema.safeParse(goalDefinition(goal));
  if(!parsed.success||!sameGoalDefinition(parsed.data,last.definition))issue('The goal head must match its latest definition.');
});

const scoreRef=z.object({id:key,revision:version}).strict();
const noteContext=z.object({sourceRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),scoreRefs:z.array(scoreRef).max(1000),total:z.number().finite().min(-1e12).max(1e12).nullable(),status:z.string().min(1).max(200),activityDeclarationId:key.optional()}).strict().superRefine((context,refinement)=>{
  if(new Set(context.scoreRefs.map(ref=>ref.id)).size!==context.scoreRefs.length)refinement.addIssue({code:'custom',message:'A note context can reference each score only once.'});
});
const noteRevision=z.object({id:key,version, text:z.string().trim().min(1).max(10000),at:z.iso.datetime(),actorId:key,actorName:name,reason,requestHash:key,context:noteContext,shared:z.literal(true).optional()}).strict();
export const noteSchema=z.object({
  id:key,entryId:key,eventId:key,roundId:key.optional(),end:z.number().int().positive().max(1000).nullable(),authorId:key,authorName:name,
  text:z.string().trim().min(1).max(10000),createdAt:z.iso.datetime(),updatedAt:z.iso.datetime(),kind:z.enum(['observation','reflection','trigger']).optional(),
  revision:version.optional(),history:z.array(noteRevision).min(1).max(200).optional(),
  side:z.enum(['archer','coach']).optional(),shared:z.literal(true).optional(),
}).strict().superRefine((note,context)=>{
  const issue=(message:string)=>context.addIssue({code:'custom',message});
  if(note.history===undefined&&note.revision===undefined){if(note.side||note.shared)issue('Only a versioned note can record its side or sharing.');return;}
  if(note.side==='archer'&&note.history?.some(item=>item.shared))issue('Only a coach’s note can be shared with the archer.');
  if(!note.history||note.revision===undefined||!note.kind){issue('A versioned note requires its kind and complete revision history.');return;}
  const ids=new Set<string>(),first=note.history[0],last=note.history.at(-1)!;
  for(let index=0;index<note.history.length;index++){
    const item=note.history[index];
    if(item.version!==first.version+index||ids.has(item.id))issue('Note history must have unique identities and consecutive versions.');
    if(item.actorId!==note.authorId)issue('Only the original author can revise a note.');
    ids.add(item.id);
  }
  if(last.version!==note.revision||last.text!==note.text||last.at!==note.updatedAt||last.shared!==note.shared)issue('The note head must match its latest revision.');
  // A legacy upgrade starts at the actual retained version and does not invent older context.
  const retainedLegacy=first.requestHash==='legacy'&&first.context.sourceRevision===0&&first.context.scoreRefs.length===0&&first.context.total===null&&first.context.status==='Historical context unavailable';
  if(first.version===1&&!retainedLegacy&&first.at!==note.createdAt)issue('The first note revision must retain the creation time.');
});

const predecessor=(record:{sequence:number;previousId?:string},context:z.RefinementCtx)=>{
  if(record.sequence===1?record.previousId!==undefined:record.previousId===undefined)context.addIssue({code:'custom',message:'An amendment must identify its predecessor; an original cannot have one.'});
};
export const activityDeclarationSchema=z.object({id:key,eventId:key,roundId:key,sequence:version,previousId:key.optional(),environment:z.enum(['practice','competition','unknown']),occurredOn:date,actorId:key,at:z.iso.datetime(),reason,requestHash:key}).strict().superRefine(predecessor);
export const goalEvidenceSchema=z.object({
  id:key,rootId:key,goalId:key,goalVersion:revision,archerId:key,sequence:version,previousId:key.optional(),kind:z.enum(['activity','process']),quantity:target,unit,occurredOn:date,text:z.string().max(2000),status:z.enum(['confirmed','retracted']),actorId:key,actorName:name,at:z.iso.datetime(),reason,requestHash:key,
}).strict().superRefine((evidence,context)=>{
  predecessor(evidence,context);
  if(evidence.sequence===1&&(evidence.rootId!==evidence.id||evidence.status!=='confirmed'))context.addIssue({code:'custom',message:'Original evidence must be confirmed and establish its own root identity.'});
  if(evidence.sequence>1&&evidence.rootId===evidence.id)context.addIssue({code:'custom',message:'An amendment retains the original root identity.'});
});
