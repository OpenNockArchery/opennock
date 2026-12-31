import {HTTPException} from 'hono/http-exception';
import type {Club,ClubAuthority,ClubHead,ClubMembership} from '../domain/clubs';
import {validateClubAppend} from '../domain/clubs';
import {clubSchema,clubMembershipSchema,clubAuthoritySchema} from './clubs-schema';

interface HistoryRow {collection:string;entity_id:string;version:number;deleted:number;body:string}
const fail=(message:string):never=>{throw new HTTPException(400,{message});};
const schemas={clubs:clubSchema,clubMemberships:clubMembershipSchema,clubAuthorities:clubAuthoritySchema};
/** Inspect every historical revision in journal order. A current valid head is
 * insufficient evidence of an unmodified past or a reference that existed then.
 * Execution activations are deliberately not portable domain records. */
export function validateClubHistory(journal:readonly HistoryRow[]){
 const heads=new Map<string,ClubHead>(),clubs=new Set<string>(),people=new Set<string>(),accounts=new Set<string>(),membershipScopes=new Map<string,string>(),authorityScopes=new Map<string,string>();
 for(const row of journal){
  let value:unknown;try{value=JSON.parse(row.body);}catch{fail('A club history record is invalid JSON.');}
  if(row.collection==='people'||row.collection==='identities'){
   const item=value as {id?:unknown},reference=typeof item?.id==='string'?item.id:fail('A club reference has an invalid identity.');
   const target=row.collection==='people'?people:accounts;if(row.deleted)target.delete(reference);else target.add(reference);
  }
  if(!Object.hasOwn(schemas,row.collection))continue;
  const schema=schemas[row.collection as keyof typeof schemas],parsed=schema.safeParse(value);
  if(row.deleted||!parsed.success)fail('Club records retain complete, valid history and cannot be deleted.');
  const head=parsed.data as ClubHead,key=JSON.stringify([row.collection,head.id]),previous=heads.get(key);
  if(head.id!==row.entity_id||head.revision!==row.version||row.version!==(previous?.revision??0)+1)fail('Club history identity or revision order is invalid.');
  if(previous&&validateClubAppend(previous,head).length)fail('Earlier club history was changed or removed.');
  if(!previous&&head.history.length!==1)fail('The original club definition is missing.');
  const revision=head.history.at(-1)!;
  if(!accounts.has(revision.actorId))fail('Club history references a missing or future account.');
  if(row.collection==='clubs')clubs.add((head as Club).id);
  else{
   const scoped=head as ClubMembership|ClubAuthority;
   if(!clubs.has(scoped.clubId))fail('Club history references a missing or future club.');
   if(row.collection==='clubMemberships'){
    const membership=head as ClubMembership;if(!people.has(membership.personId))fail('Club membership references a missing or future person.');
    const scope=JSON.stringify([membership.clubId,membership.personId]),other=membershipScopes.get(scope);
    if(other&&other!==membership.id)fail('Two membership identities claim the same club and person.');membershipScopes.set(scope,membership.id);
   }else{
    const authority=head as ClubAuthority;if(!accounts.has(authority.userId))fail('Club authority references a missing or future account.');
    const scope=JSON.stringify([authority.clubId,authority.userId]),other=authorityScopes.get(scope);
    if(other&&other!==authority.id)fail('Two authority identities claim the same club and account.');authorityScopes.set(scope,authority.id);
   }
  }
  heads.set(key,head);
 }
}
