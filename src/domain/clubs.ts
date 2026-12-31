/** Clubs are organizations within a workspace. Person affiliation never grants
 * account authority, coaching access, guardianship, or event participation. */
export const CLUB_ACTIONS=['metadata','roster','manage-access'] as const;
export type ClubAction=typeof CLUB_ACTIONS[number];
export const CLUB_MAX_REVISIONS=200;
export const CLUB_MAX_PERIODS=100;
export const CLUB_MAX_HEAD_BYTES=512*1024;

export interface ClubDefinition {name:string;active:boolean}
export interface ClubMembershipPeriod {id:string;joinedOn:string;leftOn:string|null}
export interface ClubMembershipDefinition {clubId:string;personId:string;periods:ClubMembershipPeriod[]}
export interface ClubAuthorityDefinition {clubId:string;userId:string;actions:ClubAction[];revoked:boolean;expiresAt:string|null;issuedSiteId:string;issuedGeneration:number}
/** Local control state, deliberately excluded from portable domain archives. */
export interface ClubAuthorityActivation {generation:number;authorityId:string;authorityVersion:number}
/** Version and predecessor determine append order; recorded wall clocks do not. */
export interface ClubRevision<T> {id:string;version:number;previousId?:string;at:string;actorId:string;actorName:string;reason:string;commandId:string;requestHash:string;definition:T}
export type ClubMetadataRevision=ClubRevision<ClubDefinition>;
export type ClubMembershipRevision=ClubRevision<ClubMembershipDefinition>;
export type ClubAuthorityRevision=ClubRevision<ClubAuthorityDefinition>;
export interface Club extends ClubDefinition {id:string;revision:number;history:ClubMetadataRevision[]}
export interface ClubMembership extends ClubMembershipDefinition {id:string;revision:number;history:ClubMembershipRevision[]}
export interface ClubAuthority extends ClubAuthorityDefinition {id:string;revision:number;history:ClubAuthorityRevision[]}
export type ClubHead=Club|ClubMembership|ClubAuthority;

const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value)&&(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);
export const isClubKey=(value:unknown):value is string=>typeof value==='string'&&value.length>0&&value.length<=200&&value.trim()===value&&!/[\u0000-\u001f\u007f]/.test(value);
const text=(value:unknown,max:number):value is string=>typeof value==='string'&&value.length>0&&value.length<=max&&value.trim()===value&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);
const uuid=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const hash=(value:unknown):value is string=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const keys=(value:Record<string,unknown>,allowed:readonly string[])=>Object.keys(value).every(key=>allowed.includes(key));
export function isClubDate(value:unknown):value is string {
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value.startsWith('0000-'))return false;
 const parsed=new Date(value+'T00:00:00.000Z');return Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;
}
export function isClubTimestamp(value:unknown):value is string {
 if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)||!isClubDate(value.slice(0,10)))return false;
 const parsed=new Date(value);return Number.isFinite(parsed.getTime())&&parsed.toISOString()===value;
}
/** Enforce the encoded bound before traversing an untrusted revision history. */
function boundedHead(value:unknown):boolean {try{return new TextEncoder().encode(JSON.stringify(value)).byteLength<=CLUB_MAX_HEAD_BYTES;}catch{return false;}}
function canonical(value:unknown):string {return JSON.stringify(value,(_key,item)=>object(item)?Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])):item);}

