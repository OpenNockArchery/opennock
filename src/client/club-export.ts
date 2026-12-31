import {CLUB_ARCHIVE_VERSION,CLUB_IMPORT_LIMITS,CLUB_RECORDS_FILE,type ArchivedFile} from '../domain/club-archive';
import type {Evidence} from '../domain/types';
import {ApiFailure,ApiTransportFailure,apiBytes,post} from './api';
import {buildZip,localDay,type ArchiveFile} from './archive';
import {clubSpreadsheets,type ClubCollections} from './club-spreadsheets';
import {patiently,sha256} from './patient-request';
import {prepareRestore,type ClubArchive} from './staged-restore';

export type ClubRecords=Omit<ClubArchive,'version'|'evidenceFiles'>&{version:4;evidenceFiles:ArchivedFile[]};
type Started={ticket:string;records:ClubRecords};
export const EXPORT_REPLACED='This club was replaced during the export, so it stopped. No file was saved. Try again.';
export const EXPORT_LEFT='Your access or this club changed, so the export stopped. No file was saved.';
const PHOTOS_DELETED='Old photos are being deleted under your photo rules, so the export stopped. No file was saved. Try again in a few minutes.';
// This kind of ZIP can’t be larger, and it can’t say so when it’s wrong.
const zipLimit={files:60_000,bytes:3_900_000_000};

class ExportStopped extends Error {}
const plural=(count:number,one:string)=>count.toLocaleString('en')+' '+one+(count===1?'':'s');

/** Why this export can’t be imported in one go. It’s still a complete copy. */
export function importProblem(records:ClubRecords):string|null{
 const bytes=records.evidenceFiles.reduce((sum,file)=>sum+file.bytes,0);
 if(records.evidenceFiles.length>CLUB_IMPORT_LIMITS.files||bytes>CLUB_IMPORT_LIMITS.bytes)
  return 'This club has more than 5,000 files or 1 GB, so this ZIP can’t be imported into a new club.';
 try{prepareRestore(records);return null;}
 catch{return 'This club has too much history for this ZIP to be imported into a new club.';}
}

export function clubReadme(records:ClubRecords){
 const {collections,evidenceFiles,evidenceFileExclusions}=records,problem=importProblem(records);
 const expired=evidenceFileExclusions?.length??0;
 return [
  'Open Nock club export',
  'Made '+records.createdAt.slice(0,16).replace('T',' at ')+' UTC. Later scores and changes aren’t in it.',
  '',
  'This is a private copy of your club’s records. It has people’s names and scores, so keep it somewhere safe.',
  '',
  'What’s in it',
  '- spreadsheets/archers.csv: '+plural(collections.people?.length??0,'archer')+'.',
  '- spreadsheets/events.csv: every round of '+plural(collections.events.length,'event')+'.',
  '- spreadsheets/scores.csv: every end, with each arrow in the order it was entered.',
  '- spreadsheets/results.csv: totals and places for every round.',
  '- scans: '+evidenceFiles.length.toLocaleString('en')+(evidenceFiles.length===1?' scan or photo':' scans and photos')+'.',
  '- '+CLUB_RECORDS_FILE+': the full record, with every change. Open Nock reads this file when you import the ZIP.',
  '',
  'Reading the scores',
  'M is a miss and scores zero. An empty arrow wasn’t entered. A ? couldn’t be read. X and 10 are kept apart.',
  'When an end has two records, each one has its own row, A and B.',
  'A result is only final when it says Official. The others say what’s still missing, disputed or unchecked.',
  '',
  'What’s left out',
  '- Private practice. It stays with each archer, who can download their own.',
  '- Passwords and sign-ins.',
  '- Scores that haven’t been sent from a phone or tablet yet.',
  ...(expired?['- '+plural(expired,'photo')+' deleted under your photo rules.']:[]),
  '',
  'Using it again',
  problem??'You can import this ZIP into a new, empty Open Nock club. Don’t unzip or change it first. Afterwards, invite your members and assign scorers again.',
  '',
 ].join('\r\n');
}

