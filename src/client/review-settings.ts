import {ApiFailure,post} from './api';
import type {LocalState,Vault} from './persistence';
import type {Bootstrap,Preset} from '../domain/types';
import {defaultAnalysisMetrics,type AnalysisMetrics,type AnalysisMetricsV2} from '../domain/analysis';
import {roundPreset} from '../domain/rounds';
import {sameMetrics,type ReviewScope,type ReviewSettings,type ReviewSettingsCommand} from '../domain/review-settings';

export const reviewSettingsPrefix='round-review:';
export interface UnsentSettings {
 command:ReviewSettingsCommand;
 /** Earlier saves this one took over from. One may have arrived without a reply. */
 replaces?:string[];
 status:'pending'|'conflict'|'refused';
}
/** One encrypted draft per round. `source` and `order` stay on the device. */
export interface ReviewDraft {
 schema?:1;applied?:AnalysisMetrics;draft?:AnalysisMetricsV2;source?:'canonical'|'A'|'B';order?:string;
 /** Account version that `applied` matches. Absent when it was never saved there. */
 saved?:number;
 /** Account version in view when unapplied edits began. */
 from?:number;
 unsent?:UnsentSettings;
 /** Applied before a site restore and never saved there. They stay this device's
  * choice even when they match the format defaults. */
 kept?:true;
 /** Unsaved settings recovered from before a password change. */
 earlier?:AnalysisMetrics[];
}
export interface SettingsChoice {from:'account'|'earlier';metrics:AnalysisMetrics}
export interface ReviewView {applied:AnalysisMetrics;form:AnalysisMetricsV2;choices:SettingsChoice[];seen:number;onlyHere:boolean}

const copy=<T>(value:T):T=>JSON.parse(JSON.stringify(value));
export const reviewSettingsKey=(data:Pick<Bootstrap,'siteId'|'generation'|'user'>,scope:ReviewScope)=>
 reviewSettingsPrefix+JSON.stringify([data.siteId,data.generation,data.user.id,scope.eventId,scope.roundId,scope.entryId]);
function keyScope(key:string){
 try{
  const parts=JSON.parse(key.slice(reviewSettingsPrefix.length)) as unknown[];
  if(parts.length!==6)return;
  const [siteId,generation,userId,eventId,roundId,entryId]=parts as [string,number,string,string,string,string];
  return {siteId,generation,userId,eventId,roundId,entryId};
 }catch{return;}
}
const matches=(record:ReviewScope,scope:ReviewScope)=>record.eventId===scope.eventId&&record.roundId===scope.roundId&&record.entryId===scope.entryId;
export const savedReviewSettings=(data:Bootstrap,scope:ReviewScope)=>data.reviewSettings?.find(record=>matches(record,scope));
const edited=(draft?:ReviewDraft)=>!!draft?.draft&&!(draft.applied&&sameMetrics(draft.draft,draft.applied));

/** What this device should show. Settings saved elsewhere apply by themselves
 * unless this device has different ones the account never received. */
export function reviewView(local:ReviewDraft|undefined,record:ReviewSettings|undefined,preset:Preset):ReviewView {
 const defaults=defaultAnalysisMetrics(preset),unsent=local?.unsent;
 let applied=local?.applied??defaults;
 const choices:SettingsChoice[]=[];
 if(record&&unsent?.status!=='pending'){
  const onDevice=!!unsent||local?.saved===undefined&&(!!local?.kept||!sameMetrics(applied,defaults));
  if(!onDevice){if(record.revision>=(local?.saved??0))applied=record.metrics;}
  else if(!sameMetrics(record.metrics,applied))choices.push({from:'account',metrics:record.metrics});
 }
 for(const metrics of local?.earlier??[])
  if(![applied,...choices.map(choice=>choice.metrics)].some(other=>sameMetrics(other,metrics)))choices.push({from:'earlier',metrics});
 const form=edited(local)?local!.draft!:applied.algorithmVersion==='2'?applied:local?.draft??defaults;
 return {applied,form,choices,seen:Math.max(local?.saved??0,record?.revision??0),
  onlyHere:unsent?.status==='refused'&&!(record&&sameMetrics(record.metrics,applied))};
}
/** Write down which account version is on screen before changing anything else. */
function settle(local:ReviewDraft|undefined,record:ReviewSettings|undefined,preset:Preset):ReviewDraft {
 const view=reviewView(local,record,preset),next:ReviewDraft={...local,schema:1,applied:view.applied,draft:view.form};
 if(record&&next.unsent?.status!=='pending'&&sameMetrics(record.metrics,view.applied)&&record.revision>=(next.saved??0)){
  next.saved=record.revision;delete next.unsent;delete next.kept;
 }
 return next;
}
export function editReview(local:ReviewDraft|undefined,record:ReviewSettings|undefined,preset:Preset,patch:Partial<Pick<ReviewDraft,'draft'|'source'|'order'>>):ReviewDraft {
 const before=settle(local,record,preset),next={...before,...patch};
 if(!edited(next))delete next.from;
 else if(!edited(before))next.from=Math.max(before.saved??0,record?.revision??0);
 return copy(next);
}
/** Use these settings now and save them to the account later. `shown` is the
 * screen the person acted on, so a newer save is never replaced unseen. */
