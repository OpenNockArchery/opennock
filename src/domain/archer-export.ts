import {z} from 'zod';
import {HOLD_STATES} from './event-hold';
import {quickValues} from './quick-practice';

export const ARCHER_EXPORT_FORMAT='opennock-archer';
const id=z.string().min(1).max(500),text=z.string().max(20_000),count=z.number().int().nonnegative().safe();
const amount=z.number().finite(),unit=z.enum(['m','yd']);
/** Where a record came from. The same site and ID is the same record, and the
 * higher version is the newer copy. A result also needs its round. */
const ref=z.object({site:id,id,version:count}).strict();
const archerEvent=z.object({
 ref,name:text,date:text,timezone:text,
 hold:z.object({state:z.enum(HOLD_STATES),note:text.optional(),newDate:text.optional()}).strict().nullable(),
}).strict();
const archerEnd=z.object({
 ref,end:z.number().int().positive(),record:z.enum(['A','B']),
 /** As entered. "" is blank, "?" can’t be read and "M" is a miss. None of them means zero points except "M". */
 arrows:z.array(z.string().max(20)).max(100),
 order:z.enum(['shot','sorted','unknown']),
 /** Null when no arrow in the end can be read. */
 total:amount.nullable(),complete:z.boolean(),source:z.enum(['digital','paper','import']),
 /** Never a name. The scorer is often another archer. */
 scorekeeper:z.enum(['archer','other']),receivedAt:text,
}).strict();
const archerResult=z.object({
 ref:ref.extend({round:id}).strict(),event:id,
 round:z.object({name:text,number:z.number().int()}).strict(),
 entry:z.object({status:z.enum(['accepted','withdrawn','dns','dnf','disqualified']),archerNumber:text}).strict(),
 bow:text,division:text,distance:amount.nullable(),unit,face:text,
 /** Set when the ends don’t share one known setup. */
 setupNote:text.nullable(),
 format:z.object({name:text,version:count,ends:count,arrowsPerEnd:count,
  records:z.enum(['single','double']),marks:z.array(z.object({symbol:z.string().max(20),points:amount}).strict()).max(200)}).strict(),
 status:z.enum(['official','unofficial','incomplete','awaiting-check']),
 /** Added up from the ends below. Null when no arrow can be read or a check hasn’t finished. */
 total:amount.nullable(),
 official:z.object({total:amount,place:z.number().int().positive().nullable(),tied:z.boolean(),of:z.number().int().positive().nullable(),publishedAt:text.nullable()}).strict().nullable(),
 ends:z.array(archerEnd).max(2000),
}).strict();
const archerGoal=z.object({
 ref,type:z.enum(['score','activity','process']),target:amount,unit:text.nullable(),startsOn:text.nullable(),due:text,text,
 bow:text.nullable(),distance:amount.nullable(),distanceUnit:unit.nullable(),
}).strict();
const archerNote=z.object({
 ref,event:id,round:id,entry:id,end:z.number().int().positive().nullable(),kind:text.nullable(),text,createdAt:text,updatedAt:text,
}).strict();
const archerPractice=z.object({
 ref,unofficial:z.literal(true),finished:z.boolean(),
 /** Kept separately after two devices changed the same practice. */
 copy:z.boolean(),name:text,shotAt:text,distance:amount.nullable(),unit,arrowsPerEnd:z.number().int().positive(),
 ends:z.array(z.array(z.enum(quickValues)).max(12)).min(1).max(100),total:amount,arrows:count,
}).strict();
const archerScorecard=z.object({
 ref,event:id,round:id,entry:id,record:z.enum(['A','B']),
 pages:z.array(z.object({id,page:z.number().int().positive()}).strict()).min(1).max(200),
 /** Ties the pages of one card together while they are downloaded. */
 set:text.nullable(),
 /** Paths inside the ZIP. Empty until the browser saves each picture. */
 files:z.array(z.string().max(400)).max(200),
}).strict();
export const archerExportSchema=z.object({
 format:z.literal(ARCHER_EXPORT_FORMAT),version:z.literal(1),savedAt:z.iso.datetime(),
 /** A club imported to a new site gets a new site ID and keeps its record IDs.
  * Earlier IDs are newest first. */
 site:z.object({id,previousIds:z.array(id)}).strict(),
 archer:z.object({ref:ref.nullable(),self:z.boolean(),name:text,bows:z.array(text),clubs:z.array(z.object({ref,name:text}).strict())}).strict(),
 events:z.array(archerEvent),results:z.array(archerResult),goals:z.array(archerGoal),notes:z.array(archerNote),
 practice:z.array(archerPractice),
 /** Practice sessions without a row marked as this archer’s own. */
 practiceLeftOut:count,
 scorecards:z.array(archerScorecard),
}).strict();
export type ArcherExport=z.infer<typeof archerExportSchema>;
export type ArcherResult=ArcherExport['results'][number];

export const archerChoicesSchema=z.object({
 /** The first choice is always the signed-in person. Its person is null. */
 archers:z.array(z.object({person:id.nullable(),name:text}).strict()).min(1),
}).strict();
export type ArcherChoices=z.infer<typeof archerChoicesSchema>;
