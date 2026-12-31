import {HTTPException} from 'hono/http-exception';
import type {User} from '../domain/types';
import {now,type Env} from './db';

export type Job={id:string;site_id:string;generation:number;revision:number;checksum:string;next_part:number;
 page_count:number;row_count:number;byte_count:number;last_kind:number;attempt:string;receipt:string|null;
 file_count:number;file_bytes:number;file_attempts:number};
export const target=(job:Job)=>({siteId:job.site_id,generation:job.generation,revision:job.revision});
export function invalid(message='Choose a complete Open Nock export.',status:400|409|413=400):never{
 throw new HTTPException(status,{message});
}
export function conflict():never{invalid('The upload changed or expired. Choose your export again.',409);}
export async function findJob(env:Env,user:User,key:string){
 if(!user.roles.includes('admin'))throw new HTTPException(403,{message:'Administrator access is required.'});
 const job=await env.DB.prepare('SELECT * FROM restore_jobs WHERE id=? AND actor_id=? AND expires_at>?')
  .bind(key,user.id,now()).first<Job>();
 return job??conflict();
}
