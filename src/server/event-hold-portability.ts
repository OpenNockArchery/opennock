import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {endsBefore,eventHoldSchema,nextDay,holdActions,holdFollows,holdInputSchema,holdNotice,type EventHold,type HoldInput} from '../domain/event-hold';
import {grantAllows,type Event,type Grant} from '../domain/types';
import {hash} from './db';

interface HistoryRow {mutation_id:string;collection:string;entity_id:string;version:number;deleted:number;body:string;at:string}
interface AuditRow {mutation_id?:string;kind:string;actor_id:string;before_json:string|null;after_json:string|null;reason:string|null}
const fail=():never=>{throw new HTTPException(400,{message:'A paused, postponed or cancelled event does not match its retained history.'});};
const json=(value:unknown):string=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);
const parsed=(value:string|null):any=>{try{return value===null?null:JSON.parse(value);}catch{return fail();}};
// What the official sent, as commitEventCommand() keeps it beside the change.
const retained=z.object({actorId:z.string().min(1),kind:z.literal('event-hold-changed'),eventOperation:z.object({version:z.literal(1),siteId:z.string(),generation:z.number(),requestHash:z.string(),required:z.array(z.enum(['configure','assign-tasks','correct'])).min(1).max(3),
 submitted:z.object({commandId:z.uuid(),eventId:z.string(),expectedGeneration:z.number(),kind:z.literal('event-hold'),input:holdInputSchema}).strict(),result:z.unknown()}).strict()}).strict();
const states={pause:'paused',postpone:'postponed',cancel:'cancelled'} as const;
const evidence=(event:Event,extended?:object[])=>({eventId:event.id,hold:event.hold??null,date:event.date,...(extended?{extended}:{})});
type Extended=null|{before:object[];after:object[];corrects:boolean};

/** Each assignment kept going was current, ends where the organizer asked, and is otherwise the same record. */
function extension(input:HoldInput,event:Event,at:string,rows:readonly HistoryRow[],history:ReadonlyMap<string,HistoryRow[]>):Extended{
 const access=input.action==='postpone'?input.extendAccess:undefined;
 if(!access){if(rows.length)fail();return null;}
 // Time zone rules can change between releases, so only require the end of the day after the event somewhere on Earth.
 if(rows.length!==access.assignments.length||Math.abs(Date.parse(access.until)-Date.parse(nextDay(event.date)+'T23:59:59.000Z'))>15*3_600_000)fail();
 const pairs=access.assignments.map(({id,expectedVersion})=>{
  const versions=history.get(id)??[],index=versions.findIndex(row=>rows.includes(row)),row=versions[index],prior=versions[index-1];
  if(!row||!prior||row.deleted||prior.deleted||prior.version!==expectedVersion||row.version!==expectedVersion+1)return fail();
  const before=parsed(prior.body) as Grant,after=parsed(row.body) as Grant;
  if(before.eventId!==event.id||before.revoked||!(Date.parse(before.expiresAt)>Date.parse(at))||!endsBefore(before.expiresAt,access.until)||json(after)!==json({...before,expiresAt:access.until}))fail();
  return {id,before,after};
 });
 return {before:pairs.map(({id,before})=>({id,expiresAt:before.expiresAt})),after:pairs.map(({id,after})=>({id,expiresAt:after.expiresAt})),corrects:pairs.some(({before})=>grantAllows(before,'correct'))};
}

