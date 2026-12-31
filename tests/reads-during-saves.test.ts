import {expect,it} from 'vitest';
import type {User} from '../src/domain/types';
import {app} from '../src/server/index';
import {clubId,eventId,home,recurve,savesArriving,visitingArcherFixture} from './visiting-archer-fixture';

// Routes a save can't interrupt, or that need a setup of their own.
const elsewhere=[
 '/api/ready','/api/access/reauth','/api/hosted/sign-in','/api/hosted/account','/api/hosted/workspaces','/api/admin/hosted/members','/api/admin/hosted/members/:id',
 '/api/admin/hosted/ownership/review/:id','/api/admin/hosted/invitations', // hosted accounts, outside the club's records
 '/api/public/:token', // audiences-server
 '/api/card-copies/:id','/api/evidence/:id/file','/api/paper-cards/:id','/api/paper-review/previous', // stored files: evidence-integrity, paper-card-server
 '/api/event-management/:eventId/operations/publication-reviews/:reviewId', // publication-reviews
 '/api/export/file','/api/restore/files', // one transfer's own files
];
it('answers every read while other people are saving',async()=>{
 const f=await visitingArcherFixture();await f.enter('Open');const grant=await f.assign(),operations=await f.operations(grant);
 await f.deliver(operations);await f.declare();await f.compare();
 // Another phone kept the same end differently, so one score needs a decision.
 await f.deliver([{...operations[0],id:crypto.randomUUID(),marks:[{id:'other-1',symbol:'1'},{id:'other-2',symbol:'1'}]}]);
 await f.post(f.admin,'goals',{id:'goal',commandId:'goal-command',expectedVersion:0,archerId:'omar',type:'process',target:3,startsOn:'2026-12-01',due:'2026-12-31',text:'Steady release',activitySource:'declared',unit:'routines'});
 const conflicted=(await f.boot()).scores.find(score=>score.conflict)!.id,event='event-management/'+eventId;
 const reads:[path:string,...users:User[]][]=[
  ['session',f.admin],['bootstrap',f.admin,f.keeper,f.guest],['changes?after=0',f.admin],['events/'+eventId+'/results',f.guest],
  ['archer-export/archers',f.admin,f.guest],['archer-export',f.guest],['export',f.admin],['audit',f.admin],['health',f.admin],
  ['admin/users',f.admin],['admin/invites',f.admin],['admin/password-resets',f.admin],['admin/members',f.admin],['password-reset/last',f.admin],
  ['clubs',f.admin],['clubs/'+clubId,f.admin],['clubs/'+clubId+'/history?kind=club&id='+clubId,f.admin],['clubs/'+clubId+'/relationship?kind=membership&targetId=omar',f.admin],
  ['coaching/progress?goalId=goal',f.admin],['coaching/club-roster?clubId='+clubId,f.admin],['coaching/comparison?viewId='+f.view('club','Recurve'),f.admin],['coaching/comparison?viewId='+f.view('all','Recurve'),f.admin],
  ['event-management',f.admin],['event-management/options',f.admin],[event,f.admin,f.guest],[event+'/history?kind=host&id='+eventId,f.admin],[event+'/relationship?kind=registration&targetId=omar&bow='+home.bow,f.admin],
  [event+'/overview',f.admin],[event+'/live',f.admin],[event+'/operations/hold/access?date=2027-01-01',f.admin],[event+'/operations/preparation',f.admin],[event+'/operations/preparation/accounts',f.admin],
  [event+'/operations/audience',f.admin],[event+'/operations/divisions',f.admin],[event+'/operations/submissions',f.admin],
  [event+'/operations/review?kind=publish',f.admin],[event+'/operations/review?kind=correction&roundId='+eventId+'&entryId='+recurve.id,f.admin],
  ['paper-cards?eventId='+eventId+'&roundId='+eventId,f.admin],['score-conflicts?scoreId='+conflicted,f.admin],['paper-review?scoreId='+conflicted,f.admin],['check-in/checkers?eventId='+eventId,f.admin],
 ];
 // A new read has to be added here, or to the short list above.
 const matches=(route:string)=>new RegExp('^'+route.replace(/:\w+/g,'[^/]+')+'$');
 const routes=[...new Set(app.routes.filter(route=>route.method==='GET').map(route=>route.path))].filter(route=>!elsewhere.includes(route));
 expect(routes.filter(route=>!reads.some(([path])=>matches(route).test('/api/'+path.split('?')[0])))).toEqual([]);

 const during=savesArriving(f),refused:string[]=[];
 for(const [path,...users] of reads)for(const user of users){
  const {reply,statements}=await during(()=>f.get(user,path));
  expect(reply.status,path+' '+await reply.clone().text()).toBe(200);
  for(let index=0;index<statements;index++){
   const {reply:busy}=await during(()=>f.get(user,path),index);
   if(busy.status!==200)refused.push(`${path} as ${user.id}, statement ${index}: ${busy.status} ${await busy.text()}`);
  }
 }
 expect(refused).toEqual([]);
},30_000);
