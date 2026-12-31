import {z} from 'zod';
import {isClassificationDate,validateFieldDefinition,type FieldDefinition} from '../domain/classification';

const key=z.string().min(1).max(200).refine(value=>value.trim()===value,'Stable identities cannot have surrounding whitespace.');
const text=z.string().min(1).max(200).refine(value=>value.trim()===value);
const version=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const date=z.string().refine(isClassificationDate,'A valid calendar date is required.');
const primitive=z.union([z.string().max(1000),z.number().finite().min(-1e12).max(1e12),z.boolean()]);
const definitionRef=z.object({id:key,version}).strict();
const setup=z.object({bow:text.optional(),distance:z.number().finite().positive().max(1000).optional(),unit:z.enum(['m','yd']).optional(),face:text.optional()}).strict();
const capturedSetup=z.object({bow:text,distance:z.number().finite().nonnegative().max(1000),unit:z.enum(['m','yd']),face:text}).strict();

export const fieldDefinitionSchema=z.object({
  id:key,version,name:text,description:z.string().max(2000),type:z.enum(['text','number','boolean','date','choice']),
  options:z.array(z.object({id:key,label:text}).strict()).max(100),scope:z.enum(['site','club']),clubId:key.optional(),placement:z.enum(['profile','entry','both']),
  editors:z.array(z.enum(['admin','coach','guardian'])).min(1).max(3),effectiveFrom:date.optional(),effectiveUntil:date.optional(),
}).strict().superRefine((field,context)=>{for(const message of validateFieldDefinition(field as FieldDefinition))context.addIssue({code:'custom',message});});

export const profileFieldValueSchema=z.object({id:key,personId:key,fieldId:key,fieldVersion:version,value:primitive.nullable(),actorId:key,at:z.iso.datetime()}).strict();

const condition=z.object({bindingId:key,op:z.enum(['eq','in','gte','lte','age-gte','age-lte']),value:z.union([primitive,z.array(primitive).min(1).max(100)])}).strict();
const binding=z.object({
  id:key.refine(value=>value!=='$bow','The bow binding is reserved.'),label:text,fieldId:key,fieldVersion:version,
  source:z.object({fieldId:key,fieldVersion:version}).strict().optional(),valueMap:z.record(key,key).refine(value=>Object.keys(value).length<=100).optional(),
}).strict();
const node=z.object({id:key,parentId:key.nullable(),label:text,order:z.number().int().min(0).max(10000),conditions:z.array(condition).max(100),setup:setup.optional()}).strict();

export const classificationSchemeSchema=z.object({id:key,version,eventId:key.optional(),name:text,referenceDate:date,bindings:z.array(binding).max(100),nodes:z.array(node).min(1).max(500),defaults:setup.optional(),sourceTemplate:definitionRef.optional()}).strict().superRefine((scheme,context)=>{
  if(new Set(scheme.bindings.map(binding=>binding.id)).size!==scheme.bindings.length)context.addIssue({code:'custom',message:'Event field identities must be distinct.'});
  if(new Set(scheme.nodes.map(node=>node.id)).size!==scheme.nodes.length)context.addIssue({code:'custom',message:'Division identities must be distinct.'});
  const nodes=new Map(scheme.nodes.map(node=>[node.id,node]));
  for(const node of scheme.nodes){
    const seen=new Set<string>();let current:string|null=node.id;
    while(current!==null){
      if(seen.has(current)||seen.size>=20||!nodes.has(current)){context.addIssue({code:'custom',message:'The division hierarchy has a missing parent, cycle or more than 20 levels.'});break;}
      seen.add(current);current=nodes.get(current)!.parentId;
    }
  }
});

const capturedValue=z.object({
  bindingId:key,fieldId:key,fieldVersion:version,value:primitive.nullable(),source:z.enum(['profile','entry']),
  sourceValueId:key.optional(),sourceFieldId:key.optional(),sourceFieldVersion:version.optional(),sourceValueVersion:version.optional(),capturedAt:z.iso.datetime(),
}).strict();
const ranking=z.object({entryId:key,division:z.string().max(4200),divisionKey:z.string().max(1000),rank:z.number().int().positive().nullable(),total:z.number().finite(),status:text}).strict();
export const classificationAssignmentSchema=z.object({
  id:key,eventId:key,roundId:key,entryId:key,scheme:definitionRef,sequence:version,previousId:key.optional(),divisionId:key.nullable(),path:z.array(text).max(20),
  status:z.enum(['eligible','ineligible','unknown','conflict']),issues:z.array(z.string().min(1).max(2000)).max(1000),values:z.array(capturedValue).max(100),setup:capturedSetup,
  actorId:key,at:z.iso.datetime(),reason:z.string().trim().min(1).max(2000),requestHash:key,
  impact:z.object({before:z.array(ranking).max(1000),after:z.array(ranking).max(1000),publishedSnapshotId:key.optional()}).strict().optional(),
}).strict().superRefine((assignment,context)=>{
  if(assignment.sequence===1?assignment.previousId!==undefined:assignment.previousId===undefined)context.addIssue({code:'custom',message:'Classification corrections must identify their predecessor; the original cannot have one.'});
  if(assignment.status==='eligible'?!assignment.divisionId||!assignment.path.length||!!assignment.issues.length:assignment.divisionId!==null||!!assignment.path.length)context.addIssue({code:'custom',message:'Only an eligible classification has an assigned division and full path.'});
  if(new Set(assignment.values.map(value=>value.bindingId)).size!==assignment.values.length)context.addIssue({code:'custom',message:'Each captured event field has one value.'});
});
