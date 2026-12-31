import type {Entry,Event,Evidence} from './types';
import {fileName} from './file-names';

/** Format 4 lists each file beside the records. Its bytes travel separately. */
export const CLUB_ARCHIVE_VERSION=4;
/** The records inside a club export ZIP. */
export const CLUB_RECORDS_FILE='open-nock-club.json';
/** One import. The server and the browser both check these. */
export const CLUB_IMPORT_LIMITS={files:5000,bytes:1_000_000_000,fileBytes:10_000_000} as const;

export const evidenceTypes=['application/pdf','image/jpeg','image/png','image/webp'] as const;
export type EvidenceType=typeof evidenceTypes[number];
const extensions:Record<EvidenceType,string>={'application/pdf':'pdf','image/jpeg':'jpg','image/png':'png','image/webp':'webp'};

export interface ArchivedFile {id:string;hash:string;bytes:number;mimeType:string;path:string}

/** The type a file’s own first bytes show. Never trust its name or its label. */
export function evidenceType(bytes:Uint8Array):EvidenceType|null{
 const start=String.fromCharCode(...bytes.subarray(0,12));
 if(start.startsWith('%PDF-'))return 'application/pdf';
 if(start.startsWith('\u00ff\u00d8\u00ff'))return 'image/jpeg';
 if(start.startsWith('\u0089PNG'))return 'image/png';
 return start.startsWith('RIFF')&&start.slice(8,12)==='WEBP'?'image/webp':null;
}

type Records={events:Event[];entries:Entry[];evidence:Evidence[]};
/** Every kept scan and photo, with a readable place for it in the ZIP. */
export function archivedFiles({events,entries,evidence}:Records):ArchivedFile[]{
 const used=new Set<string>(),folders=new Map<string,string>();
 const archers=new Map(entries.map(entry=>[entry.id,entry]));
 function unique(folder:string,name:string,extension=''){
  for(let n=1;;n++){
   const path=folder+name+(n>1?` (${n})`:'')+extension,key=path.toLowerCase();
   if(!used.has(key)){used.add(key);return path;}
  }
 }
 for(const event of events)folders.set(event.id,unique('scans/',fileName(event.date+' '+event.name,'Event'))+'/');
 function label(file:Evidence){
  const original=file.name.replace(/\.[^.]*$/,'');
  // This scan was given to the wrong archer, so don't file it under their name.
  if(file.pauseSharing)return fileName(original,'Scan')+' (wrong archer)';
  if(file.photoContext?.kind==='group')return 'Group photo';
  const archer=file.entryId?archers.get(file.entryId):undefined;
  const kind=file.kind==='photo'?'photo':(file.extract?'card copy':'scorecard')+(file.slot?' '+file.slot:'');
  const name=[...fileName(archer?archer.name:original,'Archer')].slice(0,50).join('').trim();
  return fileName(name+' '+kind)+(file.withdrawal?' (withdrawn)':'');
 }
 return evidence.filter(file=>!file.deletion).map(file=>{
  const extension=extensions[file.mimeType as EvidenceType]??'bin';
  return {id:file.id,hash:file.hash,bytes:file.bytes,mimeType:file.mimeType,
   path:unique(folders.get(file.eventId)??'scans/Other/',label(file),'.'+extension)};
 });
}
