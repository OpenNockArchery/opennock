import {z} from 'zod';
import {sameMetrics} from '../domain/review-settings';
import {analysisMetricsSchema} from './cohorts-schema';

const key=z.string().min(1).max(200),name=z.string().trim().min(1).max(200),version=z.number().int().positive();
const scope={eventId:key,roundId:key,entryId:key},format={presetId:key,presetVersion:version};
export const reviewSettingsCommandSchema=z.object({commandId:key,siteId:key,generation:z.number().int().nonnegative(),...scope,...format,
 expectedVersion:z.number().int().nonnegative(),metrics:analysisMetricsSchema}).strict();
const revision=z.object({id:key,version:version.max(200),at:z.iso.datetime(),actorId:key,actorName:name,requestHash:key,...format,metrics:analysisMetricsSchema}).strict();
export const reviewSettingsSchema=z.object({id:key,...scope,authorId:key,authorName:name,createdAt:z.iso.datetime(),updatedAt:z.iso.datetime(),
 revision:version.max(200),commandId:key,metrics:analysisMetricsSchema,history:z.array(revision).min(1).max(200)}).strict().superRefine((settings,context)=>{
 const issue=(message:string)=>context.addIssue({code:'custom',message}),{history}=settings,first=history[0],last=history.at(-1);
 if(!first||!last)return;
 if(settings.revision!==history.length||history.some((item,index)=>item.version!==index+1)||new Set(history.map(item=>item.id)).size!==history.length)
  issue('Settings versions must be consecutive with unique identities.');
 if(history.some(item=>item.actorId!==settings.authorId))issue('Only the original author can change private review settings.');
 if(first.actorName!==settings.authorName||first.at!==settings.createdAt||last.at!==settings.updatedAt)issue('Author and timestamps must match the retained history.');
 if(last.id!==settings.commandId||!sameMetrics(last.metrics,settings.metrics))issue('The current settings must match their latest version.');
});
