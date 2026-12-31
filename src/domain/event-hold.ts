import {z} from 'zod';
import {isClubDate,isClubKey,isClubTimestamp} from './clubs';
import type {GrantAction} from './types';

export const HOLD_STATES=['paused','postponed','cancelled'] as const;
export type HoldState=typeof HOLD_STATES[number];
export const HOLD_NOTE_MAX=280;
/** What anyone who can open the event may read. An event without a hold is running. */
export interface HoldNotice {state:HoldState;note?:string;newDate?:string}
export interface EventHold extends HoldNotice {at:string;actorId:string}

const key=z.string().min(1).max(200),version=z.number().int().positive().safe();
const date=z.string().refine(isClubDate),note=z.string().trim().min(1).max(HOLD_NOTE_MAX),reason=z.string().trim().min(1).max(2000);
const dated=<T extends HoldNotice>(value:T)=>value.newDate===undefined||value.state==='postponed';
const notice={state:z.enum(HOLD_STATES),note:note.optional(),newDate:date.optional()};
export const holdNoticeSchema=z.object(notice).strict().refine(dated);
export const eventHoldSchema=z.object({...notice,at:z.iso.datetime(),actorId:key}).strict().refine(dated);

export const EXTEND_MAX=200;
/** Exactly the assignments the organizer was shown, and the new moment they end. */
export const extendAccessSchema=z.object({until:z.string().refine(isClubTimestamp),
 assignments:z.array(z.object({id:z.string().refine(isClubKey),expectedVersion:version}).strict()).min(1).max(EXTEND_MAX).refine(rows=>new Set(rows.map(row=>row.id)).size===rows.length)}).strict();
export type ExtendAccess=z.infer<typeof extendAccessSchema>;
/** Scoring, sharing and assignments continue in every state. Nothing here refuses a score. */
export const holdInputSchema=z.discriminatedUnion('action',[
 z.object({action:z.literal('pause'),expectedVersion:version,note:note.optional()}).strict(),
 z.object({action:z.literal('postpone'),expectedVersion:version,note:note.optional(),newDate:date.optional(),extendAccess:extendAccessSchema.optional()}).strict().refine(input=>!input.extendAccess||!!input.newDate),
 z.object({action:z.literal('cancel'),expectedVersion:version,note:note.optional(),reason}).strict(),
 z.object({action:z.literal('resume'),expectedVersion:version}).strict(),
 z.object({action:z.literal('restore'),expectedVersion:version,reason}).strict(),
]);
export type HoldInput=z.infer<typeof holdInputSchema>;
export type HoldAction=HoldInput['action'];
export const holdResultSchema=z.object({hold:holdNoticeSchema.nullable(),date,version,extended:z.number().int().positive().optional()}).strict();
export type HoldResult=z.infer<typeof holdResultSchema>;

/** Pausing or postponing again updates the note or date. A cancelled event is restored first. */
export function holdActions(state:HoldState|undefined):HoldAction[]{
 return state==='cancelled'?['restore']:[...(state?['resume'] as const:[]),...(state==='postponed'?[]:['pause'] as const),'postpone','cancel'];
}
/** Whether one recorded state may follow another. The restore check uses the same rule. */
export function holdFollows(before:HoldState|undefined,after:HoldState|undefined):boolean{
 const actions=holdActions(before);
 return after?actions.includes(({paused:'pause',postponed:'postpone',cancelled:'cancel'} as const)[after]):actions.includes('resume')||actions.includes('restore');
}
export function holdNotice(hold:HoldNotice):HoldNotice{
 return {state:hold.state,...(hold.note?{note:hold.note}:{}),...(hold.newDate?{newDate:hold.newDate}:{})};
}
export const publicHold=(event:{hold?:HoldNotice})=>event.hold?{hold:holdNotice(event.hold)}:{};

const MINUTE=60_000;
/** The last second of a calendar day where the event is held, on days with a clock change too. */
export function dayEnd(date:string,timeZone:string):string{
 const format=new Intl.DateTimeFormat('en-CA',{timeZone,calendar:'iso8601',numberingSystem:'latn',year:'numeric',month:'2-digit',day:'2-digit'});
 const local=(at:number)=>{const part=Object.fromEntries(format.formatToParts(at).map(item=>[item.type,item.value]));return [part.year.padStart(4,'0'),part.month,part.day].join('-');};
 // Search back from the latest midnight anywhere, so a repeated hour belongs to the day it ends.
 let at=Date.parse(date+'T00:00:00.000Z')+39*60*MINUTE;
 while(local(at-15*MINUTE)>date)at-=15*MINUTE;
 return new Date(at-1000).toISOString();
}
export const nextDay=(date:string)=>new Date(Date.parse(date+'T00:00:00.000Z')+24*60*MINUTE).toISOString().slice(0,10);
/** Extended access lasts through the day after the event, so a phone that reconnects late can still send its scores. */
export const accessEnd=(date:string,timeZone:string)=>dayEnd(nextDay(date),timeZone);
/** Expiry times are chosen to the minute, so 23:59 already covers the whole day. */
export const endsBefore=(expiresAt:string,end:string)=>Date.parse(expiresAt)<Math.floor(Date.parse(end)/MINUTE)*MINUTE;

/** `extend` can be kept going. The others need an organizer to look at them first. */
export type AccessStatus='extend'|'ended'|'review'|'corrections';
export interface EndingAccess {id:string;version:number;name:string;round:string;archers:number;actions:GrantAction[];selfScoring:boolean;expiresAt:string;status:AccessStatus}
/** The list is judged against `dayEnds`, when the new event day is over. `until` is when extended access would end.
 * Names are present only for someone who may make assignments for this event. */
export interface HoldAccess {siteId:string;generation:number;revision:number;eventId:string;date:string;timezone:string;dayEnds:string;until:string;ending:number;canExtend:boolean;assignments:EndingAccess[]}
