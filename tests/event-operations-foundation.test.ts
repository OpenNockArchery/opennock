import {readFileSync,readdirSync} from 'node:fs';
import {DatabaseSync,type SQLInputValue} from 'node:sqlite';
import {afterEach,describe,expect,it} from 'vitest';
import type {Event,User} from '../src/domain/types';
import {EVENT_ACTIONS,type EventAuthority,type EventAction} from '../src/domain/event-management';
import {eventAuthoritySchema} from '../src/server/event-management-schema';
import {authorizeEventAction} from '../src/server/event-access';
import {commitEventCommand,replayEventCommand,type EventCommand} from '../src/server/event-command';
import {commit,get,site,type Env,type Change} from '../src/server/db';

const databases:DatabaseSync[]=[];
afterEach(()=>databases.splice(0).forEach(db=>db.close()));
async function fixture(){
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
 const context=(user=manager,required:EventAction|readonly EventAction[]='prepare',eventId=event.id)=>site(db).then(state=>authorizeEventAction(db,state,user,eventId,required));
 const command=():EventCommand<{name:string;expectedVersion:number}>=>({commandId:crypto.randomUUID(),eventId:event.id,expectedGeneration:1,kind:'round-save',input:{name:'First reviewed result',expectedVersion:0}});
 const options=(value=command())=>({changes:[{collection:'groups',id:value.commandId,before:null,body:{id:value.commandId,eventId:event.id,name:value.input.name}}],audit:{kind:'event-test',reason:'Reviewed original result'},result:{name:value.input.name,recordVersion:1}});
 const counts=()=>Object.fromEntries(['aggregates','mutations','journal','audit'].map(table=>[table,Number((sql.prepare('SELECT COUNT(*) AS n FROM '+table).get() as {n:number}).n)]));
 return {sql,db,env,owner,manager,other,seed,event,authority,context,command,options,counts,before:(hook:()=>Promise<void>)=>{beforeBatch=hook;},afterRead:(match:(query:string)=>boolean,run:()=>Promise<void>)=>{afterRead={match,run};},fail:(index:number)=>{failAt=index;},lose:()=>{lose=true;}};
}