export function applyReview(data:Bootstrap,scope:ReviewScope,preset:Preset,local:ReviewDraft|undefined,metrics:AnalysisMetrics,shown:Pick<ReviewView,'choices'|'seen'>,chosen=false):ReviewDraft {
 const record=savedReviewSettings(data,scope),before=settle(local,record,preset),pending=before.unsent?.status==='pending'?before.unsent:undefined;
 const keepForm=chosen&&edited(before);
 const next:ReviewDraft={...before,applied:metrics,...(keepForm?{from:shown.seen}:metrics.algorithmVersion==='2'?{draft:metrics}:{})};
 if(!keepForm)delete next.from;
 delete next.unsent;delete next.kept;
 if(chosen||shown.choices.length)delete next.earlier;
 if(!pending&&record&&sameMetrics(record.metrics,metrics)){next.saved=record.revision;return copy(next);}
 if(pending&&sameMetrics(pending.command.metrics,metrics)){next.unsent=pending;return copy(next);}
 const expectedVersion=pending?.command.expectedVersion??(chosen||shown.choices.length||!edited(before)?shown.seen:before.from??before.saved??0);
 next.unsent={status:'pending',
  command:{commandId:crypto.randomUUID(),siteId:data.siteId,generation:data.generation,eventId:scope.eventId,roundId:scope.roundId,entryId:scope.entryId,
   presetId:preset.id,presetVersion:preset.version,expectedVersion,metrics},
  ...(pending?{replaces:[...pending.replaces??[],pending.command.commandId]}:{})};
 return copy(next);
}

function received(draft:ReviewDraft,command:ReviewSettingsCommand,revision:number){
 const unsent=draft.unsent;
 if(!unsent)return;
 if(draft.from!==undefined&&draft.from===command.expectedVersion)draft.from=revision;
 if(unsent.command.commandId===command.commandId){draft.saved=revision;delete draft.unsent;}
 else if(unsent.replaces?.includes(command.commandId))unsent.command.expectedVersion=revision;
}
/** After a refusal and a fresh read, decide what the saved command needs. */
function refused(state:LocalState,key:string,command:ReviewSettingsCommand,stale:boolean):boolean {
 const draft=state.drafts?.[key] as ReviewDraft|undefined,unsent=draft?.unsent;
 if(!draft||!unsent||unsent.command.commandId!==command.commandId)return true;
 if(!stale){unsent.status='refused';return true;}
 const record=savedReviewSettings(state.bootstrap,command);
 if(!record||record.revision<=command.expectedVersion)return false;
 // An earlier save from this device can arrive without its reply.
 if(unsent.replaces?.includes(record.commandId))unsent.command.expectedVersion=record.revision;
 else if(sameMetrics(record.metrics,command.metrics)){draft.saved=record.revision;delete draft.unsent;}
 else unsent.status='conflict';
 return true;
}
function nextUnsent(state:LocalState){
 for(const [key,value]of Object.entries(state.drafts??{})){
  if(!key.startsWith(reviewSettingsPrefix))continue;
  const unsent=(value as ReviewDraft|null)?.unsent,{siteId,generation,user}=state.bootstrap,scope=keyScope(key);
  if(unsent?.status==='pending'&&scope?.siteId===siteId&&scope.generation===generation&&scope.userId===user.id)return {key,command:copy(unsent.command)};
 }
}
/** Send applied settings. Returns true when the account has something new to read. */
export async function deliverReviewSettings(vault:Pick<Vault,'state'|'mutate'>,signal:AbortSignal,refresh:(signal:AbortSignal)=>Promise<void>):Promise<boolean> {
 let delivered=false;
 for(let sent=0;sent<20&&!signal.aborted;sent++){
  const next=nextUnsent(vault.state);
  if(!next)break;
  const {key,command}=next;
  try{
   const receipt=await post<{commandId?:unknown;revision?:unknown}|null>('/coaching/review-settings',command,{signal,timeoutMs:15000});
   if(receipt?.commandId!==command.commandId||receipt.revision!==command.expectedVersion+1)throw new ApiFailure('The saved settings could not be confirmed.',502);
   await vault.mutate(state=>{const draft=state.drafts?.[key] as ReviewDraft|undefined;if(draft)received(draft,command,command.expectedVersion+1);});
   delivered=true;
  }catch(error){
   if(!(error instanceof ApiFailure)||![400,403,404,409,413].includes(error.status))throw error;
   // A lost session or a restored site shows up in this read first.
   await refresh(signal);
   if(signal.aborted)return false;
   if(!await vault.mutate(state=>refused(state,key,command,error.status===409)))throw error;
  }
 }
 return delivered;
}

