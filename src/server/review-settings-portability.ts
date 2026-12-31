import {HTTPException} from 'hono/http-exception';
import type {Preset,Round} from '../domain/types';
import type {ReviewSettings} from '../domain/review-settings';
import {validateAnalysisMetrics} from '../domain/analysis';
import {reviewSettingsId} from './review-settings';
import {reviewSettingsSchema} from './review-settings-schema';

interface HistoryRow {collection:string;entity_id:string;version:number;deleted:number;body:string}
const fail=(message:string):never=>{throw new HTTPException(400,{message});};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
/** Check each version against the entry, round and format that existed when it was saved. */
export async function validateReviewSettingsHistory(journal:readonly HistoryRow[]){
 const saved=new Map<string,ReviewSettings>(),entries=new Map<string,{eventId:string}>(),rounds=new Map<string,Round>(),rules=new Map<string,Preset>();
 for(const row of journal){
  if(!['entries','rounds','presets','reviewSettings'].includes(row.collection))continue;
  const item=JSON.parse(row.body);
  if(row.collection!=='reviewSettings'){
   const target:Map<string,unknown>=row.collection==='entries'?entries:row.collection==='rounds'?rounds:rules;
   const at=row.collection==='presets'?JSON.stringify([item.id,item.version]):item.id;
   if(row.deleted)target.delete(at);else target.set(at,item);
   continue;
  }
  if(row.deleted||!reviewSettingsSchema.safeParse(item).success)fail('Saved review settings have an invalid or deleted history.');
  const settings=item as ReviewSettings,old=saved.get(settings.id),latest=settings.history.at(-1)!;
  if(row.entity_id!==settings.id||settings.id!==await reviewSettingsId(settings.authorId,settings))fail('Saved review settings belong to a different account or round.');
  if(settings.revision!==row.version||row.version!==(old?.revision??0)+1)fail('Saved review settings are missing a version.');
  if(old&&!same([old.authorName,old.createdAt,old.history],[settings.authorName,settings.createdAt,settings.history.slice(0,-1)]))fail('Earlier review settings were rewritten.');
  const entry=entries.get(settings.entryId),round=rounds.get(settings.roundId),preset=rules.get(JSON.stringify([latest.presetId,latest.presetVersion]));
  if(!entry||!round||entry.eventId!==settings.eventId||round.eventId!==settings.eventId)fail('Saved review settings reference a missing, future or unrelated round.');
  if(!preset||round!.presetId!==preset.id||round!.presetVersion!==preset.version||validateAnalysisMetrics(latest.metrics,preset).length)
   fail('Saved review settings do not match their round’s format.');
  saved.set(settings.id,settings);
 }
}
