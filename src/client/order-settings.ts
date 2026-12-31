import {assignmentActive} from '../domain/scoring-assignments';
import {grantAllows,roundIdOf,type Grant,type ScoreOperation} from '../domain/types';
import {canonicalOrderJSON,orderDeclarationAt,orderScopeKey,orderSettingsCommandSchema,orderSettingsReceiptSchema,type OrderRecord,type OrderScope,type OrderSettingsCommand,type OrderSettingsReceipt} from '../domain/shooting-order';
import type {LocalState,Vault} from './persistence';

export const orderSettingsDraftPrefix='order-settings:';
type Dependency={kind:'score'|'setting';id:string};
export interface OrderSettingItem {
  order:number;
  command:OrderSettingsCommand;
  dependencies:Dependency[];
  scope:OrderScope;
  archerId:string;
  actorId:string;
  submittedAt:string;
  recordBefore?:OrderRecord;
  status:'pending'|'blocked'|'conflict'|'received';
  reason?:string;
  receipt?:OrderSettingsReceipt;
}
export interface EffectiveOrderPreference {keeperId:string;archerId:string;revision:number;enabled:boolean;id?:string;actorId?:string;at?:string;commandId?:string}
type OrderSettingsVault=Pick<Vault,'state'|'mutate'>;
export interface QueueOrderSettingInput {grantId:string;entryId:string;enabled:boolean;end?:number}

