import {strToU8,zipSync} from 'fflate';
import Papa from 'papaparse';
import {describe,expect,it} from 'vitest';
import {buildZip,csv,fileName,localDay,readZip,safePath,unquoted} from '../src/client/archive';

const limits={files:20,bytes:30_000_000};
const text=(files:Map<string,Blob>,path:string)=>files.get(path)!.text();
const zipped=(files:Record<string,Uint8Array>)=>new Blob([zipSync(files) as BlobPart]);

describe('export archives',()=>{
 it('reads back every file it writes, including empty and large ones',async()=>{
  const scan=new Uint8Array(10_000_019).map((_,i)=>(i*2654435761)>>>13);
  async function* files(){
   yield {path:'README.txt',body:'Señor Maya 🏹'};
   yield {path:'scans/Fall shoot/card.png',body:scan};
   yield {path:'spreadsheets/empty.csv',body:''};
   yield {path:'scans/none.png',body:new Uint8Array()};
  }
  const read=await readZip(await buildZip(files()),limits);
  expect([...read.keys()]).toEqual(['README.txt','scans/Fall shoot/card.png','spreadsheets/empty.csv','scans/none.png']);
  expect(await text(read,'README.txt')).toBe('Señor Maya 🏹');
  expect(Buffer.from(await read.get('scans/Fall shoot/card.png')!.arrayBuffer()).equals(Buffer.from(scan))).toBe(true);
  expect(read.get('spreadsheets/empty.csv')!.size).toBe(0);
  expect(read.get('scans/none.png')!.size).toBe(0);
 });

 it('keeps scans whole when their bytes look like parts of a ZIP',async()=>{
  const scan=(...marks:number[][])=>{const bytes=new Uint8Array(200_000).fill(9);marks.forEach((mark,i)=>bytes.set(mark,100_000+i*4));return bytes;};
  const inner=zipSync({'doc.xml':strToU8('<a/>'.repeat(50))},{level:0});
  const files:Record<string,Uint8Array>={descriptor:scan([0x50,0x4b,7,8]),list:scan([0x50,0x4b,1,2]),header:scan([0x50,0x4b,3,4]),
   end:scan([0x50,0x4b,5,6]),both:scan([0x50,0x4b,7,8],[0x50,0x4b,3,4]),attached:new Uint8Array([...new Uint8Array(3000).fill(1),...inner,...new Uint8Array(1000)]),
   // The last file sits right before the list at the end.
   last:new Uint8Array(inner)};
  const read=await readZip(await buildZip(Object.entries(files).map(([path,body])=>({path,body}))),limits);
  expect([...read.keys()]).toEqual(Object.keys(files));
  for(const [path,bytes] of Object.entries(files))expect(Buffer.from(await read.get(path)!.arrayBuffer()).equals(Buffer.from(bytes)),path).toBe(true);
 });

 it('refuses a ZIP whose list doesn’t match its files',async()=>{
  const whole=Buffer.from(await (await buildZip([{path:'a.bin',body:new Uint8Array(500).fill(7)},{path:'b.txt',body:'words '.repeat(200)}])).arrayBuffer());
  const list=whole.indexOf(Buffer.from([0x50,0x4b,1,2])),second=whole.indexOf(Buffer.from([0x50,0x4b,1,2]),list+4);
  const change=(edit:(bytes:Buffer)=>void)=>{const bytes=Buffer.from(whole);edit(bytes);return new Blob([bytes as BlobPart]);};
  await expect(readZip(change(()=>{}),limits)).resolves.toBeInstanceOf(Map);
  for(const [name,edit] of Object.entries<(bytes:Buffer)=>void>({
   'changed contents':bytes=>{bytes[60]=8;},'changed checksum':bytes=>{bytes[list+16]^=1;},'changed size':bytes=>{bytes[second+24]^=1;},
   'encrypted':bytes=>{bytes[list+8]|=1;},'another compression':bytes=>{bytes[second+10]=12;},'shared bytes':bytes=>{bytes.writeUInt32LE(0,second+42);},
   'bytes after the end':bytes=>{bytes.writeUInt32LE(whole.length,list+42);},'too long':bytes=>{bytes.writeUInt32LE(whole.length,second+20);},
  }))await expect(readZip(change(edit),limits),name).rejects.toThrow('damaged');
  // A comment may follow the list. Anything else after it isn’t part of a ZIP.
  await expect(readZip(new Blob([whole as BlobPart,'extra']),limits)).rejects.toThrow('damaged');
 });

 it('refuses to write unsafe or repeated paths',async()=>{
  for(const path of ['../a','/a','a//b','a\\b','C:a','a/..','a.','a\u0000'])
   await expect(buildZip([{path,body:'x'}]),path).rejects.toThrow('file name');
  await expect(buildZip([{path:'A.txt',body:'1'},{path:'a.txt',body:'2'}])).rejects.toThrow('file name');
 });

 it('refuses unsafe, truncated, oversized and unrelated files',async()=>{
  for(const path of ['../a.txt','/etc/a','a\\b'])
   await expect(readZip(zipped({[path]:strToU8('x')}),limits),path).rejects.toThrow('damaged');
  await expect(readZip(new Blob(['not a zip']),limits)).rejects.toThrow('damaged');
  await expect(readZip(new Blob([]),limits)).rejects.toThrow('damaged');
  const whole=await buildZip([{path:'a.bin',body:new Uint8Array(3_000_000).fill(7)}]);
  await expect(readZip(whole.slice(0,1_500_000),limits)).rejects.toThrow('damaged');
  // Compresses to a few kilobytes, so the limit has to count what comes out.
  const bomb=zipped({'big.txt':new Uint8Array(5_000_000)});
  expect(bomb.size).toBeLessThan(50_000);
  await expect(readZip(bomb,{files:5,bytes:1_000_000})).rejects.toThrow('too large');
  await expect(readZip(zipped({a:strToU8('1'),b:strToU8('2')}),{files:1,bytes:100})).rejects.toThrow('too many');
 });

 it('stops when cancelled',async()=>{
  const signal=AbortSignal.abort();
  await expect(buildZip([{path:'a',body:'x'}],signal)).rejects.toThrow();
  await expect(readZip(zipped({a:strToU8('1')}),limits,signal)).rejects.toThrow();
 });

 it('writes spreadsheets that keep accents and never run a formula',()=>{
  const out=csv(['Archer','Total','Note'],[['José, "Pep"',0,null],['=HYPERLINK("http://x")',27,undefined],['+1','-2','@a'],[' \t=1','M',''],['\n=1','＝1+1','']]);
  expect(out.startsWith('\ufeff')).toBe(true);
  const {data}=Papa.parse<string[]>(out.slice(1),{skipEmptyLines:true});
  expect(data[0]).toEqual(['Archer','Total','Note']);
  expect(data[1]).toEqual(['José, "Pep"','0','']);
  for(const cell of [data[2][0],...data[3],...data[5].slice(0,2)])expect(cell[0]).toBe("'");
  // A line break after the formula must not hide it.
  expect(Papa.parse<string[]>(csv(['Note'],[['=1+1\nrest']]).slice(1)).data[1]).toEqual(["'=1+1\nrest"]);
 });

 it('stops a formula after a semicolon or tab, and gives back the exact text',()=>{
  const written=(cell:string)=>Papa.parse<string[]>(csv(['Note'],[[cell]]).slice(1),{delimiter:','}).data[1]![0]!;
  for(const [cell,safe] of [['Sam;=1+1',"Sam;'=1+1"],['Sam\t@a',"Sam\t'@a"],['\t=1',"'\t'=1"],['a;"=1',"a;\"'=1"],['a;;-1;+2',"a;;'-1;'+2"]] as const){
   expect(written(cell)).toBe(safe);
   for(const part of safe.split(/[;\t]/))expect(part).not.toMatch(/^"*[=+\-@]/);
  }
  for(const cell of ['O\'Brien','Smith; Jones','Smith;Jones','Anne-Marie; Lee-Ann',"Smith;'Jones'",'a - b','10;20'])expect(written(cell)).toBe(cell);
  const parts=['=','+','-','@',"'",'"',';','\t','\n','＝','a',' '];
  for(let i=0;i<parts.length**4;i++){
   const cell=Array.from({length:4},(_,n)=>parts[Math.floor(i/parts.length**n)%parts.length]).join('');
   if(unquoted(written(cell))!==cell)throw new Error(JSON.stringify([cell,written(cell)]));
  }
 });

 it('dates a late evening by the local day',()=>{
  for(const [hour,minute] of [[0,5],[12,0],[23,55]])expect(localDay(new Date(2026,0,9,hour,minute).toISOString())).toBe('2026-01-09');
 });

 it('makes usable file names from anything people type',()=>{
  expect(fileName('Fall shoot: 11/20')).toBe('Fall shoot 11 20');
  expect(fileName('José 🏹')).toBe('José 🏹');
  for(const text of ['','..','???','CON','nul.txt',' . '])expect(fileName(text),text).toBe('untitled');
  for(const text of ['a'.repeat(200),'x. ','../../etc','\u202egnp.exe','🏹'.repeat(100)])expect(safePath(fileName(text)),text).toBe(true);
 });
});
