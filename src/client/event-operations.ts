import {picksSchema} from '../domain/group-picks';
import {z} from 'zod';
import {isClubKey,isClubTimestamp} from '../domain/clubs';
import {EVENT_ACTIONS} from '../domain/event-management';
import type {EventDraftBase} from './views/EventCommandForm';
import {canonicalEventValue,type EventScope} from './event-commands';
const key=z.string().refine(isClubKey),version=z.number().int().nonnegative().safe(),positive=version.min(1),text=z.string().trim().min(1).max(200),reason=z.string().trim().min(1).max(2000),policy=z.enum(['single','double']),unit=z.enum(['m','yd']);
const choices=z.array(key).max(2000).refine(values=>new Set(values).size===values.length);
const taskActions=z.array(z.enum(['score','check-in','assign-lane','correct'])).min(1).max(4).refine(values=>new Set(values).size===values.length);
const selfScoring=z.literal(true).optional();
function validSelfScore(value:{selfScoring?:true;userId:string;keeperId:string;entryIds:string[];actions?:string[];mode?:string}){
 return !value.selfScoring||value.userId===value.keeperId&&value.mode==='digital'&&value.entryIds.length===1&&value.actions?.length===1&&value.actions[0]==='score';
}
export const preparationKinds=['round-save','round-open','round-close','round-policy','task-save','group-save','entry-starting-assignment'] as const;
export type PreparationKind=typeof preparationKinds[number];
const roundSchema=z.object({id:key,eventId:key,name:text,ordinal:positive,presetId:key,presetVersion:positive,status:z.enum(['draft','open','closed']),recordPolicy:policy,sealed:z.boolean(),version,canSave:z.boolean(),canOpen:z.boolean(),canClose:z.boolean(),canPolicy:z.boolean()}).strict();
const entrySchema=z.object({selfScorerId:key.optional(),id:key,name:text,archerNumber:text,bow:text,division:z.string().max(200),status:z.enum(['accepted','withdrawn','dns','dnf','disqualified']),groupId:key.nullable(),laneId:key.nullable(),distance:z.number().finite().nonnegative(),unit:unit.optional(),face:text.optional(),version:positive,canAssign:z.boolean()}).strict();
const groupSchema=z.object({id:key,eventId:key,name:text,laneId:key.nullable(),entryIds:choices,version:positive,canEdit:z.boolean()}).strict();
const laneSchema=z.object({id:key,name:text,distance:z.number().finite().nonnegative(),unit,face:text}).strict();
const presetSchema=z.object({id:key,name:text,version:positive,ends:positive,arrowsPerEnd:positive,distance:z.number().finite().nonnegative(),unit,face:text,recordPolicy:policy}).strict();
const grantSchema=z.object({selfScoring,id:key,eventId:key,roundId:key.optional(),policyDeclarationId:key.optional(),userId:key,keeperId:key,keeperName:text,entryIds:choices,slot:z.enum(['A','B']),mode:z.enum(['digital','paper']).optional(),actions:taskActions.optional(),expiresAt:z.string().refine(isClubTimestamp),revoked:z.boolean(),version:positive}).strict().refine(validSelfScore);
const accountSchema=z.object({id:key,name:text}).strict();
const scopeFields={siteId:key,generation:positive,revision:version,eventId:key};
const projectionSchema=z.object({...scopeFields,allowSelfScoring:z.boolean().optional(),eventStatus:z.enum(['draft','active','review','published','closed']),actions:z.array(z.enum(EVENT_ACTIONS)).max(EVENT_ACTIONS.length).refine(values=>new Set(values).size===values.length),rounds:z.array(roundSchema).max(200),presets:z.array(presetSchema).max(500),entries:z.array(entrySchema).max(2000),groups:z.array(groupSchema).max(2000),lanes:z.array(laneSchema).max(500),grants:z.array(grantSchema).max(2000),accounts:z.array(accountSchema).max(50),accountsNext:key.nullable(),keepers:z.array(accountSchema).max(2000)}).strict();
export type Preparation=z.infer<typeof projectionSchema>;
export type PreparedRound=Preparation['rounds'][number];
export type PreparedEntry=Preparation['entries'][number];
export type PreparedGroup=Preparation['groups'][number];
export type PreparedGrant=Preparation['grants'][number];
const expected={expectedVersion:version,reason};
const inputSchemas={
 'round-save':z.object({id:key,...expected,name:text,presetId:key,presetVersion:positive,recordPolicy:policy}).strict(),
 'round-open':z.object({roundId:key,...expected}).strict(),
 'round-close':z.object({roundId:key,...expected}).strict(),
 'round-policy':z.object({roundId:key,...expected,policy}).strict(),
 'task-save':z.object({selfScoring,id:key,...expected,roundId:key,userId:key,keeperId:key,entryIds:choices.min(1).max(1000),slot:z.enum(['A','B']),mode:z.enum(['digital','paper']),actions:taskActions,expiresAt:z.string().refine(isClubTimestamp),revoked:z.boolean()}).strict().refine(validSelfScore),
 'group-save':z.object({id:key,...expected,name:text,laneId:key.nullable(),entryIds:choices.max(1000),expectedAssignments:picksSchema.optional()}).strict(),
 'entry-starting-assignment':z.object({entryId:key,...expected,expectedVersion:positive,groupId:key.nullable(),laneId:key.nullable()}).strict().refine(value=>!value.groupId||value.laneId===null,'Grouped entries inherit their group lane.'),
};
export type PreparationInput={[K in PreparationKind]:z.infer<(typeof inputSchemas)[K]>}[PreparationKind];
export interface PreparationDraft extends EventDraftBase {kind:PreparationKind;input:Record<string,unknown>}
export interface PreparationCommand {commandId:string;eventId:string;expectedGeneration:number;kind:PreparationKind;input:PreparationInput}
export type PreparationResult={round:PreparedRound}|{grant:PreparedGrant}|{group:PreparedGroup;entries:PreparedEntry[]}|{entry:PreparedEntry;groups:PreparedGroup[]};
export interface PreparationReceipt extends EventScope {revision:number;eventId:string;commandId:string;kind:PreparationKind;submitted:PreparationCommand;result:PreparationResult}
const failure=()=>new Error('The change couldn’t be verified. Your draft is saved.');
function parse<T>(schema:z.ZodType<T>,input:unknown):T {const result=schema.safeParse(input);if(!result.success)throw failure();return result.data;}
const unique=(rows:{id:string}[])=>new Set(rows.map(row=>row.id)).size===rows.length;
export const preparationPath=(eventId:string)=>'/event-management/'+encodeURIComponent(eventId)+'/operations/preparation';
export function checkedPreparation(input:unknown,scope:EventScope,eventId:string):Preparation {
 const value=parse(projectionSchema,input);if(value.siteId!==scope.siteId||value.generation!==scope.generation||value.eventId!==eventId||[...value.rounds,...value.groups,...value.grants].some(row=>row.eventId!==eventId)||![value.rounds,value.entries,value.groups,value.lanes,value.grants,value.accounts,value.keepers].every(unique)||new Set(value.presets.map(row=>JSON.stringify([row.id,row.version]))).size!==value.presets.length)throw failure();
 if(!value.actions.some(action=>['prepare','assign-tasks','rule'].includes(action)))throw failure();
 if(value.entries.some(entry=>entry.selfScorerId&&(!value.allowSelfScoring||!value.actions.includes('assign-tasks')||entry.status!=='accepted')))throw failure();
 if(!value.actions.includes('assign-tasks')&&(value.grants.length||value.accounts.length||value.accountsNext!==null||value.keepers.length)||!value.actions.some(action=>['prepare','assign-tasks'].includes(action))&&(value.entries.length||value.groups.length||value.lanes.length))throw failure();
 if(!value.actions.includes('prepare')&&(value.entries.some(row=>row.canAssign)||value.groups.some(row=>row.canEdit)||value.rounds.some(row=>row.canSave||row.canClose)))throw failure();
 if(value.accounts.some((account,index)=>index>0&&!follows(account.id,value.accounts[index-1].id))||value.accountsNext!==null&&(value.accounts.length!==50||value.accountsNext!==value.accounts.at(-1)?.id))throw failure();
 return value;
}
export interface PreparationAccountPage extends EventScope {revision:number;eventId:string;after:string|null;accounts:Preparation['accounts'];accountsNext:string|null}
export const preparationAccountsPath=(eventId:string,after:string)=>preparationPath(eventId)+'/accounts?'+new URLSearchParams({after});
// SQLite BINARY orders valid UTF-8 identities by code point, including astral characters.
function follows(id:string,after:string){const a=Array.from(id,c=>c.codePointAt(0)!),b=Array.from(after,c=>c.codePointAt(0)!);for(let n=0;n<Math.min(a.length,b.length);n++)if(a[n]!==b[n])return a[n]>b[n];return a.length>b.length;}
export function checkedPreparationAccountPage(input:unknown,scope:EventScope,eventId:string,after:string,revision:number):PreparationAccountPage {
 const page=parse(z.object({...scopeFields,after:key.nullable(),accounts:z.array(accountSchema).max(50),accountsNext:key.nullable()}).strict(),input);
 if(page.siteId!==scope.siteId||page.generation!==scope.generation||page.eventId!==eventId||page.revision<revision||page.after!==after||!unique(page.accounts)||page.accounts.some((account,index)=>!follows(account.id,index?page.accounts[index-1].id:after))||page.accountsNext!==null&&(page.accounts.length!==50||page.accountsNext!==page.accounts.at(-1)?.id))throw failure();
 return page;
}
export function appendPreparationAccounts(previous:Preparation['accounts'],page:PreparationAccountPage):Preparation['accounts'] {
 if(page.after!==previous.at(-1)?.id||page.accounts.some(account=>previous.some(old=>old.id===account.id)))throw failure();return [...previous,...page.accounts];
}
export function preparationIdentityChoices(accounts:Preparation['accounts'],keepers:Preparation['keepers'],input:{userId:string;keeperId:string},grant?:PreparedGrant){
 const accountChoices=accounts.map(account=>({...account,retained:false})),keeperChoices=[...new Map([...keepers,...accounts].map(item=>[item.id,item])).values()].map(keeper=>({...keeper,retained:false}));
 if(input.userId&&!accountChoices.some(account=>account.id===input.userId))accountChoices.push({id:input.userId,name:grant?(grant.userId===grant.keeperId?grant.keeperName+' (unverified)':'Account unavailable'):'Selected account (not loaded)',retained:true});
 if(input.keeperId&&!keeperChoices.some(keeper=>keeper.id===input.keeperId))keeperChoices.push({id:input.keeperId,name:grant?grant.keeperName+' (unverified)':'Selected scorekeeper (not loaded)',retained:true});
 return {accounts:accountChoices,keepers:keeperChoices};
}
const inputHelp:Record<PreparationKind,string>={'round-save':'Choose a round name, format and scoring method.','round-open':'Select a round.','round-close':'Select a round.','round-policy':'Choose how to score this round.','task-save':'Choose an account, round, scorekeeper, task, archer and end time.','group-save':'Choose a group number and up to 1,000 archers.','entry-starting-assignment':'Choose an archer and a starting group.'};
export function buildPreparationCommand(draft:PreparationDraft,scope:EventScope,eventId:string):PreparationCommand {
 const envelope=parse(z.object({commandId:z.uuid(),eventId:key,expectedGeneration:positive,kind:z.enum(preparationKinds)}).strict(),{commandId:draft.commandId,eventId,expectedGeneration:scope.generation,kind:draft.kind}),checked=(inputSchemas[draft.kind] as z.ZodType<PreparationInput>).safeParse({...draft.input,expectedVersion:draft.expectedVersion,reason:draft.reason});
 if(!checked.success)throw new Error(inputHelp[draft.kind]);const input=checked.data;
 const id='id'in input?input.id:'roundId'in input?input.roundId:input.entryId;if(id!==draft.id)throw new Error('The retained preparation identity changed. Review the original draft.');return {...envelope,input};
}
export function checkedPreparationReceipt(input:unknown,scope:EventScope,command:PreparationCommand):PreparationReceipt {
 const value=parse(z.object({...scopeFields,commandId:z.uuid(),kind:z.enum(preparationKinds),submitted:z.unknown(),result:z.unknown()}).strict(),input);
 if(value.siteId!==scope.siteId||value.generation!==scope.generation||value.generation!==command.expectedGeneration||value.eventId!==command.eventId||value.commandId!==command.commandId||value.kind!==command.kind||canonicalEventValue(value.submitted)!==canonicalEventValue(command))throw failure();
 const original=command.input;let result:PreparationResult;
 if(command.kind.startsWith('round-')){
  result=parse(z.object({round:roundSchema}).strict(),value.result);const round=result.round,id='id'in original?original.id:'roundId'in original?original.roundId:'';
  if(round.eventId!==command.eventId||round.id!==id||round.version!==original.expectedVersion+1||command.kind==='round-open'&&round.status!=='open'||command.kind==='round-close'&&round.status!=='closed')throw failure();
  if(command.kind==='round-save'&&'name'in original&&(round.name!==original.name||round.presetId!==('presetId'in original?original.presetId:undefined)||round.presetVersion!==('presetVersion'in original?original.presetVersion:undefined)||round.recordPolicy!==('recordPolicy'in original?original.recordPolicy:undefined)||round.status!=='draft'))throw failure();
  if(command.kind==='round-policy'&&'policy'in original&&round.recordPolicy!==original.policy)throw failure();
 }else if(command.kind==='task-save'){
  result=parse(z.object({grant:grantSchema}).strict(),value.result);if(!('userId'in original))throw failure();const grant=result.grant;
  if(grant.eventId!==command.eventId||grant.id!==original.id||grant.version!==original.expectedVersion+1||['roundId','userId','keeperId','slot','mode','expiresAt','revoked','actions','entryIds','selfScoring'].some(field=>canonicalEventValue(grant[field as keyof typeof grant])!==canonicalEventValue(original[field as keyof typeof original])))throw failure();
 }else if(command.kind==='group-save'){
  result=parse(z.object({group:groupSchema,entries:z.array(entrySchema).max(2000)}).strict(),value.result);if(!('name'in original)||!('laneId'in original))throw failure();const group=result.group;
  if(group.eventId!==command.eventId||group.id!==original.id||group.version!==original.expectedVersion+1||group.name!==original.name||group.laneId!==original.laneId||canonicalEventValue(group.entryIds)!==canonicalEventValue(original.entryIds)||!unique(result.entries)||result.entries.some(entry=>!group.entryIds.includes(entry.id)||entry.groupId!==group.id))throw failure();
 }else{
  result=parse(z.object({entry:entrySchema,groups:z.array(groupSchema).max(2000)}).strict(),value.result);if(!('entryId'in original))throw failure();const entry=result.entry;
  if(entry.id!==original.entryId||entry.version!==original.expectedVersion+1||entry.groupId!==original.groupId||entry.laneId!==original.laneId||!unique(result.groups)||result.groups.some(group=>group.eventId!==command.eventId||group.id===entry.groupId&&!group.entryIds.includes(entry.id)||group.id!==entry.groupId&&group.entryIds.includes(entry.id)))throw failure();
 }
 return {...value,submitted:command,result};
}
export function preparationRecord(data:Preparation,kind:PreparationKind,id:string){return kind.startsWith('round-')?data.rounds.find(row=>row.id===id):kind==='task-save'?data.grants.find(row=>row.id===id):kind==='group-save'?data.groups.find(row=>row.id===id):data.entries.find(row=>row.id===id);}
export function canPrepare(data:Preparation,kind:PreparationKind,id:string):boolean {
 if(kind.startsWith('round-')){const round=data.rounds.find(row=>row.id===id);if(kind==='round-save'&&!round)return data.actions.includes('prepare')&&!['closed','published'].includes(data.eventStatus);return !!round&&(kind==='round-save'?round.canSave:kind==='round-open'?round.canOpen:kind==='round-close'?round.canClose:round.canPolicy);}
 if(kind==='task-save')return data.actions.includes('assign-tasks');
 if(kind==='group-save')return data.actions.includes('prepare')&&!['closed','published'].includes(data.eventStatus)&&(data.groups.find(row=>row.id===id)?.canEdit??true);
 return data.actions.includes('prepare')&&!!data.entries.find(row=>row.id===id)?.canAssign;
}
// A review may update the expiry but can never move an existing assignment
// to another entrant, account, bow, round or record.
function sameSelfAssignment(original:PreparedGrant,input:Record<string,unknown>){
 return input.selfScoring===true&&input.userId===original.userId&&input.keeperId===original.keeperId&&
  input.roundId===(original.roundId??original.eventId)&&input.slot===original.slot&&input.mode==='digital'&&
  Array.isArray(input.entryIds)&&input.entryIds.length===1&&input.entryIds[0]===original.entryIds[0]&&
  Array.isArray(input.actions)&&input.actions.length===1&&input.actions[0]==='score';
}
export function ordinaryOwnEntry(data:Preparation,input:Record<string,unknown>){
 if(input.selfScoring||!input.userId||input.mode!=='digital'||!(input.actions as string[]).includes('score'))return false;
 const chosen=new Set(input.entryIds as string[]);
 return data.entries.some(entry=>chosen.has(entry.id)&&entry.selfScorerId===input.userId);
}
export function selfScoringInput(input:Record<string,unknown>,entry?:PreparedEntry){
 const userId=entry?.selfScorerId??'';
 return {id:input.id,roundId:input.roundId,slot:input.slot,expiresAt:input.expiresAt,
  selfScoring:true as const,userId,keeperId:userId,entryIds:userId&&entry?[entry.id]:[],
  mode:'digital',actions:['score'],revoked:false};
}
export function canSubmitPreparation(data:Preparation,draft:PreparationDraft):boolean {
 if(!canPrepare(data,draft.kind,draft.id))return false;
 if(draft.kind==='task-save'){
  const original=data.grants.find(row=>row.id===draft.id),input=draft.input,actions=input.actions as string[];
  if(!data.actions.includes('correct')&&(actions.includes('correct')||original?.actions?.includes('correct')))return false;
  if(original&&original.selfScoring!==input.selfScoring)return false;
  if(input.selfScoring){
   if(original&&!sameSelfAssignment(original,input))return false;
   if(input.revoked)return !!original;
   if(!data.allowSelfScoring||data.eventStatus==='closed'||data.eventStatus==='published'||input.mode!=='digital'||!Array.isArray(input.entryIds)||input.entryIds.length!==1||
    actions.length!==1||actions[0]!=='score'||!input.userId||input.userId!==input.keeperId)return false;
   const round=data.rounds.find(row=>row.id===input.roundId);
   if(!round||round.status==='closed'||input.slot!=='A'&&!(input.slot==='B'&&round.recordPolicy==='double'))return false;
   const entry=data.entries.find(row=>row.id===(input.entryIds as string[])[0]);
   return entry?.status==='accepted'&&entry.selfScorerId===input.userId;
  }
  if(input.mode==='digital'&&actions.includes('score')){
   if(input.keeperId!==input.userId)return false;
   if(!input.revoked&&ordinaryOwnEntry(data,input))return false;
  }
 }
 return true;
}
export async function reviewPreparationDraft(draft:PreparationDraft,scope:EventScope,eventId:string,read:()=>Promise<unknown>):Promise<{value:PreparationDraft;description:string;current:Preparation}>{
 if(draft.submitted&&!draft.rejection)throw new Error('The original result is uncertain. Retry the exact saved command before starting another change.');
 const current=checkedPreparation(await read(),scope,eventId),record=preparationRecord(current,draft.kind,draft.id);
 if(!canPrepare(current,draft.kind,draft.id))throw new Error('You can’t make this change now. Your draft is saved.');
 if(draft.expectedVersion>0&&!record||record&&record.version<draft.expectedVersion)throw failure();
 if(draft.expectedVersion===0&&record&&!(draft.kind.startsWith('round-')&&draft.id===eventId))throw new Error('This record already exists. Refresh to check what was saved.');
 const input={...draft.input};
 // Existing task identity is immutable; do not turn a stale grant into another keeper or round.
 if(draft.kind==='task-save'&&record&&'keeperId'in record){
  if(input.selfScoring!==record.selfScoring)throw failure();
  if(record.selfScoring){
   if(!sameSelfAssignment(record,input))throw failure();
  }else{
   for(const field of ['userId','keeperId','slot'] as const)input[field]=record[field];
   input.roundId=record.roundId??eventId;input.mode=record.mode??'digital';
  }
 }
 if(draft.kind==='group-save'&&record&&'entryIds'in record){input.entryIds=Array.from(new Set([...record.entryIds,...input.entryIds as string[]]));}
 return {value:{...draft,expectedVersion:record?.version??0,input},current,description:record?`${draft.kind==='task-save'?'Check the scorekeeper, round and recording method. ':draft.kind==='group-save'?'Use Starting positions to move an archer out of this group. ':''}Check your changes before saving.`:'Check your draft before saving.'};
}
export function preparationScope(kind:PreparationKind,eventId:string,id?:string){return ['operations','preparation',eventId,kind,...(id?['record',id]:['new'])];}
export const taskActionLabels={'score':'Record scores','check-in':'Check in archers','assign-lane':'Move archers and groups','correct':'Correct scores'};
export const preparationActionLabels:Record<PreparationKind,string>={'round-save':'Save round','round-open':'Open round','round-close':'Close round','round-policy':'Change scoring method','task-save':'Save assignment','group-save':'Save group','entry-starting-assignment':'Save position'};

