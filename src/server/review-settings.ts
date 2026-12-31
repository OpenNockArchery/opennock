import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {AppEnv} from './index';
import type {User} from '../domain/types';
import {roundPreset} from '../domain/rounds';
import {validateAnalysisMetrics} from '../domain/analysis';
import type {ReviewScope,ReviewSettings} from '../domain/review-settings';
import {canUseReviewSettings} from './access';
import {coachingSnapshot} from './coaching';
import {commit,get,hash,now,type Env} from './db';
import {readJson} from './request';
import {reviewSettingsCommandSchema,reviewSettingsSchema} from './review-settings-schema';
import {loadRound,pinRound,roundGuards} from './rounds';
import {settledSave} from './settled-read';

function fail(message:string,status:400|403|409=400):never{throw new HTTPException(status,{message});}
/** Two devices saving the first settings for a round must reach one record. */
export const reviewSettingsId=(authorId:string,scope:ReviewScope)=>
 hash(JSON.stringify(['review-settings',authorId,scope.eventId,scope.roundId,scope.entryId]));

/** The receipt names only this command. Nothing in an answer or a refusal
 * depends on the round's scores or on who else has scored it. */
export async function saveReviewSettings(env:Env,user:User,input:unknown):Promise<{commandId:string;revision:number}>{
 const parsed=reviewSettingsCommandSchema.safeParse(input);
 if(!parsed.success)fail('Some review settings have an invalid format.');
 const value=parsed.data,fingerprint=await hash(JSON.stringify(value));
 let failure:unknown;
 // Scores keep arriving during a round, so a busy moment is tried again here.
 for(let attempt=0;attempt<3;attempt++){
  const {state,data}=await coachingSnapshot(env,user);
  if(state.site_id!==value.siteId||state.generation!==value.generation)fail('The site was restored. Reload before saving these settings.',409);
  if(!canUseReviewSettings(user,data,value))fail('You can’t save settings for this round.',403);
  const id=await reviewSettingsId(user.id,value),before=await get<ReviewSettings>(env.DB,state.generation,'reviewSettings',id);
  const found=before?.body.history.find(h=>h.id===value.commandId);
  if(found){
   if(found.requestHash!==fingerprint)fail('This save already has different settings.',409);
   return {commandId:found.id,revision:found.version};
  }
  if(failure)throw failure;
  if((before?.version??0)!==value.expectedVersion)fail('These settings changed on another device.',409);
  const context=await loadRound(env.DB,state,value),preset=context&&roundPreset(data,context.round);
  if(!context||!preset||preset.id!==value.presetId||preset.version!==value.presetVersion)fail('The round’s format changed. Review these settings.');
  const issues=validateAnalysisMetrics(value.metrics,preset);
  if(issues.length)fail(issues.join(' '));
  if((before?.body.history.length??0)>=200)fail('These settings have reached the change limit. The saved ones are kept.');
  const at=now(),revision=(before?.version??0)+1;
  const settings:ReviewSettings=JSON.parse(JSON.stringify({id,eventId:value.eventId,roundId:value.roundId,entryId:value.entryId,
   authorId:user.id,authorName:before?.body.authorName??user.name,createdAt:before?.body.createdAt??at,updatedAt:at,
   revision,commandId:value.commandId,metrics:value.metrics,
   history:[...(before?.body.history??[]),{id:value.commandId,version:revision,at,actorId:user.id,actorName:user.name,requestHash:fingerprint,
    presetId:preset.id,presetVersion:preset.version,metrics:value.metrics}]}));
  if(!reviewSettingsSchema.safeParse(settings).success)fail('Some review settings have an invalid format.');
  try{
   // Administrators can read the audit, so it carries no settings or entry.
   // The author's complete history stays in the record and its journal.
   if(await commit(env.DB,state,user,[...pinRound(context),{collection:'reviewSettings',id,before,body:settings}],
    {kind:'review-settings-saved'},roundGuards(context),undefined,state.revision))return {commandId:value.commandId,revision};
  }catch(error){failure=error;}
 }
 if(failure)throw failure;
 fail('The workspace is busy. These settings will be saved again shortly.',409);
}

export function reviewSettingsRoutes(app:Hono<AppEnv>){
 app.post('/api/coaching/review-settings',settledSave(async c=>c.json(await saveReviewSettings(c.env,c.get('user'),await readJson(c.req.raw)))));
}
