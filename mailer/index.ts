import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import {verificationEmail,type Email} from '../src/server/emails';
import {readJson} from '../src/server/request';

export interface MailerEnv {EMAIL:SendEmail;SENDER_ADDRESS:string;SENDER_NAME:string;ACCOUNT_ORIGIN:string}

// Workers may export only handlers here, so this stays private.
const MAX_BODY_BYTES=16_000;
const address=z.email().max(254);
const passwordCode=z.object({to:address,subject:z.string().min(1).max(200).regex(/^[^\p{Cc}\u2028\u2029]+$/u),text:z.string().min(1),html:z.string().min(1)}).strict();
const verification=z.object({to:address,url:z.string().max(4_000)}).strict();
const refuse=(status:400|404|405|415|503)=>new HTTPException(status);
const placeholder=(host:string)=>host==='invalid'||host.endsWith('.invalid');

function accountOrigin(env:MailerEnv){
 let url:URL;try{url=new URL(env.ACCOUNT_ORIGIN);}catch{throw refuse(503);}
 if(url.origin!==env.ACCOUNT_ORIGIN||url.protocol!=='https:'||placeholder(url.hostname))throw refuse(503);
 return url.origin;
}
/** The account service's own confirmation link, and nothing else. */
function confirmationLink(value:string,origin:string){
 let url:URL,back:URL;
 try{url=new URL(value);back=new URL(url.searchParams.get('callbackURL')??'/',origin);}catch{throw refuse(400);}
 const keys=[...url.searchParams.keys()];
 if(url.origin!==origin||url.username||url.password||url.hash||url.pathname!=='/api/auth/verify-email'||back.origin!==origin||
  !url.searchParams.get('token')||new Set(keys).size!==keys.length||keys.some(key=>!['token','callbackURL'].includes(key)))throw refuse(400);
 return url.href;
}
const routes:Record<string,{event:string;compose:(body:unknown,env:MailerEnv)=>Email}>={
 '/password-code':{event:'password_code_email',compose:body=>{const input=passwordCode.safeParse(body);if(!input.success)throw refuse(400);return input.data;}},
 '/verification':{event:'verification_email',compose:(body,env)=>{
  const origin=accountOrigin(env),input=verification.safeParse(body);if(!input.success)throw refuse(400);
  return verificationEmail(input.data.to,confirmationLink(input.data.url,origin));
 }},
};

/** Codes Cloudflare documents as refusals. Anything else is uncertain: the
 * email may already be on its way. */
const refusals:Record<string,number>={
 E_RATE_LIMIT_EXCEEDED:429,E_DAILY_LIMIT_EXCEEDED:429,E_RECIPIENT_SUPPRESSED:422,E_VALIDATION_ERROR:422,E_CONTENT_TOO_LARGE:422,
 E_SENDER_NOT_VERIFIED:503,E_SENDER_DOMAIN_NOT_AVAILABLE:503,E_SENDER_DOMAIN_NOT_CONFIGURED:503,E_EMAIL_SENDING_NOT_READY:503,
 E_RECIPIENT_NOT_ALLOWED:503,E_RECIPIENT_PLAN_RESTRICTED:503,E_ACCOUNT_SUSPENDED:503,
};
async function deliver(route:(typeof routes)[string],request:Request,env:MailerEnv){
 if(request.method!=='POST')throw refuse(405);
 if(request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()!=='application/json')throw refuse(415);
 if(!address.safeParse(env.SENDER_ADDRESS).success||placeholder(env.SENDER_ADDRESS.split('@')[1])||!env.SENDER_NAME)throw refuse(503);
 const {to,subject,text,html}=route.compose(await readJson(request,MAX_BODY_BYTES),env);
 // One attempt only. A second could send the same email twice.
 try{await env.EMAIL.send({to,from:{email:env.SENDER_ADDRESS,name:env.SENDER_NAME},subject,text,html});return 202;}
 catch(error){const code=(error as {code?:unknown}|null)?.code;return typeof code==='string'&&Object.hasOwn(refusals,code)?refusals[code]:502;}
}

export default {
 async fetch(request:Request,env:MailerEnv):Promise<Response>{
  const url=new URL(request.url),route=url.origin==='https://identity-mailer.internal'&&!url.search&&Object.hasOwn(routes,url.pathname)?routes[url.pathname]:null;
  let status=500;
  try{if(!route)throw refuse(404);status=await deliver(route,request,env);}
  catch(error){if(error instanceof HTTPException)status=error.status;}
  // Never log the address, message, link, or what the provider said.
  console[status===202?'log':'warn'](JSON.stringify({event:route?.event??'unknown_email',status}));
  return new Response(null,{status});
 },
};
