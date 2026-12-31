import {getCookie} from 'hono/cookie';
import {signOutCookie,signOutHeader} from '../domain/logout';
import {shootJoin} from './shoot-join';
import {deviceSession} from './device-session';
import {archerRoutes} from './archer-profiles';
import {archerExportRoutes} from './archer-export';
import {orderSettingsRoutes,prepareOrderRecords} from './shooting-order';
import {paperCardRoutes} from './paper-cards';
import {scheduledPhotoRetention} from './photo-retention';
import {PasswordResetBusy,passwordResetRoutes,publicPasswordResetRoutes} from './password-reset';
import {memberRoutes} from './members';
import {passwordMailer} from './password-codes';
import {demoConfig,demoAdmission,enrollDemoOwner} from './demo';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import type { Bootstrap, Entry, Event, Grant, Person, Preset, User, Round,Group } from '../domain/types';
import { grantAllows,roundIdOf } from '../domain/types';
import {movedMessage,movedSince,picksSchema} from '../domain/group-picks';
import {assignmentGuard,checkIndependentKeepers,earlierAssignment,revokeAssignment,validateActiveAssignment} from './assignment-lifecycle';
import {assertCanDisableSelfScoring,assertCanUnlinkSelfScorer,practiceScorers,validateScoringAccess} from './self-scoring';
import {authorizeEventAction,sessionExpiry} from './event-access';
import type {AuthorizationGuard} from './db';
import {findRound,roundsForEvent} from '../domain/rounds';
import { validatePreset } from '../domain/scoring';
import {audienceRoutes,publicAudienceRoutes} from './audiences';
import {audienceSettings} from '../domain/audiences';
import { createSampleData } from '../domain/seed';
import { auth, authenticationResponse, currentUser, hasRole, sameOrigin, userFromId } from './auth';
import {scoringParticipant} from '../domain/scoring-assignments';
import { accountBootstrap, accountScoringGrants, assignmentsEnd, entriesScoredBy, filterBootstrap, rawBootstrap } from './access';
import {listHostedMembers,reviewHostedMember,changeHostedMember} from './hosted-member-lifecycle';
import { commit, get, hash, id, list, now, site, stillCurrent, versioned, type Env, type Change, type Guard } from './db';
import { aggregateKey, credentials, inviteInput, schemas, type Collection } from './validation';
import { receive, receiveEdits, replayBatch } from './operations';
import {privatePracticeRoutes} from './quick-practice';
import {admitScoreOperations,ScoreAdmissionBusy,scorePressureMeasurement} from './score-admission';
import {EvidenceUploadBusy} from './evidence-uploads';
import {admitOptionalWork,acquireOptionalWorkSlot,OptionalWorkBusy,optionalWorkPressureMeasurement} from './optional-work-admission';
import {startRestore,stageRestore,finishRestore} from './staged-restore';
import {receivedFiles,uploadFile} from './restore-files';
import {startClubExport,readClubFile,finishClubExport} from './club-export';
import { exportBundle, restoreBundle } from './portability';
import { evidenceRoutes } from './evidence';
import {finishCardListing,readCardCopy} from './card-copies';
import { rosterRoutes } from './roster';
import { startingLaneRoutes } from './starting-lane';
import { checkInRoutes } from './check-in';
import { equipmentChangeReview } from '../domain/checkin';
import { workflowRoutes } from './workflows';
import { readJson } from './request';
import {requestMeasurement,projectionMeasurement} from './observability';
import {workspaceFetch} from './workspaces';
import {ProjectionBusy,projectionPressureMeasurement} from './backpressure';
import {loadRound,pinRound,roundGuards,roundRoutes} from './rounds';
import {prepareRoundLaneVisits} from './round-lanes';
import {movementRoutes} from './movements';
import {classificationRoutes} from './classification';
import {prepareStartingContexts} from './starting-context';
import {hostedFetch,workspaceAuthContext,workspaceDestinations,reviewWorkspaceOwnership,transferWorkspaceOwnership} from './hosted';
import {hostedAuth,hostedConfig} from './hosted-auth';
import {HostedEnrollmentError} from './hosted-contract';
import {createHostedInvitation,listHostedInvitations,revokeHostedInvitation} from './hosted-invitations';
import {clubRoutes,clubScope,fieldClubScope} from './clubs';
import {eventManagementRoutes,hasEventAccess} from './event-management';
import {eventOverviewRoutes} from './event-overview';
import {liveEventRoutes} from './live-event';
import {eventReviewRoutes} from './event-review';
import {entryDivisionRoutes} from './entry-divisions';
import {submissionRoutes} from './submission-review';
import {eventHoldRoutes} from './event-hold';
import {CANCELLED_ENTRY,checkEventDate} from './event-management';
import {publicationReviewRoutes} from './publication-reviews';
import {eventPreparationRoutes} from './event-preparation';
import {settledRead,settledSave} from './settled-read';
export { readJson } from './request';

