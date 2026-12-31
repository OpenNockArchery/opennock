import {z} from 'zod';
import {cardExtractSchema,type CardExtract} from './card-extract';

const key=z.string().trim().min(1).max(200);
const revision=z.number().int().nonnegative().safe();
const positive=z.number().int().positive().safe();
const statusSchema=z.enum(['pending','readable','unreadable','excluded','duplicate']);
const captureStatusSchema=z.enum(['pending','readable','unreadable']);
const bindingSchema=z.object({entryId:key.nullable(),slot:z.enum(['A','B']).nullable(),keeperId:key.nullable()}).strict().refine(value=>(value.entryId===null&&value.slot===null&&value.keeperId===null)||(value.entryId!==null&&value.slot!==null),'A paper card is either unassociated or associated with an entry and slot.');

export const paperCardSchema=z.object({
 id:key,eventId:key,roundId:key,revision:positive,entryId:key.nullable(),slot:z.enum(['A','B']).nullable(),keeperId:key.nullable(),captureId:key,
 status:statusSchema,duplicateOf:z.object({cardId:key,revision:positive}).strict().optional(),actorId:key,createdAt:z.iso.datetime(),updatedBy:key,updatedAt:z.iso.datetime(),
}).strict().superRefine((value,ctx)=>{
 const binding=bindingSchema.safeParse({entryId:value.entryId,slot:value.slot,keeperId:value.keeperId});
 if(!binding.success)ctx.addIssue({code:'custom',message:'A paper card is either unassociated or associated with an entry and slot.'});
 if((value.status==='duplicate')!==!!value.duplicateOf)ctx.addIssue({code:'custom',message:'Only duplicate cards name a duplicate source.'});
 if(value.duplicateOf?.cardId===value.id)ctx.addIssue({code:'custom',message:'A paper card cannot duplicate itself.'});
});
export type PaperCard=z.infer<typeof paperCardSchema>;

function sameSourcePageRegion(a:CardExtract,b:CardExtract):boolean{
 return a.originalId===b.originalId&&a.originalVersion===b.originalVersion&&a.originalHash===b.originalHash&&a.page===b.page&&a.x===b.x&&a.y===b.y&&a.width===b.width&&a.height===b.height;
}
export const paperCaptureSchema=z.object({
 id:key,cardId:key,eventId:key,roundId:key,parts:z.array(cardExtractSchema).min(1).max(200),replacesCaptureId:key.optional(),actorId:key,createdAt:z.iso.datetime(),
}).strict().superRefine((value,ctx)=>{
 for(let i=0;i<value.parts.length;i++)for(let j=0;j<i;j++)if(sameSourcePageRegion(value.parts[i],value.parts[j]))ctx.addIssue({code:'custom',path:['parts',i],message:'A capture cannot include the same source-page region twice.'});
});
export type PaperCapture=z.infer<typeof paperCaptureSchema>;

const commandBase={commandId:z.uuid(),siteId:key,generation:positive,cardId:key,expectedRevision:revision,note:z.string().trim().min(1).max(2000).optional()};
const commandBinding={entryId:key.nullable(),slot:z.enum(['A','B']).nullable(),keeperId:key.nullable()};
const validCommandBinding=(value:{entryId:string|null;slot:'A'|'B'|null;keeperId:string|null})=>bindingSchema.safeParse({entryId:value.entryId,slot:value.slot,keeperId:value.keeperId}).success;
export const paperCardCommandSchema=z.discriminatedUnion('kind',[
 z.object({...commandBase,kind:z.literal('create'),expectedRevision:z.literal(0),eventId:key,roundId:key,...commandBinding,captureId:key,parts:z.array(cardExtractSchema).min(1).max(200),status:captureStatusSchema}).strict().refine(validCommandBinding,'A paper card is either unassociated or associated with an entry and slot.'),
 z.object({...commandBase,kind:z.literal('replace'),expectedRevision:positive,captureId:key,parts:z.array(cardExtractSchema).min(1).max(200),status:captureStatusSchema}).strict(),
 z.object({...commandBase,kind:z.literal('associate'),expectedRevision:positive,...commandBinding}).strict().refine(validCommandBinding,'A paper card is either unassociated or associated with an entry and slot.'),
 z.object({...commandBase,kind:z.literal('review'),expectedRevision:positive,status:z.enum(['pending','readable','unreadable','excluded'])}).strict(),
 z.object({...commandBase,kind:z.literal('duplicate'),expectedRevision:positive,targetCardId:key,targetRevision:positive}).strict(),
]);
export type PaperCardCommand=z.infer<typeof paperCardCommandSchema>;

