import {z} from 'zod';
const key=z.string().min(1).max(200),ids=(limit:number)=>z.array(key).max(limit).refine(items=>new Set(items).size===items.length);
export const cohortDefinitionSchema=z.object({name:z.string().trim().min(1).max(200),archerIds:ids(1000),coachIds:ids(50)}).strict();
const revision=z.object({id:key,version:z.number().int().positive(),at:z.iso.datetime().nullable(),actorId:key.nullable(),reason:z.string().trim().min(1).max(2000),requestHash:key,definition:cohortDefinitionSchema,legacy:z.literal(true).optional()}).strict().refine(r=>r.legacy?r.at===null&&r.actorId===null&&r.requestHash==='legacy':r.at!==null&&r.actorId!==null);
export const cohortSchema=cohortDefinitionSchema.extend({id:key,revision:z.number().int().positive().optional(),history:z.array(revision).min(1).max(200).optional()}).strict().superRefine((cohort,ctx)=>{
 const history=cohort.history;
 if(!history){if(cohort.revision!==undefined)ctx.addIssue({code:'custom',message:'Cohort revision needs its history.'});return;}
 const last=history.at(-1)!,head={name:cohort.name,archerIds:cohort.archerIds,coachIds:cohort.coachIds};
 if(cohort.revision!==last.version||JSON.stringify(head)!==JSON.stringify(last.definition)||new Set(history.map(r=>r.id)).size!==history.length||history.some((r,i)=>i>0&&(r.legacy||r.version!==history[i-1].version+1))||!history[0].legacy&&history[0].version!==1)ctx.addIssue({code:'custom',message:'Cohort history does not match its current definition.'});
});
