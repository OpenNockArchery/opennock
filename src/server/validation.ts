import {eventHostSchema,eventAuthoritySchema,eventRegistrationSchema} from './event-management-schema';
import {clubSchema,clubMembershipSchema,clubAuthoritySchema} from './clubs-schema';
import {audienceSettingsSchema,audienceCommandSchema} from './audiences-schema';
import { z } from 'zod';
import {cohortSchema} from './cohort-metadata-schema';
import {cohortMembershipSchema,comparisonViewSchema} from './cohorts-schema';
import {reviewSettingsSchema} from './review-settings-schema';
import {noteSchema,goalSchema,activityDeclarationSchema,goalEvidenceSchema} from './coaching-schema';

import {fieldDefinitionSchema,profileFieldValueSchema,classificationSchemeSchema,classificationAssignmentSchema} from './classification-schema';
import {PUBLICATION_PART_MAX_BYTES,PUBLICATION_MANIFEST_MAX_BYTES} from '../domain/publications';
import {cardExtractSchema,cardPartSchema} from '../domain/card-extract';
import {photoContextSchema} from '../domain/photo-evidence';
import {orderDeclarationRefSchema} from '../domain/shooting-order';
import {evidencePageSchema} from '../domain/evidence-pages';
import {eventHoldSchema} from '../domain/event-hold';
import {areaConflict,areasCurrent,reviewAreas,withdrawalSchema} from '../domain/card-areas';
import {MAX_ARROWS_PER_END,type Evidence} from '../domain/types';

function validSplitSource(item:Evidence){
 const split=item.pages.filter(p=>p.status==='split');
 return !split.length||item.kind==='scorecard'&&!item.extract&&!item.deletion&&item.entryId===null&&
  item.pageCount===item.pages.length&&new Set(item.pages.map(p=>p.page)).size===item.pageCount&&
  item.pages.every(p=>p.page>=1&&p.page<=item.pageCount)&&split.every(p=>p.entryId===undefined);
}

/** Review and restore use exactly the same source and scope checks. A crop
 * can predate other page reviews, but cannot be from a future source version
 * or from another upload of the same bytes. */
export function splitReviewIssue(previous:Evidence|undefined,item:Evidence,priorVersion:number,copies:Iterable<Evidence>,entries:ReadonlyMap<string,string>,historical=false){
 const split=item.pages.filter(p=>p.status==='split');
 if(previous?.pages.some(p=>p.status==='split'&&!split.some(page=>page.page===p.page)))return 'Keep separated pages with their card copies.';
 if(!split.length)return;
 if(!previous||previous.kind!=='scorecard'||previous.extract||previous.deletion||previous.pageCount!==item.pageCount||
    previous.id!==item.id||previous.hash!==item.hash||!validSplitSource(item))return 'Leave the shared file and separated pages unassigned.';
 if(item.slot!==previous.slot)return 'Keep the original paper record for separated pages.';
 const files=[...copies].filter(copy=>copy.extract?.originalId===item.id);
 for(const page of split){
  const number=page.page,active=reviewAreas(item,number,files);
  const cards=new Map(active.filter(file=>file.extract!.originalVersion<=priorVersion&&entries.get(file.entryId!)===item.eventId)
   .map(file=>[file.hash,file.entryId]));
  if(new Set(cards.values()).size<2)return 'Save card copies for at least two entries on page '+number+'.';
  // Old journals retain the original two-archer review. A new approval must
  // name every current copy, even when the total has not changed.
  if(historical&&!page.areas&&!previous.pages.find(p=>p.page===number)?.areas)continue;
  if(!areasCurrent(page,active)||cards.size!==active.length)return 'The copies on page '+number+' changed. Check each area again.';
  const issue=areaConflict(active);
  if(issue)return issue;
 }
}