export type AppEnv = {Bindings: Env; Variables: {user: User; requestId: string}};
export const app = new Hono<AppEnv>();
function fail(message:string,status:400|401|403|404|409|413|429|503=400):never { throw new HTTPException(status,{message}); }
export const requireAdmin = (user:User) => {if(!hasRole(user,'admin')) fail('An administrator is required.',403);};
function check<T>(schema:z.ZodType<T>,input:unknown):T {const parsed=schema.safeParse(input);if(!parsed.success) fail('Some fields have an invalid format.');return parsed.data;}
async function snapshot(env:Env,user:User,scope:'account'|'export') {
 const state=await site(env.DB),data=scope==='account'?await accountBootstrap(env.DB,state,user):await rawBootstrap(env.DB,state,user);
 // Fix these now. A scoring task that runs out during the load must not drop its protection.
 const scored=entriesScoredBy(user,data),end=assignmentsEnd(user,data);
 const viewState={...state,site_id:data.siteId,generation:data.generation,revision:data.revision};
 const hasClubViews=scope==='account'&&!!data.comparisonViews?.some(v=>v.authorId===user.id&&v.history.some(h=>h.definition.population.kind==='club'));
 const hasClubFields=scope==='account'&&!!data.fieldDefinitions?.some(f=>f.scope==='club');
 const [auth,clubs,eventAccess,demo,grants,fields]=await Promise.all([
  workspaceAuthContext(env,user),clubScope(env.DB,viewState,user,hasClubViews||hasClubFields),hasEventAccess(env.DB,viewState,user),demoConfig(env),
  scope==='account'&&!hasRole(user,'admin')?accountScoringGrants(env,viewState,data):data.grants,
  scope==='account'?fieldClubScope(env.DB,viewState,user,data):undefined
 ]);
 const final=scope==='export'?await site(env.DB):null;
 if(final?final.site_id!==data.siteId||final.generation!==data.generation||final.revision!==data.revision:!await stillCurrent(env.DB,data,scored))fail('The workspace changed during refresh. Retry to load its current state.',409);
 const snapshot={...data,grants,auth,hasClubAccess:clubs.hasAccess,hasEventAccess:eventAccess,...(demo?{demo:{accountLimit:demo.account_limit}}:{})};
 if(scope==='export')return snapshot;
 const view=filterBootstrap({...snapshot,fieldClubs:fields?.fieldClubs},user,clubs.rosters,fields?.guardedClubs);
 await finishCardListing(env,user,data,view,grants!==data.grants,scored);
 if(end<=Date.now())fail('A scoring assignment ended during refresh. Retry to load its current state.',409);
 return view;
}
function blindAssignment(data:Bootstrap,user:User,eventId?:string,roundId?:string) {
  return data.grants.some(g=>scoringParticipant(g,user) && (!eventId || g.eventId===eventId) && (!roundId||roundIdOf(g)===roundId) && findRound(data,g)?.policyDeclarations.some(d=>d.policy==='double'));
}
const browserLock=(c:import('hono').Context<AppEnv>)=>getCookie(c,signOutCookie(new URL(c.req.url).protocol));
app.use('/api/*',async(c,next)=>{
  const requestId=id(),start=performance.now();c.set('requestId',requestId);
  c.header('Cache-Control','no-store');c.header('X-Content-Type-Options','nosniff');c.header('X-Request-ID',requestId);
  if(c.env.DEMO_MODE!==undefined)await demoConfig(c.env);
  if(!['GET','HEAD','OPTIONS'].includes(c.req.method) && !sameOrigin(c.req.raw,c.env)) {
    c.res=c.json({error:'Request origin is not allowed.',requestId},403);
  } else if(browserLock(c)&&!['/api/logout','/api/session','/api/ready'].includes(c.req.path)&&!c.req.path.startsWith('/api/public/')){
    // During a disconnected handoff, the original HttpOnly cookie may
    // arrive before the logout request. Never use that identity for access.
    c.res=c.json({error:'Sign in again.',requestId},401);
  } else {
    const expectedUser=c.req.header('X-OpenNock-User');
    const current=expectedUser?await currentUser(c.env,c.req.raw):null;
    if(expectedUser&&current?.id!==expectedUser)c.res=c.json({error:'The online account changed. Sign in with this device account before syncing; saved work is retained.',requestId},401);
    else {if(current)c.set('user',current);await next();}
  }
  const path=c.req.routePath && c.req.routePath!=='/api/*'?c.req.routePath:'unknown';
  const durationMs=Math.round((performance.now()-start)*100)/100;
  const measurement=requestMeasurement(path,c.req.method,c.res.status,durationMs,requestId,!!c.get('user'));
  if(!measurement.record)return;
  console.info(JSON.stringify({requestId,route:path,method:c.req.method,status:c.res.status,durationMs,build:c.env.BUILD_ID??'local',sampleRate:measurement.sampleRate,reason:measurement.reason,projection:projectionMeasurement(c.res.headers.get('X-OpenNock-Projection')),backpressure:projectionPressureMeasurement(c.res.headers.get('X-OpenNock-Backpressure'))??scorePressureMeasurement(c.res.headers.get('X-OpenNock-Backpressure'))??optionalWorkPressureMeasurement(c.res.headers.get('X-OpenNock-Backpressure'))??(c.res.headers.get('X-OpenNock-Backpressure')==='evidence-upload'?'evidence-upload':undefined)}));
  if(!measurement.persist)return;
  const metric=c.env.DB.batch([
    c.env.DB.prepare('INSERT INTO metrics(id,route,method,status,duration_ms,at) VALUES(?,?,?,?,?,?)').bind(requestId,path,c.req.method,c.res.status,durationMs,now()),
    c.env.DB.prepare('DELETE FROM metrics WHERE id NOT IN (SELECT id FROM metrics ORDER BY at DESC LIMIT 500)'),
  ]).then(()=>{}).catch(()=>{console.warn(JSON.stringify({event:'request_metrics_unavailable',requestId,route:path,build:c.env.BUILD_ID??'local'}));});
  try{c.executionCtx.waitUntil(metric);}catch{await metric;}
});
app.onError((error,c)=>{
  if(error instanceof EvidenceUploadBusy){c.header('Retry-After','2');c.header('X-OpenNock-Backpressure',error.reason);}
  if(error instanceof OptionalWorkBusy){c.header('Retry-After',String(error.retryAfterSeconds));c.header('X-OpenNock-Backpressure',error.reason);}
  if(error instanceof ScoreAdmissionBusy){c.header('Retry-After',String(error.retryAfterSeconds));c.header('X-OpenNock-Backpressure',error.reason);}
  if(error instanceof PasswordResetBusy)c.header('Retry-After',String(error.retryAfter));
  if(error instanceof HostedEnrollmentError){if(error.status===503)c.header('Retry-After','2');return c.json({error:error.message,requestId:c.get('requestId')},error.status);}
  if(error instanceof ProjectionBusy){
    c.header('Retry-After',String(error.retryAfterSeconds));c.header('X-OpenNock-Backpressure',error.reason);
    if(error.accessTag)c.header('X-OpenNock-Audience-Access',error.accessTag);
    if(error.clearAudience)c.header('X-OpenNock-Projection-Reset','1');
  }
  if(error instanceof HTTPException)return c.json({error:error.message,requestId:c.get('requestId')},error.status);
  return c.json({error:'The request could not be completed. No server receipt has been issued; keep pending local work and retry.',requestId:c.get('requestId')},500);
});
app.get('/api/ready',async c=>{try{await c.env.DB.prepare('SELECT 1 FROM site').first();return c.json({ok:true,build:c.env.BUILD_ID??'local'});}catch{return c.json({ok:false,build:c.env.BUILD_ID??'local'},503);}});
// The hosted Access gate runs before this endpoint. Its destination is fixed and never caller-controlled.
app.get('/api/access/reauth',c=>c.redirect('/',303));
app.get('/api/session',async c=>{const demo=await demoConfig(c.env),state=await site(c.env.DB),user=state.initialized===1&&!browserLock(c)?await currentUser(c.env,c.req.raw):null;return c.json({user,initialized:state.initialized===1,setupAllowed:!demo&&!hostedConfig(c.env)&&(c.env.APP_ENV??c.env.ENVIRONMENT)==='local',...(!hostedConfig(c.env)&&passwordMailer(c.env)?{passwordEmail:true}:{}),...(demo?{demo:{accountLimit:demo.account_limit}}:{}),auth:await workspaceAuthContext(c.env,user)});});
app.get('/api/hosted/sign-in',async c=>{
  const config=hostedConfig(c.env);if(!config)fail('Hosted sign-in is unavailable for this workspace.',404);
  const response=await hostedAuth(c.env,c.req.raw).api.signInSocial({headers:c.req.raw.headers,body:{provider:'opennock-hosted',callbackURL:'/'},asResponse:true});
  if(!response.ok)return response;
  const payload=await response.clone().json() as {url?:unknown};
  if(typeof payload.url!=='string'||new URL(payload.url).origin!==config.issuer)fail('Hosted sign-in is temporarily unavailable.',503);
  const headers=new Headers(response.headers);headers.delete('Content-Type');headers.delete('Content-Length');headers.set('Location',payload.url);
  return new Response(null,{status:303,headers});
});

