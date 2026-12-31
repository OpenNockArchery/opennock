import {z} from 'zod';
const key=z.string().trim().min(1).max(200);
export const audienceSettingsSchema=z.object({spectatorSharing:z.boolean(),venueSharing:z.boolean(),participantPublished:z.boolean(),spectatorPublished:z.boolean(),venuePublished:z.boolean(),pageSize:z.number().int().min(1).max(50),dwellSeconds:z.number().int().min(3).max(120),reducedMotion:z.boolean(),venueArrows:z.boolean().optional()}).strict();
export const audienceCommandSchema=z.object({id:key,actorId:key,requestHash:z.string().regex(/^[0-9a-f]{64}$/)}).strict();
const guard={commandId:key,expectedVersion:z.number().int().nonnegative(),reason:z.string().trim().min(1).max(2000)};
export const audienceUpdateSchema=z.object({...guard,participantLive:z.boolean(),spectatorLive:z.boolean(),venueLive:z.boolean(),spectatorIdentity:z.enum(['names','numbers']),venueIdentity:z.enum(['names','numbers']),settings:audienceSettingsSchema}).strict();
export const audienceLinkSchema=z.object({...guard,audience:z.enum(['spectator','venue']),action:z.enum(['replace','revoke'])}).strict();