export const paperCardReceiptSchema=z.object({id:z.uuid(),siteId:key,generation:positive,actorId:key,requestHash:z.string().regex(/^[a-f0-9]{64}$/),submitted:paperCardCommandSchema,card:paperCardSchema,capture:paperCaptureSchema.optional(),at:z.iso.datetime()}).strict().superRefine((value,ctx)=>{
 const command=value.submitted,card=value.card;
 if(value.id!==command.commandId||value.siteId!==command.siteId||value.generation!==command.generation||card.id!==command.cardId||card.revision!==command.expectedRevision+1||card.updatedBy!==value.actorId||card.updatedAt!==value.at)ctx.addIssue({code:'custom',message:'The receipt must retain the submitted command and resulting paper-card revision.'});
 if(command.kind==='create'&&(card.eventId!==command.eventId||card.roundId!==command.roundId||card.entryId!==command.entryId||card.slot!==command.slot||card.keeperId!==command.keeperId||card.captureId!==command.captureId||card.status!==command.status||card.actorId!==value.actorId||card.createdAt!==value.at))ctx.addIssue({code:'custom',message:'The created card must match its command and receipt actor.'});
 if(command.kind==='replace'&&(card.captureId!==command.captureId||card.status!==command.status))ctx.addIssue({code:'custom',message:'The replacement result must match its command.'});
 if(command.kind==='associate'&&(card.entryId!==command.entryId||card.slot!==command.slot||card.keeperId!==command.keeperId))ctx.addIssue({code:'custom',message:'The associated result must match its command.'});
 if(command.kind==='review'&&card.status!==command.status)ctx.addIssue({code:'custom',message:'The reviewed result must match its command.'});
 if(command.kind==='duplicate'&&(card.status!=='duplicate'||card.duplicateOf?.cardId!==command.targetCardId||card.duplicateOf.revision!==command.targetRevision))ctx.addIssue({code:'custom',message:'The duplicate result must retain its selected source revision.'});
 if(value.capture&&(value.capture.id!==value.card.captureId||value.capture.cardId!==value.card.id||value.capture.eventId!==value.card.eventId||value.capture.roundId!==value.card.roundId||value.capture.actorId!==value.actorId||value.capture.createdAt!==value.at))ctx.addIssue({code:'custom',message:'The receipt capture must match the resulting card and actor.'});
 if(value.capture&&(command.kind==='create'||command.kind==='replace')&&canonicalPaperJSON(value.capture.parts)!==canonicalPaperJSON(command.parts))ctx.addIssue({code:'custom',message:'The receipt capture must retain the submitted source regions.'});
 if((value.submitted.kind==='create'||value.submitted.kind==='replace')!==!!value.capture)ctx.addIssue({code:'custom',message:'Create and replace receipts include their immutable capture.'});
});
export type PaperCardReceipt=z.infer<typeof paperCardReceiptSchema>;
export const paperSchemas={paperCards:paperCardSchema,paperCaptures:paperCaptureSchema,paperCardChanges:paperCardReceiptSchema};

/** Canonical object-key order, retaining array order and JSON's omission rules. */
export function canonicalPaperJSON(value:unknown):string{
 const normalized=JSON.parse(JSON.stringify(value));
 const order=(item:any):any=>Array.isArray(item)?item.map(order):item&&typeof item==='object'?Object.fromEntries(Object.keys(item).sort().map(key=>[key,order(item[key])])):item;
 return JSON.stringify(order(normalized));
}

