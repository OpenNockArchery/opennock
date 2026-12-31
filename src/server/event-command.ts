import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {isClubKey} from '../domain/clubs';
import {authorizeEventAction,type EventAccessContext} from './event-access';
import {commit,hash,now,site,type AuditInput,type Change,type Env,type Guard,type LaneVisitSetGuard} from './db';

export interface EventCommand<Input=unknown>{commandId:string;eventId:string;expectedGeneration:number;kind:string;input:Input}
export interface EventCommandReceipt<Input=unknown,Result=unknown>{siteId:string;generation:number;revision:number;eventId:string;commandId:string;kind:string;submitted:EventCommand<Input>;result:Result}
export interface EventCommandOptions<Result>{changes:Change[];audit?:AuditInput;guards?:Guard[];result:Result;extra?:(marker:string)=>D1PreparedStatement[];laneVisitSets?:readonly LaneVisitSetGuard[]}
const envelope=z.object({commandId:z.uuid(),eventId:z.string().refine(isClubKey),expectedGeneration:z.number().int().positive().safe(),kind:z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),input:z.unknown()}).strict();
const fail=(message:string,status:400|403|409|413|503=409):never=>{throw new HTTPException(status,{message});};
const unavailable=()=>fail('The event change could not be confirmed. Retry the same command.',503);
function canonical(value:unknown):string{
 try{return JSON.stringify(value,(_key,item)=>{
  if(typeof item==='number'&&!Number.isFinite(item)||typeof item==='bigint'||typeof item==='function'||typeof item==='symbol')throw Error('Not JSON');
  if(item&&typeof item==='object'&&!Array.isArray(item)){
   if(Object.getPrototypeOf(item)!==Object.prototype&&Object.getPrototypeOf(item)!==null)throw Error('Not a plain object');
   return Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]]));
  }return item;
 });}catch{return fail('Event commands and receipts must contain plain JSON.',400);}
}
function submitted<Input>(ctx:EventAccessContext,command:EventCommand<Input>):EventCommand<Input>{
 const parsed=envelope.safeParse(command);if(!parsed.success||!Object.hasOwn(command,'input')||command.input===undefined)fail('Invalid event command.',400);
 if(command.eventId!==ctx.event.id)fail('This command belongs to another event.',403);
 if(command.expectedGeneration!==ctx.state.generation)fail('This command belongs to another restored workspace generation.');
 const encoded=canonical(parsed.data);if(new TextEncoder().encode(encoded).byteLength>450_000)fail('This event command is too large.',413);
 return JSON.parse(encoded) as EventCommand<Input>;
}
type Stored<Input,Result>={actorId:string;eventOperation:{version:1;siteId:string;generation:number;requestHash:string;required:readonly string[];submitted:EventCommand<Input>;result:Result}};
async function stored<Input,Result>(env:Env,ctx:EventAccessContext,value:EventCommand<Input>):Promise<EventCommandReceipt<Input,Result>|null>{
 const row=await env.DB.prepare(`SELECT body,mutation_id,(SELECT MAX(j.seq) FROM journal j WHERE j.generation=c.generation AND j.mutation_id=c.mutation_id) AS revision,
  (SELECT m.actor_id FROM mutations m WHERE m.id=c.mutation_id AND m.generation=c.generation) AS mutation_actor,
  EXISTS(SELECT 1 FROM mutations m WHERE m.id=c.mutation_id AND m.generation=c.generation
   AND EXISTS(SELECT 1 FROM journal anchor WHERE anchor.generation=m.generation AND anchor.mutation_id=m.id AND anchor.collection='_commits' AND anchor.entity_id=m.id)) AS local_commit
  FROM journal c WHERE generation=? AND collection='_commits' AND entity_id=? ORDER BY seq DESC LIMIT 1`).bind(ctx.state.generation,value.commandId).first<{body:string;mutation_id:string;revision:number;local_commit:number;mutation_actor:string|null}>();
 if(!row)return null;
 // commit() creates a fresh UUID mutation and a same-identity terminal marker.
 // Restore preserves source journal bytes but prefixes every source mutation
 // with its new restore marker; imported command bodies can never prove a
 // local execution, even if their embedded actor/site/generation are forged.
 if(!z.uuid().safeParse(row.mutation_id).success||row.local_commit!==1)fail('This command is retained historical evidence, not a command issued by this account in the current workspace.');
 if(row.mutation_actor!==ctx.user.id)fail('This event command belongs to another actor.',403);
 let retained:Stored<Input,Result>;try{retained=JSON.parse(row.body);}catch{return unavailable();}
 const operation=retained.eventOperation;
 if(retained.actorId!==ctx.user.id)fail('This event command belongs to another actor.',403);
 if(!operation||operation.version!==1||!Array.isArray(operation.required)||operation.siteId!==ctx.state.site_id||operation.generation!==ctx.state.generation||operation.requestHash!==await hash(canonical(value))||canonical(operation.submitted)!==canonical(value)||canonical([...operation.required].sort())!==canonical([...ctx.required].sort()))fail('This command ID already identifies different content.');
 if(!Number.isSafeInteger(row.revision)||row.revision<1||!Object.hasOwn(operation,'result'))return unavailable();
 return {siteId:operation.siteId,generation:operation.generation,revision:row.revision,eventId:value.eventId,commandId:value.commandId,kind:value.kind,submitted:operation.submitted,result:operation.result};
}
/** Apply resource-specific privacy checks BEFORE calling this helper. An
 * intervening revision requires the caller to repeat those checks. */