function allDrafts(state:LocalState):OrderSettingItem[]{
  return Object.entries(state.drafts??{}).filter(([key])=>key.startsWith(orderSettingsDraftPrefix)).map(([,value])=>value as OrderSettingItem).filter(item=>item&&typeof item==='object'&&!!item.command).sort((a,b)=>a.order-b.order);
}
export function allOrderSettings(state:LocalState):OrderSettingItem[]{return allDrafts(state);}
export function pendingOrderSettings(state:LocalState):OrderSettingItem[]{
  const outbox=new Map(state.outbox.map(item=>[item.operation.id,item]));
  const effective=new Map<string,OrderSettingItem>();
  for(const item of allDrafts(state).filter(value=>value.status!=='received')){
    let failedStatus:'blocked'|'conflict'|undefined,reason:string|undefined;
    if(item.status==='pending')for(const dependency of item.dependencies){
      if(dependency.kind==='score'){
        const score=outbox.get(dependency.id);
        if(score&&score.status!=='pending'){failedStatus=score.status==='conflict'?'conflict':'blocked';reason=score.reason||'A related score needs review before this setting can be sent.';break;}
      }else{
        const prior=effective.get(dependency.id);
        if(prior&&prior.status!=='pending'&&prior.status!=='received'){failedStatus=prior.status==='conflict'?'conflict':'blocked';reason='An earlier shooting-order setting needs review before this setting can be sent.';break;}
      }
    }
    effective.set(item.command.commandId,failedStatus?{...item,status:failedStatus,reason}:item);
  }
  return [...effective.values()].sort((a,b)=>a.order-b.order);
}
const draftKey=(id:string)=>orderSettingsDraftPrefix+id;
function findGrant(state:LocalState,grantId:string,entryId:string):{grant:Grant;scope:OrderScope;archerId:string}{
  const grant=state.bootstrap.grants.find(item=>item.id===grantId),entry=state.bootstrap.entries.find(item=>item.id===entryId);
  if(!grant||!assignmentActive(grant)||grant.userId!==state.bootstrap.user.id||!grantAllows(grant,'score')||grant.mode==='paper'||!grant.entryIds.includes(entryId)||!entry||entry.eventId!==grant.eventId||entry.status!=='accepted')throw new Error('An active digital scoring assignment for this archer is required.');
  const scope:OrderScope={eventId:grant.eventId,roundId:roundIdOf(grant),entryId,keeperId:grant.keeperId,slot:grant.slot,source:'digital'};
  return {grant,scope,archerId:entry.archerId};
}
function sameScope(a:OrderScope,b:OrderScope){return orderScopeKey(a)===orderScopeKey(b);}
function currentGeneration(state:LocalState,item:OrderSettingItem){return item.command.siteId===state.bootstrap.siteId&&item.command.generation===state.bootstrap.generation;}
function samePreference(item:OrderSettingItem,keeperId:string,archerId:string){return (item.command.preference!==undefined||item.receipt?.preference!==undefined)&&item.scope.keeperId===keeperId&&item.archerId===archerId;}
function basePreference(state:LocalState,keeperId:string,archerId:string):EffectiveOrderPreference{
  const found=state.bootstrap.orderPreferences?.find(item=>item.keeperId===keeperId&&item.archerId===archerId);
  return found?{...found}:{keeperId,archerId,revision:0,enabled:false};
}
export function effectiveOrderPreference(state:LocalState,keeperId:string,archerId:string):EffectiveOrderPreference{
  let result=basePreference(state,keeperId,archerId);
  for(const item of allDrafts(state)){
    if(!currentGeneration(state,item)||!samePreference(item,keeperId,archerId)||!item.command.preference)continue;
    if(item.status==='received'&&item.receipt?.preference){if(item.receipt.preference.revision>result.revision)result={...item.receipt.preference};}
    else if(item.status==='pending'&&item.command.preference.expectedVersion+1>result.revision)result={...result,revision:item.command.preference.expectedVersion+1,enabled:item.command.preference.enabled,commandId:item.command.commandId,actorId:item.actorId,at:item.submittedAt};
  }
  return result;
}
function baseOrderRecord(state:LocalState,scope:OrderScope):OrderRecord|undefined{return state.bootstrap.orderRecords?.find(item=>sameScope(item,scope));}
function appendOptimisticRecord(item:OrderSettingItem):OrderRecord|undefined{
  const change=item.command.round,prior=item.recordBefore;
  if(!change||!prior)return undefined;
  const history=[...prior.history,{id:item.command.commandId,revision:prior.history.length+1,firstEnd:change.firstEnd,enabled:change.enabled,actorId:item.actorId,at:item.submittedAt,kind:'change' as const,commandId:item.command.commandId}];
  return {...prior,revision:history.length,history};
}
export function effectiveOrderRecord(state:LocalState,grant:Grant,entryId:string):OrderRecord|undefined{
  const entry=state.bootstrap.entries.find(item=>item.id===entryId);if(!entry)return undefined;
  const scope:OrderScope={eventId:grant.eventId,roundId:roundIdOf(grant),entryId,keeperId:grant.keeperId,slot:grant.slot,source:grant.mode==='paper'?'paper':'digital'};
  let result=baseOrderRecord(state,scope);
  for(const item of allDrafts(state)){
    if(!currentGeneration(state,item)||!item.command.round||!sameScope(item.scope,scope))continue;
    if(item.status==='received'&&item.receipt?.record){if(!result||item.receipt.record.revision>result.revision)result=item.receipt.record;}
    else if(item.status==='pending'){
      const optimistic=appendOptimisticRecord(item);
      if(optimistic&&(!result||optimistic.revision>result.revision))result=optimistic;
    }
  }
  return result;
}
function scoreScope(operation:ScoreOperation):OrderScope{return {eventId:operation.eventId,roundId:roundIdOf(operation),entryId:operation.entryId,keeperId:operation.keeperId,slot:operation.slot,source:operation.source};}
function highestMarkedEnd(state:LocalState,scope:OrderScope){
  const ends=[...state.bootstrap.scores,...Object.values(state.records).map(item=>item.score)].filter(score=>sameScope(scope,{eventId:score.eventId,roundId:roundIdOf(score),entryId:score.entryId,keeperId:score.keeperId,slot:score.slot,source:score.source})&&(score.lastOperationId||score.marks.length)).map(score=>score.end);
  for(const {operation} of state.outbox)if(sameScope(scope,scoreScope(operation))&&(operation.predecessorId||operation.marks.length))ends.push(operation.end);
  return ends.length?Math.max(...ends):0;
}
function roundAndPreset(state:LocalState,scope:OrderScope){
  const event=state.bootstrap.events.find(item=>item.id===scope.eventId),round=state.bootstrap.rounds?.find(item=>item.id===scope.roundId&&item.eventId===scope.eventId);
  if(!event||!round||round.status==='closed')throw new Error('An open scoring round is required to change its shooting-order setting.');
  const preset=state.bootstrap.presets.find(item=>item.id===round.presetId&&item.version===round.presetVersion);
  if(!preset)throw new Error('The pinned round rules are unavailable.');
  return {round,preset};
}
export function orderSettingFirstEnd(state:LocalState,grant:Grant,entryId:string,end:number):number|undefined{
  if(!Number.isSafeInteger(end)||end<1)throw new Error('Choose a valid end.');
  const {scope}=findGrant(state,grant.id,entryId),{preset}=roundAndPreset(state,scope),record=effectiveOrderRecord(state,grant,entryId);
  if(!record)return undefined;
  const firstEnd=Math.max(end,highestMarkedEnd(state,scope)+1,record.history.at(-1)?.firstEnd??1);
  return firstEnd<=preset.ends?firstEnd:undefined;
}
function settingsItemForId(state:LocalState,id:string){return allDrafts(state).find(item=>item.command.commandId===id);}
function settingsItemObserved(state:LocalState,item:OrderSettingItem){
  if(item.status!=='received'||!item.receipt)return false;
  const preferenceObserved=!item.receipt.preference||(state.bootstrap.orderPreferences??[]).some(value=>value.keeperId===item.receipt!.preference!.keeperId&&value.archerId===item.receipt!.preference!.archerId&&value.revision>=item.receipt!.preference!.revision);
  const recordObserved=!item.receipt.record||(state.bootstrap.orderRecords??[]).some(value=>sameScope(value,item.scope)&&value.revision>=item.receipt!.record!.revision);
  return preferenceObserved&&recordObserved;
}
function settingReferenced(state:LocalState,id:string){
  if(pendingOrderSettings(state).some(item=>item.dependencies.some(dependency=>dependency.kind==='setting'&&dependency.id===id)))return true;
  return state.outbox.some(({operation})=>operation.orderDeclaration?.declarationId===id);
}
/** Drop only receipt overlays already represented by bootstrap and no longer referenced by pending work. */
export function reconcileOrderSettings(state:LocalState):boolean{
  const items=allDrafts(state);
  if(items.some(item=>item.status!=='received'&&(item.command.siteId!==state.bootstrap.siteId||item.command.generation!==state.bootstrap.generation)))return true;
  if(!state.drafts)return false;
  for(const item of allDrafts(state)){
    if(item.status==='received'&&!currentGeneration(state,item)){delete state.drafts[draftKey(item.command.commandId)];continue;}
    if(settingsItemObserved(state,item)&&!settingReferenced(state,item.command.commandId))delete state.drafts[draftKey(item.command.commandId)];
  }
  return false;
}
function dependencyReady(state:LocalState,dependency:Dependency){
  if(dependency.kind==='score')return !state.outbox.some(item=>item.operation.id===dependency.id);
  const item=settingsItemForId(state,dependency.id);
  return !!item&&item.status==='received'&&!!item.receipt;
}
export function nextReadyOrderSetting(state:LocalState):OrderSettingItem|undefined{return pendingOrderSettings(state).find(item=>item.status==='pending'&&item.dependencies.every(dependency=>dependencyReady(state,dependency)));}
export function scoreOperationReady(state:LocalState,operation:ScoreOperation):boolean{
  const ref=operation.orderDeclaration;
  if(!ref)return true;
  const existing=state.bootstrap.orderRecords?.some(record=>record.id===ref.recordId&&recordScopeMatchesOperation(record,operation)&&record.history.some(item=>item.id===ref.declarationId));
  if(existing)return true;
  const proposal=settingsItemForId(state,ref.declarationId);
  // Older/stale references remain transportable so the server can return its authoritative conflict.
  if(!proposal)return true;
  // Once access ends the setting can never be received. Send the score anyway:
  // the server keeps it for the organizer instead of leaving it only here.
  const grant=state.bootstrap.grants.find(item=>item.id===operation.grantId);
  if(!grant||grant.revoked||Date.parse(grant.expiresAt)<=Date.now())return true;
  return currentGeneration(state,proposal)&&proposal.scope.entryId===operation.entryId&&sameScope(proposal.scope,scoreScope(operation))&&!!proposal.receipt?.record&&proposal.receipt.record.id===ref.recordId&&proposal.receipt.record.history.some(item=>item.id===ref.declarationId);
}
function recordScopeMatchesOperation(record:OrderRecord,operation:ScoreOperation){return sameScope(record,scoreScope(operation));}
function commandHash(value:unknown){return crypto.subtle.digest('SHA-256',new TextEncoder().encode(canonicalOrderJSON(value))).then(bytes=>[...new Uint8Array(bytes)].map(byte=>byte.toString(16).padStart(2,'0')).join(''));}