app.post('/api/setup',async c=>{
  if(await demoConfig(c.env))fail('Use the private owner invitation to open this workspace.',403);
  if(hostedConfig(c.env))fail('Create this workspace through your hosted account.',403);
  if((c.env.APP_ENV??c.env.ENVIRONMENT)!=='local')fail('First-owner setup is only enabled in the local environment.',403);
  const input=check(credentials,await readJson(c.req.raw));if(!input.name)fail('Owner name is required.');
  const claim=id();
  const reserved=await c.env.DB.prepare('UPDATE site SET setup_claim=? WHERE id=1 AND initialized=0 AND setup_claim IS NULL').bind(claim).run();
  if(!reserved.meta.changes)fail('The site is initialized or another setup is in progress.',409);
  let response:Response;
  try{
    response=await auth(c.env,c.req.raw,true).api.signUpEmail({body:{name:input.name,email:input.email,password:input.password},headers:c.req.raw.headers,asResponse:true});
    const payload=await response.clone().json() as {user?:{id:string}};
    if(!response.ok || !payload.user) {await c.env.DB.prepare('UPDATE site SET setup_claim=NULL WHERE id=1 AND setup_claim=?').bind(claim).run();fail('Owner enrollment failed. Check the credentials and retry.');}
    const ownerId=payload.user.id;
    await c.env.DB.batch([
      c.env.DB.prepare('INSERT INTO members(user_id,roles) SELECT ?,? WHERE EXISTS(SELECT 1 FROM site WHERE setup_claim=? AND initialized=0)').bind(ownerId,JSON.stringify(['admin']),claim),
      c.env.DB.prepare('UPDATE site SET initialized=1,setup_claim=NULL WHERE id=1 AND setup_claim=?').bind(claim),
    ]);
    const owner=await userFromId(c.env.DB,ownerId);if(!owner)fail('Setup requires recovery.',503);
    const state=await site(c.env.DB);await commit(c.env.DB,state,owner,[{collection:'identities',id:owner.id,before:null,body:owner}],{kind:'owner-initialized',after:{userId:owner.id}});
    const headers=new Headers({'Content-Type':'application/json'});for(const cookie of response.headers.getSetCookie())headers.append('Set-Cookie',cookie);
    return new Response(JSON.stringify({user:owner}),{headers});
  }catch(error){await c.env.DB.prepare('UPDATE site SET setup_claim=NULL WHERE id=1 AND setup_claim=? AND initialized=0').bind(claim).run();throw error;}
});
// Independent adult accounts are available for local acceptance only. Demo
// admission, hosted enrollment and first-owner setup remain separate.
app.post('/api/archers/register',async c=>{
  const env=c.env,state=await site(env.DB);
  if((env.APP_ENV??env.ENVIRONMENT)!=='local'||!['localhost','127.0.0.1','[::1]'].includes(new URL(c.req.url).hostname)||
   hostedConfig(env)||await demoConfig(env)||state.initialized!==1)fail('This workspace requires an invitation.',403);
  const data=check(credentials.extend({name:z.string().trim().min(1).max(200),adult:z.literal(true)}).strict(),await readJson(c.req.raw,4096));
  if(await currentUser(env,c.req.raw))fail('Sign out first.',409);
  const created=await auth(env,c.req.raw,true).api.signUpEmail({body:{name:data.name,email:data.email,password:data.password},headers:c.req.raw.headers,asResponse:true});
  const payload=await created.clone().json() as {user?:{id:string}};
  if(!created.ok||!payload.user||!created.headers.getSetCookie().length)fail('Couldn’t create an account. Try signing in instead.');
  const inserted=await env.DB.prepare(`INSERT INTO members(user_id,roles)
    SELECT ?,'["participant"]' WHERE EXISTS(SELECT 1 FROM site WHERE id=1 AND initialized=1 AND generation=? AND site_id=?)
    ON CONFLICT(user_id) DO NOTHING RETURNING user_id`).bind(payload.user.id,state.generation,state.site_id).first();
  if(!inserted)fail('Couldn’t create an account. Try signing in.',409);
  const user=await userFromId(env.DB,payload.user.id);
  if(!user||user.roles.length!==1||user.roles[0]!=='participant')fail('Couldn’t open your account.',409);
  const saved=await commit(env.DB,state,user,[{collection:'identities',id:user.id,before:null,body:user}],{kind:'archer-registered',after:{userId:user.id}});
  if(!saved)fail('Sign in again to check your account.',409);
  const headers=new Headers({'Content-Type':'application/json'});
  for(const cookie of created.headers.getSetCookie())headers.append('Set-Cookie',cookie);
  return new Response(JSON.stringify({user}),{headers});
});
app.post('/api/login',async c=>{
  const body=await readJson(c.req.raw,16_384), email=String(body.email??'').trim().toLowerCase();
  if(!email || typeof body.password!=='string')fail('Email and password are required.');
  const canonical=new Request(new URL('/api/auth/sign-in/email',c.req.url),{method:'POST',headers:c.req.raw.headers,body:JSON.stringify({email,password:body.password}),signal:c.req.raw.signal});
  canonical.headers.delete('Content-Length');canonical.headers.set('Content-Type','application/json');
  const response=await authenticationResponse(c.env,canonical);
  if(response.status===429||response.status>=500)return response;
  const payload=await response.clone().json() as {user?:{id:string};twoFactorRedirect?:boolean};
  if(!response.ok)fail('Sign in failed. Check your details.',401);
  if(payload.twoFactorRedirect)return response;
  const user=payload.user?await userFromId(c.env.DB,payload.user.id):null;if(!user)fail('This account has no active club invitation.',403);
  const headers=new Headers({'Content-Type':'application/json'});for(const cookie of response.headers.getSetCookie())headers.append('Set-Cookie',cookie);
  return new Response(JSON.stringify({user}),{headers});
});
app.post('/api/logout',async c=>{
  const marker=c.req.header(signOutHeader);
  if(marker!==undefined&&(!z.uuid().safeParse(marker).success||marker!==browserLock(c)))fail('The active session changed.',409);
  const response=await auth(c.env,c.req.raw).api.signOut({headers:c.req.raw.headers,asResponse:true});
  if(!marker||!response.ok)return response;
  const headers=new Headers(response.headers);
  headers.set(signOutHeader,marker);
  return new Response(response.body,{status:response.status,headers});
});
app.all('/api/auth/*',async c=>{
  if(c.req.path.includes('/sign-up/') || c.req.path.includes('/admin/'))fail('Public account creation is disabled.',403);
  let request=c.req.raw;
  if(request.body){
    const body=await readJson(request,16_384),headers=new Headers(request.headers);headers.delete('Content-Length');
    request=new Request(request.url,{method:request.method,headers,body:JSON.stringify(body),signal:request.signal});
  }
  return authenticationResponse(c.env,request);
});
/** Removing the admin who sent an invitation can cancel it after the new login is made.
 * Take that login away again, so the email can be invited later. Never touches a member. */
