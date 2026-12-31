import Papa from 'papaparse';
import {Inflate,Zip,ZipDeflate,ZipPassThrough} from 'fflate';
import {safePath} from '../domain/file-names';
export {safePath,fileName} from '../domain/file-names';

export type ArchiveFile={path:string;body:string|Uint8Array};
const encoder=new TextEncoder();
const chunk=1<<20;
const invalidArchive='This ZIP is damaged or isn’t an Open Nock export.';

// Some spreadsheets also split a cell at semicolons or tabs.
const innerFormula=/([;\t]"*)(?='*[=+\-@＝＋－＠])/g,quotedInner=/([;\t]"*)'(?='*[=+\-@＝＋－＠])/g;
const quote=(text:string)=>text.replace(innerFormula,"$1'");

/** Text a spreadsheet opens as text. Names that look like a formula are quoted. */
export function csv(columns:readonly string[],rows:readonly (readonly (string|number|boolean|null|undefined)[])[]){
 // Papa’s own check misses a formula that has a line break in it.
 // The mark at the start tells Excel the file is UTF-8, so accents survive.
 return '\ufeff'+Papa.unparse({fields:columns.map(quote),data:rows.map(row=>row.map(value=>typeof value==='string'?quote(value):value??''))},{escapeFormulae:/^'*[=+\-@\t\r\n＝＋－＠]/,newline:'\r\n'})+'\r\n';
}

/** The text a cell had before csv() quoted it. */
export const unquoted=(cell:string)=>cell.replace(/^'(?='*[=+\-@\t\r\n＝＋－＠])/,'').replace(quotedInner,'$1');

/** The date where the person is. An evening practice isn’t tomorrow’s. */
export function localDay(iso:string){
 const date=new Date(iso),two=(value:number)=>String(value).padStart(2,'0');
 return `${date.getFullYear()}-${two(date.getMonth()+1)}-${two(date.getDate())}`;
}

/** Build a ZIP one file at a time, so a season of scans is never all in memory twice. */
export async function buildZip(files:Iterable<ArchiveFile>|AsyncIterable<ArchiveFile>,signal?:AbortSignal):Promise<Blob>{
 const parts:Blob[]=[],seen=new Set<string>();
 let pending:Uint8Array[]=[],size=0,failure:Error|undefined;
 const settle=()=>{if(pending.length){parts.push(new Blob(pending as BlobPart[]));pending=[];size=0;}};
 const zip=new Zip((error,data)=>{
  if(error){failure??=error;return;}
  pending.push(data);size+=data.byteLength;
  if(size>=8*chunk)settle();
 });
 for await(const {path,body} of files){
  signal?.throwIfAborted();
  const key=path.toLowerCase();
  if(!safePath(path)||seen.has(key))throw Error('The export has an invalid or repeated file name.');
  seen.add(key);
  const bytes=typeof body==='string'?encoder.encode(body):body;
  // Scans and photos are compressed already.
  const entry=typeof body==='string'?new ZipDeflate(path,{level:6}):new ZipPassThrough(path);
  zip.add(entry);
  for(let at=0;at<bytes.byteLength||at===0;at+=chunk)entry.push(bytes.subarray(at,at+chunk),at+chunk>=bytes.byteLength);
  if(failure)throw failure;
 }
 signal?.throwIfAborted();
 zip.end();
 if(failure)throw failure;
 settle();
 return new Blob(parts,{type:'application/zip'});
}

export type ZipLimits={files:number;bytes:number};
type ZipEntry={name:string;method:number;crc:number;packed:number;size:number;at:number};
const bad=():never=>{throw Error(invalidArchive);};
const crcTable=new Uint32Array(256).map((_,n)=>{for(let bit=0;bit<8;bit++)n=n&1?0xedb88320^n>>>1:n>>>1;return n;});
async function view(file:Blob,from:number,to:number){return new DataView(await file.slice(from,to).arrayBuffer());}

/** Read the list at the end of the ZIP. It gives each file's place and size, so
 * nothing has to be guessed from the bytes of a scan, which can look like ZIP
 * markers themselves. */
async function zipEntries(file:Blob,limits:ZipLimits):Promise<ZipEntry[]>{
 const from=Math.max(0,file.size-65_557),tail=await view(file,from,file.size);
 let end=tail.byteLength-22;
 while(end>=0&&!(tail.getUint32(end,true)===0x06054b50&&end+22+tail.getUint16(end+20,true)===tail.byteLength))end--;
 if(end<0)bad();
 const count=tail.getUint16(end+10,true),length=tail.getUint32(end+12,true),start=tail.getUint32(end+16,true);
 // One disk, and no ZIP64. Our limits are far below where it's needed.
 if(tail.getUint32(end+4,true)||tail.getUint16(end+8,true)!==count||!count||start+length!==from+end)bad();
 if(count>limits.files)throw Error('This ZIP has too many files.');
 const list=await view(file,start,start+length),entries:ZipEntry[]=[];
 let at=0;
 for(let i=0;i<count;i++){
  if(at+46>length||list.getUint32(at,true)!==0x02014b50)bad();
  const [flags,method]=[list.getUint16(at+8,true),list.getUint16(at+10,true)];
  const [crc,packed,size]=[16,20,24].map(offset=>list.getUint32(at+offset,true));
  const [name,extra,comment]=[28,30,32].map(offset=>list.getUint16(at+offset,true)),next=at+46+name+extra+comment;
  // Encrypted files can't be read, and method 8 is the only compression used.
  if(next>length||flags&0x2041||method!==0&&method!==8||method===0&&packed!==size)bad();
  let text='';
  try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(new Uint8Array(list.buffer,at+46,name));}catch{bad();}
  entries.push({name:text,method,crc,packed,size,at:list.getUint32(at+42,true)});
  at=next;
 }
 if(at!==length)bad();
 // Each file has its own bytes. Shared ones could unpack far more than they hold.
 const order=[...entries].sort((a,b)=>a.at-b.at);
 order.forEach((entry,i)=>{if(entry.at+30+entry.packed>(order[i+1]?.at??start))bad();});
 return entries;
}