async function* clubFiles({ticket,records}:Started,signal:AbortSignal,progress:(text:string)=>void):AsyncGenerator<ArchiveFile>{
 yield {path:'README.txt',body:clubReadme(records)};
 yield* clubSpreadsheets(records.collections as unknown as ClubCollections);
 yield {path:CLUB_RECORDS_FILE,body:JSON.stringify(records)};
 const total=records.evidenceFiles.length;
 // Only photos can be deleted under the photo rules. Collect them first.
 const photos=new Set((records.collections.evidence as Evidence[]).filter(item=>item.kind==='photo').map(item=>item.id));
 const files=[...records.evidenceFiles].sort((a,b)=>Number(photos.has(b.id))-Number(photos.has(a.id)));
 for(const [index,file] of files.entries()){
  const step=`Adding file ${index+1} of ${total}…`;
  progress(step);
  const query=new URLSearchParams({ticket,id:file.id});
  const bytes=await patiently(()=>apiBytes('/api/export/file?'+query,{signal,timeoutMs:120_000}),signal,busy=>progress(busy?'Waiting for the server…':step));
  // One wrong file would make the whole copy untrustworthy.
  if(bytes.byteLength!==file.bytes||await sha256(bytes)!==file.hash)throw new ExportStopped('A scan or photo is damaged, so the export stopped. No file was saved.');
  yield {path:file.path,body:new Uint8Array(bytes)};
 }
}

/** The club can stay in use. The ZIP holds the records as they were at the start.
 * If a photo is deleted under the photo rules before it arrives, those records
 * would list a file the ZIP doesn't have, so start once more from new ones. */
export async function makeClubZip(signal:AbortSignal,progress:(text:string)=>void){
 const deleted=(error:unknown)=>error instanceof ApiFailure&&error.status===412;
 try{return await copyClub(signal,progress);}
 catch(error){if(!deleted(error))throw error;}
 try{return await copyClub(signal,progress);}
 catch(error){throw deleted(error)?new ExportStopped(PHOTOS_DELETED):error;}
}

/** The server records an export only after every file matched and the whole ZIP is ready to save. */
async function copyClub(signal:AbortSignal,progress:(text:string)=>void){
 progress('Collecting records…');
 const busy=(waiting:boolean)=>progress(waiting?'Waiting for the server…':'Collecting records…');
 const started=await patiently(()=>post<Started>('/api/export/start',{},{signal,timeoutMs:300_000}),signal,busy);
 const records=started?.records;
 if(typeof started?.ticket!=='string'||records?.version!==CLUB_ARCHIVE_VERSION||!Array.isArray(records.evidenceFiles))throw new ExportStopped('The server didn’t send a complete export. Try again.');
 if(records.evidenceFiles.length>zipLimit.files||records.evidenceFiles.reduce((sum,file)=>sum+file.bytes,0)>zipLimit.bytes)
  throw new ExportStopped('This club has too many files for one ZIP. No file was saved.');
 const blob=await buildZip(clubFiles(started,signal,progress),signal);
 progress('Finishing…');
 await patiently(()=>post<{ok:true}>('/api/export/finish',{ticket:started.ticket},{signal}),signal);
 return {name:`Open Nock club export ${localDay(records.createdAt)}.zip`,blob,problem:importProblem(records)};
}

export function clubExportFailure(error:unknown){
 if(error instanceof ExportStopped)return error.message;
 if(error instanceof ApiTransportFailure)return 'Couldn’t reach Open Nock, so the export stopped. No file was saved. Check your connection and try again.';
 if(!(error instanceof ApiFailure))return 'Couldn’t make the ZIP. No file was saved. Try again.';
 if(error.status===409)return EXPORT_REPLACED;
 if([429,503].includes(error.status))return 'Open Nock is busy. No file was saved. Try again in a few minutes.';
 return error.message+(/no file was saved/i.test(error.message)?'':' No file was saved.');
}