/** The editor displays minutes in the device's zone. Keep the complete stored
 * instant if the user leaves the minute unchanged, including a repeated hour. */
export function localExpiry(value:string){
 const date=new Date(value);
 if(!Number.isFinite(date.getTime()))return '';
 return new Date(date.getTime()-date.getTimezoneOffset()*60_000).toISOString().slice(0,16);
}
export function expiryInstant(value:string,original?:string){
 if(!value)return '';
 if(original&&localExpiry(original)===value)return original;
 const date=new Date(value);
 if(!Number.isFinite(date.getTime()))return '';
 const result=date.toISOString();
 return localExpiry(result)===value?result:''; // Never roll a skipped hour forward.
}
export function assignmentInput(grant:PreparedGrant|undefined,id:string,current:Preparation){
 return {
  id,roundId:grant?(grant.roundId??current.eventId):(current.rounds[0]?.id??''),
  userId:grant?.userId??'',keeperId:grant?.keeperId??'',entryIds:[...(grant?.entryIds??[])],
  slot:grant?.slot??'A',mode:grant?.mode??'digital',actions:[...(grant?.actions??(grant?['score']:[]))],
  expiresAt:grant?.expiresAt??new Date((Math.floor(Date.now()/60_000)+1440)*60_000).toISOString(),
  revoked:grant?.revoked??false,...(grant?.selfScoring?{selfScoring:true as const}:{}),
 };
}
export const assignmentActive=(grant:PreparedGrant)=>!grant.revoked&&Date.parse(grant.expiresAt)>Date.now();
export function assignmentChange(draft:PreparationDraft,current:Preparation,remove:boolean):PreparationDraft{
 const grant=current.grants.find(row=>row.id===draft.id);
 if(draft.kind!=='task-save'||(grant?.version??0)!==draft.expectedVersion||remove&&!grant)
  throw Error('The assignment changed. Refresh to check it.');
 if(grant&&!assignmentActive(grant))throw Error('This assignment ended. Create a new one to give access.');
 // A removal is a separate action. It must never persist unsaved changes
 // to the expiry, actions or archers, even if a draft was recovered offline.
 const input=remove?{...assignmentInput(grant,draft.id,current),revoked:true}:{...draft.input,revoked:false};
 const next={...draft,input};
 if(!canSubmitPreparation(current,next))throw Error('You can’t change this assignment.');
 return next;
}
export function groupNumber(name:string){
 const match=/^group\s+(\d+)$/i.exec(name.trim());
 return match?Number(match[1]):null;
}
export function nextGroupName(groups:readonly Pick<PreparedGroup,'name'>[]){
 const taken=new Set(groups.map(row=>groupNumber(row.name)));
 let number=1;
 while(taken.has(number))number++;
 return 'Group '+number;
}
export function groupNumberError(name:string,groups:readonly Pick<PreparedGroup,'name'>[]){
 const number=groupNumber(name);
 if(number===null||number<1||!Number.isSafeInteger(number))return 'Enter a whole number starting at 1.';
 if(groups.some(row=>groupNumber(row.name)===number))return 'Group '+number+' already exists.';
 return '';
}
export function groupChange(draft:PreparationDraft,current:Preparation):PreparationDraft{
 const group=current.groups.find(row=>row.id===draft.id);
 if(draft.kind!=='group-save'||(group?.version??0)!==draft.expectedVersion)throw Error('The group changed. Refresh to check it.');
 const name=group?.name??String(draft.input.name);
 if(!group){
  const error=groupNumberError(name,current.groups);
  if(error)throw Error(error);
 }
 return {...draft,input:{...draft.input,name:group?.name??'Group '+groupNumber(name),laneId:group?.laneId??null}};
}