export function validateClubDefinition(value:unknown):string[] {
 if(!object(value))return ['A club definition is required.'];
 const issues:string[]=[];
 if(!keys(value,['name','active']))issues.push('Club definitions contain unsupported fields.');
 if(!text(value.name,200))issues.push('A canonical club name of at most 200 characters is required.');
 if(typeof value.active!=='boolean')issues.push('Club active state must be explicit.');
 return issues;
}
export function validateClubMembershipDefinition(value:unknown):string[] {
 if(!object(value))return ['A club membership definition is required.'];
 const issues:string[]=[];
 if(!keys(value,['clubId','personId','periods']))issues.push('Club membership definitions contain unsupported fields.');
 if(!isClubKey(value.clubId)||!isClubKey(value.personId))issues.push('Club and person identities are required.');
 if(!Array.isArray(value.periods)||value.periods.length>CLUB_MAX_PERIODS)return [...issues,'Use at most 100 effective membership periods.'];
 const ids=new Set<string>(),periods:ClubMembershipPeriod[]=[];
 for(const period of value.periods){
  if(!object(period)||!keys(period,['id','joinedOn','leftOn'])||!isClubKey(period.id)||!isClubDate(period.joinedOn)||period.leftOn!==null&&!isClubDate(period.leftOn)){issues.push('Every period needs a stable identity, real joined date, and explicit real leaving date or null.');continue;}
  if(ids.has(period.id))issues.push('Membership period identities must be unique within a timeline.');ids.add(period.id);
  if(period.leftOn!==null&&period.leftOn<=period.joinedOn)issues.push('A leaving date is exclusive and must be after the joining date.');
  periods.push(period as unknown as ClubMembershipPeriod);
 }
 const sorted=periods.sort((a,b)=>a.joinedOn.localeCompare(b.joinedOn)||a.id.localeCompare(b.id));
 for(let index=1;index<sorted.length;index++){const previous=sorted[index-1],current=sorted[index];if(previous.leftOn===null||current.joinedOn<previous.leftOn)issues.push('Effective periods for one club and person cannot overlap.');}
 return issues;
}
export function validateClubAuthorityDefinition(value:unknown):string[] {
 if(!object(value))return ['A club authority definition is required.'];
 const issues:string[]=[];
 if(!keys(value,['clubId','userId','actions','revoked','expiresAt','issuedSiteId','issuedGeneration']))issues.push('Club authority definitions contain unsupported fields.');
 if(!isClubKey(value.clubId)||!isClubKey(value.userId))issues.push('Club and account identities are required.');
 if(!Array.isArray(value.actions)||value.actions.length<1||value.actions.length>CLUB_ACTIONS.length||value.actions.some(action=>!CLUB_ACTIONS.includes(action))||new Set(value.actions).size!==value.actions.length)issues.push('Choose distinct supported club actions.');
 if(typeof value.revoked!=='boolean')issues.push('Authority revocation must be explicit.');
 if(value.expiresAt!==null&&!isClubTimestamp(value.expiresAt))issues.push('Authority expiry must be an explicit UTC timestamp or null.');
 if(!isClubKey(value.issuedSiteId)||!Number.isSafeInteger(value.issuedGeneration)||Number(value.issuedGeneration)<1)issues.push('The issuing site and generation must be explicit.');
 return issues;
}

function validateHead(value:unknown,definitionKeys:readonly string[],scopeKeys:readonly string[],validateDefinition:(definition:unknown)=>string[]):string[] {
 if(!object(value))return ['A versioned club record is required.'];
 if(!boundedHead(value))return ['The encoded club record exceeds 512 KiB or cannot be represented as JSON.'];
 const issues:string[]=[];
 if(!keys(value,['id','revision','history',...definitionKeys]))issues.push('The club record contains unsupported fields.');
 if(!isClubKey(value.id))issues.push('A stable record identity is required.');
 const current=Object.fromEntries(definitionKeys.map(key=>[key,value[key]]));issues.push(...validateDefinition(current));
 if(!Number.isSafeInteger(value.revision)||Number(value.revision)<1||Number(value.revision)>CLUB_MAX_REVISIONS)issues.push('Club revisions must be positive integers no greater than 200.');
 if(!Array.isArray(value.history)||!value.history.length||value.history.length>CLUB_MAX_REVISIONS)return [...issues,'A complete history of 1 to 200 revisions is required.'];
 if(value.revision!==value.history.length)issues.push('The current revision must match the complete retained history.');
 const ids=new Set<string>(),commands=new Set<string>();let previous:Record<string,unknown>|undefined;
 for(let index=0;index<value.history.length;index++){
  const revision=value.history[index];
  if(!object(revision)){issues.push('Every history revision must be an object.');continue;}
  if(!keys(revision,['id','version','previousId','at','actorId','actorName','reason','commandId','requestHash','definition']))issues.push('A revision contains unsupported fields.');
  if(!isClubKey(revision.id)||ids.has(String(revision.id)))issues.push('Revision identities must be stable and unique.');else ids.add(revision.id);
  if(revision.version!==index+1)issues.push('History versions must be consecutive from one.');
  if(index===0?revision.previousId!==undefined:revision.previousId!==previous?.id)issues.push('Each amendment must identify its exact preceding revision.');
  if(!isClubTimestamp(revision.at)||!isClubKey(revision.actorId)||!text(revision.actorName,200)||!text(revision.reason,2000)||!uuid(revision.commandId)||!hash(revision.requestHash))issues.push('Every revision needs a recorded UTC time, actor, reason, UUID command, and SHA256 request hash.');
  if(commands.has(String(revision.commandId)))issues.push('A command may appear only once in a record history.');else commands.add(String(revision.commandId));
  issues.push(...validateDefinition(revision.definition));
  const definition=revision.definition;if(object(definition)&&scopeKeys.some(key=>definition[key]!==current[key]))issues.push('Club, person, and account scope cannot change across revisions.');
  previous=revision;
 }
 if(canonical(previous?.definition)!==canonical(current))issues.push('The current definition must equal the latest retained revision.');
 return [...new Set(issues)];
}
export const validateClub=(value:unknown):string[]=>validateHead(value,['name','active'],[],validateClubDefinition);
export const validateClubMembership=(value:unknown):string[]=>validateHead(value,['clubId','personId','periods'],['clubId','personId'],validateClubMembershipDefinition);
export const validateClubAuthority=(value:unknown):string[]=>validateHead(value,['clubId','userId','actions','revoked','expiresAt','issuedSiteId','issuedGeneration'],['clubId','userId'],validateClubAuthorityDefinition);
function kind(value:ClubHead){return 'personId'in value?'membership':'userId'in value?'authority':'club';}
/** Use in addition to full schemas when replacing a persisted current head.
 * A correction may change/remove current periods, retaining every old timeline. */
