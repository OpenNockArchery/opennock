import {z} from 'zod';
import {calendarDate,eventState} from './labels';
import {isClubDate,isClubKey,isClubTimestamp} from '../domain/clubs';
import {EXTEND_MAX,holdActions,holdInputSchema,holdNotice,holdResultSchema,type ExtendAccess,type HoldAccess,type HoldAction,type HoldInput,type HoldNotice,type HoldResult} from '../domain/event-hold';
import type {EventCommand,EventCommandReceipt} from '../server/event-command';
import {canonicalEventValue,type EventProjection,type EventScope} from './event-commands';
import type {EventDraftBase} from './views/EventCommandForm';

export const holdStateLabels={paused:'Paused',postponed:'Postponed',cancelled:'Cancelled'} as const;
type Held={date:string;status:string;hold?:HoldNotice};
/** The original day no longer applies once an event is postponed without a new one. */
export const eventWhen=(event:Held)=>event.hold?.state==='postponed'&&!event.hold.newDate?'New date to be announced':calendarDate(event.date);
/** Finished results stay finished, so a published event shows both. */
export const eventStanding=(event:Held)=>[...(!event.hold||['published','closed'].includes(event.status)?[eventState(event.status)]:[]),...(event.hold?[holdStateLabels[event.hold.state]]:[])].join(' · ');
export const holdTitle=(hold:HoldNotice)=>hold.state==='postponed'?hold.newDate?'Postponed to '+calendarDate(hold.newDate):'Postponed. New date to be announced.':holdStateLabels[hold.state];

export type HoldReceipt=EventCommandReceipt<HoldInput,HoldResult>;
export interface HoldDraft extends EventDraftBase {action:HoldAction;note:string;newDate:string;extendAccess?:ExtendAccess}
export const holdPath=(eventId:string)=>'/event-management/'+encodeURIComponent(eventId)+'/operations/hold';
/** Start from what viewers read now, so changing a note never silently drops the date. */
export function holdDraft(event:Pick<EventProjection,'id'|'version'|'hold'>):HoldDraft{
 const {hold}=event;
 return {id:event.id,commandId:crypto.randomUUID(),expectedVersion:event.version,reason:'',note:hold?.note??'',newDate:hold?.newDate??'',
  action:hold?.state==='cancelled'?'restore':hold?.state==='postponed'?'postpone':'pause'};
}
export const holdChoices=(hold?:HoldNotice)=>holdActions(hold?.state).filter(action=>action==='pause'||action==='postpone'||action==='cancel');
export function buildHoldCommand(draft:HoldDraft,scope:EventScope,eventId:string):EventCommand<HoldInput>{
 const {action,expectedVersion,reason}=draft,note=draft.note.trim()?{note:draft.note}:{};
 const input=holdInputSchema.safeParse(action==='resume'?{action,expectedVersion}:action==='restore'?{action,expectedVersion,reason}:
  {action,expectedVersion,...note,...(action==='postpone'&&draft.newDate?{newDate:draft.newDate,...(draft.extendAccess?{extendAccess:draft.extendAccess}:{})}:{}),...(action==='cancel'?{reason}:{})});
 if(!input.success)throw new Error(['cancel','restore'].includes(action)&&!reason.trim()?'Give a reason.':'Check the note and date.');
 return {commandId:draft.commandId,eventId,expectedGeneration:scope.generation,kind:'event-hold',input:input.data};
}
/** The assignments an organizer may keep going, exactly as this check found them. */
export function offeredAccess(access:HoldAccess):ExtendAccess|undefined{
 const assignments=access.assignments.filter(row=>row.status==='extend').map(({id,version})=>({id,expectedVersion:version}));
 return assignments.length&&assignments.length<=EXTEND_MAX?{until:access.until,assignments}:undefined;
}
export const sameAccess=(a:ExtendAccess|undefined,b:ExtendAccess|undefined)=>canonicalEventValue(a??null)===canonicalEventValue(b??null);
export function checkedHoldAccess(value:unknown,scope:EventScope,eventId:string,date:string):HoldAccess{
 const key=z.string().refine(isClubKey),count=z.number().int().nonnegative().safe();
 const parsed=z.object({siteId:key,generation:count,revision:count,eventId:key,date:z.string().refine(isClubDate),timezone:z.string().min(1),dayEnds:z.string().refine(isClubTimestamp),until:z.string().refine(isClubTimestamp),ending:count,canExtend:z.boolean(),
  assignments:z.array(z.object({id:key,version:z.number().int().positive().safe(),name:z.string(),round:z.string(),archers:count,actions:z.array(z.enum(['score','check-in','assign-lane','correct'])).min(1),selfScoring:z.boolean(),expiresAt:z.string().refine(at=>Number.isFinite(Date.parse(at))),status:z.enum(['extend','ended','review','corrections'])}).strict())}).strict().safeParse(value);
 if(!parsed.success||parsed.data.siteId!==scope.siteId||parsed.data.generation!==scope.generation||parsed.data.eventId!==eventId||parsed.data.date!==date||(parsed.data.canExtend?parsed.data.assignments.length!==parsed.data.ending:parsed.data.assignments.length))throw new Error('Couldn’t check scoring access.');
 return parsed.data;
}
function fail():never{throw new Error('Couldn’t confirm this. Your changes are kept on this device. Try again.');}
export function checkedHoldReceipt(value:unknown,scope:EventScope,command:EventCommand<HoldInput>):HoldReceipt{
 const key=z.string().refine(isClubKey),integer=z.number().int().positive().safe(),{input}=command;
 const parsed=z.object({siteId:key,generation:integer,revision:integer,eventId:key,commandId:z.uuid(),kind:z.literal('event-hold'),submitted:z.unknown(),result:holdResultSchema}).strict().safeParse(value);
 if(!parsed.success)return fail();
 const receipt=parsed.data,{hold,date,version,extended}=receipt.result;
 const expected=input.action==='resume'||input.action==='restore'?null:
  holdNotice({state:input.action==='pause'?'paused':input.action==='postpone'?'postponed':'cancelled',note:input.note,newDate:'newDate'in input?input.newDate:undefined});
 if(receipt.siteId!==scope.siteId||receipt.generation!==command.expectedGeneration||receipt.eventId!==command.eventId||receipt.commandId!==command.commandId||
  canonicalEventValue(receipt.submitted)!==canonicalEventValue(command)||canonicalEventValue(hold)!==canonicalEventValue(expected)||expected?.newDate&&date!==expected.newDate||version!==input.expectedVersion+1||extended!==(input.action==='postpone'?input.extendAccess?.assignments.length:undefined))fail();
 return {...receipt,submitted:command};
}
