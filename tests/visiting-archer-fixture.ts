import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,expect,vi} from 'vitest';
import {defaultAnalysisMetrics} from '../src/domain/analysis';
import type {ComparisonViewResult} from '../src/domain/cohorts';
import {progressRecords} from '../src/domain/coaching';
import {defaultPreset} from '../src/domain/seed';
import type {Bootstrap,Grant,OperationReceipt,Person,ScoreOperation,User} from '../src/domain/types';
import * as authentication from '../src/server/auth';
import {commit,site,type Env} from '../src/server/db';
import {app} from '../src/server/index';

const databases:DatabaseSync[]=[];
afterEach(()=>{vi.restoreAllMocks();for(const sql of databases.splice(0))sql.close();});

export const date='2026-12-12',eventId='winter-open',clubId='harbor-club',guestName='Nora Private Lake',memberName='Omar Private Reed';
export type Card={id:string;bow:string;ends:string[][]};
// Hand totals: 8+9+7+6 = 30, 10+10+9+8 = 37 and 5+4+3+2 = 14.
export const recurve:Card={id:'nora-recurve',bow:'Recurve',ends:[['8','9'],['7','6']]};
export const compound:Card={id:'nora-compound',bow:'Compound',ends:[['10','10'],['9','8']]};
export const home:Card={id:'omar-recurve',bow:'Recurve',ends:[['5','4'],['3','2']]};

/** Every migration over an in-memory database, with no accounts. */
function database(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 const folder=new URL('../migrations/',import.meta.url);
 for(const file of readdirSync(folder).filter(name=>name.endsWith('.sql')).sort())sql.exec(readFileSync(new URL(file,folder),'utf8'));
 let lose=false;
 class Statement{
  constructor(readonly query:string,readonly values:SQLInputValue[]=[]){}
  bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}
  execute(){
   const statement=sql.prepare(this.query);
   if(!statement.columns().length)return {success:true,results:[],meta:{changes:Number(statement.run(...this.values).changes)}};
   const results=statement.all(...this.values);
   return {success:true,results,meta:{changes:results.length}};
  }
  async first(){return sql.prepare(this.query).get(...this.values)??null;}
  async all(){return this.execute();}
  async run(){return this.execute();}
 }
 const DB={
  prepare:(query:string)=>new Statement(query),
  async batch(statements:Statement[]){
   sql.exec('BEGIN');
   let results;
   try{results=statements.map(statement=>statement.execute());sql.exec('COMMIT');}
   catch(error){if(sql.isTransaction)sql.exec('ROLLBACK');throw error;}
   if(lose&&statements.some(s=>s.query.includes('INSERT INTO operations'))){lose=false;throw Error('The committed reply was lost.');}
   return results;
  },
 } as unknown as D1Database;
 const env={DB,APP_ORIGIN:'https://club.test',EVIDENCE:{},BETTER_AUTH_SECRET:'synthetic-secret'.repeat(4)} as Env;
 sql.exec('UPDATE site SET initialized=1');
 return {sql,DB,env,loseReply:()=>{lose=true;}};
}
function addAccount(sql:DatabaseSync,id:string,name:string,role:User['roles'][number]):User{
  const user:User={id,name,email:id+'@club.test',roles:[role]};
  sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,1,0,0)').run(id,name,user.email);
  sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(id,JSON.stringify(user.roles));
  sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,0,0,?)')
   .run('session-'+id,new Date(Date.now()+3600_000).toISOString(),'token-'+id,id);
  Object.defineProperty(user,'sessionId',{value:'session-'+id});
  return user;
}

/** A new workspace that can accept a restored backup. */
export async function restoreTarget(){
 const {sql,DB,env}=database(),admin=addAccount(sql,'new-owner','New owner','admin');
 await commit(DB,await site(DB),admin,[{collection:'identities',id:admin.id,before:null,body:{...admin}}],{kind:'owner-initialized'});
 return {env,admin};
}

