import {HTTPException} from 'hono/http-exception';
import {z} from 'zod';
import type {CardExtract} from '../domain/card-extract';
import {validateCardRaster} from '../domain/card-raster';
import {CLUB_IMPORT_LIMITS,evidenceType,evidenceTypes,type ArchivedFile} from '../domain/club-archive';
import type {User} from '../domain/types';
import {hash,now,type Env} from './db';
import {admitOptionalWork} from './optional-work-admission';
import {readBytes} from './request';
import type {RestoreUpload} from './restore-commit';
import {conflict,findJob,invalid,target} from './restore-job';
import {restoreTarget} from './restore-target';

type StoredFile={id:string;hash:string;bytes:number;mime_type:string;width:number|null;height:number|null;object_key:string;received:number};
const fileId=z.string().min(1).max(200).refine(id=>!/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(id));
const side=z.coerce.number().int().min(1).max(4096);
const declaration=z.object({job:z.string().uuid(),id:fileId,hash:z.string().regex(/^[0-9a-f]{64}$/),
 bytes:z.coerce.number().int().min(1),type:z.enum(evidenceTypes),width:side.optional(),height:side.optional(),
}).strict().refine(file=>(file.width===undefined)===(file.height===undefined)&&(file.width===undefined||file.type==='image/png'));

/** One admitted unit covers this many files, so hundreds of scans take minutes, not an hour. */
export const FILES_PER_UNIT=5;
const attemptLimit=CLUB_IMPORT_LIMITS.files*3;
const keepFor=2*3600_000;
const prefix=(job:{siteId:string;generation:number;id:string})=>`${job.siteId}/${job.generation+1}/${job.id}/`;
const tooLarge=()=>invalid('An import can hold up to 5,000 files and 1 GB.',413);

/** Which files are already here, so an interrupted import can carry on. */
export async function receivedFiles(env:Env,user:User,key:string){
 const job=await findJob(env,user,key);
 if(job.receipt)conflict();
 await restoreTarget(env,user,target(job));
 const {results}=await env.DB.prepare('SELECT id FROM restore_files WHERE job_id=? AND received=1').bind(job.id).all<{id:string}>();
 return {files:results.map(row=>row.id)};
}

/** Receive one file of an import. Its size, hash and type are checked here once,
 * so finishing never has to read hundreds of megabytes again. */
export async function uploadFile(env:Env,user:User,query:Record<string,string>,request:Request){
 const parsed=declaration.safeParse(query);
 if(!parsed.success)invalid('This file can’t be imported.');
 const file=parsed.data;
 if(file.bytes>CLUB_IMPORT_LIMITS.fileBytes)invalid('A file in this export is larger than 10 MB.',413);
 const job=await findJob(env,user,file.job);
 if(job.receipt)conflict();
 const guard=await restoreTarget(env,user,target(job));
 const saved=()=>env.DB.prepare('SELECT * FROM restore_files WHERE job_id=? AND id=?').bind(job.id,file.id).first<StoredFile>();
 const matches=(row:StoredFile)=>row.hash===file.hash&&row.bytes===file.bytes&&row.mime_type===file.type&&
  row.width===(file.width??null)&&row.height===(file.height??null);
 const existing=await saved();
 if(existing&&!matches(existing))conflict();
 if(existing?.received){await request.body?.cancel();return {id:file.id,received:true};}
 if(!existing&&(job.file_count>=CLUB_IMPORT_LIMITS.files||job.file_bytes+file.bytes>CLUB_IMPORT_LIMITS.bytes))tooLarge();

 if(job.file_attempts>=attemptLimit)invalid('This import has been tried too many times. Choose your export again.',409);
 if(job.file_attempts%FILES_PER_UNIT===0)await admitOptionalWork(env.DB,user.id,'upload');
 // Two uploads can't both spend the same attempt, so none goes uncounted.
 const counted=await env.DB.prepare(`UPDATE restore_jobs SET file_attempts=file_attempts+1
  WHERE id=? AND file_attempts=? AND receipt IS NULL`).bind(job.id,job.file_attempts).run();
 if(!counted.meta.changes)conflict();

 const bytes=await readBytes(request,file.bytes);
 if(bytes.byteLength!==file.bytes||await hash(bytes.buffer)!==file.hash)invalid('A file doesn’t match this export. Its contents changed or are incomplete.');
 if(evidenceType(bytes)!==file.type)invalid('A file in this export isn’t the type it says it is.');
 if(file.width!==undefined){
  try{await validateCardRaster(bytes,file.width,file.height!);}catch{invalid('A card copy in this export isn’t a plain image.');}
 }
 const key=prefix({siteId:job.site_id,generation:job.generation,id:job.id})+file.id;
 // Record the key before storing the bytes, so cleanup always knows about them.
 if(!existing)await env.DB.prepare(`INSERT INTO restore_files(job_id,id,hash,bytes,mime_type,width,height,object_key)
   SELECT id,?,?,?,?,?,?,? FROM restore_jobs WHERE id=? AND receipt IS NULL AND expires_at>?
   AND file_count<? AND file_bytes+?<=? AND NOT EXISTS(SELECT 1 FROM restore_files WHERE job_id=? AND id=?) AND ${guard.sql}`)
  .bind(file.id,file.hash,file.bytes,file.type,file.width??null,file.height??null,key,job.id,now(),
   CLUB_IMPORT_LIMITS.files,file.bytes,CLUB_IMPORT_LIMITS.bytes,job.id,file.id,...guard.args).run();
 const row=await saved();
 if(!row||!matches(row)||row.object_key!==key)conflict();
 await env.EVIDENCE.put(key,bytes,{httpMetadata:{contentType:file.type},sha256:file.hash});
 const live='EXISTS(SELECT 1 FROM restore_jobs WHERE id=? AND receipt IS NULL AND expires_at>?)';
 const results=await env.DB.batch([
  env.DB.prepare(`UPDATE restore_files SET received=1 WHERE job_id=? AND id=? AND hash=? AND ${live} AND ${guard.sql}`)
   .bind(job.id,file.id,file.hash,job.id,now(),...guard.args),
  // A slow connection keeps its upload while files are still arriving.
  env.DB.prepare('UPDATE restore_jobs SET expires_at=max(expires_at,?) WHERE id=? AND receipt IS NULL AND expires_at>?')
   .bind(new Date(Date.now()+keepFor).toISOString(),job.id,now()),
  // The upload may have expired and been cleaned up while these bytes were being
  // stored. Queue them again, unless the import finished and the club uses them.
  env.DB.prepare(`INSERT INTO restore_discards(object_key,job_id,discarded_at) SELECT ?,?,?
   WHERE NOT EXISTS(SELECT 1 FROM restore_jobs WHERE id=?) AND NOT EXISTS(SELECT 1 FROM mutations WHERE id=?)
   ON CONFLICT(object_key) DO UPDATE SET discarded_at=excluded.discarded_at`)
   .bind(key,job.id,now(),job.id,job.id),
 ]);
 if(!results[0].meta.changes)conflict();
 return {id:file.id,received:true};
}

