import {roundIdOf,type Evidence,type User,type Bootstrap} from '../domain/types';
import {unrestrictedEvidenceAdmin} from './access';
import {aliasIssue,isPageReview,keptPageIssue,needsLink,pageLinkIssue,type VersionedFile} from '../domain/evidence-pages';
import {HTTPException} from 'hono/http-exception';
import {sessionExpiry} from './event-access';
import type {AuthorizationGuard} from './db';

export type CardPage={page:number;entryId:string|null;slot:string|null;status:string};

export function cardPageIssue(item:Evidence,parts:Iterable<CardPage>,copies:Iterable<Evidence>){
 const pages=new Map(item.pages.map(page=>[page.page,page]));
 for(const file of copies){
  if(file.extract?.originalId!==item.id)continue;
  const page=pages.get(file.extract.page);
  // Skipping the whole page leaves previously saved individual crops intact.
  // A duplicate or replacement, however, redirects the source of the card.
  if(!page||needsLink(page.status))
   return 'Page '+file.extract.page+' has individual card copies. Review those copies first.';
 }
 for(const part of parts){
  const page=pages.get(part.page);
  if(!page) return 'Check the page numbers on this file.';
  if(part.status==='duplicate'||part.status==='excluded')continue;
  if(needsLink(page.status)||page.status==='excluded'||
   item.slot&&item.slot!==part.slot||item.entryId&&item.entryId!==part.entryId||page.entryId&&page.entryId!==part.entryId)
   return 'Page '+part.page+' is in use. Review the card in Cards first.';
 }
}

function reject(message:string,status:403|409=409):never{throw new HTTPException(status,{message});}

export async function checkPageReview(db:D1Database,data:Bootstrap,user:User,old:Evidence,item:Evidence,version:number):Promise<AuthorizationGuard|undefined>{
 if(item.kind!=='scorecard'||item.extract)return;
 const linked=isPageReview(old)||item.pages.some(p=>needsLink(p.status));
 const admin=unrestrictedEvidenceAdmin(user,old,data);
 if(linked&&!admin)reject('An organizer needs to review the linked pages.',403);
 const conflict=aliasIssue(item,data.evidence);
 if(conflict)reject(admin?conflict:'This page cannot be assigned. Ask an organizer to review it.');
 const incoming=keptPageIssue(item,data.evidence);
 if(incoming)reject(admin?incoming:'Keep the original page assignment.');
 const entries=new Map(data.entries.map(entry=>[entry.id,entry.eventId]));
 if(linked){
  const files=new Map<string,VersionedFile>(data.evidence.map(file=>[file.id,file]));
  const issue=pageLinkIssue(old,item,version,id=>files.get(id),entries);
  if(issue)reject(issue);
 }
 const changed=item.entryId!==old.entryId||item.slot!==old.slot||item.pages.some(p=>{
  const prior=old.pages.find(o=>o.page===p.page);
  return prior?.entryId!==p.entryId||prior?.status!==p.status;
 });
 if(changed){
  // Only the current capture can block a replacement. Historical scans
  // still used by actual scores are protected by retainedEvidencePages.
  const rows=await db.prepare(`SELECT DISTINCT json_extract(part.value,'$.page') AS page,
    json_extract(c.body,'$.entryId') AS entryId,json_extract(c.body,'$.slot') AS slot,
    json_extract(c.body,'$.status') AS status
   FROM aggregates c JOIN aggregates p ON p.generation=c.generation AND p.collection='paperCaptures'
    AND p.id=json_extract(c.body,'$.captureId') AND p.deleted=0
   JOIN json_each(p.body,'$.parts') part
   WHERE c.generation=? AND c.collection='paperCards' AND c.event_id=? AND c.deleted=0
    AND json_extract(c.body,'$.roundId')=? AND json_extract(part.value,'$.originalId')=?`)
   .bind(data.generation,item.eventId,roundIdOf(item),item.id).all<CardPage>();
  if(!rows.success)reject('Couldn’t check the paper cards. Try again.');
  const issue=cardPageIssue(item,rows.results,data.evidence);
  if(issue)reject(admin?issue:'Keep the original page assignment.');
 }
 if(linked){
  const sessionId=(user as User&{sessionId?:string}).sessionId;
  if(!sessionId)reject('Sign in again to review these pages.',403);
  return {conditions:[`EXISTS(SELECT 1 FROM "session" s WHERE s.userId=? AND s.id=? AND ${sessionExpiry})`],
   values:[user.id,sessionId]};
 }
}