export async function queueOrderSetting(vault:OrderSettingsVault,input:QueueOrderSettingInput):Promise<OrderSettingItem|undefined>{
  let saved:OrderSettingItem|undefined;
  await vault.mutate(state=>{
    const {grant,scope,archerId}=findGrant(state,input.grantId,input.entryId),record=effectiveOrderRecord(state,grant,input.entryId),preference=effectiveOrderPreference(state,grant.keeperId,archerId);
    const firstEnd=input.end===undefined?undefined:orderSettingFirstEnd(state,grant,input.entryId,input.end);
    const changeAt=firstEnd===undefined?undefined:record&&orderDeclarationAt(record,firstEnd);
    const roundNeeded=input.end!==undefined&&firstEnd!==undefined&&changeAt?.enabled!==input.enabled;
    const preferenceNeeded=preference.enabled!==input.enabled;
    if(!roundNeeded&&!preferenceNeeded)return;
    const related=allDrafts(state),visibleRelated=pendingOrderSettings(state),dependencies:Dependency[]=[];
    if(roundNeeded){
      for(const queued of state.outbox)if(sameScope(scope,scoreScope(queued.operation))){
        if(queued.status!=='pending')throw new Error('Review the related saved score before changing this round’s shooting order.');
        dependencies.push({kind:'score',id:queued.operation.id});
      }
    }
    for(const prior of related){
      const sameRound=roundNeeded&&sameScope(scope,prior.scope)&&!!prior.command.round;
      const samePref=preferenceNeeded&&samePreference(prior,grant.keeperId,archerId);
      const effectivePrior=visibleRelated.find(value=>value.command.commandId===prior.command.commandId)??prior;
      if((sameRound||samePref)&&(effectivePrior.status==='blocked'||effectivePrior.status==='conflict'))throw new Error('Review or retry the earlier shooting-order setting before adding another change.');
      if((sameRound||samePref)&&!dependencies.some(dependency=>dependency.kind==='setting'&&dependency.id===prior.command.commandId))dependencies.push({kind:'setting',id:prior.command.commandId});
    }
    const commandId=crypto.randomUUID(),submittedAt=new Date().toISOString();
    const command=orderSettingsCommandSchema.parse({commandId,siteId:state.bootstrap.siteId,generation:state.bootstrap.generation,grantId:grant.id,entryId:input.entryId,...(preferenceNeeded?{preference:{expectedVersion:preference.revision,enabled:input.enabled}}:{}),...(roundNeeded&&record?{round:{expectedVersion:record.revision,firstEnd:firstEnd!,enabled:input.enabled}}:{})});
    const order=Math.max(-1,...related.map(item=>item.order))+1;
    // `record` may be an Immer draft proxy here; keep the JSON-only declaration
    // snapshot using the same representation persisted by the encrypted vault.
    saved={order,command,dependencies,scope,archerId,actorId:state.bootstrap.user.id,submittedAt,...(roundNeeded&&record?{recordBefore:JSON.parse(JSON.stringify(record)) as OrderRecord}:{}),status:'pending'};
    state.drafts??={};state.drafts[draftKey(commandId)]=saved;
  });
  return saved;
}