type FileRecord={id:string;hash:string;bytes:number;mimeType:string;extract?:CardExtract};
/** Match the export's file list, the records and the uploads. All three must
 * name exactly the same files. Returns where each one is stored. */
export async function uploadedFiles(env:Env,upload:RestoreUpload,listed:readonly ArchivedFile[],records:readonly FileRecord[]){
 const {results}=await env.DB.prepare('SELECT * FROM restore_files WHERE job_id=?').bind(upload.id).all<StoredFile>();
 const stored=new Map(results.map(row=>[row.id,row])),known=new Map(records.map(record=>[record.id,record]));
 const files=new Map<string,{key:string;hash:string;mimeType:string}>();
 for(const file of listed){
  const record=file&&known.get(file.id),row=file&&stored.get(file.id);
  if(!record||files.has(file.id))invalid('The export lists an unknown or repeated file.');
  if(record.hash!==file.hash||record.bytes!==file.bytes||record.mimeType!==file.mimeType)invalid('The export’s file list doesn’t match its records.');
  if(!row?.received)invalid('The import is missing files.');
  if(row.hash!==record.hash||row.bytes!==record.bytes||row.mime_type!==record.mimeType||
   row.width!==(record.extract?.width??null)||row.height!==(record.extract?.height??null)||
   row.object_key!==prefix(upload)+file.id)invalid('An uploaded file doesn’t match its record.');
  files.set(file.id,{key:row.object_key,hash:row.hash,mimeType:row.mime_type});
 }
 if(files.size!==known.size)invalid('The export is missing files.');
 if(files.size!==stored.size||files.size!==upload.files)invalid('The import has files that aren’t in the export.');
 await checkStorage(env,upload,results);
 return files;
}

/** Listing gives each stored size without reading any file. */
async function checkStorage(env:Env,upload:RestoreUpload,rows:readonly StoredFile[]){
 if(!rows.length)return;
 const sizes=new Map<string,number>();
 let cursor:string|undefined;
 do{
  const page=await env.EVIDENCE.list({prefix:prefix(upload),limit:1000,...(cursor?{cursor}:{})});
  for(const object of page.objects)sizes.set(object.key,object.size);
  cursor=page.truncated?page.cursor:undefined;
 }while(cursor);
 const missing=rows.filter(row=>sizes.get(row.object_key)!==row.bytes).map(row=>row.id);
 if(!missing.length)return;
 // Ask for just these again. Choosing the same export then sends only them.
 await env.DB.prepare('UPDATE restore_files SET received=0 WHERE job_id=? AND id IN (SELECT value FROM json_each(?))').bind(upload.id,JSON.stringify(missing)).run();
 throw new HTTPException(409,{message:'Some files didn’t arrive. Choose the same export to send them again.'});
}
