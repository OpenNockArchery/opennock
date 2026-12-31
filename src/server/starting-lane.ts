import type {Hono} from 'hono';
import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {AppEnv} from './index';
import type {Entry} from '../domain/types';
import {grantAllows} from '../domain/types';
import {actionGrants} from '../domain/checkin';
import {rawBootstrap} from './access';
import {commit,earlierSave,get,site,versioned,type Change,type Guard} from './db';
import {prepareStartingContexts} from './starting-context';
import {settledSave} from './settled-read';

const inputSchema=z.object({entryId:z.string().min(1).max(200),expectedVersion:z.number().int().positive(),laneId:z.string().min(1).max(200).nullable(),reason:z.string().trim().min(1).max(2000)}).strict();
function deny(message:string,status:400|403|404|409=400):never{throw new HTTPException(status,{message});}
export function startingLaneRoutes(app:Hono<AppEnv>){
  app.post('/api/starting-lane',settledSave(async c=>{
    const text=await c.req.text();if(text.length>10000)deny('Assignment request is too large.');
    let input:unknown;try{input=JSON.parse(text);}catch{deny('Invalid assignment request.');}
    const parsed=inputSchema.safeParse(input);if(!parsed.success)deny('Choose a starting lane and give a reason.');
    const values=parsed.data,user=c.get('user'),state=await site(c.env.DB),data=await rawBootstrap(c.env.DB,state,user);
    const before=await get<Entry>(c.env.DB,state.generation,'entries',values.entryId);if(!before)deny('Entry not found.',404);
    const entry=before.body,event=data.events.find(e=>e.id===entry.eventId);
    if(!event)deny('Event not found.',404);
    const grants=actionGrants(user,entry,data.grants,'assign-lane').filter(grant=>!grant.roundId||grant.roundId===entry.eventId);
    if(!user.roles.includes('admin')&&!grants.length)deny('An explicit lane assignment is required.',403);
    if(before.version!==values.expectedVersion){
      const earlier=await earlierSave<Entry>(c.env.DB,state,user,'starting-lane-assigned',{collection:'entries',id:entry.id,expectedVersion:values.expectedVersion},(saved,reason)=>saved.laneId===values.laneId&&reason===values.reason);
      if(earlier)return c.json({entry:earlier});
    }
    if(entry.groupId)deny('This entry inherits its starting lane. Manage its group instead.',409);
    if(before.version!==values.expectedVersion)deny('Entry changed. Refresh before assigning a lane.',409);
    if(['closed','published'].includes(event.status))deny('This event is locked.',409);
    if(data.scores.some(s=>s.entryId===entry.id))deny('Scoring has started. This action changes starting lanes only; later movement needs an explicit lane visit.',409);
    if(data.grants.some(g=>g.eventId===entry.eventId&&g.entryIds.includes(entry.id)&&(grantAllows(g,'score')||grantAllows(g,'correct'))))deny('Scoring access is already prepared. Its lane context is fixed; later movement needs an explicit round visit.',409);
    const lane=data.lanes.find(l=>l.id===values.laneId);if(values.laneId&&!lane)deny('Lane not found.',404);
    if(entry.laneId===values.laneId)return c.json({entry:versioned(before)});
    const updated:Entry={...entry,laneId:values.laneId},changes:Change[]=[{collection:'entries',id:entry.id,before,body:updated}];
    changes.push(...await prepareStartingContexts(c.env.DB,state,user,changes));
    const guards:Guard[]=user.roles.includes('admin')?[]:[{collection:'grants',id:grants[0].id,version:(grants[0] as typeof grants[number]&{_version:number})._version}];
    if(!await commit(c.env.DB,state,user,changes,{kind:'starting-lane-assigned',entryId:entry.id,before:entry,after:updated,reason:values.reason},guards,undefined,data.revision))deny('The entry or event changed. Refresh before assigning a lane.',409);
    return c.json({entry:{...updated,_version:before.version+1}});
  }));
}
