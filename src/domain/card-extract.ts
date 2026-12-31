import {z} from 'zod';

export const CARD_EXTRACT_MAX_PIXELS=2_000_000;
export const CARD_PAGE_MAX_PIXELS=4_000_000;
const dimension=z.number().int().min(1).max(4096);
/** Coordinates are in the rendered source page, with the origin at top left. */
export const cardExtractSchema=z.object({
 originalId:z.string().min(1).max(200),originalHash:z.string().regex(/^[a-f0-9]{64}$/),originalVersion:z.number().int().positive(),
 page:z.number().int().min(1).max(200),rotation:z.union([z.literal(0),z.literal(90),z.literal(180),z.literal(270)]).default(0),sourceWidth:dimension,sourceHeight:dimension,
 x:z.number().int().nonnegative(),y:z.number().int().nonnegative(),width:dimension,height:dimension,
}).strict().refine(value=>value.sourceWidth*value.sourceHeight<=CARD_PAGE_MAX_PIXELS&&value.width*value.height<=CARD_EXTRACT_MAX_PIXELS&&value.x+value.width<=value.sourceWidth&&value.y+value.height<=value.sourceHeight,'Choose a card inside the source page.');
export type CardExtract=z.infer<typeof cardExtractSchema>;

/** An organizer approves one flattened region at a time. The order comes from
 * the immutable capture, never the upload order or filename. */
const copyKey=z.string().min(1).max(200).refine(id=>id.trim()===id);
export const cardPartSchema=z.object({
 cardId:copyKey,captureId:copyKey,revision:z.number().int().positive().safe(),
 number:z.number().int().min(1).max(200),total:z.number().int().min(2).max(200),
}).strict().refine(value=>value.number<=value.total);
export type CardPart=z.infer<typeof cardPartSchema>;
