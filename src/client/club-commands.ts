import {z} from 'zod';
import {CLUB_ACTIONS,isClubKey,type Club,type ClubAuthority,type ClubAuthorityDefinition,type ClubDefinition,type ClubMembership,type ClubMembershipDefinition} from '../domain/clubs';
import {clubSchema,clubMembershipSchema,clubAuthoritySchema,clubDefinitionSchema,clubMembershipDefinitionSchema,clubAuthorityDefinitionSchema,clubRevisionSchema,clubMembershipRevisionSchema,clubAuthorityRevisionSchema} from '../server/clubs-schema';
import type {Bootstrap} from '../domain/types';
import type {CoachingCommandDraft,CoachingDraft} from './coaching-drafts';

export type ClubKind='club'|'membership'|'authority';
export type ClubDefinitionInput=ClubDefinition|ClubMembershipDefinition|Omit<ClubAuthorityDefinition,'issuedSiteId'|'issuedGeneration'>;
export type ClubCurrent=Omit<Club,'history'>&{historyCount:number};
export type MembershipCurrent=Omit<ClubMembership,'history'>&{historyCount:number};
export type AuthorityCurrent=Omit<ClubAuthority,'history'>&{historyCount:number};
export interface ClubScope {siteId:string;generation:number}
export interface ClubPerson {id:string;name:string;bowTypes:string[]}
export interface ClubCommand {commandId:string;id:string;expectedGeneration:number;expectedVersion:number;definition:ClubDefinitionInput;reason:string;newPerson?:ClubPerson}
export interface ClubDraft extends CoachingCommandDraft {id:string;expectedVersion:number;definition:ClubDefinitionInput;reason:string;newPerson?:ClubPerson}
export interface ClubList extends ClubScope {revision:number;canCreate:boolean;clubs:{club:Pick<Club,'id'|'name'|'active'|'revision'>;actions:typeof CLUB_ACTIONS[number][]}[]}
export interface ClubDetail extends ClubScope {revision:number;clubId:string;club:ClubCurrent;actions:typeof CLUB_ACTIONS[number][];memberships:MembershipCurrent[];authorities:AuthorityCurrent[];people:ClubPerson[];accounts:{id:string;name:string}[];canCreatePerson:boolean;canAddAccount:boolean;membersNext:string|null;accessNext:string|null;peopleNext:string|null;accountsNext:string|null}
export interface ClubReceipt extends ClubScope {revision:number;clubId:string;recordId:string;commandId:string;kind:ClubKind;record:Club|ClubMembership|ClubAuthority;person?:ClubPerson}
const key=z.string().refine(isClubKey),integer=z.number().int().nonnegative(),version=z.number().int().min(1).max(200),name=z.string().min(1).max(200).refine(value=>value.trim()===value);
const actions=z.array(z.enum(CLUB_ACTIONS)).max(3).refine(value=>new Set(value).size===value.length);
const person=z.object({id:key,name,bowTypes:z.array(name).max(20)}).strict();
const account=z.object({id:key,name}).strict();
const scopeFields={siteId:key,generation:integer.min(1),revision:integer};
const summary=z.object({id:key,name,active:z.boolean(),revision:version,historyCount:version.optional()}).strict().refine(value=>value.historyCount===undefined||value.historyCount===value.revision);
const currentFields={id:key,revision:version,historyCount:version};
const clubCurrent=z.object({...currentFields,name,active:z.boolean()}).strict().refine(value=>value.historyCount===value.revision);
const membershipCurrent=z.object({...currentFields,clubId:key,personId:key,periods:clubMembershipDefinitionSchema.shape.periods}).strict().superRefine((value,ctx)=>{
 if(value.historyCount!==value.revision||!clubMembershipDefinitionSchema.safeParse({clubId:value.clubId,personId:value.personId,periods:value.periods}).success)ctx.addIssue({code:'custom',message:'Invalid membership head.'});
});
const authorityCurrent=z.object({...currentFields,...clubAuthorityDefinitionSchema.shape}).strict().superRefine((value,ctx)=>{
 const {id,revision,historyCount,...definition}=value;
 if(historyCount!==revision||!clubAuthorityDefinitionSchema.safeParse(definition).success)ctx.addIssue({code:'custom',message:'Invalid authority head.'});
});
const invalid=()=>new Error('The club response could not be verified. The original draft and command are retained.');
function parse<T>(schema:z.ZodType<T>,input:unknown):T {const result=schema.safeParse(input);if(!result.success)throw invalid();return result.data;}
function boundScope<T extends ClubScope>(value:T,scope:ClubScope):T {if(value.siteId!==scope.siteId||value.generation!==scope.generation)throw invalid();return value;}
const canonical=(value:unknown):string=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const unique=(rows:{id:string}[])=>new Set(rows.map(row=>row.id)).size===rows.length;
export const clubDraftKey=(data:Pick<Bootstrap,'siteId'|'generation'|'user'>,kind:ClubKind,scope:string)=>'club-command:'+JSON.stringify([data.siteId,data.generation,data.user.id,kind,scope]);
export const clubMetadataDraftScope=(clubId?:string,status=false)=>JSON.stringify(['club',clubId===undefined?'create':'existing',clubId??null,...(status?['status']:[])]);
export const clubRelationshipDraftScope=(clubId:string,kind:'membership'|'authority',targetId?:string)=>JSON.stringify([clubId,kind,targetId===undefined?'new-person':'existing-target',targetId??null]);
export function checkedClubList(input:unknown,scope:ClubScope):ClubList {
 const value=boundScope(parse(z.object({...scopeFields,canCreate:z.boolean(),clubs:z.array(z.object({club:summary,actions}).strict()).max(200)}).strict(),input),scope);
 if(new Set(value.clubs.map(row=>row.club.id)).size!==value.clubs.length)throw invalid();return value;
}
export function checkedClubDetail(input:unknown,scope:ClubScope,clubId:string):ClubDetail {
 const value=boundScope(parse(z.object({...scopeFields,clubId:key,club:clubCurrent,actions,memberships:z.array(membershipCurrent).max(25),authorities:z.array(authorityCurrent).max(25),people:z.array(person).max(50),accounts:z.array(account).max(50),canCreatePerson:z.boolean(),canAddAccount:z.boolean(),membersNext:key.nullable(),accessNext:key.nullable(),peopleNext:key.nullable(),accountsNext:key.nullable()}).strict(),input),scope);
 if(value.clubId!==clubId||value.club.id!==clubId||value.memberships.some(row=>row.clubId!==clubId)||value.authorities.some(row=>row.clubId!==clubId)||![value.memberships,value.authorities,value.people,value.accounts].every(unique)||new Set(value.memberships.map(row=>row.personId)).size!==value.memberships.length||new Set(value.authorities.map(row=>row.userId)).size!==value.authorities.length)throw invalid();
 if(!value.actions.includes('roster')&&(value.memberships.length||value.people.length||value.canCreatePerson)||!value.actions.includes('manage-access')&&(value.authorities.length||value.accounts.length||value.canAddAccount))throw invalid();return value;
}
export function clubRequest(kind:ClubKind,draft:ClubDraft,scope:ClubScope):ClubCommand {
 let definition:ClubDefinitionInput;
 if(kind==='club')definition=parse(clubDefinitionSchema,{...draft.definition,name:(draft.definition as ClubDefinition).name.trim()});
 else if(kind==='membership')definition=parse(clubMembershipDefinitionSchema,draft.definition);
 else {
  const input=draft.definition as Omit<ClubAuthorityDefinition,'issuedSiteId'|'issuedGeneration'>;
  const parsed=parse(clubAuthorityDefinitionSchema,{...input,issuedSiteId:scope.siteId,issuedGeneration:scope.generation});
  const {issuedSiteId,issuedGeneration,...command}=parsed;definition=command;
 }
 const newPerson=draft.newPerson?parse(person,{...draft.newPerson,name:draft.newPerson.name.trim(),bowTypes:draft.newPerson.bowTypes.map(value=>value.trim()).filter(Boolean)}):undefined;
 if(newPerson&&!newPerson.bowTypes.length)throw new Error('Choose the unclaimed archer’s bow capability.');
 const body={commandId:draft.commandId,id:draft.id,expectedGeneration:scope.generation,expectedVersion:draft.expectedVersion,definition,reason:draft.reason.trim(),...(newPerson?{newPerson}:{})};
 parse(z.object({commandId:z.uuid(),id:key,expectedGeneration:integer.min(1),expectedVersion:integer.max(199),definition:z.unknown(),reason:z.string().min(1).max(2000),newPerson:person.optional()}).strict(),body);
 if(body.newPerson&&(kind!=='membership'||body.expectedVersion!==0||(definition as ClubMembershipDefinition).personId!==body.newPerson.id))throw invalid();return body;
}
export function checkedClubReceipt(input:unknown,scope:ClubScope,kind:ClubKind,command:ClubCommand,actorId:string):ClubReceipt {
 const value=boundScope(parse(z.object({...scopeFields,clubId:key,recordId:key,commandId:z.uuid(),kind:z.enum(['club','membership','authority']),record:z.unknown(),person:person.optional()}).strict(),input),scope);
 const record=kind==='club'?parse(clubSchema,value.record):kind==='membership'?parse(clubMembershipSchema,value.record):parse(clubAuthoritySchema,value.record);
 const latest=record.history.at(-1)!;
 const definition=kind==='authority'?Object.fromEntries(Object.entries(latest.definition).filter(([key])=>!['issuedSiteId','issuedGeneration'].includes(key))):latest.definition;
 if(command.expectedGeneration!==scope.generation||value.clubId!==(kind==='club'?command.id:(command.definition as ClubMembershipDefinition).clubId)||value.recordId!==command.id||value.commandId!==command.commandId||value.kind!==kind||record.id!==command.id||record.revision!==command.expectedVersion+1||latest.commandId!==command.commandId||latest.actorId!==actorId||latest.reason!==command.reason||canonical(definition)!==canonical(command.definition)||value.revision<1)throw invalid();
 if(kind==='authority'&&('issuedSiteId'in record&&(record.issuedSiteId!==scope.siteId||record.issuedGeneration!==scope.generation)))throw invalid();
 if(command.newPerson?canonical(value.person)!==canonical(command.newPerson):value.person!==undefined)throw invalid();return {...value,record};
}
export interface ClubHistory extends ClubScope {revision:number;kind:ClubKind;clubId:string;recordId:string;recordVersion:number;history:(Club['history'][number]|ClubMembership['history'][number]|ClubAuthority['history'][number])[];nextBefore:number|null}
export function checkedClubHistory(input:unknown,scope:ClubScope,kind:ClubKind,clubId:string,recordId:string,before?:number):ClubHistory {
 const value=boundScope(parse(z.object({...scopeFields,kind:z.enum(['club','membership','authority']),clubId:key,recordId:key,recordVersion:version,history:z.array(z.unknown()).max(25),nextBefore:version.nullable()}).strict(),input),scope),history=value.history.map(row=>kind==='club'?parse(clubRevisionSchema,row):kind==='membership'?parse(clubMembershipRevisionSchema,row):parse(clubAuthorityRevisionSchema,row));
 if(value.kind!==kind||value.clubId!==clubId||value.recordId!==recordId||!history.length||history[0].version!==Math.min(value.recordVersion,(before??value.recordVersion+1)-1)||history.some((row,index)=>row.version!==history[0].version-index||'clubId'in row.definition&&row.definition.clubId!==clubId)||value.nextBefore!==(history.at(-1)!.version>1?history.at(-1)!.version:null)||new Set(history.map(row=>row.id)).size!==history.length)throw invalid();
 return {...value,history};
}
/** Paged reads must share a snapshot; never mix an older permission page into a newer one. */
export function mergeClubPage(previous:ClubDetail,next:ClubDetail,kind:'members'|'access'|'people'|'accounts'):ClubDetail {
 if(previous.siteId!==next.siteId||previous.generation!==next.generation||previous.club.id!==next.club.id||previous.revision!==next.revision)throw new Error('Club data changed while loading. Refresh the club before loading more; your drafts are retained.');
 const field=kind==='members'?'memberships':kind==='access'?'authorities':kind;
 const combine=<T extends {id:string}>(a:T[],b:T[])=>{const rows=new Map(a.map(row=>[row.id,row]));for(const row of b){if(rows.has(row.id)&&canonical(rows.get(row.id))!==canonical(row))throw invalid();rows.set(row.id,row);}return [...rows.values()];};
 const rows=combine(previous[field] as {id:string}[],next[field] as {id:string}[]);
 return {...previous,people:combine(previous.people,next.people),accounts:combine(previous.accounts,next.accounts),[field]:rows,[kind+'Next']:next[(kind+'Next') as 'membersNext']};
}
export function checkedClubRelationship(input:unknown,scope:ClubScope,clubId:string,kind:'membership'|'authority',targetId:string):{revision:number;record:MembershipCurrent|AuthorityCurrent|null}{
 const value=boundScope(parse(z.object({...scopeFields,clubId:key,kind:z.enum(['membership','authority']),targetId:key,record:z.unknown().nullable()}).strict(),input),scope);
 const record=value.record===null?null:kind==='membership'?parse(membershipCurrent,value.record):parse(authorityCurrent,value.record);
 if(value.clubId!==clubId||value.kind!==kind||value.targetId!==targetId||record&&(record.clubId!==clubId||('personId'in record?record.personId:record.userId)!==targetId))throw invalid();return {revision:value.revision,record};
}
/** Explicit conflict review reads current authority before releasing the old command.
 * The user's intended definition and reason remain unchanged for renewed review. */
