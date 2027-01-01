import {hash,id,now} from './db';
import {HostedEnrollmentError,workspaceEnrollmentReceiptSchema,workspaceReservationSchema,type WorkspaceEnrollmentReceipt,type WorkspaceReservation} from './hosted-contract';

const unavailable=()=>new HostedEnrollmentError(503,'unavailable','Workspace setup isn’t available right now. Try again shortly.');
const conflict=()=>new HostedEnrollmentError(409,'workspace-conflict','This workspace can’t be set up for this account.');
const commandConflict=()=>new HostedEnrollmentError(409,'command-conflict','This workspace setup changed. Refresh your workspaces before you start another.');
interface StoredReceipt {
  reservation_hash:string;workspace_id:string;site_id:string;generation:number;user_id:string;receipt:string;created_at:string;
  current_site_id:string;current_generation:number;
}
const receiptColumns='e.reservation_hash,e.workspace_id,e.site_id,e.generation,e.user_id,e.receipt,e.created_at,s.site_id AS current_site_id,s.generation AS current_generation';

function verifiedReceipt(row:StoredReceipt,reservation:WorkspaceReservation,fingerprint:string):WorkspaceEnrollmentReceipt {
  if(row.reservation_hash!==fingerprint)throw commandConflict();
  if(row.current_site_id!==reservation.siteId||row.current_generation!==reservation.generation)throw conflict();
  let receipt:WorkspaceEnrollmentReceipt;
  try{receipt=workspaceEnrollmentReceiptSchema.parse(JSON.parse(row.receipt));}catch{throw unavailable();}
  if(row.workspace_id!==reservation.workspaceId||row.site_id!==reservation.siteId||row.generation!==reservation.generation||row.user_id!==reservation.userId||
    receipt.reservationId!==reservation.id||receipt.workspaceId!==reservation.workspaceId||receipt.siteId!==reservation.siteId||receipt.generation!==reservation.generation||receipt.userId!==reservation.userId||receipt.activatedAt!==row.created_at)throw unavailable();
  return receipt;
}

/** Internal trusted-directory operation, never an HTTP body-to-authority path.
 * The caller selects the isolated database from its operator-owned catalog.
 * A receipt cannot create a session, reactivate membership, or link a profile. */
