import {CLUB_IMPORT_LIMITS,CLUB_RECORDS_FILE,evidenceType,type ArchivedFile} from '../domain/club-archive';
import type {Evidence} from '../domain/types';
import {api,ApiTransportFailure,post} from './api';
import {readZip} from './archive';
import {patiently,sha256} from './patient-request';

type Target={siteId:string;generation:number;revision:number};
type Metadata=Target&{
 schema:'opennock-site';version:1|2|3|4;createdAt:string;collections:Record<string,unknown[]>;
 evidenceFiles:unknown[];evidenceFileExclusions?:unknown[];
};
const kinds=['journal','audit','operations'] as const;
type Kind=typeof kinds[number];
export type ClubArchive=Metadata&Record<Kind,unknown[]>&{checksum:string};
type Page={kind:Kind;rows:unknown[]};
export type RestorePreview={bundle:ClubArchive;staged?:{parts:Page[][];metadata:Metadata};
 /** Format 4 keeps its scans and photos beside the records. */
 files?:{file:ArchivedFile;body:Blob;size?:{width:number;height:number}}[]};
type Progress={id:string;next:number};
type RestoreResult={ok:true;report:{generation:number;sourceRevision?:number}};

const requestLimit=40_000_000,pageLimit=1_500_000;
const encoder=new TextEncoder();
function boundedBytes(value:unknown,limit:number){
 const text=JSON.stringify(value);
 // Avoid encoding another large copy once the character count alone exceeds the cap.
 return text.length>limit?Infinity:encoder.encode(text).byteLength;
}
const jobId=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const IMPORTING='Importing…';
const interrupted='Import interrupted. Choose the same file and confirm to continue.';
const uncertain='Couldn’t confirm the import. Reload and check for your club’s records before you try again.';
const wrongFile='Choose the ZIP from Export club data.';
const tooMany='An import can hold up to 5,000 files and 1 GB.';

function splitHistory(bundle:ClubArchive){
 const parts:Page[][]=[];
 let total=0;
 for(const kind of kinds){
  let rows:unknown[]=[],size=2; // JSON brackets
  function flush(){
   if(!rows.length)return;
   total+=size;
   if(total>90_000_000)throw Error('This backup has more than 90 MB of history.');
   if(!parts.length||parts[parts.length-1].length===3)parts.push([]);
   if(parts.length>128)throw Error('This backup needs more than 128 upload parts.');
   parts[parts.length-1].push({kind,rows});
   rows=[];size=2;
  }
  for(const row of bundle[kind]){
   const length=boundedBytes(row,pageLimit);
   if(length+2>pageLimit)throw Error('A history record is too large to upload.');
   if(rows.length===800||size+1+length>pageLimit)flush();
   size+=length+(rows.length?1:0);
   rows.push(row);
  }
  flush();
 }
 return parts;
}

function parse(text:string):ClubArchive{
 try{return JSON.parse(text) as ClubArchive;}catch{throw Error('Choose an Open Nock export file.');}
}
/** Parse and check the entire upload locally, before the owner confirms any request. */
export async function readRestorePreview(file:File,signal:AbortSignal,progress:(message:string)=>void=()=>{}):Promise<RestorePreview>{
 signal.throwIfAborted();
 const start=new Uint8Array(await file.slice(0,2).arrayBuffer());
 signal.throwIfAborted();
 if(start[0]===0x50&&start[1]===0x4b)return readClubZip(file,signal,progress);
 if(file.size>100_000_000)throw Error('Choose an export of 100 MB or less.');
 const text=await file.text();
 signal.throwIfAborted();
 const bundle=parse(text);
 // Someone unzipped the export and chose only its records.
 if(bundle?.version===4)throw Error('This is one file from an export. '+wrongFile);
 return prepareRestore(bundle);
}

