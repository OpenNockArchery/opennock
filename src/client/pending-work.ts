import {grantAllows,roundIdOf,scoreRecordKey,type ScoreEnd} from '../domain/types';
import type {LocalState,QueuedOperation,Vault} from './persistence';

/** Keep the original rejection on the saved operation for the reviewer. */
export function scoringAccessEnded(row:QueuedOperation){
 return row.status==='rejected'&&row.reason?.startsWith('The scoring grant expired or was revoked.')===true;
}

/** Resolve friendly labels only inside the operation's original site generation.
 * The exact operation is evidence; review never rebases it onto current access. */
export function pendingWorkItem(state:LocalState,queued:QueuedOperation){
 const op=queued.operation,boot=state.bootstrap,sameGeneration=op.siteId===boot.siteId&&op.generation===boot.generation;
 const event=sameGeneration?boot.events.find(value=>value.id===op.eventId):undefined;
 const entry=sameGeneration?boot.entries.find(value=>value.id===op.entryId&&value.eventId===op.eventId):undefined;
 const person=entry?boot.people.find(value=>value.id===entry.archerId):undefined;
 return {id:op.id,event:event?.name,archer:person?.name,
  marks:op.marks.map(mark=>mark.symbol),end:op.end,slot:op.slot,status:queued.status,
  reason:scoringAccessEnded(queued)?'Your scoring access ended. Show this score to the organizer.':queued.reason,sameGeneration,
  evidence:{format:'opennock-pending-operation',version:1,actorId:boot.user.id,status:queued.status,reason:queued.reason??null,...(queued.decision?{decision:{...queued.decision}}:{}),operation:structuredClone(op)}};
}

/** Callback text is untrusted. Only fixed copy is shown; a URL can never grant
 * access or erase a vault. Fresh authorized bootstrap is needed to resume. */
export function hostedSignInFailure(search:string):{message:string;recoveryOnly:boolean}|null{
 const values=new URLSearchParams(search),error=values.get('error');if(!error)return null;
 if(['workspace_access_denied','workspace_membership_changed','workspace_session_revoked','unable_to_create_session'].includes(error))return {message:'Hosted sign-in did not renew access to this workspace. Your saved device work is unchanged. Unlock the original device to review it, or ask the workspace owner to review your access.',recoveryOnly:true};
 return {message:'Hosted sign-in could not be completed. Your saved device work is unchanged. Retry sign-in or unlock your prepared device.',recoveryOnly:false};
}

/** A conflict receipt pins the *server's* revision, which can be ahead of the
 * original offline edit. A newer local timestamp or an older cached copy is
 * never enough. Only a reasoned correction can clear that server conflict. */
export function reviewedScore(state:LocalState,queued:QueuedOperation):ScoreEnd|undefined {
 const {operation:op,conflictingRevision}=queued,boot=state.bootstrap;
 if(queued.status!=='conflict'||!Number.isSafeInteger(conflictingRevision)||!conflictingRevision||conflictingRevision<1||
    op.siteId!==boot.siteId||op.generation!==boot.generation)return;
 const key=scoreRecordKey(op),local=state.records[key];
 if(!local||local.status!=='conflict'||local.score.actorId!==boot.user.id||local.score.lastOperationId!==op.id||
    local.score.eventId!==op.eventId||local.score.slot!==op.slot||local.score.source!==op.source)return;
 // All dependent edits must be on the same branch and have their own
 // durable conflict receipts. A merely blocked child must stay on device.
 const chain=state.outbox.filter(row=>scoreRecordKey(row.operation)===key);
 if(chain.at(-1)?.operation.id!==op.id||chain.some((row,index)=>{
  const other=row.operation,prev=chain[index-1]?.operation;
  return row.status!=='conflict'||row.conflictingRevision!==conflictingRevision||
   other.generation!==op.generation||other.siteId!==op.siteId||other.eventId!==op.eventId||
   other.source!==op.source||other.sortedImport!==op.sortedImport||other.evidenceId!==op.evidenceId||other.evidencePage!==op.evidencePage||
   other.grantId!==op.grantId||other.slot!==op.slot||other.deviceId!==op.deviceId||
   (index>0&&(other.predecessorId!==prev.id||other.baseRevision!==prev.baseRevision+1));
 }))return;
 const grant=boot.grants.find(g=>g.id===op.grantId);
 if(!grant||grant.revoked||!(Date.parse(grant.expiresAt)>Date.now())||!grantAllows(grant,'score')||
    grant.userId!==boot.user.id||grant.keeperId!==op.keeperId||grant.slot!==op.slot||(grant.mode??'digital')!==op.source||
    grant.eventId!==op.eventId||roundIdOf(grant)!==roundIdOf(op)||!grant.entryIds.includes(op.entryId))return;
 const heads=boot.scores.filter(score=>scoreRecordKey(score)===key);
 const remote=heads[0];
 if(heads.length!==1||remote.id!==local.score.id||remote.eventId!==op.eventId||roundIdOf(remote)!==roundIdOf(op)||
    remote.keeperId!==op.keeperId||remote.slot!==op.slot||remote.entryId!==op.entryId||remote.end!==op.end||
    remote.source!==op.source||remote.sortedImport!==op.sortedImport||remote.evidenceId!==op.evidenceId||remote.evidencePage!==op.evidencePage||
    remote.conflict||remote.contextReview||!Number.isSafeInteger(remote.revision)||remote.revision<=conflictingRevision||
    !remote.lastOperationId||remote.lastOperationId===op.id||!Number.isFinite(Date.parse(remote.receivedAt)))return;
 return remote;
}

/** Recheck inside the encrypted write transaction. Never rebase an edit, mark
 * it delivered or remove another operation. The server retains both versions. */
export function acceptReviewedScore(vault:Vault,operationId:string,expected:ScoreEnd){
 return vault.mutate(state=>{
  const index=state.outbox.findIndex(q=>q.operation.id===operationId);
  const remote=index>=0&&reviewedScore(state,state.outbox[index]);
  if(!remote||remote.revision!==expected.revision||remote.lastOperationId!==expected.lastOperationId||
     remote.id!==expected.id||remote.receivedAt!==expected.receivedAt)
   throw Error('The score changed. Check the latest version before confirming.');
  state.records[scoreRecordKey(remote)]={score:remote,status:'received',history:[]};
  state.outbox=state.outbox.filter(row=>scoreRecordKey(row.operation)!==scoreRecordKey(remote));
 });
}