const key = z.string().min(1).max(200);
const text = z.string().trim().min(1).max(200);
const nullableKey = key.nullable();
const integer = z.number().int().nonnegative();
const slot = z.enum(['A', 'B']);
const policy = z.enum(['single', 'double']);
const role = z.enum(['admin', 'scorer', 'coach', 'participant']);
const stringFields = z.record(z.string().max(100), z.string().max(1000));
export const visitSchema=z.object({id:key,eventId:key,roundId:key.optional(),entryId:key,groupId:nullableKey,laneId:nullableKey,firstEnd:z.number().int().positive(),lastEnd:integer.nullable(),distance:z.number().finite().nonnegative().max(1000),unit:z.enum(['m','yd']),face:text,at:z.iso.datetime(),actorId:key,kind:z.enum(['assignment','visit']).optional(),supersededAt:z.iso.datetime().optional(),sequence:z.number().int().positive().optional(),previousVisitId:key.optional(),movementId:key.optional(),reason:z.string().trim().min(1).max(2000).optional(),setup:z.object({bow:text,division:z.string().trim().max(200),archerNumber:text}).optional()});
export const movementSchema=z.object({id:key,eventId:key,roundId:key,firstEnd:z.number().int().positive(),kind:z.enum(['group-move','entry-assignment','entry-setup']),groupId:nullableKey.optional(),entryId:key.optional(),laneId:nullableKey,reason:z.string().trim().min(1).max(2000),actorId:key,at:z.iso.datetime(),visitIds:z.array(key).min(1).max(1000),warnings:z.array(z.string().max(2000)).max(1000),requestHash:key});
export const roundSchema=z.object({classificationPolicy:z.object({id:key,version:z.number().int().positive()}).optional(),id:key,eventId:key,name:text,ordinal:z.number().int().positive(),presetId:key,presetVersion:z.number().int().positive(),status:z.enum(['draft','open','closed']),sealedAt:z.iso.datetime().optional(),closedAt:z.iso.datetime().optional(),legacyCaptureAmbiguous:z.boolean().optional(),publication:z.object({at:z.iso.datetime(),actorId:key,revision:integer,snapshotId:key}).optional(),policyDeclarations:z.array(z.object({id:key,policy,kind:z.enum(['initial','override','ruling']),effectiveAt:z.iso.datetime(),actorId:key,reason:z.string().trim().min(1).max(2000).optional(),scope:z.literal('whole-round')})).min(1).max(1000)}).refine(r=>r.policyDeclarations[0].kind==='initial'&&new Set(r.policyDeclarations.map(d=>d.id)).size===r.policyDeclarations.length&&r.policyDeclarations.slice(1).every(d=>d.kind!=='initial'&&!!d.reason),'Policy history must retain its initial declaration and reasoned changes.');
export const evidenceSchema=z.object({
 pauseSharing:z.object({reason:z.literal('wrong-archer'),actorId:key,at:z.iso.datetime(),originalVersion:z.number().int().positive().safe()}).strict().optional(),
 sharingPaused:z.never().optional(),
 restoredPageVersions:z.object({from:z.number().int().positive(),through:z.number().int().positive()}).strict().optional(),id:key,name:z.string().trim().min(1).max(200),mimeType:z.string().min(1).max(100),bytes:z.number().int().positive().max(10_500_000),hash:z.string().regex(/^[a-f0-9]{64}$/),eventId:key,roundId:key.optional(),entryId:nullableKey,slot:slot.nullable(),kind:z.enum(['scorecard','photo']),extract:cardExtractSchema.optional(),cardPart:cardPartSchema.optional(),withdrawal:withdrawalSchema.optional(),photoContext:photoContextSchema.optional(),deletion:z.object({id:key,requestedAt:z.iso.datetime(),deletedAt:z.iso.datetime().optional()}).strict().optional(),objectKey:z.string().min(1).max(500).optional(),pageCount:integer.max(200),pages:z.array(evidencePageSchema).max(200),createdAt:z.iso.datetime(),expiresAt:z.iso.datetime().nullable(),hold:z.boolean(),keep:z.boolean(),jobStatus:z.enum(['received','review','complete','failed']),actorId:key}).refine(file=>!file.cardPart||file.kind==='scorecard'&&!!file.entryId&&!!file.slot&&!!file.extract&&!file.photoContext)
 .refine(file=>!file.withdrawal||!!file.extract&&file.kind==='scorecard'&&!file.deletion)
 .refine(file=>!file.pauseSharing||file.kind==='scorecard'&&!file.extract&&!file.deletion&&!file.photoContext)
 .refine(validSplitSource,'A separated page must remain on an unassigned original scorecard.');
