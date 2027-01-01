import type {Context} from 'hono';
import {z} from 'zod';
import type {AppEnv} from './index';
import {auth,shortSession,longSession} from './auth';
import {hostedConfig} from './hosted-auth';
import {site} from './db';
import {readJson} from './request';

const input=z.object({
 action:z.enum(['start','resume','activity','check']),
 actor:z.string(),siteId:z.string(),generation:z.number().int(),remember:z.boolean(),
 binding:z.string().max(64).optional()
}).strict();
const encoder=new TextEncoder();

export async function deviceSession(c:Context<AppEnv>){
 if(hostedConfig(c.env))return c.json({error:'Use your club’s sign-in page.'},403);
 const parsed=input.safeParse(await readJson(c.req.raw,1024));
 if(!parsed.success)return c.json({error:'Invalid request.'},400);
 const data=parsed.data,user=c.get('user'),state=await site(c.env.DB);
 const id=(user as {sessionId?:string}).sessionId;
 const denied=()=>c.json({error:'Sign in again.'},401);
 if(!id||data.actor!==user.id||data.siteId!==state.site_id||data.generation!==state.generation)return denied();
 // Distinct tags for the stored session reference and the transient wrapping key.
 // Neither is an authentication credential. Both require the live HttpOnly cookie.
 const secret=await crypto.subtle.importKey('raw',encoder.encode(c.env.BETTER_AUTH_SECRET),{name:'HMAC',hash:'SHA-256'},false,['sign']);
 const derive=async(label:string)=>new Uint8Array(await crypto.subtle.sign('HMAC',secret,
   encoder.encode(JSON.stringify(['opennock-device-v1',label,id,user.id,state.site_id,state.generation,data.remember]))));
 const binding=btoa(String.fromCharCode(...await derive('binding')));
 if(data.action!=='start'&&data.binding!==binding)return denied();
 const seconds=data.remember?longSession:shortSession;
 const renewed=await auth(c.env,c.req.raw,false,data.action==='check'?undefined:seconds).api.getSession({
  headers:c.req.raw.headers,query:{disableCookieCache:true},asResponse:true
 });
 if(!renewed.ok)return denied();
 const result=await renewed.json() as {session:{id:string;expiresAt:string}}|null;
 if(!result||result.session.id!==id)return denied();
 for(const cookie of renewed.headers.getSetCookie())c.header('Set-Cookie',cookie,{append:true});
 const expiresAt=Date.parse(result.session.expiresAt);
 if(data.action==='activity'||data.action==='check')return c.json({expiresAt});
 return c.json({binding,expiresAt,key:[...await derive('wrap')]});
}