function fail(message:string):never{throw new Error(message);}
function validateCommand(command:PaperCardCommand):PaperCardCommand{
 const parsed=paperCardCommandSchema.safeParse(command);
 if(!parsed.success)fail('Review the paper-card command fields.');
 return parsed.data;
}
function validateBefore(before:PaperCard|null,command:PaperCardCommand):void{
 if(command.kind==='create'){
  if(before!==null)fail('This paper card already exists.');
  if(command.expectedRevision!==0)fail('A new paper card must start at revision zero.');
  return;
 }
 if(!before||before.id!==command.cardId)fail('The paper card was not found.');
 if(before.status==='duplicate')fail('A duplicate paper card cannot be changed.');
 if(before.revision!==command.expectedRevision)fail('The paper card has changed. Reload it before retrying.');
}
function nextCard(before:PaperCard|null,changes:Partial<PaperCard>,actorId:string,at:string):PaperCard{
 const value=before?{...before,...changes,revision:before.revision+1,updatedBy:actorId,updatedAt:at}:{...changes,revision:1,actorId,createdAt:at,updatedBy:actorId,updatedAt:at};
 const parsed=paperCardSchema.safeParse(value);
 if(!parsed.success)fail('The paper-card change is invalid.');
 return parsed.data;
}
function captureFor(card:PaperCard,parts:CardExtract[],actorId:string,at:string,replacesCaptureId?:string):PaperCapture{
 const parsed=paperCaptureSchema.safeParse({id:card.captureId,cardId:card.id,eventId:card.eventId,roundId:card.roundId,parts,replacesCaptureId,actorId,createdAt:at});
 if(!parsed.success)fail('The paper capture is invalid.');
 return parsed.data;
}
function bindingsCompatible(a:PaperCard,b:PaperCard):boolean{
 return a.entryId===b.entryId&&a.slot===b.slot&&a.keeperId===b.keeperId;
}
/** Apply a validated command to one card. Server code remains responsible for caller authority and history/graph checks. */
export function applyPaperCardCommand(command:PaperCardCommand,before:PaperCard|null,actorId:string,at:string,target?:PaperCard):{card:PaperCard;capture?:PaperCapture}{
 const submitted=validateCommand(command);
 if(!key.safeParse(actorId).success||!z.iso.datetime().safeParse(at).success)fail('A paper-card actor and timestamp are required.');
 validateBefore(before,submitted);
 if(submitted.kind==='create'){
  const card=nextCard(null,{id:submitted.cardId,eventId:submitted.eventId,roundId:submitted.roundId,entryId:submitted.entryId,slot:submitted.slot,keeperId:submitted.keeperId,captureId:submitted.captureId,status:submitted.status},actorId,at);
  return {card,capture:captureFor(card,submitted.parts,actorId,at)};
 }
 if(!before)fail('The paper card was not found.');
 if(submitted.kind==='replace'){
  if(submitted.captureId===before.captureId)fail('A replacement must create a new immutable capture identity.');
  const card=nextCard(before,{captureId:submitted.captureId,status:submitted.status},actorId,at);
  return {card,capture:captureFor(card,submitted.parts,actorId,at,before.captureId)};
 }
 if(submitted.kind==='associate')return {card:nextCard(before,{entryId:submitted.entryId,slot:submitted.slot,keeperId:submitted.keeperId},actorId,at)};
 if(submitted.kind==='review')return {card:nextCard(before,{status:submitted.status,duplicateOf:undefined},actorId,at)};
 if(!target||target.id!==submitted.targetCardId||target.revision!==submitted.targetRevision||target.status==='duplicate'||target.status==='excluded'||target.eventId!==before.eventId||target.roundId!==before.roundId||!bindingsCompatible(before,target))fail('Choose a current, compatible paper card in the same event and round.');
 if(target.id===before.id)fail('A paper card cannot duplicate itself.');
 return {card:nextCard(before,{status:'duplicate',duplicateOf:{cardId:target.id,revision:target.revision}},actorId,at)};
}