export const credentials = z.object({email: z.email().max(254).transform(s => s.toLowerCase()), password: z.string().min(12).max(128), name: text.optional()});
export const inviteInput = z.object({email: z.email().max(254).transform(s => s.toLowerCase()), name: text, roles: z.array(role).min(1).max(4)});
export const mark = z.object({id: key, symbol: z.string().min(1).max(20)});
const storedScoreMark=z.object({id:key,symbol:z.string().max(20)}).strict();
const writtenTotalRulingSchemaFields=z.object({id:key,scoreId:key,scoreRevision:z.number().int().positive(),actorId:key,at:z.iso.datetime(),reason:z.string().min(1).max(2000),presetId:key,presetVersion:z.number().int().positive(),writtenTotal:z.number().finite(),calculatedTotal:z.number().finite(),marks:z.array(mark.strict()).max(100)}).strict();
const writtenTotalRulingSchema=z.union([writtenTotalRulingSchemaFields.extend({evidenceId:key,evidencePage:z.number().int().positive()}),writtenTotalRulingSchemaFields.extend({source:z.literal('digital')})]);
const cardOrderSchema=z.object({
 scoreId:key,scoreRevision:z.number().int().positive(),actorId:key,at:z.iso.datetime(),
 evidenceId:key,evidencePage:z.number().int().positive(),evidenceVersion:z.number().int().positive(),
 marks:z.array(storedScoreMark).min(1).max(100)
}).strict();
const paperCheckSchema=z.object({
 id:z.uuid(),at:z.iso.datetime(),actorId:key,checkerName:text,paperRevision:z.number().int().min(2).safe(),
 otherId:key,otherRevision:z.number().int().positive().safe(),evidenceVersion:z.number().int().positive().safe()
}).strict();
export const scoreSchema=z.object({sortedImport:z.literal(true).optional(),paperCheck:paperCheckSchema.optional(),paperCardOrder:cardOrderSchema.optional(),id:key,eventId:key,roundId:key.optional(),policyDeclarationId:key.optional(),entryId:key,keeperId:key,keeperName:text,slot,end:z.number().int().min(1).max(1000),marks:z.array(storedScoreMark).max(100),revision:z.number().int().positive(),lastOperationId:key,orderKnown:z.boolean(),orderDeclaration:orderDeclarationRefSchema.optional(),outOfOrder:z.boolean(),source:z.enum(['digital','paper']),actorId:key,clientAt:z.iso.datetime(),receivedAt:z.iso.datetime(),laneVisitId:key.optional(),writtenTotal:z.number().finite().optional(),evidenceId:key.optional(),evidencePage:z.number().int().positive().optional(),writtenTotalRuling:writtenTotalRulingSchema.optional(),conflict:z.boolean().optional(),contextReview:z.object({expectedVisitId:nullableKey,reason:z.string().min(1).max(2000)}).strict().optional()}).strict();
export const operation = z.object({
  sortedImport:z.literal(true).optional(), id: key, siteId: key, generation: integer, deviceId: key, grantId: key, eventId: key, entryId: key,
  keeperId: key, slot, end: z.number().int().min(1).max(1000), baseRevision: integer,
  predecessorId: key.nullable(), marks: z.array(mark).max(100), orderKnown: z.boolean(), orderDeclaration:orderDeclarationRefSchema.optional(), outOfOrder: z.boolean(),
  kind: z.enum(['marks', 'undo', 'order','delete','sequence']), source: z.enum(['digital', 'paper']),
  clientAt: z.iso.datetime(), writtenTotal: z.number().finite().optional(), laneVisitId: key.optional(),
  evidenceId:key.optional(),evidencePage:z.number().int().positive().optional(),
  roundId:key.optional(),policyDeclarationId:key.optional(),
});
export const schemas = {
  people: z.object({id: key, name: text, externalId: key.optional(), source: key.optional(), bowTypes: z.array(text).max(20), fields: stringFields, coachIds: z.array(key).max(50), guardianIds: z.array(key).max(50)}),
  presets: z.object({id: key, name: text, version: z.number().int().positive(), ends: z.number().int().min(1).max(1000), arrowsPerEnd: z.number().int().min(1).max(MAX_ARROWS_PER_END), marks: z.array(z.object({symbol: text, points: z.number().finite(), tieOrder: z.number().finite()})).min(1).max(100), distance: z.number().nonnegative().max(1000), unit: z.enum(['m', 'yd']), face: text, recordPolicy: policy, openingEnds: integer, closingEnds: integer, lowShotThreshold: z.number().finite(), recoveryTrigger: z.number().finite(), recoveryTarget: z.number().finite(), recoveryAcrossEnds: z.boolean()}),
  events: z.object({hold:eventHoldSchema.optional(), allowSelfScoring:z.boolean().optional(), id: key, name: text, date: z.iso.date(), timezone: text, status: z.enum(['draft', 'active', 'review', 'published', 'closed']), presetId: key, presetVersion: z.number().int().positive(), recordPolicy: policy, participantLive: z.boolean(), spectatorLive: z.boolean(), venueLive: z.boolean(), spectatorIdentity: z.enum(['names', 'numbers']), venueIdentity: z.enum(['names', 'numbers']), checkIn: z.object({required:z.boolean(),checklist:z.array(z.object({id:key,label:text,required:z.boolean()})).max(50).refine(items=>new Set(items.map(item=>item.id)).size===items.length)}).optional(), publicToken: key.optional(), venueToken:key.optional(), audience:audienceSettingsSchema.optional(), audienceCommand:audienceCommandSchema.optional(), publication: z.object({at: z.iso.datetime(), actorId: key, revision: integer}).optional()}),
  entries: z.object({id: key, eventId: key, archerId: key, name: text, archerNumber: text, bow: text, division: z.string().trim().max(200), divisionAdded: z.literal(true).optional(), groupId: nullableKey, laneId: nullableKey, distance: z.number().nonnegative().max(1000), unit:z.enum(['m','yd']).optional(), face:text.optional(), status: z.enum(['accepted', 'withdrawn', 'dns', 'dnf', 'disqualified']), shootingOrder: z.boolean(), checkIn: z.object({arrived: z.boolean(), arrowsBrought: integer, ready: z.boolean(), notes: z.string().max(2000), actorId: key, at: z.iso.datetime(), bow:text.optional(), checks:z.record(key,z.boolean()).optional(), needsReview:z.boolean().optional()}).optional()}),
  groups: z.object({id: key, eventId: key, name: text, laneId: nullableKey, entryIds: z.array(key).max(1000)}),
  lanes: z.object({id: key, name: text, distance: z.number().nonnegative().max(1000), unit: z.enum(['m', 'yd']), face: text}),
  grants: z.object({selfScoring:z.literal(true).optional(), id: key, userId: key, keeperId: key, keeperName: text, mode:z.enum(['digital','paper']).optional(), actions:z.array(z.enum(['score','check-in','assign-lane','correct'])).min(1).max(4).refine(actions=>new Set(actions).size===actions.length).optional(), eventId: key, entryIds: z.array(key).min(1).max(1000), slot, expiresAt: z.iso.datetime(), revoked: z.boolean(),roundId:key.optional(),policyDeclarationId:key.optional()}),
  cohorts: cohortSchema,
  evidence: evidenceSchema,
};
export type Collection = keyof typeof schemas;
export const collections = ['paperCards','paperCaptures','paperCardChanges','orderPreferences','orderRecords','orderChanges','eventHosts','eventAuthorities','eventRegistrations','clubs','clubMemberships','clubAuthorities','cohortMemberships','comparisonViews','reviewSettings','activityDeclarations','goalEvidence','fieldDefinitions','profileFieldValues','classificationSchemes','classificationAssignments','people','presets','events','rounds','entries','arrivals','groups','lanes','laneVisits','movements','grants','scores','notes','goals','cohorts','evidence','identities','publications','publicationParts','rosterImports','scoreDecisions'] as const;
export function aggregateKey(collection: string, item: {id: string; version?: number}): string { return ['presets','fieldDefinitions','classificationSchemes'].includes(collection) ? `${item.id}@${item.version}` : item.id; }