export async function enrollHostedOwner(db:D1Database,input:WorkspaceReservation):Promise<WorkspaceEnrollmentReceipt> {
  const parsed=workspaceReservationSchema.safeParse(input);
  if(!parsed.success||Object.entries(parsed.data).some(([key,value])=>input[key as keyof WorkspaceReservation]!==value))throw new HostedEnrollmentError(400,'invalid-request','The workspace reservation is invalid.');
  const reservation=parsed.data;
  try{
    // Schema-order canonical serialization includes every immutable reservation
    // field. The reservation contains identity metadata, never credentials.
    const fingerprint=await hash(JSON.stringify(reservation));
    const readReceipt=()=>db.prepare(`SELECT ${receiptColumns} FROM hosted_enrollments e JOIN site s ON s.id=1 WHERE e.reservation_id=?`).bind(reservation.id).first<StoredReceipt>();
    const previous=await readReceipt();
    if(previous)return verifiedReceipt(previous,reservation,fingerprint);

    const marker=id(),at=now(),identity={id:reservation.userId,name:reservation.ownerName,email:reservation.ownerEmail,roles:['admin']};
    const freshTables=['aggregates','journal','audit','operations','mutations','members','invites','user','account','session','verification','twoFactor','workspace_owners','hosted_identities','hosted_enrollments'];
    const fresh=freshTables.map(table=>`NOT EXISTS(SELECT 1 FROM "${table}")`).join(' AND ');
    const gate='EXISTS(SELECT 1 FROM mutations WHERE id=?)';
    const identityJson=JSON.stringify(identity);
    const receipt={version:1,reservationId:reservation.id,workspaceId:reservation.workspaceId,siteId:reservation.siteId,generation:reservation.generation,userId:reservation.userId,activatedAt:at};
    const statements=[
      db.prepare(`INSERT INTO mutations(id,generation,actor_id,at) SELECT ?,?,?,? WHERE EXISTS(SELECT 1 FROM site WHERE id=1 AND site_id=? AND generation=? AND initialized=0 AND revision=0 AND setup_claim IS NULL) AND ${fresh}`)
        .bind(marker,reservation.generation,reservation.userId,at,reservation.siteId,reservation.generation),
      db.prepare(`INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) SELECT ?,?,?,1,?,? WHERE ${gate}`)
        .bind(reservation.userId,reservation.ownerName,reservation.ownerEmail,at,at,marker),
      db.prepare(`INSERT INTO account(id,accountId,providerId,userId,createdAt,updatedAt) SELECT ?,?,?,?,?,? WHERE ${gate}`)
        .bind(id(),reservation.subject,reservation.providerId,reservation.userId,at,at,marker),
      db.prepare(`INSERT INTO members(user_id,roles,active) SELECT ?,?,1 WHERE ${gate}`).bind(reservation.userId,JSON.stringify(identity.roles),marker),
      db.prepare(`INSERT INTO workspace_owners(id,user_id,established_at) SELECT 1,?,? WHERE ${gate}`).bind(reservation.userId,at,marker),
      db.prepare(`INSERT INTO hosted_identities(issuer,subject,user_id,linked_at) SELECT ?,?,?,? WHERE ${gate}`).bind(reservation.issuer,reservation.subject,reservation.userId,at,marker),
      db.prepare(`INSERT INTO aggregates(generation,collection,id,version,body) SELECT ?,'identities',?,1,? WHERE ${gate}`).bind(reservation.generation,reservation.userId,identityJson,marker),
      db.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'identities',?,1,?,0,? WHERE ${gate}`).bind(marker,reservation.generation,reservation.userId,identityJson,at,marker),
      db.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,after_json) SELECT ?,?,?,'hosted-owner-enrolled',?,?,? WHERE ${gate}`).bind(id(),marker,reservation.generation,reservation.userId,at,JSON.stringify({userId:reservation.userId}),marker),
      db.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at) SELECT ?,?,'_commits',?,1,?,0,? WHERE ${gate}`).bind(marker,reservation.generation,marker,JSON.stringify({actorId:reservation.userId,kind:'hosted-owner-enrolled'}),at,marker),
      db.prepare(`UPDATE site SET initialized=1,revision=(SELECT MAX(seq) FROM journal) WHERE id=1 AND ${gate}`).bind(marker),
      db.prepare(`INSERT INTO hosted_enrollments(reservation_id,reservation_hash,workspace_id,site_id,generation,user_id,mutation_id,receipt,created_at) SELECT ?,?,?,?,?,?,?,json_set(?,'$.revision',(SELECT revision FROM site WHERE id=1)),? WHERE ${gate}`)
        .bind(reservation.id,fingerprint,reservation.workspaceId,reservation.siteId,reservation.generation,reservation.userId,marker,JSON.stringify(receipt),at,marker),
    ];
    // D1 batch is the atomic boundary. Never acknowledge partial/failed results.
    const results=await db.batch(statements);
    if(results.length!==statements.length||results.some(result=>result.success!==true))throw unavailable();
    const changed=results[0].meta.changes;
    // D1 includes writes made by triggers in each statement's change count.
    // The immutable device-identity trigger legitimately reports two writes.
    // Require an actual write from every gated statement, then verify the
    // committed receipt; an exact count of one would reject a valid commit.
    if(changed!==0&&changed!==1||results.some(result=>!Number.isSafeInteger(result.meta.changes)||(changed===1?result.meta.changes<1:result.meta.changes!==0)))throw unavailable();
    const stored=await readReceipt();
    if(stored)return verifiedReceipt(stored,reservation,fingerprint);
    if(changed===0)throw conflict();
    throw unavailable();
  }catch(error){
    if(error instanceof HostedEnrollmentError)throw error;
    throw unavailable();
  }
}
