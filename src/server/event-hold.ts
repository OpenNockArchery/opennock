import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {isClubKey} from '../domain/clubs';
import {holdActions,holdInputSchema,holdNotice,type EventHold,type HoldInput,type HoldResult} from '../domain/event-hold';
import type {Event,User} from '../domain/types';
import {now,site,type Change,type Env} from './db';
import {authorizeEventAction} from './event-access';
import {commitEventCommand,replayEventCommand,type EventCommand} from './event-command';
import {extendForHold,holdActionsRequired,readHoldAccess} from './hold-access';
import type {AppEnv} from './index';
import {readJson} from './request';
import {loadRound,pinRound} from './rounds';
import {settledRead,settledSave} from './settled-read';

const envelope=z.object({commandId:z.uuid(),eventId:z.string().refine(isClubKey),expectedGeneration:z.number().int().positive().safe(),kind:z.literal('event-hold'),input:holdInputSchema}).strict();
function deny(message:string,status:400|403|409=409):never{throw new HTTPException(status,{message});}
const refused=(event:Event):string=>event.hold?.state==='cancelled'?'This event is cancelled. Restore it first.'
 :event.hold?.state==='postponed'?'This event is postponed. Resume it first.':event.hold?'This event is paused, not cancelled.':'This event is already running.';

function changed(event:Event,input:HoldInput,actorId:string):Event{
 const {hold:_hold,...running}=event;
 if(input.action==='resume'||input.action==='restore')return running;
 const hold:EventHold={at:now(),actorId,state:input.action==='pause'?'paused':input.action==='postpone'?'postponed':'cancelled',...(input.note?{note:input.note}:{})};
 if(input.action!=='postpone'||!input.newDate)return {...running,hold};
 return {...running,date:input.newDate,hold:{...hold,newDate:input.newDate}};
}
/** Tells people whether an event is going ahead. Scores and share links are never changed here. Assignments change
 * only when the organizer asks to keep the listed ones going, in the same transaction as the postponement. */
export async function holdEvent(env:Env,user:User,eventId:string,value:unknown){
 const parsed=envelope.safeParse(value);if(!parsed.success)deny('Check the note, date and reason.',400);
 const command=parsed.data as EventCommand<HoldInput>,{input}=command;
 if(command.eventId!==eventId)deny('This command belongs to another event.',403);
 const state=await site(env.DB);await authorizeEventAction(env.DB,state,user,eventId,'configure');
 let ctx=await authorizeEventAction(env.DB,state,user,eventId,await holdActionsRequired(env,state,input));
 const replay=await replayEventCommand<HoldInput,HoldResult>(env,ctx,command);if(replay)return replay;
 const before=ctx.event.body;
 if(ctx.event.version!==input.expectedVersion)deny('This event changed. Review it before continuing.');
 if(!holdActions(before.hold?.state).includes(input.action))deny(refused(before));
 if(['published','closed'].includes(before.status)&&input.action!=='resume'&&input.action!=='restore')deny('This event has finished. Its results are already published or closed.');
 // Postponing again may keep the date it already announced, for example to change the note.
 if(input.action==='postpone'&&input.newDate===before.date&&before.hold?.newDate!==before.date)deny('Choose a different date, or leave it blank until you know.');
 const after=changed(before,input,user.id),changes:Change[]=[{collection:'events',id:eventId,before:ctx.event,body:after}];
 if(after.date!==before.date){
  // An older event derives its round from its own date. Keep the round as it was before the move.
  const round=await loadRound(env.DB,state,{eventId});if(round)changes.push(...pinRound(round));
 }
 const access=input.action==='postpone'&&input.extendAccess?await extendForHold(env,ctx,after,input.extendAccess):null;
 if(access){ctx=access.ctx;changes.push(...access.changes);}
 const evidence=(event:Event,extended?:object[])=>({eventId,hold:event.hold??null,date:event.date,...(extended?{extended}:{})});
 return commitEventCommand<HoldInput,HoldResult>(env,ctx,command,{changes,
  audit:{kind:'event-hold-changed',before:evidence(before,access?.before),after:evidence(after,access?.after),...('reason'in input?{reason:input.reason}:{})},
  result:{hold:after.hold?holdNotice(after.hold):null,date:after.date,version:ctx.event.version+1,...(access?{extended:access.changes.length}:{})}});
}
export function eventHoldRoutes(app:Hono<AppEnv>){
 app.post('/api/event-management/:eventId/operations/hold',settledSave(async c=>c.json(await holdEvent(c.env,c.get('user'),c.req.param('eventId')!,await readJson(c.req.raw,60_000)))));
 app.get('/api/event-management/:eventId/operations/hold/access',async c=>c.json(await settledRead(c,user=>readHoldAccess(c.env,user,c.req.param('eventId'),c.req.query('date')))));
}