/** Accept only the receipt for the exact persisted command; keep it encrypted as a bootstrap overlay. */
export async function receiveOrderSetting(vault:OrderSettingsVault,item:OrderSettingItem,result:unknown):Promise<OrderSettingItem>{
  const parsed=orderSettingsReceiptSchema.safeParse(result);if(!parsed.success)throw new Error('The server receipt does not match a shooting-order command.');
  const receipt=parsed.data;
  if(receipt.id!==item.command.commandId||canonicalOrderJSON(receipt.submitted)!==canonicalOrderJSON(item.command)||receipt.actorId!==item.actorId||receipt.siteId!==item.command.siteId||receipt.generation!==item.command.generation||receipt.requestHash!==await commandHash(item.command))throw new Error('The server receipt does not match the exact saved shooting-order command.');
  if(receipt.preference&&(receipt.preference.keeperId!==item.scope.keeperId||receipt.preference.archerId!==item.archerId||receipt.preference.actorId!==item.actorId))throw new Error('The receipt preference does not match the saved keeper and archer.');
  if(receipt.record){
    const last=receipt.record.history.at(-1);
    if(!sameScope(receipt.record,item.scope)||!item.recordBefore||receipt.record.id!==item.recordBefore.id||!last||last.id!==item.command.commandId||last.commandId!==item.command.commandId)throw new Error('The receipt round record does not match the saved assignment and declaration.');
    const prior=item.recordBefore.history;
    if(receipt.record.history.length!==prior.length+1||prior.some((value,index)=>{
      const actual=receipt.record!.history[index]!;
      return actual.id!==value.id||actual.revision!==value.revision||actual.firstEnd!==value.firstEnd||actual.enabled!==value.enabled||actual.actorId!==value.actorId||actual.kind!==value.kind||actual.commandId!==value.commandId;
    }))throw new Error('The receipt changed the saved declaration history prefix.');
  }
  await vault.mutate(state=>{
    const current=settingsItemForId(state,item.command.commandId);
    if(!current||canonicalOrderJSON(current.command)!==canonicalOrderJSON(item.command))throw new Error('The original shooting-order command is unavailable. Keep it for review.');
    if(current.status==='received'&&current.receipt)return;
    state.drafts??={};state.drafts[draftKey(item.command.commandId)]={...current,status:'received',receipt,reason:undefined} satisfies OrderSettingItem;
  });
  const saved=settingsItemForId(vault.state,item.command.commandId);
  if(!saved)throw new Error('The shooting-order receipt could not be saved.');
  return saved;
}
export async function markOrderSettingFailed(vault:OrderSettingsVault,item:OrderSettingItem,reason:string,status:'blocked'|'conflict'='blocked'){
  await vault.mutate(state=>{const current=settingsItemForId(state,item.command.commandId);if(!current||current.status==='received')return;state.drafts??={};state.drafts[draftKey(item.command.commandId)]={...current,status,reason:reason.slice(0,1000)} satisfies OrderSettingItem;});
}
export async function retryOrderSetting(vault:OrderSettingsVault,id:string){
  await vault.mutate(state=>{const current=settingsItemForId(state,id);if(!current||current.status==='received')return;state.drafts??={};state.drafts[draftKey(id)]={...current,status:'pending',reason:undefined} satisfies OrderSettingItem;});
}
