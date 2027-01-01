import {grantAllows,roundIdOf,type Grant} from './types';

type Roles=Pick<Grant,'userId'|'keeperId'|'mode'>;

/** Compare the roles on opposite records. A third party may transcribe two
 * independently kept paper cards, but neither keeper can enter the other one. */
export function oppositeRolesConflict(left:Roles,right:Roles):boolean{
 return left.keeperId===right.keeperId||left.keeperId===right.userId||right.keeperId===left.userId||
  (left.userId===right.userId&&(left.mode!=='paper'||right.mode!=='paper'));
}

export function assignmentActive(grant:Grant,now=Date.now()){
 return !grant.revoked&&Date.parse(grant.expiresAt)>now;
}

/** Either keeping a card or entering it for another keeper can restrict
 * a person's other roles. This never grants permission to read or edit.
 * A paper keeper is often named by their archer profile, not their account. */
export function scoringParticipant(grant:Grant,account:{id:string;personId?:string},now=Date.now()){
 return (grant.userId===account.id||grant.keeperId===account.id||account.personId!==undefined&&grant.keeperId===account.personId)&&assignmentActive(grant,now)&&grantAllows(grant,'score');
}

function sameRound(left:Grant,right:Grant){
 return left.eventId===right.eventId&&roundIdOf(left)===roundIdOf(right);
}

export function independentScoringConflict(left:Grant,right:Grant,entryId:string,now=Date.now()):boolean{
 return left.slot!==right.slot&&sameRound(left,right)&&grantAllows(left,'score')&&grantAllows(right,'score')&&
  assignmentActive(left,now)&&assignmentActive(right,now)&&left.entryIds.includes(entryId)&&right.entryIds.includes(entryId)&&
  oppositeRolesConflict(left,right);
}

/** The person entering this card also kept the record on the other side. */
function transcribesOwnRecord(card:Roles,other:Roles):boolean{
 return card.userId===other.keeperId||card.userId===other.userId&&(other.mode!=='paper'||card.keeperId===other.keeperId);
}
/** Ended, shortened and expired tasks still say who kept the other record. Use
 * this when an official accepts work the server once refused. */
export function keptBothRecords(record:Roles,other:Roles):boolean{
 return record.keeperId===other.keeperId||record.mode==='paper'&&transcribesOwnRecord(record,other);
}

/** An older assignment can name the digital keeper as the other card's
 * transcriber. Keep their own task and restrict only the conflicting paper
 * entries, including when someone else transcribes their original.
 * Pass all grants where this account is the operator OR original keeper. */
function blocksTranscription(grant:Grant,other:Grant,now:number){
 return grant.slot!==other.slot&&sameRound(grant,other)&&assignmentActive(other,now)&&grantAllows(other,'score')&&transcribesOwnRecord(grant,other);
}

export function canScoreEntry(grant:Grant,entryId:string,grants:readonly Grant[],now=Date.now()):boolean{
 return assignmentActive(grant,now)&&grantAllows(grant,'score')&&grant.entryIds.includes(entryId)&&
  (grant.mode!=='paper'||!grants.some(other=>blocksTranscription(grant,other,now)&&other.entryIds.includes(entryId)));
}

export function scopedPaperAssignment(grant:Grant,grants:readonly Grant[],now=Date.now()):Grant{
 if(grant.mode!=='paper'||!assignmentActive(grant,now)||!grantAllows(grant,'score'))return grant;
 const blocked=new Set(grants.filter(other=>blocksTranscription(grant,other,now)).flatMap(other=>other.entryIds));
 if(!blocked.size)return grant;
 const entryIds=grant.entryIds.filter(entryId=>!blocked.has(entryId));
 return entryIds.length===grant.entryIds.length?grant:{...grant,entryIds};
}

/** Task assignment also reserves the original keeper and digital account on
 * the opposite slot after revocation. A scribe's access has its own lifetime. */
export function scoringAssignmentError(candidate:Grant,existing:readonly Grant[],scope:'active'|'retained',now=Date.now()):string|undefined{
 if(candidate.revoked||!grantAllows(candidate,'score'))return;
 const entries=new Set(candidate.entryIds);
 for(const prior of existing){
  if(prior.id===candidate.id||!sameRound(candidate,prior)||!grantAllows(prior,'score')||
   !prior.entryIds.some(id=>entries.has(id)))continue;
  const current=assignmentActive(prior,now);
  if(prior.slot===candidate.slot){
   if(current&&prior.keeperId!==candidate.keeperId)return 'This record already has a scorekeeper.';
   continue;
  }
  if((current||scope==='retained')&&(prior.keeperId===candidate.keeperId||
   (prior.mode!=='paper'&&candidate.mode!=='paper'&&prior.userId===candidate.userId)))
   return 'Each record needs a different scorekeeper.';
  if(current&&assignmentActive(candidate,now)&&oppositeRolesConflict(candidate,prior))
   return 'A keeper cannot enter the other record.';
 }
}

/** Keep an organizer's own card next to the team cards in quick capture.
 * Each row still carries its actual grant. Other scoring tasks, ambiguous
 * assignments and a second bow stay individually selectable. */
export function captureAssignments(grants:readonly Grant[],selected:Grant|undefined,now=Date.now()){
 const byEntry=new Map<string,Grant>();
 if(!selected||!assignmentActive(selected,now)||!grantAllows(selected,'score')||selected.mode==='paper')return byEntry;
 for(const id of selected.entryIds)byEntry.set(id,selected);
 if(selected.keeperId!==selected.userId)return byEntry;
 const compatible=grants.filter(g=>assignmentActive(g,now)&&grantAllows(g,'score')&&g.mode!=='paper'&&
  sameRound(g,selected)&&g.keeperId===selected.keeperId&&g.userId===selected.userId&&
  g.slot===selected.slot&&g.policyDeclarationId===selected.policyDeclarationId);
 if(compatible.length!==2||!compatible.some(g=>g.id===selected.id))return byEntry;
 const other=compatible.find(g=>g.id!==selected.id);
 if(!other||!!other.selfScoring===!!selected.selfScoring||
   (other.selfScoring?other:selected).entryIds.length!==1||other.entryIds.some(id=>byEntry.has(id)))return byEntry;
 for(const id of other.entryIds)byEntry.set(id,other);
 return byEntry;
}