/** The command must ask for exactly this change: same person, action, reason, public note and date. */
async function asked(row:HistoryRow,actorId:string,reason:string|null,previous:{event:Event;version:number},event:Event,version:number,grants:readonly HistoryRow[],history:ReadonlyMap<string,HistoryRow[]>):Promise<Extended>{
 const command=retained.safeParse(parsed(row.body));if(!command.success)return fail();
 const {eventOperation:operation}=command.data,{submitted}=operation,input:HoldInput=submitted.input,before=previous.event.hold?.state,{hold}=event;
 const wanted=input.action==='resume'||input.action==='restore'?null:holdNotice({state:states[input.action],note:input.note,newDate:'newDate'in input?input.newDate:undefined});
 const extended=extension(input,event,row.at,grants,history),required=['configure',...(extended?['assign-tasks',...(extended.corrects?['correct']:[])]:[])];
 if(json([...operation.required].sort())!==json(required.sort())||command.data.actorId!==actorId||row.entity_id!==submitted.commandId||submitted.eventId!==event.id||submitted.expectedGeneration!==operation.generation||
  // Compared as stored, so a rewritten command cannot keep the original fingerprint.
  operation.requestHash!==await hash(json(parsed(row.body).eventOperation.submitted))||
  input.expectedVersion!==previous.version||!holdActions(before).includes(input.action)||('reason'in input?input.reason:null)!==reason||
  json(hold?holdNotice(hold):null)!==json(wanted)||json(operation.result)!==json({hold:wanted,date:event.date,version,...(extended?{extended:extended.after.length}:{})}))fail();
 return extended;
}
/** Every change of state has one attributed decision and the command that asked for it, and touches only the
 * notice, the reviewed date and the end of the assignments it lists. A command, its fingerprint, its result, the decision and the event all rewritten
 * to agree look like a real change, as with every other event command: nothing in an export is signed. */
export async function validateEventHoldHistory(journal:readonly HistoryRow[],audit:readonly AuditRow[]):Promise<void>{
 const commands=new Map<string,HistoryRow[]>(),grants=new Map<string,HistoryRow[]>();
 for(const row of journal){
  if(row.collection==='grants')grants.set(row.entity_id,[...(grants.get(row.entity_id)??[]),row]);
  if(row.collection!=='_commits'||row.deleted)continue;
  const body=parsed(row.body);
  if(body?.eventOperation&&(body.kind==='event-hold-changed'||body.eventOperation.submitted?.kind==='event-hold'))commands.set(row.mutation_id,[...(commands.get(row.mutation_id)??[]),row]);
 }
 const moved=new Map<string,HistoryRow[]>();
 for(const row of journal)if(row.collection==='grants'&&commands.has(row.mutation_id))moved.set(row.mutation_id,[...(moved.get(row.mutation_id)??[]),row]);
 const events=new Map<string,{event:Event;version:number}>(),matched=new Set<AuditRow>(),decisions=audit.filter(row=>row.kind==='event-hold-changed');
 for(const row of journal){
  if(row.collection!=='events')continue;
  if(row.deleted){events.delete(row.entity_id);continue;}
  const event=parsed(row.body) as Event,earlier=events.get(row.entity_id),previous=earlier?.event;
  if(event.hold!==undefined&&(!eventHoldSchema.safeParse(event.hold).success||event.hold.newDate!==undefined&&event.hold.newDate!==event.date))fail();
  const decision=decisions.filter(item=>item.mutation_id===row.mutation_id&&parsed(item.after_json)?.eventId===row.entity_id);
  if(json(event.hold)===json(previous?.hold)){if(decision.length)fail();}
  else{
   if(!earlier||!previous||decision.length!==1||!holdFollows(previous.hold?.state,event.hold?.state))return fail();
   const [item]=decision,hold=event.hold as EventHold|undefined,{hold:_after,date:_date,...rest}=event,{hold:_before,date:_was,...original}=previous;
   if(json(rest)!==json(original)||hold?.newDate===undefined&&event.date!==previous.date||!item.actor_id||hold&&hold.actorId!==item.actor_id||
    (hold?.state==='cancelled'||previous.hold?.state==='cancelled')&&!item.reason?.trim())fail();
   const sent=commands.get(row.mutation_id)??[];if(sent.length!==1)return fail();
   const extended=await asked(sent[0],item.actor_id,item.reason,earlier,event,row.version,moved.get(row.mutation_id)??[],grants);
   if(json(parsed(item.before_json))!==json(evidence(previous,extended?.before))||json(parsed(item.after_json))!==json(evidence(event,extended?.after)))fail();
   matched.add(item);commands.delete(row.mutation_id);
  }
  events.set(row.entity_id,{event,version:row.version});
 }
 if(decisions.length!==matched.size||commands.size)fail();
}