export async function replayEventCommand<Input=unknown,Result=unknown>(env:Env,ctx:EventAccessContext,command:EventCommand<Input>):Promise<EventCommandReceipt<Input,Result>|null>{
 const value=submitted(ctx,command);
 const current=async()=>{try{await authorizeEventAction(env.DB,ctx.state,ctx.user,value.eventId,ctx.required);}catch(error){if(error instanceof HTTPException&&error.status===409)unavailable();throw error;}};
 await current();
 const receipt=await stored<Input,Result>(env,ctx,value);
 await current();
 return receipt;
}
/** Exactly one CAS transaction stores the change, original submitted command,
 * original result and audit. Neither result nor command is rebuilt on replay. */
export async function commitEventCommand<Input,Result>(env:Env,ctx:EventAccessContext,command:EventCommand<Input>,options:EventCommandOptions<Result>):Promise<EventCommandReceipt<Input,Result>>{
 const value=submitted(ctx,command),prior=await replayEventCommand<Input,Result>(env,ctx,value);if(prior)return prior;
 const metadata={actorId:ctx.user.id,kind:options.audit?.kind??value.kind,eventOperation:{version:1,siteId:ctx.state.site_id,generation:ctx.state.generation,requestHash:await hash(canonical(value)),required:[...ctx.required],submitted:value,result:options.result}};
 const encoded=canonical(metadata);if(!Object.hasOwn(JSON.parse(encoded).eventOperation,'result'))fail('An explicit JSON result is required.',400);
 if(new TextEncoder().encode(encoded).byteLength>900_000)fail('This event receipt is too large.',413);
 const guard={conditions:[...ctx.guard.conditions,`NOT EXISTS(SELECT 1 FROM journal WHERE generation=? AND collection='_commits' AND entity_id=?)`],values:[...ctx.guard.values,ctx.state.generation,value.commandId]};
 let committed=false,failed=false;
 try{committed=await commit(env.DB,ctx.state,ctx.user,options.changes,options.audit,options.guards,marker=>[
  ...(options.extra?.(marker)??[]),
  env.DB.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'_commits',?,1,?,0,? WHERE EXISTS(SELECT 1 FROM mutations WHERE id=?)`).bind(marker,ctx.state.generation,value.commandId,encoded,now(),marker),
 ],ctx.state.revision,options.laneVisitSets,guard);}catch{failed=true;}
 // A committed response may have been lost. Only the command's own revision
 // may bypass the caller's old privacy snapshot; unrelated changes require a
 // new request so resource-specific visibility is checked again.
 let receipt:EventCommandReceipt<Input,Result>|null;try{receipt=await stored<Input,Result>(env,ctx,value);}catch(error){if(error instanceof HTTPException)throw error;return unavailable();}
 if(receipt){
  const current=await site(env.DB);
  if(current.site_id!==ctx.state.site_id||current.generation!==ctx.state.generation||current.revision!==receipt.revision)fail('The event changed after this command. Retry the same command with current access.',503);
  try{await authorizeEventAction(env.DB,current,ctx.user,value.eventId,ctx.required);}catch(error){if(error instanceof HTTPException&&error.status===409)return unavailable();throw error;}return receipt;
 }
 if(failed||committed)return unavailable();
 const current=await site(env.DB);await authorizeEventAction(env.DB,current,ctx.user,value.eventId,ctx.required);
 return fail('The event or permissions changed. Refresh and review before continuing.');
}