// Room for the records and spreadsheets beside the scans.
const recordsLimit=150_000_000,zipLimits={files:CLUB_IMPORT_LIMITS.files+50,bytes:CLUB_IMPORT_LIMITS.bytes+2*recordsLimit};
async function readClubZip(file:File,signal:AbortSignal,progress:(message:string)=>void):Promise<RestorePreview>{
 if(file.size>zipLimits.bytes)throw Error(tooMany);
 const found=await readZip(file,zipLimits,signal),records=found.get(CLUB_RECORDS_FILE);
 if(!records)throw Error(found.has('open-nock-archer.json')?'This ZIP has one archer’s scores. '+wrongFile:
  [...found.keys()].some(path=>path.endsWith('/'+CLUB_RECORDS_FILE))?'This ZIP was changed. Choose the original one.':'This ZIP isn’t a club export. '+wrongFile);
 if(records.size>recordsLimit)throw Error('This export has too much history to import.');
 const bundle=parse(await records.text());
 signal.throwIfAborted();
 if(bundle?.version!==4)throw Error('Choose a complete Open Nock export from a supported version.');
 const preview=prepareRestore(bundle),{checksum,...body}=bundle;
 if(await sha256(encoder.encode(JSON.stringify(body)))!==checksum)throw Error('The records in this ZIP are damaged or were changed. Choose the original one.');
 const listed=bundle.evidenceFiles as ArchivedFile[],known=new Map((bundle.collections.evidence as Evidence[]|undefined)?.map(item=>[item.id,item]));
 if(listed.length>CLUB_IMPORT_LIMITS.files||listed.reduce((sum,item)=>sum+Number(item?.bytes),0)>CLUB_IMPORT_LIMITS.bytes)throw Error(tooMany);
 const files:NonNullable<RestorePreview['files']>=[],ids=new Set<string>();
 for(const [index,item] of listed.entries()){
  signal.throwIfAborted();
  progress(`Checking file ${index+1} of ${listed.length}…`);
  const content=typeof item?.path==='string'?found.get(item.path):undefined;
  if(!content||!known.has(item.id)||ids.has(item.id))throw Error('A scan or photo is missing from this ZIP. Choose the original one.');
  ids.add(item.id);
  if(item.bytes>CLUB_IMPORT_LIMITS.fileBytes)throw Error('A scan or photo in this ZIP is larger than 10 MB.');
  const bytes=new Uint8Array(await content.arrayBuffer());
  if(bytes.byteLength!==item.bytes||await sha256(bytes)!==item.hash||evidenceType(bytes)!==item.mimeType)
   throw Error('A scan or photo in this ZIP is damaged or was changed. Choose the original one.');
  const extract=known.get(item.id)!.extract;
  files.push({file:item,body:content,...(extract?{size:{width:extract.width,height:extract.height}}:{})});
 }
 return {...preview,files};
}

export function prepareRestore(bundle:ClubArchive):RestorePreview{
 if(bundle?.schema!=='opennock-site'||![1,2,3,4].includes(bundle.version)||
  !bundle.collections||!['entries','events','scores'].every(key=>Array.isArray(bundle.collections[key]))||
  !Array.isArray(bundle.evidenceFiles)||!kinds.every(kind=>Array.isArray(bundle[kind]))||
  (bundle.version>=3?!Array.isArray(bundle.evidenceFileExclusions):bundle.evidenceFileExclusions!==undefined)||
  typeof bundle.checksum!=='string'||!/^[0-9a-f]{64}$/.test(bundle.checksum)||typeof bundle.siteId!=='string'||
  !Number.isSafeInteger(bundle.generation)||!Number.isSafeInteger(bundle.revision)||
  typeof bundle.createdAt!=='string'||!Number.isFinite(Date.parse(bundle.createdAt)))
  throw Error('Choose a complete Open Nock export from a supported version.');
 const count=kinds.reduce((sum,kind)=>sum+bundle[kind].length,0);
 if(count>100_000)throw Error('This export has more than 100,000 history records.');
 if(bundle.version!==4&&count<=10_000&&boundedBytes({bundle},requestLimit)<requestLimit)return {bundle};

 const {checksum,journal,audit,operations,...metadata}=bundle;
 const parts=splitHistory(bundle);
 // UUIDs have a fixed JSON length. Include the whole finish envelope in the limit.
 if(!parts.length||boundedBytes({id:'0'.repeat(36),checksum,parts:parts.length,metadata},requestLimit)>requestLimit)
  throw Error('This export has more than 40 MB of records.');
 return {bundle,staged:{parts,metadata}};
}