async function undoEnrollment(db:D1Database,userId:string,invitationId:string){
  const unused='NOT EXISTS(SELECT 1 FROM members WHERE user_id=?) AND NOT EXISTS(SELECT 1 FROM invites WHERE id=?)';
  const results=await db.batch([...['"session"','account','twoFactor'].map(table=>db.prepare(`DELETE FROM ${table} WHERE userId=? AND ${unused}`).bind(userId,userId,invitationId)),
    db.prepare(`DELETE FROM "user" WHERE id=? AND ${unused} RETURNING id`).bind(userId,userId,invitationId)]);
  return results.at(-1)!.results.length===1;
}
app.post('/api/invites/accept',async c=>{
  if(hostedConfig(c.env))fail('Hosted invitations require shared-account enrollment.',503);
  const input=await readJson(c.req.raw,16_384), data=check(credentials,{...input,email:'invite@invalid.example'}),token=String(input.token??''),demo=await demoConfig(c.env);
  if(demo){
    const candidate=await c.env.DB.prepare('SELECT id FROM invites WHERE id=? AND token_hash=?').bind(demo.owner_invite_id,await hash(token)).first();
    if(candidate){const owner=check(credentials,input);if(!owner.name)fail('Owner name is required.');return enrollDemoOwner(c.env,c.req.raw,demo,{token,email:owner.email,name:owner.name,password:owner.password});}
    if((await site(c.env.DB)).initialized!==1)fail('This workspace is waiting for its owner.',403);
  }
  if(token.length<32 || token.length>200)fail('Invitation is invalid.');
  const fingerprint=await hash(token),claim=id();
  const invitation=await c.env.DB.prepare('SELECT * FROM invites WHERE token_hash=? AND claimed_by IS NULL AND expires_at>?').bind(fingerprint,now()).first<{id:string;email:string;name:string;roles:string;claim_id:string|null}>();
  if(!invitation)fail('Invitation is invalid or expired.');
  const reserved=await c.env.DB.prepare('UPDATE invites SET claim_id=? WHERE id=? AND claimed_by IS NULL AND claim_id IS NULL').bind(claim,invitation.id).run();
  if(!reserved.meta.changes){
    if(!await c.env.DB.prepare('SELECT id FROM invites WHERE id=?').bind(invitation.id).first())fail('This invitation was cancelled.');
    fail('Invitation enrollment is already in progress.',409);
  }
  try{
    const response=await auth(c.env,c.req.raw,true).api.signUpEmail({body:{name:data.name??invitation.name,email:invitation.email,password:data.password},headers:c.req.raw.headers,asResponse:true});
    const result=await response.clone().json() as {user?:{id:string}};if(!response.ok || !result.user)fail('Enrollment failed. An existing account must be recovered by the owner.');
    const userId=result.user.id;
    await c.env.DB.batch([
      c.env.DB.prepare('INSERT INTO members(user_id,roles) SELECT ?,roles FROM invites WHERE id=? AND claim_id=? AND claimed_by IS NULL').bind(userId,invitation.id,claim),
      c.env.DB.prepare('UPDATE invites SET claimed_by=?,claim_id=NULL WHERE id=? AND claim_id=?').bind(userId,invitation.id,claim),
    ]);
    const user=await userFromId(c.env.DB,userId);
    if(!user){
      if(await undoEnrollment(c.env.DB,userId,invitation.id))fail('This invitation was cancelled.');
      fail('Enrollment requires owner recovery.',503);
    }
    const state=await site(c.env.DB);await commit(c.env.DB,state,user,[{collection:'identities',id:user.id,before:null,body:user}],{kind:'invitation-accepted',after:{userId:user.id}});
    const headers=new Headers({'Content-Type':'application/json'});for(const cookie of response.headers.getSetCookie())headers.append('Set-Cookie',cookie);
    return new Response(JSON.stringify({user}),{headers});
  }finally{await c.env.DB.prepare('UPDATE invites SET claim_id=NULL WHERE id=? AND claim_id=? AND claimed_by IS NULL').bind(invitation.id,claim).run();}
});
// A fixed account redirect remains available after ownership ends this session.
app.get('/api/hosted/account',c=>{const config=hostedConfig(c.env);if(!config)fail('Hosted account management is unavailable.',404);const commandId=c.req.query('ownership');if(commandId&&!z.uuid().safeParse(commandId).success)fail('The ownership recovery command is invalid.');return c.redirect(config.issuer+'/account/security'+(commandId?'#ownership='+commandId:''),303);});
publicAudienceRoutes(app);
publicPasswordResetRoutes(app);
app.use('/api/*',async(c,next)=>{const user=c.get('user')??await currentUser(c.env,c.req.raw);if(!user)fail('Sign in is required.',401);c.set('user',user);await next();});
app.get('/api/hosted/workspaces',async c=>c.json({workspaces:await workspaceDestinations(c.env,c.get('user'))}));
app.post('/api/device-session',deviceSession);
app.post('/api/shoot-join',shootJoin);
privatePracticeRoutes(app);
archerRoutes(app);
archerExportRoutes(app,(env,user)=>snapshot(env,user,'account'));
app.get('/api/bootstrap',async c=>c.json(await settledRead(c,user=>snapshot(c.env,user,'account'))));
app.get('/api/changes',async c=>{const state=await site(c.env.DB);return c.json({revision:state.revision,changed:state.revision>Number(c.req.query('after')??0),generation:state.generation});});
app.post('/api/operations',async c=>{
  const {operations}=await readJson(c.req.raw),user=c.get('user');
  if(!Array.isArray(operations)||operations.length>100)fail('A batch must contain at most 100 operations.');
  await admitScoreOperations(c.env.DB,user.id,operations.length);
  const replay=await replayBatch(c.env.DB,user,operations);
  if(replay)return c.json({receipts:replay});
  const edits=await receiveEdits(c.env,user,operations,c.req.raw.signal);
  if(edits)return c.json({receipts:edits});
  const receipts=[];
  for(const op of operations)receipts.push(await receive(c.env,user,op));
  return c.json({receipts});
});
passwordResetRoutes(app);
memberRoutes(app);
app.post('/api/admin/practice-scorers',async c=>{
  const user=c.get('user');requireAdmin(user);
  return c.json(await practiceScorers(c.env,user,await readJson(c.req.raw,131_072)));
});
app.get('/api/admin/users',async c=>{requireAdmin(c.get('user'));const rows=await c.env.DB.prepare('SELECT u.id,u.name,u.email,m.roles FROM "user" u JOIN members m ON m.user_id=u.id WHERE m.active=1 ORDER BY u.name').all<{id:string;name:string;email:string;roles:string}>();return c.json({users:rows.results.map(u=>({...u,roles:JSON.parse(u.roles)}))});});
app.get('/api/admin/hosted/members',async c=>c.json(await listHostedMembers(c.env,c.get('user'),{...(c.req.query('cursor')?{cursor:c.req.query('cursor')}:{})})));
app.get('/api/admin/hosted/members/:id',async c=>c.json(await reviewHostedMember(c.env,c.get('user'),c.req.param('id'))));
app.post('/api/admin/hosted/members/changes',async c=>c.json(await changeHostedMember(c.env,c.get('user'),await readJson(c.req.raw,16_384))));
app.get('/api/admin/hosted/ownership/review/:id',async c=>c.json(await reviewWorkspaceOwnership(c.env,c.get('user'),c.req.param('id'))));
app.post('/api/admin/hosted/ownership',async c=>c.json(await transferWorkspaceOwnership(c.env,c.get('user'),await readJson(c.req.raw,16_384))));
app.get('/api/admin/hosted/invitations',async c=>{
  requireAdmin(c.get('user'));if(!hostedConfig(c.env))fail('Hosted invitations are unavailable.',404);
  const cursor=c.req.query('cursor');return c.json(await listHostedInvitations(c.env,c.get('user'),cursor?{cursor}:{}));
});
app.post('/api/admin/hosted/invitations',async c=>{
  requireAdmin(c.get('user'));const config=hostedConfig(c.env);if(!config)fail('Hosted invitations are unavailable.',404);
  const input=await readJson(c.req.raw,16_384),invitation=await createHostedInvitation(c.env,c.get('user'),input);
  const url=new URL('/account/invitation',config.issuer);url.hash=new URLSearchParams({workspace:config.workspaceId,token:String(input.token)}).toString();
  return c.json({invitation,issuer:config.issuer,url:url.href});
});
app.post('/api/admin/hosted/invitations/:id/revoke',async c=>{
  requireAdmin(c.get('user'));if(!hostedConfig(c.env))fail('Hosted invitations are unavailable.',404);
  const input=check(z.object({commandId:z.uuid()}).strict(),await readJson(c.req.raw,16_384));
  return c.json({invitation:await revokeHostedInvitation(c.env,c.get('user'),{...input,invitationId:c.req.param('id')})});
});
// Checked inside the write, because removing an admin also cancels the invitations they made.
const activeAdmin=`EXISTS(SELECT 1 FROM members m JOIN "session" s ON s.userId=m.user_id WHERE m.user_id=? AND m.active=1
  AND EXISTS(SELECT 1 FROM json_each(m.roles) WHERE value='admin') AND s.id=? AND ${sessionExpiry})`;