export async function reviewClubDraft(controller:CoachingDraft<ClubDraft>,kind:ClubKind,scope:ClubScope,read:(path:string)=>Promise<unknown>):Promise<ClubCurrent|MembershipCurrent|AuthorityCurrent|null>{
 const original=controller.snapshot().value;
 if(original.submitted&&!original.rejection)throw new Error('The original outcome is uncertain. Retry the exact saved command to confirm its receipt before reviewing a new command.');
 const rejectedCreate=original.expectedVersion===0&&!!original.submitted&&!!original.rejection;
 let current:ClubCurrent|MembershipCurrent|AuthorityCurrent|null;
 if(kind==='club'&&rejectedCreate){
  const catalog=checkedClubList(await read('/clubs'),scope);
  if(!catalog.canCreate)throw new Error('Current permission does not allow club creation. The original draft is retained.');
  if(catalog.clubs.some(row=>row.club.id===original.id))throw new Error('This club already exists. The original command is retained; confirm its receipt before editing the existing club.');
  current=null;
 }else if(kind==='membership'&&rejectedCreate&&original.newPerson){
  const definition=original.definition as ClubMembershipDefinition,detail=checkedClubDetail(await read('/clubs/'+encodeURIComponent(definition.clubId)),scope,definition.clubId);
  if(!detail.canCreatePerson||!detail.actions.includes('roster'))throw new Error('Current permission does not allow creating an unclaimed club member. The original draft is retained.');
  if(detail.memberships.some(row=>row.id===original.id||row.personId===definition.personId)||detail.people.some(row=>row.id===original.newPerson!.id))throw new Error('This person or membership already exists. The original command is retained; confirm its receipt before editing the existing person.');
  // A permitted page is not evidence of universal absence. Retain both original
  // IDs: the authoritative create still rejects any off-page ID collision.
  current=null;
 }else if(kind==='club')current=checkedClubDetail(await read('/clubs/'+encodeURIComponent(original.id)),scope,original.id).club;
 else {
  const definition=original.definition as ClubMembershipDefinition|Omit<ClubAuthorityDefinition,'issuedSiteId'|'issuedGeneration'>;
  const targetId='personId'in definition?definition.personId:definition.userId;
  current=checkedClubRelationship(await read(`/clubs/${encodeURIComponent(definition.clubId)}/relationship?kind=${kind}&targetId=${encodeURIComponent(targetId)}`),scope,definition.clubId,kind,targetId).record;
 }
 if(controller.snapshot().value!==original)throw new Error('The draft changed during review. Review the current revision again.');
 if((current?.revision??0)<original.expectedVersion)throw invalid();
 if(current&&original.newPerson)throw new Error('This person already has a club relationship. The original command is retained; confirm its receipt before editing the existing person.');
 await controller.persist({...original,id:current?.id??original.id,expectedVersion:current?.revision??0,submitted:undefined,rejection:undefined,commandId:crypto.randomUUID()});
 return current;
}
