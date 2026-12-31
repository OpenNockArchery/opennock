import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {Grant,Role,User} from '../domain/types';
import {revokeAssignment} from './assignment-lifecycle';
import {hasRole} from './auth';
import {commit,earlierSave,site,type Aggregate,type Change,type Env,type Site} from './db';
import {sessionExpiry} from './event-access';
import {hostedConfig} from './hosted-auth';
import type {AppEnv} from './index';
import {ownerId} from './password-reset';
import {readJson} from './request';

const roles=z.array(z.enum(['admin','scorer','coach','participant'])).min(1).max(4).refine(value=>new Set(value).size===value.length).transform(value=>value.sort());
const expectedVersion=z.number().int().nonnegative();
const change=z.discriminatedUnion('action',[
 z.object({action:z.literal('roles'),roles,expectedVersion}).strict(),
 z.object({action:z.literal('remove'),expectedVersion}).strict(),
 z.object({action:z.literal('restore'),expectedVersion}).strict(),
]);
const kinds={roles:'member-roles-changed',remove:'member-removed',restore:'member-restored'} as const;
const gate='EXISTS(SELECT 1 FROM mutations WHERE id=?)';
/** version counts changes to this account's record. Send it back to change what you saw. */
export interface ClubMember {id:string;name:string;email:string;roles:Role[];active:boolean;version:number;owner:boolean;self:boolean;canChange:boolean}
interface Row {id:string;name:string;email:string;roles:string;active:number;version:number;owner_id:string|null}
function fail(message:string,status:400|403|404|409):never{throw new HTTPException(status,{message});}

function permitted(env:Env,user:User){
 if(!hasRole(user,'admin'))fail('An administrator is required.',403);
 if(hostedConfig(env))fail('Hosted workspaces manage members separately.',403);
}
const select=`SELECT u.id,u.name,u.email,m.roles,m.active,${ownerId} AS owner_id,
  COALESCE((SELECT version FROM aggregates WHERE generation=? AND collection='identities' AND id=u.id),0) AS version
  FROM "user" u JOIN members m ON m.user_id=u.id`;
function shown(row:Row,user:User):ClubMember{
 const roles=JSON.parse(row.roles) as Role[],owner=row.id===row.owner_id,self=row.id===user.id;
 return {id:row.id,name:row.name,email:row.email,roles,active:row.active===1,version:row.version,owner,self,
  canChange:!owner&&!self&&(user.id===row.owner_id||!roles.includes('admin'))};
}
const sameRoles=(a:readonly Role[],b:readonly Role[])=>[...a].sort().join()===[...b].sort().join();
const scores=(roles:readonly Role[])=>roles.some(role=>role==='admin'||role==='scorer');

export async function listMembers(env:Env,user:User){
 permitted(env,user);
 const state=await site(env.DB),rows=(await env.DB.prepare(select+' ORDER BY u.name COLLATE NOCASE,u.email').bind(state.generation).all<Row>()).results;
 return {owner:rows.some(row=>row.owner_id===user.id),members:rows.map(row=>shown(row,user))};
}

/** Current tasks someone gave this member. An archer's own card needs no scorer role. */
async function givenTasks(db:D1Database,state:Site,userId:string):Promise<Aggregate<Grant>[]>{
 const rows=await db.prepare(`SELECT * FROM aggregates WHERE ${givenTask}`).bind(state.generation,userId).all<Aggregate<string>>();
 return rows.results.map(row=>({...row,body:JSON.parse(row.body) as Grant}));
}
const givenTask=`generation=? AND collection='grants' AND deleted=0 AND json_extract(body,'$.userId')=?
  AND json_extract(body,'$.revoked')=0 AND julianday(json_extract(body,'$.expiresAt'))>julianday('now')
  AND json_extract(body,'$.selfScoring') IS NOT 1`;