const sessionOf=(user:User)=>(user as User&{sessionId?:string}).sessionId??'';
app.get('/api/admin/invites',async c=>{requireAdmin(c.get('user'));const rows=await c.env.DB.prepare('SELECT id,name,email,expires_at AS expiresAt,claim_id IS NOT NULL AS enrolling FROM invites WHERE claimed_by IS NULL AND (claim_id IS NOT NULL OR expires_at>?) ORDER BY expires_at LIMIT 50').bind(now()).all();return c.json({invitations:rows.results});});
app.post('/api/admin/invites/:id/revoke',async c=>{requireAdmin(c.get('user'));const result=await c.env.DB.prepare(`DELETE FROM invites WHERE id=? AND claimed_by IS NULL AND claim_id IS NULL AND ${activeAdmin}`).bind(c.req.param('id'),c.get('user').id,sessionOf(c.get('user'))).run();if(!result.meta.changes)fail('The invitation is already used, revoked or being accepted.',409);return c.json({ok:true});});
app.post('/api/admin/invites',async c=>{
  if(hostedConfig(c.env))fail('Hosted invitations require shared-account enrollment.',503);
  const user=c.get('user');requireAdmin(user);const input=check(inviteInput,await readJson(c.req.raw,16_384));await demoAdmission(c.env);
  const token=Array.from(crypto.getRandomValues(new Uint8Array(32)),x=>x.toString(16).padStart(2,'0')).join('');
  let made:D1Result;
  try{made=await c.env.DB.prepare(`INSERT INTO invites(id,token_hash,email,name,roles,expires_at,created_by) SELECT ?,?,?,?,?,?,? WHERE ${activeAdmin}`).bind(id(),await hash(token),input.email,input.name,JSON.stringify([...new Set(input.roles)]),new Date(Date.now()+7*86400000).toISOString(),user.id,user.id,sessionOf(user)).run();}
  catch(error){if(c.env.DEMO_MODE!==undefined){await demoAdmission(c.env);}throw error;}
  if(!made.meta.changes)fail('An administrator is required.',403);
  return c.json({token,url:`${c.env.APP_ORIGIN||new URL(c.req.url).origin}/#invite=${token}`});
});
app.post('/api/admin/seed',async c=>{
  const user=c.get('user');requireAdmin(user);const state=await site(c.env.DB),sample=createSampleData(state.site_id),changes:Change[]=[];
  for(const [collection,items] of Object.entries(sample))for(const item of items){const key=aggregateKey(collection,item);if(!await get(c.env.DB,state.generation,collection,key))changes.push({collection,id:key,before:null,body:item});}
  const sampleEntries=changes.filter(change=>change.collection==='entries').map(change=>change.body as Entry);
  if(sampleEntries.length&&await c.env.DB.prepare(`SELECT 1 FROM aggregates a WHERE a.generation=? AND a.deleted=0 AND (
    (a.collection='eventHosts' AND a.id IN (SELECT json_extract(value,'$.eventId') FROM json_each(?))) OR
    (a.collection='eventRegistrations' AND json_extract(a.body,'$.entryId') IN (SELECT json_extract(value,'$.id') FROM json_each(?)))
  ) LIMIT 1`).bind(state.generation,JSON.stringify(sampleEntries),JSON.stringify(sampleEntries)).first())fail('Sample entries overlap managed event registration. Review those entries in Events.',409);
  if(changes.length && !await commit(c.env.DB,state,user,changes,{kind:'sample-data-created',after:{count:changes.length}},[],undefined,state.revision))fail('The site changed; retry.',409);
  return c.json({ok:true,created:changes.length});
});
rosterRoutes(app);
clubRoutes(app);
eventManagementRoutes(app);
eventReviewRoutes(app);
entryDivisionRoutes(app);
submissionRoutes(app);
eventHoldRoutes(app);
liveEventRoutes(app);
eventOverviewRoutes(app);
publicationReviewRoutes(app);
eventPreparationRoutes(app);
orderSettingsRoutes(app);
roundRoutes(app);
movementRoutes(app);
classificationRoutes(app);
audienceRoutes(app);
app.post('/api/admin/:collection',settledSave(async c=>{
  const user=c.get('user');requireAdmin(user);const collection=c.req.param('collection') as Collection;
  if(!Object.hasOwn(schemas,collection))fail('Unknown collection.',404);
  if(collection==='evidence')fail('Use evidence upload and review to preserve the original file and its access scope.',409);
  if(collection==='cohorts')fail('Use the coaching cohort workflow to retain attributed scope history.',409);
  const input=await readJson(c.req.raw),parsed=check(schemas[collection] as z.ZodType<any>,input.item),state=await site(c.env.DB),key=aggregateKey(collection,parsed),before=await get<any>(c.env.DB,state.generation,collection,key);
  let item=parsed,assignmentAccess:AuthorizationGuard|undefined;
  const earlier=()=>earlierAssignment(c.env.DB,state,user,collection,key,parsed,Number.isSafeInteger(input.item?._version)?input.item._version:0);
  if(before && input.item._version!==before.version){const saved=await earlier();if(saved)return c.json({item:saved});fail('This item changed. Refresh before saving.',409);}
  const guards:Guard[]=[],roundChanges:Change[]=[];
  if(collection==='people'){
    if(before)await assertCanUnlinkSelfScorer(c.env.DB,state,item.id,before.body.guardianIds.filter((account:string)=>!item.guardianIds.includes(account)));
    // Recheck new grants against the active workspace at save time. Never turn
    // an unknown ID into an access grant for an account that joins later.
    const changes=(key:'coachIds'|'guardianIds')=>(item[key] as string[]).filter(id=>!before?.body[key]?.includes(id));
    const coaches=new Set(changes('coachIds')),accounts=new Set([...coaches,...changes('guardianIds')]);
    if(accounts.size){
      const members=await c.env.DB.prepare(`SELECT user_id,roles FROM members
        WHERE active=1 AND user_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify([...accounts])).all<{user_id:string;roles:string}>();
      if(members.results.length!==accounts.size||members.results.some(m=>coaches.has(m.user_id)&&
        !(JSON.parse(m.roles) as string[]).some(role=>role==='coach'||role==='admin'))){
        fail('An account or coaching role changed. Reopen the archer and check access.',409);
      }
    }
  }
  if(collection==='presets'){
    const errors=validatePreset(item);if(errors.length)fail(errors.join(' '));
    if(before){const events=await list<Event>(c.env.DB,state.generation,'events'),rounds=await list<Round>(c.env.DB,state.generation,'rounds');if([...events,...rounds].some(e=>e.presetId===item.id&&e.presetVersion===item.version))fail('A round uses this rule version. Save a new version instead.',409);}
  }
  if(collection==='events'){
    const selfScoringChanged=before&&Boolean(before.body.allowSelfScoring)!==Boolean(item.allowSelfScoring);
    if(selfScoringChanged){
      if(['closed','published'].includes(before.body.status))fail('Reopen this event before changing self-scoring.',409);
      if(!item.allowSelfScoring)await assertCanDisableSelfScoring(c.env.DB,state,item.id);
    }
    if(before)await checkEventDate(c.env,state,before.body,item);
    // Managed configuration has attributed command history. The legacy editor
    // must not silently bypass it; unrelated operational state remains separate.
    if(before&&await get(c.env.DB,state.generation,'eventHosts',item.id)){
      const managed=['name','date','timezone','presetId','presetVersion','recordPolicy','checkIn'] as const;
      if(selfScoringChanged||managed.some(field=>JSON.stringify(item[field])!==JSON.stringify(before.body[field])))fail('Use Event details to retain the event configuration and hosting history.',409);
    }
    if(before&&(['participantLive','spectatorLive','venueLive','spectatorIdentity','venueIdentity'] as const).some(field=>item[field]!==before.body[field]))fail('Use Audience settings to change live viewing or identity presentation.',409);
    try{new Intl.DateTimeFormat('en',{timeZone:item.timezone});}catch{fail('Unknown event timezone.');}
    if(!await get(c.env.DB,state.generation,'presets',`${item.presetId}@${item.presetVersion}`))fail('Choose an existing rule version.');
    if(item.status==='published' && before?.body.status!=='published')fail('Use the explicit publish action.');
    if(before){item.publicToken=before.body.publicToken;item.venueToken=before.body.venueToken;item.audience=audienceSettings(before.body);item.audienceCommand=before.body.audienceCommand;}
    else{item.publicToken=id();item.venueToken=id();item.audience={...audienceSettings({}),spectatorSharing:true,venueSharing:true};item.audienceCommand=undefined;}
    // Pausing, postponing and cancelling are reviewed changes of their own.
    item.hold=before?.body.hold;
    item.publication=before?.body.publication;
    if(before){const legacy=await loadRound(c.env.DB,state,{eventId:item.id});if(legacy)roundChanges.push(...pinRound(legacy));}
    else{const round=roundsForEvent({},item)[0];round.status='draft';round.policyDeclarations[0]={...round.policyDeclarations[0],actorId:user.id,effectiveAt:now()};roundChanges.push({collection:'rounds',id:round.id,before:null,body:round});}
  }
  if(['entries','groups','grants'].includes(collection)){
    const event=await get<Event>(c.env.DB,state.generation,'events',item.eventId);if(!event)fail('Event does not exist.');guards.push({collection:'events',id:event.id,version:event.version});
    const lockedGrantAction=collection==='grants'&&((!!before&&item.revoked)||(grantAllows(item,'correct')&&!grantAllows(item,'score')&&item.actions.every((action:string)=>action==='correct')));
    if((event.body.status==='closed'||event.body.status==='published')&&!lockedGrantAction)fail('This event is locked; use an authorized correction.',409);
    if(collection==='entries'&&event.body.hold?.state==='cancelled'&&(!before||before.body.status==='withdrawn'&&item.status!=='withdrawn'))fail(CANCELLED_ENTRY,409);
  }
  if(collection==='entries'){
    const registration=await c.env.DB.prepare("SELECT json_extract(body,'$.state') AS state,json_extract(body,'$.eventId') AS eventId,json_extract(body,'$.personId') AS personId,json_extract(body,'$.bow') AS bow FROM aggregates WHERE generation=? AND collection='eventRegistrations' AND deleted=0 AND json_extract(body,'$.entryId')=? LIMIT 1").bind(state.generation,item.id).first<{state:string;eventId:string;personId:string;bow:string}>();
    // A reserved ID is not permission to create a shooting entry. Managed events
    // accept entries through the attributed registration command only.
    if(registration){
      if(!before||!['accepted','withdrawn'].includes(registration.state)||before.body.eventId!==registration.eventId||before.body.archerId!==registration.personId||before.body.bow!==registration.bow)fail('Use event registration to review and accept this entry.',409);
      const captured=['archerId','eventId','name','archerNumber','bow','division','distance','unit','face','status','shootingOrder'] as const;
      if(captured.some(field=>JSON.stringify(item[field])!==JSON.stringify(before.body[field])))fail('Use event registration or an explicit correction to retain this entry’s participation history.',409);
    }
    if((!before||before.body.eventId!==item.eventId)&&await get(c.env.DB,state.generation,'eventHosts',item.eventId))fail('Use event registration to add an archer to this event.',409);
    if(!await get(c.env.DB,state.generation,'people',item.archerId))fail('Archer does not exist.');
    const siblings=(await list<Entry>(c.env.DB,state.generation,'entries')).filter(e=>e.eventId===item.eventId&&e.archerId===item.archerId&&e.id!==item.id);
    if(new Set(siblings.map(e=>e.archerNumber)).size>1)fail('Existing bow entries have conflicting Archer numbers. Review the event identity before adding another entry.',409);
    if(siblings.length)item.archerNumber=siblings[0].archerNumber;
    if(before&&item.archerNumber!==before.body.archerNumber)fail('An event Archer number stays with the person across all bow entries.',409);
    if((await list<Entry>(c.env.DB,state.generation,'entries')).some(e=>e.eventId===item.eventId&&e.archerId!==item.archerId&&e.archerNumber===item.archerNumber))fail('That Archer number already belongs to another person in this event.',409);
    const starting=await loadRound(c.env.DB,state,{eventId:item.eventId});
    const startingPreset=starting?await get<Preset>(c.env.DB,state.generation,'presets',`${starting.round.presetId}@${starting.round.presetVersion}`):null;
    item.unit=item.unit??before?.body.unit??startingPreset?.body.unit??'m';item.face=item.face??before?.body.face??startingPreset?.body.face??'Unknown';

    if(item.laneId&&!await get(c.env.DB,state.generation,'lanes',item.laneId))fail('Lane does not exist.');
    if(item.groupId){const group=await get<{eventId:string}>(c.env.DB,state.generation,'groups',item.groupId);if(!group||group.body.eventId!==item.eventId)fail('Group does not belong to this event.');}
    if(before && (before.body.archerId!==item.archerId || before.body.eventId!==item.eventId))fail('Entry identity and event cannot be changed.');
    if(before&&(before.body.laneId!==item.laneId||before.body.groupId!==item.groupId)){
      const grants=await list<Grant>(c.env.DB,state.generation,'grants');
      if(grants.some(g=>g.eventId===item.eventId&&g.entryIds.includes(item.id)&&(grantAllows(g,'score')||grantAllows(g,'correct'))))fail('A round assignment has already been prepared. Retain its lane history; later movement requires an explicit round visit.',409);
    }
    item.checkIn=before?.body.checkIn;
    delete item.divisionAdded;
    if(before?.body.divisionAdded){
      if(item.division!==before.body.division)fail('This division was added after the entry was accepted. Change it in the entry’s registration.',409);
      item.divisionAdded=true;
    }
    if(before){try{item.checkIn=equipmentChangeReview(before.body,item,typeof input.reason==='string'?input.reason:undefined).checkIn;}catch(error){fail(error instanceof Error?error.message:'Equipment change needs review.');}}
  }
  if(collection==='grants'){
    if(before && (before.body.userId!==item.userId||before.body.keeperId!==item.keeperId||before.body.slot!==item.slot||(before.body.mode??'digital')!==(item.mode??'digital')||before.body.eventId!==item.eventId||roundIdOf(before.body)!==roundIdOf(item)||before.body.policyDeclarationId!==item.policyDeclarationId))fail('Revoke this grant and create a new one to change its identity.');
    assignmentAccess=(await authorizeEventAction(c.env.DB,state,user,item.eventId,'assign-tasks')).guard;
    if(item.revoked)item=revokeAssignment(before);
    else await validateActiveAssignment(c.env.DB,state,before,item);
  }
  if(collection==='grants'&&!item.revoked){
    const capture=grantAllows(item,'score')||grantAllows(item,'correct');
    if(capture){
      const context=await loadRound(c.env.DB,state,item);if(!context)fail('Choose a round in this event.');
      if(grantAllows(item,'score')&&context.round.status==='closed')fail('This round is closed. Use a correction assignment.',409);
      if(before){item.roundId=before.body.roundId;item.policyDeclarationId=before.body.policyDeclarationId;}
      else{item.roundId=context.round.id;item.policyDeclarationId=context.round.policyDeclarations.at(-1)!.id;}
      if(grantAllows(item,'score')&&item.slot==='B'&&context.round.policyDeclarations.find(d=>d.id===(item.policyDeclarationId??`${item.eventId}:initial`))?.policy==='single')fail('This prepared round policy permits one keeper. Record a policy ruling before assigning a second keeper.');
      guards.push(...roundGuards(context));roundChanges.push(...pinRound(context,true));
      roundChanges.push(...await prepareRoundLaneVisits(c.env.DB,state,context,item.entryIds,user));
    }
    const grantee=await userFromId(c.env.DB,item.userId);if(!grantee)fail('Choose an invited, active user.');
    let keeperAccount=false;
    if((item.mode??'digital')==='digital'&&grantAllows(item,'score')){
      if(item.keeperId!==grantee.id)fail('A digital record keeper must be the assigned authenticated user.');
      item.keeperName=grantee.name;
    }else{
      const person=await get<Person>(c.env.DB,state.generation,'people',item.keeperId),keeper=await userFromId(c.env.DB,item.keeperId);
      if(!person&&!keeper)fail('Choose a known record keeper.');item.keeperName=person?.body.name??keeper!.name;keeperAccount=!person;
    }
    assignmentAccess=assignmentGuard(c.env,before,item,keeperAccount,assignmentAccess);
    const entries=await list<Entry>(c.env.DB,state.generation,'entries');if(item.entryIds.some((x:string)=>!entries.some(e=>e.id===x&&e.eventId===item.eventId)))fail('Every granted entry must belong to the event.');
    assignmentAccess=await validateScoringAccess(c.env,state,item,entries,assignmentAccess);
    const grants=await list<Grant>(c.env.DB,state.generation,'grants');
    assignmentAccess=await checkIndependentKeepers(c.env.DB,state,item,grants,assignmentAccess);
  }
  if(collection==='groups'){
    const entries=await list<Entry>(c.env.DB,state.generation,'entries');if(item.entryIds.some((x:string)=>!entries.some(e=>e.id===x&&e.eventId===item.eventId)))fail('Every group entry must belong to the event.');
    if(!before||before.body.laneId!==item.laneId||JSON.stringify(before.body.entryIds)!==JSON.stringify(item.entryIds)){
      const grants=await list<Grant>(c.env.DB,state.generation,'grants'),affected=new Set([...(before?.body.entryIds??[]),...item.entryIds,...entries.filter(e=>e.groupId===item.id).map(e=>e.id)]);
      if(grants.some(g=>g.eventId===item.eventId&&g.entryIds.some(entryId=>affected.has(entryId))&&(grantAllows(g,'score')||grantAllows(g,'correct'))))fail('This group has prepared round assignments. Retain their lane history; later movement requires an explicit round visit.',409);
    }
  }
  const changes:Change[]=[...roundChanges,{collection,id:key,before,body:item}];
  // Entry.groupId owns starting membership; synchronize group summaries in this transaction.
  if(collection==='entries'){
    const groups=await list<Group>(c.env.DB,state.generation,'groups');
    for(const group of groups.filter(g=>g.eventId===item.eventId)){
      const members=group.id===item.groupId?(group.entryIds.includes(item.id)?group.entryIds:[...group.entryIds,item.id]):group.entryIds.filter(entryId=>entryId!==item.id);
      if(JSON.stringify(members)!==JSON.stringify(group.entryIds))changes.push({collection:'groups',id:group.id,before:await get(c.env.DB,state.generation,'groups',group.id),body:{...group,entryIds:members}});
    }
  }
  if(collection==='groups'){
    const entries=await list<Entry>(c.env.DB,state.generation,'entries');
    // The form says where each added archer was when they were picked.
    const moved=movedSince(entries,item.id,item.entryIds,check(picksSchema.optional(),input.expectedAssignments));if(moved.length)fail(movedMessage(moved),409);
    if(entries.some(e=>e.groupId===item.id&&!item.entryIds.includes(e.id)))fail('Leaving a group needs an explicit next assignment. Use Groups & lanes and choose an individual lane or Unassigned.',409);
    for(const entry of entries.filter(e=>item.entryIds.includes(e.id))){
      if(entry.groupId!==item.id){
        changes.push({collection:'entries',id:entry.id,before:await get(c.env.DB,state.generation,'entries',entry.id),body:{...entry,groupId:item.id,laneId:null}});
        if(entry.groupId){const old=await get<Group>(c.env.DB,state.generation,'groups',entry.groupId);if(old){const pending=changes.find(c=>c.collection==='groups'&&c.id===old.id);const body=(pending?.body??old.body) as Group;const updated={...body,entryIds:body.entryIds.filter(id=>id!==entry.id)};if(pending)pending.body=updated;else changes.push({collection:'groups',id:old.id,before:old,body:updated});}}
      }else if(before?.body.laneId!==item.laneId){changes.push({collection:'entries',id:entry.id,before:await get(c.env.DB,state.generation,'entries',entry.id),body:{...entry,laneId:item.laneId}});}
    }
  }
  if(collection==='grants')changes.push(...await prepareOrderRecords(c.env.DB,state,item,user));
  changes.push(...await prepareStartingContexts(c.env.DB,state,user,changes));
  if(!await commit(c.env.DB,state,user,changes,{kind:`${collection}-saved`,entryId:collection==='entries'?item.id:undefined,before:before?.body,after:item,reason:typeof input.reason==='string'?input.reason.slice(0,2000):undefined},guards,undefined,state.revision,[],assignmentAccess)){const saved=await earlier();if(saved)return c.json({item:saved});fail('A concurrent change occurred. Refresh before saving.',409);}
  const saved=await get(c.env.DB,state.generation,collection,key);return c.json({item:saved?versioned(saved):item});
}));

app.get('/api/card-copies/:id',c=>readCardCopy(c.env,c.get('user'),c.req.param('id')));
evidenceRoutes(app);
paperCardRoutes(app);
workflowRoutes(app);
checkInRoutes(app);
startingLaneRoutes(app);
app.get('/api/export',async c=>{
 const user=c.get('user');requireAdmin(user);const release=acquireOptionalWorkSlot();
 try{
  await admitOptionalWork(c.env.DB,user.id,'export');
  const bundle=await settledRead(c,async user=>{
   requireAdmin(user);const data=await snapshot(c.env,user,'export');
   if(blindAssignment(data,user))fail('Active double-entry keepers cannot export hidden partner records. Revoke the assignment before exporting.',403);
   return exportBundle(c.env,user,data);
  },2);
  c.header('Content-Disposition',`attachment; filename="opennock-${bundle.createdAt.slice(0,10)}.json"`);return c.json(bundle);
 }
 finally{release();}
});
app.post('/api/export/start',async c=>{
 const user=c.get('user');requireAdmin(user);const release=acquireOptionalWorkSlot();
 try{
  await admitOptionalWork(c.env.DB,user.id,'export');
  return c.json(await startClubExport(c.env,user));
 }finally{release();}
});
app.get('/api/export/file',c=>{const user=c.get('user');requireAdmin(user);return readClubFile(c.env,user,c.req.query('ticket')??'',c.req.query('id')??'');});
app.post('/api/export/finish',async c=>{const user=c.get('user');requireAdmin(user);return c.json(await finishClubExport(c.env,user,await readJson(c.req.raw,2048)));});
app.get('/api/restore/files',async c=>{const user=c.get('user');requireAdmin(user);return c.json(await receivedFiles(c.env,user,c.req.query('job')??''));});
app.post('/api/restore/file',async c=>{
 const user=c.get('user');requireAdmin(user);const release=acquireOptionalWorkSlot();
 try{return c.json(await uploadFile(c.env,user,c.req.query(),c.req.raw));}finally{release();}
});
for(const [path,handler,limit,cost] of [
 ['/api/restore/start',startRestore,2048,'upload'],
 ['/api/restore/stage',stageRestore,4_600_000,'upload'],
 ['/api/restore/finish',finishRestore,40_000_000,'restore']
] as const){
 app.post(path,async c=>{
  const user=c.get('user');requireAdmin(user);const release=acquireOptionalWorkSlot();
  try{
   await admitOptionalWork(c.env.DB,user.id,cost);
   return c.json(await handler(c.env,user,await readJson(c.req.raw,limit)));
  }finally{release();}
 });
}
app.post('/api/restore',async c=>{
 requireAdmin(c.get('user'));const release=acquireOptionalWorkSlot();
 try{await admitOptionalWork(c.env.DB,c.get('user').id,'restore');const input=await readJson(c.req.raw,40_000_000);return c.json(await restoreBundle(c.env,c.get('user'),input.bundle));}
 finally{release();}
});
app.notFound(c=>c.json({error:'Route not found.',requestId:c.get('requestId')},404));
export default {fetch:hostedFetch(workspaceFetch(app.fetch)),scheduled:scheduledPhotoRetention};