/** Send the files that aren’t there yet. An interrupted import carries on here. */
async function sendFiles(job:string,files:NonNullable<RestorePreview['files']>,signal:AbortSignal,progress:(message:string)=>void){
 const {files:received}=await patiently(()=>api<{files:string[]}>('/api/restore/files?'+new URLSearchParams({job}),{signal}),signal);
 if(!Array.isArray(received))throw Error(interrupted);
 const done=new Set(received);
 for(const [index,{file,body,size}] of files.entries()){
  if(done.has(file.id))continue;
  const step=`Uploading file ${index+1} of ${files.length}…`;
  progress(step);
  const query=new URLSearchParams({job,id:file.id,hash:file.hash,bytes:String(file.bytes),type:file.mimeType,
   ...(size?{width:String(size.width),height:String(size.height)}:{})});
  const saved=await patiently(()=>api<{id:string;received:true}>('/api/restore/file?'+query,{method:'POST',body,headers:{'Content-Type':'application/octet-stream'},signal,timeoutMs:120_000}),
   signal,waiting=>progress(waiting?'Waiting for the server…':step));
  if(saved?.id!==file.id||saved.received!==true)throw Error(interrupted);
 }
}

export async function restoreSite(preview:RestorePreview,{siteId,generation,revision}:Target,
 signal:AbortSignal,progress:(message:string)=>void):Promise<number>{
 const {bundle,staged,files}=preview,{checksum}=bundle;
 signal.throwIfAborted();
 // Every step of format 4 can be repeated safely, so a lost reply is tried again.
 const steady=<T>(request:()=>Promise<T>,step:string)=>patiently(request,signal,waiting=>progress(waiting?'Waiting for the server…':step),files?4:0);
 let finish:{id:string;checksum:string;parts:number;metadata:Metadata}|undefined;
 if(staged){
  const {parts,metadata}=staged;
  const options={signal,timeoutMs:120_000};
  try{
   progress('Preparing upload…');
   const job=await steady(()=>post<Progress>('/api/restore/start',{siteId,generation,revision,checksum},options),'Preparing upload…');
   signal.throwIfAborted();
   if(typeof job?.id!=='string'||!jobId.test(job.id)||!Number.isSafeInteger(job.next)||job.next<0||job.next>parts.length)
    throw Error(interrupted);
   const {id}=job;
   for(let index=job.next;index<parts.length;index++){
    const step=`Uploading part ${index+1} of ${parts.length}…`;
    progress(step);
    const ack=await steady(()=>post<Progress>('/api/restore/stage',{id,index,pages:parts[index]},options),step);
    signal.throwIfAborted();
    if(ack?.id!==id||ack.next!==index+1)throw Error(interrupted);
   }
   if(files)await sendFiles(id,files,signal,progress);
   finish={id,checksum,parts:parts.length,metadata};
  }catch(error){
   if(error instanceof ApiTransportFailure)throw Error(interrupted);
   throw error;
  }
 }
 progress(IMPORTING);
 const result=await steady(()=>post<RestoreResult>(finish?'/api/restore/finish':'/api/restore',finish??{bundle},{signal,timeoutMs:300_000}),IMPORTING)
  .catch(error=>{if(error instanceof ApiTransportFailure)throw Error(uncertain);throw error;});
 signal.throwIfAborted();
 if(result?.ok!==true||!Number.isSafeInteger(result.report?.generation)||result.report.generation!==generation+1||
  result.report.sourceRevision!==undefined&&result.report.sourceRevision!==bundle.revision)throw Error(uncertain);
 return result.report.generation;
}