/** The real routes, with only the signed-in account replaced. */
export async function visitingArcherFixture(){
 const {sql,DB,env,loseReply}=database(),account=(id:string,name:string,role:User['roles'][number])=>addAccount(sql,id,name,role);
 const admin=account('organizer','Organizer','admin'),keeper=account('keeper','Sam Keeper','scorer');
 const guest=account('visitor',guestName,'participant'),stranger=account('stranger','Kit Finch','participant');
 // Joining the workspace records each account in its history.
 await commit(DB,await site(DB),admin,[admin,keeper,guest,stranger].map(body=>({collection:'identities',id:body.id,before:null,body:{...body}})));
 let actor=admin;
 vi.spyOn(authentication,'currentUser').mockImplementation(async()=>actor);
 const logs:string[]=[];
 for(const level of ['info','warn','error','log'] as const)vi.spyOn(console,level).mockImplementation((...values)=>{logs.push(values.map(String).join(' '));});

 const get=async(user:User,path:string)=>{actor=user;return app.request('/api/'+path,{},env);};
 const send=async(user:User,path:string,body:object)=>{
  actor=user;
  return app.request('/api/'+path,{method:'POST',headers:{Origin:env.APP_ORIGIN!,'Content-Type':'application/json'},body:JSON.stringify(body)},env);
 };
 async function ok<T>(response:Response|Promise<Response>){
  const reply=await response,text=await reply.text();
  expect(reply.status,text.slice(0,300)).toBe(200);
  return JSON.parse(text) as T;
 }
 const read=<T,>(user:User,path:string)=>ok<T>(get(user,path));
 const post=<T=unknown,>(user:User,path:string,body:object)=>ok<T>(send(user,path,body));
 const boot=(user=admin)=>read<Bootstrap>(user,'bootstrap');
 const {siteId,generation}=await boot();
 const command=(id:string,definition:object,expectedVersion=0)=>
  ({id,commandId:crypto.randomUUID(),expectedVersion,expectedGeneration:generation,reason:'Winter open',definition});

 const preset={...defaultPreset,id:'two-ends',name:'Two ends',ends:2,arrowsPerEnd:2,openingEnds:1,closingEnds:1};
 const omar:Person={id:'omar',name:memberName,bowTypes:['Recurve'],fields:{},coachIds:[],guardianIds:[]};
 await post(admin,'admin/presets',{item:preset});
 await post(admin,'admin/people',{item:omar});
 await post(admin,'clubs',command(clubId,{name:'Harbor Archers',active:true}));
 await post(admin,'clubs/'+clubId+'/membership',command('omar-membership',{clubId,personId:omar.id,periods:[{id:'joined',joinedOn:'2026-01-01',leftOn:null}]}));
 await post(admin,'event-management/configuration',{...command(eventId,{name:'Winter open',date,timezone:'UTC',
  presetId:preset.id,presetVersion:1,recordPolicy:'single'}),host:{kind:'club',clubId,clubVersion:1,name:'Harbor Archers'},registrationOpen:true,guestRequests:true});
 const nora=(await read<{guestProfile:{id:string;name:string}}>(guest,'event-management/'+eventId)).guestProfile;
 const registration=(card:Card,person:{id:string;name:string},state:string,division:string,expectedVersion=0)=>command('registration-'+card.id,{
  eventId,entryId:card.id,personId:person.id,bow:card.bow,state,hostRef:{id:eventId,version:1},
  representation:{kind:'external-club',declaredName:'East Ridge Archery'},representationSource:{kind:'declared'},decisionReason:null,
  setup:{name:person.name,archerNumber:person===omar?'12':'41',division,distance:18,unit:'m',face:'40 cm',shootingOrder:false}
 },expectedVersion);
 async function enter(division:string){
  for(const card of [recurve,compound]){
   await post(guest,'event-management/registration',{...registration(card,nora,'requested',''),newPerson:{...nora,bowTypes:[card.bow]}});
   await post(admin,'event-management/registration',registration(card,nora,'accepted',division,1));
  }
  await post(admin,'event-management/registration',registration(home,omar,'accepted','Open'));
 }
 async function assign(){
  return (await post<{item:Grant}>(admin,'admin/grants',{item:{id:'keeper-grant',userId:keeper.id,keeperId:keeper.id,keeperName:keeper.name,eventId,roundId:eventId,
   entryIds:[recurve.id,compound.id,home.id],slot:'A',mode:'digital',actions:['score'],expiresAt:'2099-01-01T00:00:00.000Z',revoked:false}})).item;
 }
 async function operations(grant:Grant,cards=[recurve,compound,home]){
  const {laneVisits}=await boot();
  return cards.flatMap(card=>card.ends.map((symbols,index):ScoreOperation=>({
   id:crypto.randomUUID(),siteId,generation,deviceId:'field-phone',grantId:grant.id,eventId,roundId:eventId,entryId:card.id,keeperId:keeper.id,slot:'A',
   end:index+1,baseRevision:0,predecessorId:null,laneVisitId:laneVisits.find(visit=>visit.entryId===card.id)!.id,policyDeclarationId:grant.policyDeclarationId,
   marks:symbols.map((symbol,arrow)=>({id:[card.id,index,arrow].join('-'),symbol})),orderKnown:false,outOfOrder:false,kind:'marks',source:'digital',
   clientAt:'2026-12-12T10:00:00.000Z'
  })));
 }
 const deliver=async(batch:ScoreOperation[],user=keeper)=>(await post<{receipts:OperationReceipt[]}>(user,'operations',{operations:batch})).receipts;
 const declare=async()=>post(admin,'coaching/activity',{id:crypto.randomUUID(),eventId,roundId:eventId,environment:'competition',occurredOn:date,
  expectedPreviousId:null,reason:'Winter open results',expectedRevision:(await boot()).revision});
 const populations={visitor:{kind:'archers',archerIds:[nora.id]},all:{kind:'archers',archerIds:[nora.id,omar.id].sort()},club:{kind:'club',clubId}};
 const view=(name:keyof typeof populations,bow:string)=>'view-'+name+'-'+bow;
 async function compare(){
  for(const name of Object.keys(populations) as (keyof typeof populations)[])for(const bow of ['Recurve','Compound'])await post(admin,'coaching/views',{
   id:view(name,bow),commandId:crypto.randomUUID(),expectedVersion:0,name:name+' '+bow,reason:'Winter review',definition:{population:populations[name],
    from:'2026-12-01',to:'2026-12-31',setup:{presetId:preset.id,presetVersion:1,bow,distance:18,unit:'m',face:'40 cm'},
    metrics:defaultAnalysisMetrics(preset),includeProvisional:false,doubleOnly:false,selection:{kind:'matching'},
    display:{tab:'archers',sort:'date-desc',columns:['total','arrowMean','status','coverage','notes']}}
  });
 }
 const comparison=async(name:keyof typeof populations,bow:string)=>
  (await read<{comparison:ComparisonViewResult}>(admin,'coaching/comparison?viewId='+view(name,bow))).comparison;
 const counted=async(name:keyof typeof populations,bow:string)=>
  (await comparison(name,bow)).included.map(row=>[row.entryId,row.analysis.total]).sort();
 const progress=async(user=admin)=>progressRecords(await boot(user),nora.id)
  .map(row=>[row.entryId,row.setup?.bow,row.achievement?.value??null]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])));
 const stored=()=>sql.prepare(`SELECT collection,id,version,body FROM aggregates WHERE collection IN ('scores','rounds','laneVisits') ORDER BY collection,id`).all();
 return {sql,env,admin,keeper,guest,stranger,siteId,generation,nora,logs,account,registration,get,send,read,post,boot,enter,assign,operations,deliver,declare,compare,comparison,counted,progress,stored,
  view,loseReply};
}

/** Make another device's save land just before one chosen database statement. */
export function savesArriving(f:Awaited<ReturnType<typeof visitingArcherFixture>>){
 const DB=f.env.DB,prepare=DB.prepare.bind(DB);let count=0,at=-1,save=()=>{};
 vi.spyOn(DB,'prepare').mockImplementation(query=>{if(count++===at)save();return prepare(query);});
 /** Runs `request`, with the save before statement `index`. Returns how many statements it ran. */
 return async<T,>(request:()=>Promise<T>,index=-1,change=()=>{f.sql.exec('UPDATE site SET revision=revision+1');})=>{
  f.sql.exec('DELETE FROM rate_limits');count=0;at=index;save=change;
  try{return {reply:await request(),statements:count};}finally{at=-1;}
 };
}
