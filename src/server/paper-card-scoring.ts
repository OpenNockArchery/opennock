import {HTTPException} from 'hono/http-exception';
import {paperCardSchema,paperCaptureSchema,type PaperCard,type PaperCapture} from '../domain/paper-card';
import {paperOrigin} from '../domain/paper-card-scores';
import {roundIdOf,type Evidence,type ScoreEnd} from '../domain/types';
import type {Env} from './db';

/** Restrict the read to the relevant round and the cited pages, including
 * earlier captures, aliases of the original and its derived crops. */
export async function paperReferences(env:Env,generation:number,score:Pick<ScoreEnd,'eventId'|'roundId'>,
 pages:readonly {item:Evidence;page:number}[]){
 const references=pages.map(({item,page})=>paperOrigin(item,page));
 const rows=await env.DB.prepare(`SELECT p.id,p.body,p.version,c.body AS card,c.id AS card_id,c.version AS card_version
  FROM aggregates p LEFT JOIN aggregates c ON c.generation=p.generation AND c.collection='paperCards'
   AND c.id=json_extract(p.body,'$.cardId') AND c.deleted=0
  WHERE p.generation=? AND p.collection='paperCaptures' AND p.deleted=0 AND p.event_id=?
   AND json_extract(p.body,'$.roundId')=? AND EXISTS(
    SELECT 1 FROM json_each(p.body,'$.parts') part JOIN json_each(?) target
     WHERE json_extract(part.value,'$.page')=json_extract(target.value,'$.page')
      AND (json_extract(part.value,'$.originalId')=json_extract(target.value,'$.id')
       OR json_extract(part.value,'$.originalHash')=json_extract(target.value,'$.hash')))`)
  .bind(generation,score.eventId,roundIdOf(score),JSON.stringify(references))
  .all<{id:string;version:number;body:string;card:string|null;card_id:string|null;card_version:number|null}>();
 const cards=new Map<string,PaperCard>(),captures:PaperCapture[]=[];
 if(!rows.success)throw new HTTPException(503,{message:'Couldn’t check the paper cards. Try again.'});
 for(const row of rows.results){
  const part=paperCaptureSchema.safeParse(JSON.parse(row.body)),card=paperCardSchema.safeParse(row.card&&JSON.parse(row.card));
  if(!part.success||!card.success||part.data.id!==row.id||row.version!==1||card.data.id!==row.card_id||
    card.data.revision!==row.card_version||part.data.cardId!==card.data.id||card.data.eventId!==score.eventId||
    card.data.roundId!==roundIdOf(score)||part.data.roundId!==card.data.roundId||part.data.eventId!==card.data.eventId)
   throw new HTTPException(409,{message:'The card or score changed. Review the current pages and try again.'});
  cards.set(card.data.id,card.data);captures.push(part.data);
 }
 return {cards,captures};
}