describe('shared event operation authorization and original receipts',()=>{
 it('supports all nine explicit actions without changing real roles or authorizing another event',async()=>{
  const f=await fixture(),context=await f.context(f.manager,EVENT_ACTIONS);expect(context.actions).toEqual(EVENT_ACTIONS);expect(context.user).toBe(f.manager);expect(context.user.roles).toEqual(['scorer']);
  await expect(f.context(f.manager,'prepare','south')).rejects.toMatchObject({status:403});await expect(f.context(f.other)).rejects.toMatchObject({status:403});
  await expect(f.context({...f.manager,roles:['admin']})).rejects.toMatchObject({status:403});
 });
 it('requires every action and exact current activation, while retaining trusted direct admin compatibility',async()=>{
  const f=await fixture();const current={...f.authority,actions:['prepare'] as EventAction[],history:f.authority.history.map(item=>({...item,definition:{...item.definition,actions:['prepare'] as EventAction[]}}))};
  f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='eventAuthorities'").run(JSON.stringify(current));
  expect((await f.context()).actions).toEqual(['prepare']);await expect(f.context(f.manager,['prepare','rule'])).rejects.toMatchObject({status:403});
  f.sql.exec('DELETE FROM event_authority_activations');await expect(f.context()).rejects.toMatchObject({status:403});
  expect((await f.context({...f.owner},'publish')).actions).toEqual(EVENT_ACTIONS);
 });
 it.each(['revoked','scope','generation','activation-version','expired','session-expired','session-malformed','session-deleted','member-inactive','member-roles'] as const)('fails closed for %s without issuing a context',async mode=>{
  const f=await fixture();
  if(mode==='revoked'||mode==='scope'||mode==='generation'||mode==='expired'){
   const updates=mode==='revoked'?{revoked:true}:mode==='scope'?{issuedSiteId:'elsewhere'}:mode==='generation'?{issuedGeneration:2}:{expiresAt:'2000-01-01T00:00:00.000Z'};
   const body={...f.authority,...updates,history:f.authority.history.map(item=>({...item,definition:{...item.definition,...updates}}))};f.sql.prepare("UPDATE aggregates SET body=? WHERE collection='eventAuthorities'").run(JSON.stringify(body));
  }else if(mode==='activation-version')f.sql.exec('UPDATE event_authority_activations SET authority_version=2');
  else if(mode==='session-expired'||mode==='session-malformed')f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').run(mode==='session-expired'?new Date(Date.now()-1).toISOString():'not-a-date',f.manager.id);
  else if(mode==='session-deleted')f.sql.prepare('DELETE FROM "session" WHERE userId=?').run(f.manager.id);
  else if(mode==='member-inactive')f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.manager.id);
  else f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('["participant"]',f.manager.id);
  const before=f.counts();await expect(f.context()).rejects.toMatchObject({status:403});expect(f.counts()).toEqual(before);
 });
 it.each(['session','activation','expiry','roles','event','generation'] as const)('rechecks %s atomically at the mutation marker',async mode=>{
  const f=await fixture(),context=await f.context(),command=f.command(),before=f.counts();f.before(async()=>{
   if(mode==='session')f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').run('2000-01-01T00:00:00.000Z',f.manager.id);
   if(mode==='activation')f.sql.exec('DELETE FROM event_authority_activations');
   if(mode==='expiry')f.sql.prepare("UPDATE aggregates SET body=json_set(body,'$.expiresAt','2000-01-01T00:00:00.000Z','$.history[0].definition.expiresAt','2000-01-01T00:00:00.000Z') WHERE collection='eventAuthorities'").run();
   if(mode==='roles')f.sql.prepare('UPDATE members SET roles=? WHERE user_id=?').run('["participant"]',f.manager.id);
   if(mode==='event')f.sql.prepare("UPDATE aggregates SET version=version+1 WHERE collection='events' AND id='north'").run();
   if(mode==='generation')f.sql.exec('UPDATE site SET generation=2');
  });await expect(commitEventCommand(f.env,context,command,f.options(command))).rejects.toMatchObject({status:mode==='event'?409:mode==='generation'?403:403});expect(f.counts()).toEqual(before);expect(await get(f.db,1,'groups',command.commandId)).toBeNull();
 });
 it('returns the original submitted result and mutation watermark after later changes, independent of object key order',async()=>{
  const f=await fixture(),command=f.command(),receipt=await commitEventCommand(f.env,await f.context(),command,f.options(command));expect(receipt.revision).toBe((await site(f.db)).revision);expect(receipt.result).toEqual({name:'First reviewed result',recordVersion:1});
  const before=await get<Record<string,unknown>>(f.db,1,'groups',command.commandId);await f.seed([{collection:'groups',id:command.commandId,before,body:{...before!.body,name:'Later current value'}}]);
  const retry={input:{expectedVersion:0,name:command.input.name},kind:command.kind,expectedGeneration:1,eventId:command.eventId,commandId:command.commandId};const counts=f.counts();expect(await replayEventCommand(f.env,await f.context(),retry)).toEqual(receipt);expect(f.counts()).toEqual(counts);
  await expect(replayEventCommand(f.env,await f.context(),{...command,input:{...command.input,name:'Changed'}})).rejects.toMatchObject({status:409});
  await expect(replayEventCommand(f.env,await f.context(f.owner),command)).rejects.toMatchObject({status:403});
 });
 it('recovers a committed response loss and simultaneous exact retry exactly once',async()=>{
  const f=await fixture(),command=f.command(),context=await f.context();f.lose();const receipt=await commitEventCommand(f.env,context,command,f.options(command));expect(await replayEventCommand(f.env,await f.context(),command)).toEqual(receipt);
  const next=f.command(),nextContext=await f.context();let concurrent:unknown;f.before(async()=>{concurrent=await commitEventCommand(f.env,nextContext,next,f.options(next));});expect(await commitEventCommand(f.env,nextContext,next,f.options(next))).toEqual(concurrent);
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM journal WHERE collection='groups' AND entity_id=?").get(next.commandId)).toEqual({n:1});
 });
 it('does not return private retained results through a stale caller privacy snapshot',async()=>{
  const f=await fixture(),command=f.command(),ctx=await f.context();await commitEventCommand(f.env,ctx,command,f.options(command));
  await expect(replayEventCommand(f.env,ctx,command)).rejects.toMatchObject({status:503});
  const fresh=await f.context();f.afterRead(query=>query.includes('SELECT body,mutation_id'),async()=>{await f.seed([{collection:'groups',id:'unrelated-change',before:null,body:{id:'unrelated-change',eventId:'north'}}]);});
  await expect(replayEventCommand(f.env,fresh,command)).rejects.toMatchObject({status:503});
 });
 it('rechecks permission on exact retries after revocation',async()=>{
  const f=await fixture(),command=f.command();await commitEventCommand(f.env,await f.context(),command,f.options(command));const ctx=await f.context();f.sql.exec('DELETE FROM event_authority_activations');await expect(replayEventCommand(f.env,ctx,command)).rejects.toMatchObject({status:403});
 });
 it('rechecks session revocation during receipt lookup even without a changed domain watermark',async()=>{
  const f=await fixture(),command=f.command();await commitEventCommand(f.env,await f.context(),command,f.options(command));const ctx=await f.context();
  f.afterRead(query=>query.includes('SELECT body,mutation_id'),async()=>{f.sql.prepare('DELETE FROM "session" WHERE userId=?').run(f.manager.id);});
  await expect(replayEventCommand(f.env,ctx,command)).rejects.toMatchObject({status:403});expect((await site(f.db)).revision).toBe(ctx.state.revision);
 });
 it('does not recover a lost response across an unrelated privacy change without caller revalidation',async()=>{
  const f=await fixture(),command=f.command(),ctx=await f.context();f.lose();
  // The first lookup is the preflight. Install the second-read hook only when
  // the actual transaction begins, so it catches post-commit recovery.
  f.before(async()=>{f.afterRead(query=>query.includes('SELECT body,mutation_id'),async()=>{await f.seed([{collection:'groups',id:'new-private-context',before:null,body:{id:'new-private-context',eventId:'north'}}]);});});
  await expect(commitEventCommand(f.env,ctx,command,f.options(command))).rejects.toMatchObject({status:503});
  const receipt=await replayEventCommand(f.env,await f.context(),command);expect(receipt?.result).toEqual(f.options(command).result);expect(receipt!.revision).toBeLessThan((await site(f.db)).revision);
 });
 it('rejects a concurrent reused ID with different submitted content without overwriting the winner',async()=>{
  const f=await fixture(),command=f.command(),ctx=await f.context(),other={...command,input:{...command.input,name:'Concurrent original'}};
  f.before(async()=>{await commitEventCommand(f.env,ctx,other,f.options(other));});
  await expect(commitEventCommand(f.env,ctx,command,f.options(command))).rejects.toMatchObject({status:409});
  expect((await replayEventCommand(f.env,await f.context(),other))?.result).toEqual(f.options(other).result);
  expect(f.sql.prepare("SELECT COUNT(*) AS n FROM journal WHERE collection='groups' AND entity_id=?").get(command.commandId)).toEqual({n:1});
 });
 it('combines trusted target guards, existing version guards and visit-set guards in the same transaction',async()=>{
  const f=await fixture(),command=f.command(),ctx=await f.context(),guarded={...ctx,guard:{conditions:[...ctx.guard.conditions,'EXISTS(SELECT 1 FROM members WHERE user_id=? AND active=1)'],values:[...ctx.guard.values,f.other.id]}};
  f.before(async()=>{f.sql.prepare('UPDATE members SET active=0 WHERE user_id=?').run(f.other.id);});const before=f.counts();
  await expect(commitEventCommand(f.env,guarded,command,{...f.options(command),guards:[{collection:'events',id:'south',version:1}],laneVisitSets:[{eventId:'north',roundId:'north',entryId:'entry',count:0}]})).rejects.toMatchObject({status:409});expect(f.counts()).toEqual(before);
  await expect(commitEventCommand(f.env,await f.context(),command,{...f.options(command),guards:[{collection:'events',id:'south',version:2}]})).rejects.toMatchObject({status:409});
  await expect(commitEventCommand(f.env,await f.context(),command,{...f.options(command),laneVisitSets:[{eventId:'north',roundId:'north',entryId:'entry',count:1}]})).rejects.toMatchObject({status:409});expect(f.counts()).toEqual(before);
 });
 it('handles retained numeric session expiry with the same active/inactive boundary',async()=>{
  const f=await fixture();f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').run(Date.now()+60_000,f.manager.id);expect((await f.context()).required).toEqual(['prepare']);
  f.sql.prepare('UPDATE "session" SET expiresAt=? WHERE userId=?').run(Date.now()-1000,f.manager.id);await expect(f.context()).rejects.toMatchObject({status:403});
 });
 it.each([0,1,2,3,4,5,6])('rolls back transaction failure at statement %i without a receipt or audit',async index=>{
  const f=await fixture(),command=f.command(),ctx=await f.context(),before=f.counts();f.fail(index);await expect(commitEventCommand(f.env,ctx,command,f.options(command))).rejects.toMatchObject({status:503});expect(f.counts()).toEqual(before);expect(await replayEventCommand(f.env,await f.context(),command)).toBeNull();
 });
 it('bounds retained commands/results before committing and rejects a different event/generation',async()=>{
  const f=await fixture(),command=f.command(),ctx=await f.context(),before=f.counts();await expect(commitEventCommand(f.env,ctx,{...command,eventId:'south'},f.options(command))).rejects.toMatchObject({status:403});await expect(commitEventCommand(f.env,ctx,{...command,expectedGeneration:2},f.options(command))).rejects.toMatchObject({status:409});await expect(commitEventCommand(f.env,ctx,command,{...f.options(command),result:{large:'x'.repeat(900_000)}})).rejects.toMatchObject({status:413});expect(f.counts()).toEqual(before);
 });
});
