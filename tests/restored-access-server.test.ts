import {describe,expect,it,vi} from 'vitest';
import {serializeSignedCookie} from 'better-call';
import type {Bootstrap,Grant,OperationReceipt,Person,ScoreOperation,User} from '../src/domain/types';
import * as authentication from '../src/server/auth';
import {hash,type Env} from '../src/server/db';
import {app} from '../src/server/index';
import type {Bundle} from '../src/server/portability';
import {clubId,compound,date,eventId,home,recurve,restoreTarget,visitingArcherFixture} from './visiting-archer-fixture';

/** Send one request to an installation. The signed-in account is whoever `as` names. */
async function call(env:Env,as:User,path:string,body?:object){
 vi.mocked(authentication.currentUser).mockImplementation(async()=>as);
 return app.request('/api/'+path,body?{method:'POST',headers:{Origin:env.APP_ORIGIN!,'Content-Type':'application/json'},body:JSON.stringify(body)}:{},env);
}
async function ok<T>(response:Promise<Response>){
 const reply=await response,text=await reply.text();
 expect(reply.status,text.slice(0,300)).toBe(200);
 return JSON.parse(text) as T;
}
async function join(env:Env,id:string,name:string,role:User['roles'][number]){
 const user:User={id,name,email:id+'@club.test',roles:[role]};
 await env.DB.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,0,0)').bind(id,name,user.email).run();
 await env.DB.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').bind(id,JSON.stringify(user.roles)).run();
 return user;
}

/** A visitor with two scored entries, a scorer assignment, self-scoring on and an unused invitation. */
async function source(){
 const f=await visitingArcherFixture();await f.enter('Open');
 await f.post(f.admin,'event-management/configuration',{id:eventId,commandId:crypto.randomUUID(),expectedVersion:1,expectedGeneration:f.generation,reason:'Allow self-scoring',
  definition:{name:'Winter open',date,timezone:'UTC',presetId:'two-ends',presetVersion:1,recordPolicy:'single',allowSelfScoring:true},
  host:{kind:'club',clubId,clubVersion:1,name:'Harbor Archers'},registrationOpen:true,guestRequests:true});
 const grant=await f.assign();
 await f.deliver(await f.operations(grant,[recurve,home]));
 const {token}=await f.post<{token:string}>(f.admin,'admin/invites',{email:'late@club.test',name:'Late joiner',roles:['participant']});
 return {...f,grant,token};
}

describe('access after a restore',()=>{
 it('brings no session or invitation across',async()=>{
  const f=await source();
  const bundle=await f.read<Bundle>(f.admin,'export');
  for(const secret of ['token-visitor',f.token,await hash(f.token)])expect(JSON.stringify(bundle)).not.toContain(secret);
  const target=await restoreTarget();
  await ok(call(target.env,target.admin,'restore',{bundle}));

  // Real sign-in checks from here on.
  vi.mocked(authentication.currentUser).mockRestore();
  const cookie=(await serializeSignedCookie('__Secure-better-auth.session_token','token-visitor',f.env.BETTER_AUTH_SECRET!,{httpOnly:true,secure:true,path:'/'})).split(';')[0]!;
  // The sign-in library only recognizes a database that has exec, as D1 does.
  const signedIn=async(env:Env)=>(await app.request('/api/bootstrap',{headers:{Cookie:cookie}},{...env,DB:Object.assign(env.DB,{exec:async()=>{}})})).status;
  expect(await signedIn(f.env)).toBe(200);
  expect(await signedIn(target.env)).toBe(401);
  const accept=await app.request('/api/invites/accept',{method:'POST',headers:{Origin:target.env.APP_ORIGIN!,'Content-Type':'application/json'},
   body:JSON.stringify({token:f.token,name:'Late joiner',password:'synthetic-Password-1!'})},target.env);
  expect(accept.status,await accept.clone().text()).toBe(400);
  expect(await target.env.DB.prepare('SELECT COUNT(*) AS n FROM invites').first()).toEqual({n:0});
 });

 it('shows history only after an organizer links the new account, and never lets it score unassigned',async()=>{
  const f=await source();
  const bundle=await f.read<Bundle>(f.admin,'export');
  const target=await restoreTarget(),{env,admin}=target;
  await ok(call(env,admin,'restore',{bundle}));
  const boot=(user:User)=>ok<Bootstrap>(call(env,user,'bootstrap'));
  // The same name and email as before, and the old scorer's too.
  const again=await join(env,'visitor-again',f.guest.name,'participant'),keeper=await join(env,'keeper-again',f.keeper.name,'scorer');
  const nothing=async(user:User)=>{
   const data=await boot(user);
   expect([data.people,data.entries,data.scores,data.grants]).toEqual([[],[],[],[]]);
  };
  await nothing(again);await nothing(keeper);
  const restored=await boot(admin);
  expect(restored.grants.map(grant=>grant.revoked)).toEqual([true]);
  const profile=restored.people.find(row=>row.id===f.nora.id) as Person&{_version:number};
  expect(profile.guardianIds).toEqual([f.guest.id]);
  const link={item:{...profile,guardianIds:[...profile.guardianIds,again.id]}};
  expect((await call(env,again,'admin/people',link)).status).toBe(403);
  await nothing(again);
  await ok(call(env,admin,'admin/people',link));

  const history=await boot(again);
  expect(history.people.map(row=>row.id)).toEqual([f.nora.id]);
  expect(history.entries.map(row=>row.id).sort()).toEqual([compound.id,recurve.id]);
  expect(history.scores.map(row=>[row.entryId,row.end,row.marks.map(mark=>mark.symbol)]).sort()).toEqual(recurve.ends.map((symbols,i)=>[recurve.id,i+1,symbols]));
  expect(history.grants).toEqual([]);
  await nothing(keeper);

  // Linking does not make the old profile the account's own, so it cannot self-score.
  const self=await call(env,admin,'admin/grants',{item:{id:'self',userId:again.id,keeperId:again.id,keeperName:again.name,eventId,roundId:eventId,
   entryIds:[recurve.id],slot:'A',mode:'digital',actions:['score'],selfScoring:true,expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}});
  expect([self.status,(await self.json() as {error:string}).error]).toEqual([403,'Choose the linked archer for this entry.']);

  // A late score under the old assignment is rejected, for the same person and a new scorer.
  const current=await boot(admin);
  const late=(keeperId:string):ScoreOperation=>({id:crypto.randomUUID(),siteId:current.siteId,generation:current.generation,deviceId:'old-phone',
   grantId:(f.grant as Grant).id,eventId,roundId:eventId,entryId:compound.id,keeperId,slot:'A',end:1,baseRevision:0,predecessorId:null,
   marks:[{id:crypto.randomUUID(),symbol:'10'},{id:crypto.randomUUID(),symbol:'10'}],source:'digital',kind:'marks',orderKnown:false,outOfOrder:false,
   clientAt:'2026-12-12T11:00:00.000Z',policyDeclarationId:f.grant.policyDeclarationId,laneVisitId:current.laneVisits.find(visit=>visit.entryId===compound.id)!.id});
  for(const user of [again,keeper]){
   const {receipts}=await ok<{receipts:OperationReceipt[]}>(call(env,user,'operations',{operations:[late(user.id)]}));
   expect(receipts.map(receipt=>receipt.status)).toEqual(['rejected']);
  }
  expect((await boot(admin)).scores.filter(row=>row.entryId===compound.id)).toEqual([]);
 });
});
