import {z} from 'zod';
import {addDivisionInputSchema,addDivisionResultSchema,missingDivisionsSchema,type AddDivisionInput,type AddDivisionResult,type AddedDivision,type DivisionChange,type MissingDivision,type MissingDivisions} from '../domain/entry-divisions';
import {isClubKey} from '../domain/clubs';
import type {EventCommand,EventCommandReceipt} from '../server/event-command';
import {canonicalEventValue,type EventScope} from './event-commands';
import type {EventDraftBase} from './views/EventCommandForm';

export type DivisionReceipt=EventCommandReceipt<AddDivisionInput,AddDivisionResult>;
export type DivisionCommand=EventCommand<AddDivisionInput>&{kind:DivisionChange};
export interface DivisionDraft extends EventDraftBase {values:Record<string,string>}
export const divisionsPath=(eventId:string,entryId?:string)=>'/event-management/'+encodeURIComponent(eventId)+'/operations/divisions'+(entryId?'?entryId='+encodeURIComponent(entryId):'');
function fail():never{throw new Error('Couldn’t confirm this. Your changes are kept on this device. Try again.');}
/** A part-recorded division is the only valid answer, so it always wins over typed text. */
export const divisionValue=(row:MissingDivision,values:Record<string,string>)=>(row.known??values[row.id]??'').trim();
export const chosenDivisions=(rows:readonly MissingDivision[],values:Record<string,string>)=>rows.filter(row=>row.status==='ready'&&divisionValue(row,values));
export function buildDivisionCommand(draft:DivisionDraft,rows:readonly MissingDivision[],scope:EventScope,eventId:string):DivisionCommand{
 const chosen=chosenDivisions(rows,draft.values),input=addDivisionInputSchema.safeParse({
  entries:chosen.map(row=>({entryId:row.id,division:divisionValue(row,draft.values),expectedVersion:row.version})),
  afterScoring:chosen.some(row=>row.scored),reason:draft.reason,
 });
 if(!input.success)throw new Error('Enter a division and a reason.');
 return {commandId:draft.commandId,eventId,expectedGeneration:scope.generation,kind:'add-division',input:input.data};
}
/** One correction at a time. The draft keeps which entry is open, so a lost reply can be retried after a reload. */
export const correctedDivision=(rows:readonly AddedDivision[],values:Record<string,string>)=>{
 const row=rows.find(item=>item.id in values),division=(row&&values[row.id]||'').trim();
 return row?.status==='ready'&&division&&division!==row.division?{row,division}:null;
};
export function buildCorrectionCommand(draft:DivisionDraft,rows:readonly AddedDivision[],scope:EventScope,eventId:string):DivisionCommand{
 const change=correctedDivision(rows,draft.values),input=addDivisionInputSchema.safeParse({
  entries:change?[{entryId:change.row.id,division:change.division,expectedVersion:change.row.version}]:[],afterScoring:!!change?.row.scored,reason:draft.reason,
 });
 if(!input.success)throw new Error('Enter a different division and a reason.');
 return {commandId:draft.commandId,eventId,expectedGeneration:scope.generation,kind:'correct-division',input:input.data};
}
export function checkedMissingDivisions(input:unknown,scope:EventScope,eventId:string,entryId?:string):MissingDivisions{
 const parsed=missingDivisionsSchema.safeParse(input);if(!parsed.success)return fail();
 const value=parsed.data;
 if(value.siteId!==scope.siteId||value.generation!==scope.generation||value.eventId!==eventId||new Set(value.entries.map(row=>row.id)).size!==value.entries.length||
  new Set(value.added.map(row=>row.id)).size!==value.added.length||entryId&&[...value.entries,...value.added].some(row=>row.id!==entryId))fail();
 return value;
}
export function checkedDivisionReceipt(input:unknown,scope:EventScope,command:DivisionCommand):DivisionReceipt{
 const key=z.string().refine(isClubKey),integer=z.number().int().positive().safe();
 const parsed=z.object({siteId:key,generation:integer,revision:integer,eventId:key,commandId:z.uuid(),kind:z.literal(command.kind),submitted:z.unknown(),result:addDivisionResultSchema}).strict().safeParse(input);
 if(!parsed.success)return fail();
 const value=parsed.data,expected=command.input.entries.map(row=>({entryId:row.entryId,division:row.division,version:row.expectedVersion+1}));
 if(value.siteId!==scope.siteId||value.generation!==command.expectedGeneration||value.eventId!==command.eventId||value.commandId!==command.commandId||
  canonicalEventValue(value.submitted)!==canonicalEventValue(command)||canonicalEventValue(value.result.entries)!==canonicalEventValue(expected))fail();
 return {...value,submitted:command};
}