const localPreset=(data:Bootstrap,scope:ReviewScope)=>{
 const round=data.rounds?.find(item=>item.id===scope.roundId&&item.eventId===scope.eventId);
 return round&&roundPreset(data,round);
};
/** Settings applied on this device that the account never confirmed. */
function neverSaved(draft:ReviewDraft|null|undefined,preset:Preset|undefined):AnalysisMetrics|undefined {
 if(draft?.unsent)return draft.unsent.command.metrics;
 return draft?.applied&&draft.saved===undefined&&preset&&(draft.kept||!sameMetrics(draft.applied,defaultAnalysisMetrics(preset)))?draft.applied:undefined;
}
/** Bring back edits that were typed but not applied: in the form when it is free, otherwise as a choice. */
function withForm(next:ReviewDraft,before:ReviewDraft):ReviewDraft {
 if(!edited(before)||next.draft&&sameMetrics(next.draft,before.draft!))return next;
 if(!edited(next))return {...next,draft:before.draft,from:before.from??before.saved??0};
 return {...next,earlier:[...next.earlier??[],before.draft!]};
}
/** Join two copies of one round's settings after a password change. */
export function combineReviewSettings(data:Bootstrap,key:string,mine:unknown,locked:unknown):unknown {
 const scope=keyScope(key),preset=scope&&localPreset(data,scope);
 const here=mine as ReviewDraft|null,before=locked as ReviewDraft|null;
 const theirs=neverSaved(before,preset),ours=neverSaved(here,preset);
 const earlier=[...here?.earlier??[],...before?.earlier??[]];
 if(theirs&&!ours){
  const next:ReviewDraft={...here,schema:1,applied:theirs,...(before!.unsent?{unsent:before!.unsent}:{}),...(earlier.length?{earlier}:{})};
  delete next.saved;delete next.from;delete next.kept;
  if(before!.saved!==undefined)next.saved=before!.saved;
  else if(before!.kept)next.kept=true;
  if(edited(here??undefined))next.from=here!.from??here!.saved??0;
  else if(theirs.algorithmVersion==='2')next.draft=theirs;
  return copy(withForm(next,before!));
 }
 if(theirs&&!sameMetrics(theirs,ours!))earlier.push(theirs);
 const next:ReviewDraft=earlier.length>(here?.earlier?.length??0)?{...here,earlier}:here??{};
 const joined=before?withForm(next,before):next;
 return joined===here?mine:copy(joined);
}
/** A restored site may hold older records. Keep unsaved settings in view for the
 * same round, but only send them when the person applies or picks them again. */
export function carryReviewSettings(state:LocalState,from:number){
 const data=state.bootstrap;
 for(const [key,value]of Object.entries(state.drafts??{})){
  const scope=key.startsWith(reviewSettingsPrefix)?keyScope(key):undefined;
  if(!scope||scope.siteId!==data.siteId||scope.generation!==from||scope.userId!==data.user.id)continue;
  const draft=copy(value) as ReviewDraft|null,preset=localPreset(data,scope),applied=neverSaved(draft,preset);
  const target=reviewSettingsKey(data,scope);
  if(!applied&&!edited(draft??undefined)||!data.entries.some(entry=>entry.id===scope.entryId&&entry.eventId===scope.eventId)||!preset||state.drafts![target])continue;
  const next:ReviewDraft={...draft};
  delete next.unsent;delete next.saved;delete next.from;delete next.applied;
  if(applied){next.applied=applied;next.kept=true;}
  // The restored copy is new to these edits, so applying them asks before replacing it.
  if(edited(draft??undefined))next.from=0;
  state.drafts![target]=next;delete state.drafts![key];
 }
}
