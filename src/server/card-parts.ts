import {HTTPException} from 'hono/http-exception';
import {cardPartSchema} from '../domain/card-extract';
import {cardPartGroup,cardPartId,issuedFrom,matchesPart} from '../domain/card-parts';
import {paperCardSchema,paperCaptureSchema,type PaperCard,type PaperCapture} from '../domain/paper-card';
import type {Bootstrap,Evidence,User} from '../domain/types';
import {unrestrictedEvidenceAdmin} from './access';
import {hash,type Env,type AuthorizationGuard} from './db';
import {sessionExpiry} from './event-access';

type Copy=NonNullable<Bootstrap['cardCopies']>[number];
type Shape={card?:PaperCard;capture?:PaperCapture};
type File=Evidence&{_version?:number};

/** Fetch only the specific records backing eligible copies. These rows never
 * belong in a recipient's bootstrap, even for a wholly visible card. */
async function records(env:Env,data:Bootstrap,items:Evidence[]){
 const links=items.map(file=>file.cardPart!);
 const keys=(field:'cardId'|'captureId')=>JSON.stringify([...new Set(links.map(link=>link[field]))]);
 const rows=await env.DB.prepare(`SELECT collection,id,version,body FROM aggregates
   WHERE generation=? AND deleted=0 AND (
    (collection='paperCards' AND id IN (SELECT value FROM json_each(?))) OR
    (collection='paperCaptures' AND id IN (SELECT value FROM json_each(?))))`)
  .bind(data.generation,keys('cardId'),keys('captureId')).all<{collection:string;id:string;version:number;body:string}>();
 if(!rows.success)throw new HTTPException(503,{message:'Couldn’t check the scorecard. Try again.'});
 const cards=new Map<string,PaperCard>(),captures=new Map<string,PaperCapture>();
 for(const row of rows.results){
  if(row.collection==='paperCards'){
   const value=paperCardSchema.safeParse(JSON.parse(row.body)).data;
   if(value?.id===row.id&&value.revision===row.version)cards.set(row.id,value);
  }else if(row.collection==='paperCaptures'){
   const value=paperCaptureSchema.safeParse(JSON.parse(row.body)).data;
   if(value?.id===row.id&&row.version===1)captures.set(row.id,value);
  }
 }
 return (file:Evidence):Shape=>({card:cards.get(file.cardPart!.cardId),capture:captures.get(file.cardPart!.captureId)});
}

export async function authorizePart(env:Env,data:Bootstrap,user:User,item:Evidence){
 const sessionId=(user as User&{sessionId?:string}).sessionId;
 if(!sessionId||!unrestrictedEvidenceAdmin(user,item,data)||
    !await env.DB.prepare(`SELECT 1 FROM "session" s WHERE s.userId=? AND s.id=? AND ${sessionExpiry}`).bind(user.id,sessionId).first())
  throw new HTTPException(403,{message:'An organizer needs to share this card.'});
 const source=data.evidence.find(file=>file.id===item.extract?.originalId) as File|undefined;
 const {card,capture}=(await records(env,data,[item]))(item);
 if(!matchesPart(item,card,capture,true)||!issuedFrom(source,item)||source?._version!==item.extract?.originalVersion||
    !data.entries.some(entry=>entry.id===item.entryId&&entry.eventId===item.eventId&&entry.status==='accepted'))
  throw new HTTPException(409,{message:'The card changed. Refresh it and check the part again.'});
 const key=cardPartId(item);
 // The upload commit compares the site revision. A concurrent share cannot
 // insert the same part under another command ID between this read and write.
 if(data.evidence.some(file=>file.cardPart&&!file.withdrawal&&cardPartId(file)===key))
  throw new HTTPException(409,{message:'This part has already been shared. Refresh the card.'});
 if(data.evidence.some(file=>!file.withdrawal&&file.hash===item.hash&&(!file.extract||file.entryId!==item.entryId||file.slot!==item.slot||
   file.eventId!==item.eventId||(file.roundId??file.eventId)!==(item.roundId??item.eventId))))
  throw new HTTPException(409,{message:'Check the selected area. It matches another record.'});
 return (guard:AuthorizationGuard):AuthorizationGuard=>({
  conditions:[...guard.conditions,`EXISTS(SELECT 1 FROM "session" s WHERE s.userId=? AND s.id=? AND ${sessionExpiry})`],
  values:[...guard.values,user.id,sessionId],
 });
}

/** Only already-authorized, immutable single-archer crops are passed in.
 * A missing or withdrawn part can never yield a partial PDF. */
export async function listCardParts(env:Env,user:User,data:Bootstrap,eligible:Copy[],onlyId?:string){
 const allowed=new Map(eligible.map(copy=>[copy.id,copy]));
 const items=data.evidence.filter(file=>file.cardPart&&allowed.has(file.id)&&cardPartSchema.safeParse(file.cardPart).success);
 const group=onlyId?items.find(file=>file.id===onlyId):undefined;
 const selected=onlyId?items.filter(file=>group&&cardPartGroup(file)===cardPartGroup(group)):items;
 const output:Copy[]=[];
 if(!selected.length)return output;
 const lookup=await records(env,data,selected);
 const groups=new Map<string,Evidence[]>();
 for(const file of selected){
  const key=cardPartGroup(file),files=groups.get(key)??[];
  files.push(file);groups.set(key,files);
 }
 for(const [key,files] of groups){
  const {card,capture}=lookup(files[0]);
  if(!card||!capture||!files.every(file=>matchesPart(file,card,capture,false)))continue;
  const numbers=new Set(files.map(file=>file.cardPart!.number));
  if(numbers.size!==files.length)continue;
  const total=capture.parts.length;
  files.sort((a,b)=>a.cardPart!.number-b.cardPart!.number);
  if(files.length<total){
   for(const file of files)output.push({...allowed.get(file.id)!,part:{number:file.cardPart!.number,total}});
  }else{
   const parts=files.map(file=>({id:file.id,page:file.extract!.page}));
   const version=await hash(JSON.stringify([data.siteId,data.generation,user.id,key,card.revision,parts]));
   output.push({...allowed.get(files[0].id)!,parts,version});
  }
 }
 return output;
}
