import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {Evidence,User} from '../domain/types';
import {clubReader} from './admin-read';
import {get,id,now,type Env} from './db';
import {exportClubRecords} from './portability';

const lifetime=2*3600_000;
function stop(message:string,status:400|404|410|412=404):never{throw new HTTPException(status,{message});}
function ended():never{stop('This export has ended. Start it again.',410);}
interface Ticket {siteId:string;generation:number;revision:number;snapshotAt:string;fileCount:number}
const columns='site_id AS siteId,generation,revision,snapshot_at AS snapshotAt,file_count AS fileCount';
/** A file in the snapshot. One added later isn't, and has no earlier history. */
const listed=`FROM aggregates a WHERE a.generation=? AND a.collection='evidence' AND a.id=? AND a.deleted=0
 AND EXISTS(SELECT 1 FROM journal WHERE generation=a.generation AND collection='evidence' AND entity_id=a.id AND seq<=?)`;

/** Read the records and issue a ticket for their files.
 *
 * The records are one snapshot. A stored file never changes, so the club can
 * stay in use while the browser collects them. The ticket makes hundreds of
 * small downloads affordable: the start is charged like any export, and each
 * file is one bounded read. It isn't permission. Every read asks again whether
 * this administrator may copy the club. */
export async function startClubExport(env:Env,user:User){
 const records=await exportClubRecords(env,user),ticket=id();
 await env.DB.batch([
  env.DB.prepare('DELETE FROM club_exports WHERE expires_at<=?').bind(now()),
  env.DB.prepare(`INSERT INTO club_exports(id,site_id,generation,revision,actor_id,snapshot_at,file_count,expires_at) VALUES(?,?,?,?,?,?,?,?)`)
   .bind(ticket,records.siteId,records.generation,records.revision,user.id,records.createdAt,records.evidenceFiles.length,new Date(Date.now()+lifetime).toISOString()),
 ]);
 return {ticket,records};
}

export async function readClubFile(env:Env,user:User,ticket:string,fileId:string):Promise<Response>{
 // Three tries for each file leaves room for a poor connection, not for a loop.
 const row=await env.DB.prepare(`UPDATE club_exports SET reads=reads+1 WHERE id=? AND actor_id=? AND expires_at>?
  AND finished_at IS NULL AND reads<file_count*3+10 RETURNING ${columns}`).bind(ticket,user.id,now()).first<Ticket>();
 if(!row)ended();
 const file=(await get<Evidence&{objectKey:string}>(env.DB,row.generation,'evidence',fileId))?.body;
 const object=file&&!file.deletion?await env.EVIDENCE.get(file.objectKey):null;
 // Everything that decides whether these bytes may leave is read together, after
 // the file was opened and before any of it is sent. A photo may have been
 // deleted meanwhile. The same transaction notes which file was sent.
 const intact=!!object&&object.size===file!.bytes,scope=[row.generation,fileId,row.revision];
 const [found]=await clubReader(env,user,row,allowed=>[
  env.DB.prepare(`SELECT json_type(a.body,'$.deletion')='object' AS deleted ${listed}`).bind(...scope),
  ...(intact?[env.DB.prepare(`INSERT OR IGNORE INTO club_export_files(export_id,file_id)
   SELECT ?,a.id ${listed} AND json_type(a.body,'$.deletion') IS NULL AND ${allowed.sql}`).bind(ticket,...scope,...allowed.values)]:[]),
 ]);
 const current=found?.results[0] as {deleted:number|null}|undefined;
 if(!file||!current)stop('This file isn’t part of the export.');
 if(current.deleted)stop('A photo was deleted under your photo rules during the export. Start it again.',412);
 if(!object||!intact)stop('A file is missing or damaged, so the export stopped.');
 return new Response(object.body,{headers:{'Content-Type':'application/octet-stream','Content-Length':String(object.size),
  'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; sandbox"}});
}

/** Only now is it a complete export. The browser calls this after every file
 * matched its hash and the whole ZIP was built. The recorded time is when the
 * records were copied, because later scores aren't in the ZIP. */
export async function finishClubExport(env:Env,user:User,input:unknown){
 const parsed=z.object({ticket:z.string().uuid()}).strict().safeParse(input);
 if(!parsed.success)ended();
 const {ticket}=parsed.data;
 const row=await env.DB.prepare(`SELECT ${columns},(SELECT COUNT(*) FROM club_export_files WHERE export_id=club_exports.id) AS sent
  FROM club_exports WHERE id=? AND actor_id=? AND expires_at>?`).bind(ticket,user.id,now()).first<Ticket&{sent:number}>();
 if(!row)ended();
 if(row.sent!==row.fileCount)stop('Some files weren’t downloaded. Start the export again.',400);
 // Repeating this after a lost reply changes nothing. An older export that
 // finishes late never hides a newer one.
 await clubReader(env,user,row,allowed=>[
  env.DB.prepare(`UPDATE site SET last_export_at=MAX(COALESCE(last_export_at,''),?) WHERE id=1 AND ${allowed.sql}`).bind(row.snapshotAt,...allowed.values),
  env.DB.prepare(`UPDATE club_exports SET finished_at=? WHERE id=? AND finished_at IS NULL AND ${allowed.sql}`).bind(now(),ticket,...allowed.values),
 ]);
 return {ok:true};
}
