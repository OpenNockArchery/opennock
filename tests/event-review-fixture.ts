import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,expect} from 'vitest';
import type {Event,User,Entry,Round,ScoreEnd,LaneVisit} from '../src/domain/types';
import {EVENT_ACTIONS,type EventAuthority,type EventAction} from '../src/domain/event-management';
import {eventAuthoritySchema} from '../src/server/event-management-schema';
import {authorizeEventAction} from '../src/server/event-access';
import {type EventCommand} from '../src/server/event-command';
import {defaultPreset} from '../src/domain/seed';
import {commit,site,type Env,type Change} from '../src/server/db';

const databases:DatabaseSync[]=[];
afterEach(()=>databases.splice(0).forEach(db=>db.close()));
export async function eventReviewFixture(){
 const sql=new DatabaseSync(':memory:');databases.push(sql);
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(file=>file.endsWith('.sql')).sort())sql.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let beforeBatch:(()=>Promise<void>)|undefined,afterRead:{match:(query:string)=>boolean;run:()=>Promise<void>}|undefined,failAt=-1,lose=false;
 class Statement{constructor(readonly query:string,readonly values:SQLInputValue[]=[]){ }bind(...values:SQLInputValue[]){if(values.length>100)throw Error('D1 parameter limit');return new Statement(this.query,values);}async first(){const result=sql.prepare(this.query).get(...this.values)??null;if(afterRead?.match(this.query)){const hook=afterRead;afterRead=undefined;await hook.run();}return result;}async all(){return {success:true,results:sql.prepare(this.query).all(...this.values)};}}
 const db={prepare:(query:string)=>new Statement(query),async batch(statements:Statement[]){const hook=beforeBatch;beforeBatch=undefined;if(hook)await hook();sql.exec('BEGIN');let result;try{result=statements.map((statement,index)=>{if(index===failAt){failAt=-1;throw Error('synthetic SQL failure with private payload');}return {success:true,meta:{changes:Number(sql.prepare(statement.query).run(...statement.values).changes)}};});sql.exec('COMMIT');}catch(error){sql.exec('ROLLBACK');throw error;}if(lose){lose=false;throw Error('synthetic lost committed response');}return result;}} as unknown as D1Database;
 const owner:User={id:'owner',name:'Owner',email:'owner@example.test',roles:['admin']},manager:User={id:'manager',name:'Event helper',email:'helper@example.test',roles:['scorer']},other:User={id:'other',name:'Another helper',email:'other@example.test',roles:['scorer']};
 for(const user of [owner,manager,other]){sql.prepare('INSERT INTO "user"(id,name,email,emailVerified,createdAt,updatedAt) VALUES(?,?,?,?,?,?)').run(user.id,user.name,user.email,1,0,0);sql.prepare('INSERT INTO members(user_id,roles) VALUES(?,?)').run(user.id,JSON.stringify(user.roles));const session='session-'+user.id;sql.prepare('INSERT INTO "session"(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)').run(session,new Date(Date.now()+3600_000).toISOString(),'token-'+user.id,0,0,user.id);Object.defineProperty(user,'sessionId',{value:session});}
 const env:Env={DB:db,EVIDENCE:{} as R2Bucket,BETTER_AUTH_SECRET:'synthetic-secret'.repeat(4)};
 const seed=async(changes:Change[])=>expect(await commit(db,await site(db),owner,changes)).toBe(true);
 const event={id:'north',name:'North event',date:'2026-11-22',timezone:'UTC',presetId:'rules',presetVersion:1,recordPolicy:'double',status:'draft',publicToken:'private-public-token',participantLive:false,spectatorLive:false,venueLive:false,spectatorIdentity:'numbers',venueIdentity:'numbers'} as Event;
 await seed([{collection:'events',id:event.id,before:null,body:event},{collection:'events',id:'south',before:null,body:{...event,id:'south'}}]);
 const state=await site(db),definition={eventId:event.id,userId:manager.id,actions:[...EVENT_ACTIONS],revoked:false,expiresAt:null,issuedSiteId:state.site_id,issuedGeneration:state.generation};
 const authority:EventAuthority={id:'north-authority',...definition,revision:1,history:[{id:crypto.randomUUID(),version:1,at:new Date().toISOString(),actorId:owner.id,actorName:owner.name,reason:'Explicit operational permission',commandId:crypto.randomUUID(),requestHash:'a'.repeat(64),definition}]};
 expect(eventAuthoritySchema.safeParse(authority).success).toBe(true);await seed([{collection:'eventAuthorities',id:authority.id,before:null,body:authority}]);sql.prepare('INSERT INTO event_authority_activations VALUES(?,?,?)').run(1,authority.id,1);
 const preset={...defaultPreset,id:'rules',version:1,ends:1,arrowsPerEnd:1,openingEnds:1,closingEnds:1,recordPolicy:'double' as const};
 const round:Round={id:'north',eventId:'north',name:'Review round',ordinal:1,presetId:'rules',presetVersion:1,status:'open',policyDeclarations:[{id:'initial',policy:'double',kind:'initial',effectiveAt:new Date().toISOString(),actorId:owner.id,scope:'whole-round'}]};
 const entry:Entry={id:'entry',eventId:'north',archerId:'person',name:'Synthetic Archer',archerNumber:'1',bow:'Recurve',division:'Open',groupId:null,laneId:null,distance:18,unit:'m',face:'40cm',status:'accepted',shootingOrder:false};
 const visit:LaneVisit={id:'visit',eventId:'north',roundId:'north',entryId:'entry',groupId:null,laneId:null,firstEnd:1,lastEnd:null,distance:18,unit:'m',face:'40cm',at:new Date().toISOString(),actorId:owner.id,kind:'visit',setup:{bow:'Recurve',division:'Open',archerNumber:'1'}};
 const score=(slot:'A'|'B'):ScoreEnd=>({id:'score-'+slot,eventId:'north',roundId:'north',policyDeclarationId:'initial',entryId:'entry',keeperId:slot==='A'?manager.id:other.id,keeperName:slot==='A'?manager.name:other.name,slot,end:1,marks:[{id:'arrow-'+slot,symbol:'10'}],revision:1,lastOperationId:'original-'+slot,orderKnown:true,outOfOrder:false,source:'digital',actorId:slot==='A'?manager.id:other.id,clientAt:new Date().toISOString(),receivedAt:new Date().toISOString(),laneVisitId:'visit'});
 await seed([{collection:'presets',id:'rules@1',before:null,body:preset},{collection:'rounds',id:'north',before:null,body:round},{collection:'entries',id:'entry',before:null,body:entry},{collection:'laneVisits',id:'visit',before:null,body:visit},...(['A','B'] as const).map(slot=>({collection:'scores',id:'score-'+slot,before:null,body:score(slot)}))]);
 const context=(user=manager,required:EventAction|readonly EventAction[]='prepare',eventId=event.id)=>site(db).then(state=>authorizeEventAction(db,state,user,eventId,required));
 const command=():EventCommand<{name:string;expectedVersion:number}>=>({commandId:crypto.randomUUID(),eventId:event.id,expectedGeneration:1,kind:'round-save',input:{name:'First reviewed result',expectedVersion:0}});
 const options=(value=command())=>({changes:[{collection:'groups',id:value.commandId,before:null,body:{id:value.commandId,eventId:event.id,name:value.input.name}}],audit:{kind:'event-test',reason:'Reviewed original result'},result:{name:value.input.name,recordVersion:1}});
 const counts=()=>Object.fromEntries(['aggregates','mutations','journal','audit'].map(table=>[table,Number((sql.prepare('SELECT COUNT(*) AS n FROM '+table).get() as {n:number}).n)]));
 return {sql,db,env,owner,manager,other,seed,event,authority,preset,round,entry,visit,score,context,command,options,counts,before:(hook:()=>Promise<void>)=>{beforeBatch=hook;},afterRead:(match:(query:string)=>boolean,run:()=>Promise<void>)=>{afterRead={match,run};},fail:(index:number)=>{failAt=index;},lose:()=>{lose=true;}};
}

