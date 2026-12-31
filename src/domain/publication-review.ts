import {z} from 'zod';
import {isClubKey} from './clubs';
const key=z.string().refine(isClubKey),integer=z.number().int().nonnegative().safe();
export const startPublicationReviewSchema=z.object({reviewId:z.uuid(),expectedGeneration:integer.positive(),roundId:key,expectedVersion:integer}).strict();
export const advancePublicationReviewSchema=z.object({expectedGeneration:integer.positive(),after:key.nullable()}).strict();
export const reviewedPublicationInputSchema=z.object({reviewId:z.uuid(),roundId:key,expectedVersion:integer,sourceRevision:integer,digest:z.string().regex(/^[a-f0-9]{64}$/),reason:z.string().trim().min(1).max(2000)}).strict();
export const publicationReviewViewSchema=z.object({siteId:key,generation:integer.positive(),revision:integer,eventId:key,roundId:key,reviewId:z.uuid(),status:z.enum(['building','ready','published','stale','checking-access']),after:key.nullable(),preview:z.object({ready:z.boolean(),accepted:integer,unresolved:integer,reason:z.string().nullable(),sourceRevision:integer,roundVersion:integer,digest:z.string().regex(/^[a-f0-9]{64}$/)}).strict().nullable()}).strict();
export type PublicationReviewView=z.infer<typeof publicationReviewViewSchema>;
export type ReviewedPublicationInput=z.infer<typeof reviewedPublicationInputSchema>;