export function validateClubAppend(previous:ClubHead,next:ClubHead):string[] {
 if(!object(previous)||!object(next))return ['Both previous and next club records are required.'];
 const validator=kind(previous)==='membership'?validateClubMembership:kind(previous)==='authority'?validateClubAuthority:validateClub;
 const issues=[...validator(previous),...validator(next)];if(issues.length)return [...new Set(issues)];
 if(previous.id!==next.id||kind(previous)!==kind(next))issues.push('A revision cannot replace a record identity or kind.');
 if('clubId'in previous&&(!('clubId'in next)||previous.clubId!==next.clubId)||'personId'in previous&&(!('personId'in next)||previous.personId!==next.personId)||'userId'in previous&&(!('userId'in next)||previous.userId!==next.userId))issues.push('A revision cannot move a record to another scope.');
 if(next.revision!==previous.revision+1||next.history.length!==previous.history.length+1)issues.push('Exactly one revision must be appended.');
 if(previous.history.some((revision,index)=>canonical(revision)!==canonical(next.history[index])))issues.push('Previously recorded history cannot be edited or erased.');
 return issues;
}

export function clubPeriodAt(periods:readonly ClubMembershipPeriod[],date:string){
 return periods.find(period=>period.joinedOn<=date&&(period.leftOn===null||date<period.leftOn));
}
export type ClubMembershipAt={status:'member';membership:ClubMembership;period:ClubMembershipPeriod}|{status:'not-member';membership:ClubMembership}|{status:'unknown'|'invalid'|'ambiguous';reason:string};
/** The current corrected timeline answers effective dates; prior definitions
 * remain evidence of what was recorded before the correction. */
export function clubMembershipAt(records:readonly ClubMembership[],scope:{clubId:string;personId:string},date:string):ClubMembershipAt {
 if(!isClubDate(date)||!isClubKey(scope?.clubId)||!isClubKey(scope?.personId))return {status:'invalid',reason:'A valid club, person, and real effective date are required.'};
 if(!Array.isArray(records)||records.length>10000)return {status:'invalid',reason:'Membership input exceeds its supported bound.'};
 const matches:ClubMembership[]=records.filter(record=>record?.clubId===scope.clubId&&record?.personId===scope.personId);
 if(!matches.length)return {status:'unknown',reason:'No club affiliation has been recorded for this person.'};
 if(matches.length>1)return {status:'ambiguous',reason:'More than one current membership record exists for this club and person.'};
 const membership=matches[0];if(validateClubMembership(membership).length)return {status:'invalid',reason:'The membership timeline or revision history is invalid.'};
 if(records.some(record=>record!==membership&&record?.id===membership.id))return {status:'ambiguous',reason:'A membership identity is reused in another scope.'};
 const period=clubPeriodAt(membership.periods,date);
 return period?{status:'member',membership,period}:{status:'not-member',membership};
}
/** This is only the record predicate. Callers must also authorize the current
 * account and active club; membership or a selected club is never permission. */
export function activeClubAuthority(authority:ClubAuthority,scope:{siteId:string;generation:number;clubId:string;userId:string;action:ClubAction;at:string},activation:ClubAuthorityActivation|undefined):boolean {
 return !!scope&&isClubKey(scope.siteId)&&Number.isSafeInteger(scope.generation)&&scope.generation>0&&isClubKey(scope.clubId)&&isClubKey(scope.userId)&&CLUB_ACTIONS.includes(scope.action)&&isClubTimestamp(scope.at)&&!validateClubAuthority(authority).length&&authority.issuedSiteId===scope.siteId&&authority.issuedGeneration===scope.generation&&!!activation&&activation.generation===scope.generation&&activation.authorityId===authority.id&&activation.authorityVersion===authority.revision&&authority.clubId===scope.clubId&&authority.userId===scope.userId&&!authority.revoked&&authority.actions.includes(scope.action)&&(authority.expiresAt===null||scope.at<authority.expiresAt);
}
