import {z} from 'zod';

const key=z.string().trim().min(1).max(200);
const version=z.number().int().nonnegative().safe();
const positive=z.number().int().positive().safe();
export const orderScopeSchema=z.object({eventId:key,roundId:key,entryId:key,keeperId:key,slot:z.enum(['A','B']),source:z.enum(['digital','paper'])}).strict();
export type OrderScope=z.infer<typeof orderScopeSchema>;
/** The exact declaration selected when an end was first captured. */
export const orderDeclarationRefSchema=z.object({recordId:key,declarationId:z.uuid()}).strict();
export type OrderDeclarationRef=z.infer<typeof orderDeclarationRefSchema>;
export function sameOrderDeclarationRef(a:OrderDeclarationRef|undefined,b:OrderDeclarationRef|undefined):boolean{
 return a===undefined?b===undefined:!!b&&a.recordId===b.recordId&&a.declarationId===b.declarationId;
}
export const orderPreferenceSchema=z.object({id:key,keeperId:key,archerId:key,revision:positive,enabled:z.boolean(),actorId:key,at:z.iso.datetime(),commandId:z.uuid()}).strict();
export type OrderPreference=z.infer<typeof orderPreferenceSchema>;
export const orderDeclarationSchema=z.object({id:z.uuid(),revision:positive,firstEnd:positive.max(1000),enabled:z.boolean(),actorId:key,at:z.iso.datetime(),kind:z.enum(['initial','change']),commandId:z.uuid().optional(),preference:z.object({id:key,revision:positive,enabled:z.boolean()}).strict().optional()}).strict();
export type OrderDeclaration=z.infer<typeof orderDeclarationSchema>;
export const orderRecordSchema=orderScopeSchema.extend({id:key,revision:positive,history:z.array(orderDeclarationSchema).min(1).max(1000)}).strict().superRefine((value,ctx)=>{
 const bad=(message:string)=>ctx.addIssue({code:'custom',message});
 if(!value.history.length){bad('Retain the initial round declaration.');return;}
 if(value.revision!==value.history.length||value.history[0].kind!=='initial'||value.history[0].firstEnd!==1)bad('Retain the initial round declaration and contiguous revisions.');
 if(value.source==='paper'&&value.history[0].enabled)bad('Paper starts with unknown shooting order until its source is explicitly reviewed.');
 if(new Set(value.history.map(item=>item.id)).size!==value.history.length)bad('Declaration identities must be unique.');
 value.history.forEach((item,index)=>{
  if(item.revision!==index+1||index>0&&(item.kind!=='change'||!item.commandId||item.id!==item.commandId||item.firstEnd<value.history[index-1].firstEnd||item.preference))bad('Changes append with a first affected end and their own command.');
  if(item.preference&&(value.source!=='digital'||item.enabled!==item.preference.enabled))bad('Only a digital initial declaration can snapshot its keeper preference.');
 });
});
export type OrderRecord=z.infer<typeof orderRecordSchema>;
export const orderSettingsCommandSchema=z.object({commandId:z.uuid(),siteId:key,generation:positive,grantId:key,entryId:key,preference:z.object({expectedVersion:version,enabled:z.boolean()}).strict().optional(),round:z.object({expectedVersion:version,firstEnd:positive.max(1000),enabled:z.boolean()}).strict().optional()}).strict().refine(value=>!!value.preference||!!value.round,'Choose a future preference or a current-round change.');
export type OrderSettingsCommand=z.infer<typeof orderSettingsCommandSchema>;
export const orderSettingsReceiptSchema=z.object({id:z.uuid(),siteId:key,generation:positive,actorId:key,at:z.iso.datetime(),requestHash:z.string().regex(/^[a-f0-9]{64}$/),submitted:orderSettingsCommandSchema,preference:orderPreferenceSchema.optional(),record:orderRecordSchema.optional()}).strict().superRefine((value,ctx)=>{
 const bad=()=>ctx.addIssue({code:'custom',message:'The receipt must retain this exact command and its resulting versions.'});
 if(value.id!==value.submitted.commandId||value.siteId!==value.submitted.siteId||value.generation!==value.submitted.generation||!!value.preference!==!!value.submitted.preference||!!value.record!==!!value.submitted.round)bad();
 if(value.preference&&value.submitted.preference&&(value.preference.revision!==value.submitted.preference.expectedVersion+1||value.preference.enabled!==value.submitted.preference.enabled||value.preference.commandId!==value.id||value.preference.actorId!==value.actorId||value.preference.at!==value.at))bad();
 if(value.record&&value.submitted.round){const last=value.record.history.at(-1);if(!last||value.record.revision!==value.submitted.round.expectedVersion+1||last.commandId!==value.id||last.firstEnd!==value.submitted.round.firstEnd||last.enabled!==value.submitted.round.enabled||last.actorId!==value.actorId||last.at!==value.at)bad();}
});
export type OrderSettingsReceipt=z.infer<typeof orderSettingsReceiptSchema>;
export const orderSchemas={orderPreferences:orderPreferenceSchema,orderRecords:orderRecordSchema,orderChanges:orderSettingsReceiptSchema};

export const orderScopeKey=(scope:OrderScope)=>JSON.stringify([scope.eventId,scope.roundId,scope.entryId,scope.keeperId,scope.slot,scope.source]);
export const orderPreferenceKey=(scope:Pick<OrderPreference,'keeperId'|'archerId'>)=>JSON.stringify([scope.keeperId,scope.archerId]);
/** A view of a round's defaults, never a replacement for an existing score's captured declaration. */
export function orderDeclarationAt(record:OrderRecord|undefined,end:number):OrderDeclaration|undefined {
 if(!record||!Number.isInteger(end)||end<1)return undefined;
 for(let index=record.history.length-1;index>=0;index--)if(record.history[index].firstEnd<=end)return record.history[index];
 return undefined;
}
export function canonicalOrderJSON(value:unknown):string{return JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);}