export const classificationSchemas={fieldDefinitions:fieldDefinitionSchema,profileFieldValues:profileFieldValueSchema,classificationSchemes:classificationSchemeSchema,classificationAssignments:classificationAssignmentSchema};

export const coachingSchemas={notes:noteSchema,goals:goalSchema,activityDeclarations:activityDeclarationSchema,goalEvidence:goalEvidenceSchema};

export const cohortSchemas={cohorts:cohortSchema,cohortMemberships:cohortMembershipSchema,comparisonViews:comparisonViewSchema,reviewSettings:reviewSettingsSchema};

export const clubSchemas={clubs:clubSchema,clubMemberships:clubMembershipSchema,clubAuthorities:clubAuthoritySchema};

export const eventManagementSchemas={eventHosts:eventHostSchema,eventAuthorities:eventAuthoritySchema,eventRegistrations:eventRegistrationSchema};

const frozenEntry=schemas.entries.extend({checkIn:schemas.entries.shape.checkIn.unwrap().strict().optional()}).strict();
const standingEntry=frozenEntry.extend({bow:z.string().max(200),division:z.string().max(4200)});
const frozenVisit=visitSchema.extend({setup:visitSchema.shape.setup.unwrap().strict().optional()}).strict();
const frozenScore=scoreSchema;
const comparison=z.object({status:z.enum(['awaiting','agreed','disputed','invalid']),scoreAgrees:z.boolean().nullable(),orderAgrees:z.boolean().nullable(),reasons:z.array(z.string().max(4000)).max(1000)}).strict();
const endResult=z.object({end:z.number().int().min(1).max(1000),score:frozenScore.optional(),partner:frozenScore.optional(),total:z.number().finite(),complete:z.boolean(),received:z.boolean(),valid:z.boolean(),comparison,errors:z.array(z.string().max(4000)).max(1000)}).strict();
const standingShape={entryId:key,total:z.number().finite(),completeEnds:integer.max(1000),receivedEnds:integer.max(1000),status:z.enum(['unscored','partial','awaiting','disputed','valid','invalid']),xCount:integer,topRingCount:integer,missCount:integer,entry:standingEntry,rank:z.number().int().positive().nullable(),gap:z.number().finite().nonnegative().nullable(),tied:z.boolean(),contextStatus:z.enum(['unchecked','known','mixed','unknown','review']),contextReason:z.string().max(4000).nullable(),divisionKey:z.string().max(1000),classificationStatus:z.enum(['legacy','eligible','ineligible','unknown','conflict'])};
export const publicationSummarySchema=z.object({...standingShape,visibility:z.object({withheld:z.boolean(),knownMarks:z.boolean(),lastRecordedEnd:z.number().int().min(1).max(1000).nullable(),lastEndStatus:z.enum(['valid','awaiting','disputed','invalid']).nullable(),lastReceivedAt:z.iso.datetime().nullable()}).strict()}).strict();
const frozenPolicy=roundSchema.shape.policyDeclarations.element.strict();
const frozenRound=roundSchema.safeExtend({classificationPolicy:roundSchema.shape.classificationPolicy.unwrap().strict().optional(),publication:roundSchema.shape.publication.unwrap().strict().optional(),policyDeclarations:z.array(frozenPolicy).min(1).max(1000)}).strict();
const frozenPreset=schemas.presets.extend({marks:z.array(schemas.presets.shape.marks.element.strict()).min(1).max(100)}).strict();
export const publicationPartSchema=z.object({schemaVersion:z.literal(1),id:key,publicationId:key,eventId:key,roundId:key,entryId:key,sourceRevision:integer,entry:frozenEntry,scores:z.array(frozenScore).max(4000),laneVisits:z.array(frozenVisit).max(4000),classificationAssignments:z.array(classificationAssignmentSchema).max(1000),result:z.object({...standingShape,ends:z.array(endResult).max(1000)}).strict()}).strict().refine(value=>new TextEncoder().encode(JSON.stringify(value)).byteLength<=PUBLICATION_PART_MAX_BYTES,'Publication evidence part exceeds its byte budget.');
export const publicationV2Schema=z.object({schemaVersion:z.literal(2),evaluatorVersion:z.literal(1),id:key,eventId:key,roundId:key,at:z.iso.datetime(),actorId:key,sourceRevision:integer,round:frozenRound,policyDeclarations:z.array(frozenPolicy).min(1).max(1000),preset:frozenPreset,results:z.array(publicationSummarySchema).max(2000),parts:z.array(z.object({id:key,entryId:key,hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).max(2000)}).strict().refine(value=>new TextEncoder().encode(JSON.stringify(value)).byteLength<=PUBLICATION_MANIFEST_MAX_BYTES,'Publication manifest exceeds its byte budget.');
export const publicationSchemas={publicationParts:publicationPartSchema};