/** Read a ZIP into separate files. Counts real unpacked bytes, not the sizes it claims. */
export async function readZip(file:Blob,limits:ZipLimits,signal?:AbortSignal):Promise<Map<string,Blob>>{
 const found=new Map<string,Blob>(),names=new Set<string>();
 let total=0;
 signal?.throwIfAborted();
 for(const entry of await zipEntries(file,limits)){
  if(entry.name.endsWith('/')&&safePath(entry.name.slice(0,-1))&&!entry.size)continue;
  const key=entry.name.toLowerCase();
  if(!safePath(entry.name)||names.has(key))bad();
  names.add(key);
  const head=await view(file,entry.at,entry.at+30);
  if(head.byteLength<30||head.getUint32(0,true)!==0x04034b50)bad();
  const start=entry.at+30+head.getUint16(26,true)+head.getUint16(28,true),end=start+entry.packed;
  if(end>file.size)bad();
  const parts:Blob[]=[];let pending:Uint8Array[]=[],waiting=0,size=0,crc=0xffffffff;
  const settle=()=>{if(waiting){parts.push(new Blob(pending as BlobPart[]));pending=[];waiting=0;}};
  const take=(data:Uint8Array)=>{
   total+=data.byteLength;size+=data.byteLength;
   if(total>limits.bytes)throw Error('This ZIP is too large to import.');
   if(size>entry.size)bad();
   for(let i=0;i<data.length;i++)crc=crcTable[(crc^data[i])&255]^crc>>>8;
   pending.push(data);waiting+=data.byteLength;
   if(waiting>=8*chunk)settle();
  };
  let done=entry.method===0;
  const inflate=done?undefined:new Inflate((data,final)=>{take(data);done||=final;});
  for(let at=start;at<end;at+=chunk){
   signal?.throwIfAborted();
   const bytes=new Uint8Array(await file.slice(at,Math.min(at+chunk,end)).arrayBuffer());
   if(!inflate){take(bytes);continue;}
   try{inflate.push(bytes,at+chunk>=end);}
   catch(error){throw error instanceof Error&&error.message.startsWith('This ZIP')?error:Error(invalidArchive);}
  }
  settle();
  if(!done||size!==entry.size||(crc^0xffffffff)>>>0!==entry.crc)bad();
  found.set(entry.name,new Blob(parts));
 }
 if(!found.size)bad();
 return found;
}

export function saveFile(name:string,blob:Blob){
 const url=URL.createObjectURL(blob),link=document.createElement('a');
 link.href=url;link.download=name;link.click();
 // Safari can still be reading a large file after the click returns.
 setTimeout(()=>URL.revokeObjectURL(url),60_000);
}