export async function changeMember(env:Env,user:User,userId:string,input:unknown):Promise<{member:ClubMember;endedAssignments:number}>{
 permitted(env,user);
 const parsed=change.safeParse(input);if(!parsed.success)fail('Check the choices for this member.',400);
 const value=parsed.data,kind=kinds[value.action];
 // Scores arriving at the same time can't get in the way. Only a new or changed task needs another look.
 for(let attempt=0;attempt<3;attempt++){
  const state=await site(env.DB),read=()=>env.DB.prepare(select+' WHERE u.id=?').bind(state.generation,userId).first<Row>();
  const row=await read();if(!row)fail('Choose a member.',404);
  const before=shown(row,user),next=value.action==='roles'?value.roles:before.roles;
  if(before.self)fail('You can’t change or remove your own account.',403);
  if(before.owner)fail('The club owner can’t be changed or removed.',403);
  const ownerOnly=before.roles.includes('admin')||next.includes('admin');
  if(ownerOnly&&row.owner_id!==user.id)fail('Only the club owner can add, change or remove a club admin.',403);
  if(before.version!==value.expectedVersion){
   // The reply to this same change may have been lost. That only counts while nothing has changed since.
   const saved=before.version===value.expectedVersion+1&&await earlierSave<User>(env.DB,state,user,kind,{collection:'identities',id:userId,expectedVersion:value.expectedVersion},body=>sameRoles(body.roles,next)||value.action!=='roles');
   if(!saved)fail('Someone else changed this member. Check their access and try again.',409);
   return {member:before,endedAssignments:0};
  }
  if(value.action==='restore'?before.active:!before.active)fail(value.action==='restore'?'This member already has access.':'This member was removed. Restore their access first.',409);
  if(value.action==='roles'&&sameRoles(before.roles,next))fail('Choose something different to save.',400);

  // Tasks don't look at roles when they are used, so end them when a member stops being a scorer.
  // Everything else a role allows is checked against the current roles on every request.
  const stopsScoring=scores(before.roles)&&!scores(next),tasks=stopsScoring?await givenTasks(env.DB,state,userId):[];
  // The save compares this version, so it has to be the one checked above. Reading it again could pick up a later change.
  const identity=(roles:Role[])=>({id:userId,name:before.name,email:before.email,roles});
  const changes:Change[]=[{collection:'identities',id:userId,before:before.version?{generation:state.generation,collection:'identities',id:userId,version:before.version,body:identity(before.roles),deleted:0}:null,body:identity(next)},
   ...tasks.map(task=>({collection:'grants',id:task.id,before:task,body:revokeAssignment(task)}))];
  const active=value.action!=='remove',losesAdmin=before.roles.includes('admin')&&(!active||!next.includes('admin'));
  const session=(user as User&{sessionId?:string}).sessionId;
  const conditions=['EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=? AND roles=?)',`${ownerId} IS NOT ?`],values:(string|number)[]=[userId,row.active,row.roles,userId];
  if(session){conditions.push(`EXISTS(SELECT 1 FROM "session" s WHERE s.id=? AND s.userId=? AND ${sessionExpiry})`);values.push(session,user.id);}
  if(ownerOnly){conditions.push(`${ownerId}=?`);values.push(user.id);}
  if(stopsScoring){
   conditions.push(`NOT EXISTS(SELECT 1 FROM aggregates WHERE ${givenTask} AND id NOT IN (SELECT value FROM json_each(?)))`);
   values.push(state.generation,userId,JSON.stringify(tasks.map(task=>task.id)));
  }
  const saved=await commit(env.DB,state,user,changes,{kind,before:{userId,roles:before.roles,active:before.active},
   after:{userId,roles:next,active,...(tasks.length?{endedAssignments:tasks.map(task=>task.id)}:{})}},[],marker=>[
   env.DB.prepare(`UPDATE members SET roles=?,active=? WHERE user_id=? AND ${gate}`).bind(JSON.stringify(next),active?1:0,userId,marker),
   // Includes a sign-in that finished just after an earlier removal, and half-finished two-factor sign-ins.
   ...(value.action==='roles'?[]:[
    env.DB.prepare(`DELETE FROM "session" WHERE userId=? AND ${gate}`).bind(userId,marker),
    env.DB.prepare(`DELETE FROM verification WHERE value=? AND ${gate}`).bind(userId,marker)]),
   // An unused invitation could otherwise let a former admin back in as one.
   ...(losesAdmin?[env.DB.prepare(`DELETE FROM invites WHERE created_by=? AND claimed_by IS NULL AND ${gate}`).bind(userId,marker)]:[]),
  ],undefined,[],{conditions,values});
  if(saved)return {member:shown((await read())!,user),endedAssignments:tasks.length};
 }
 fail('This member’s access is changing right now. Try again.',409);
}

export function memberRoutes(app:Hono<AppEnv>){
 app.get('/api/admin/members',async c=>c.json(await listMembers(c.env,c.get('user'))));
 app.post('/api/admin/members/:id',async c=>c.json(await changeMember(c.env,c.get('user'),c.req.param('id'),await readJson(c.req.raw,2048))));
}
