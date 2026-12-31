import type {Context} from 'hono';
import {HTTPException} from 'hono/http-exception';
import type {User} from '../domain/types';
import {currentUser} from './auth';
import {ReadChanged,site} from './db';
import type {AppEnv} from './index';
import {keepBody} from './request';

type Request=Context<AppEnv>;
// Measured on the hosted site: with two, one in four reads was still refused at three saves a second.
const RETRIES=4;
/** A read fails when something is saved while it collects its records. Read
 * again, with the account as it is now, before asking a person to. For a
 * command, use settledSave. An export repeats a lot of work, so it asks for fewer tries. */
export async function settledRead<T>(c:Request,read:(user:User)=>Promise<T>,retries=RETRIES):Promise<T>{
 for(let left=retries;;left--){
  const user=c.get('user');
  try{return await read(user);}catch(error){
   if(!left||!(error instanceof ReadChanged||error instanceof HTTPException&&error.status===409))throw error;
   const current=await currentUser(c.env,c.req.raw).catch(()=>null);
   if(current?.id!==user.id)throw error;
   c.set('user',current);
  }
 }
}
/** The same for a whole handler that only reads. */
export const settled=(handler:(c:Request)=>Promise<Response>)=>(c:Request)=>settledRead(c,()=>handler(c));
/** A save is refused when anything else is saved while it is being checked, even
 * in another event. Handle it again, as if it had arrived a moment later: every
 * version, permission and receipt check runs again on what was sent, so a change
 * to the same record is still refused. Don't use this where a person approved
 * what they saw without naming its version, such as publishing. */
export const settledSave=(handler:(c:Request)=>Promise<Response>)=>async(c:Request):Promise<Response>=>{
 keepBody(c.req.raw);
 for(let left=RETRIES;;left--){
  const before=await site(c.env.DB),user=c.get('user');
  try{return await handler(c);}catch(error){
   // 503 asks for the same command again, because its result could not be confirmed.
   if(!left||!(error instanceof HTTPException&&(error.status===409||error.status===503)))throw error;
   const after=await site(c.env.DB);
   if(after.site_id!==before.site_id||after.generation!==before.generation||after.revision===before.revision)throw error;
   const current=await currentUser(c.env,c.req.raw).catch(()=>null);
   if(current?.id!==user.id)throw error;
   c.set('user',current);
  }
 }
};
