import {describe,expect,it} from 'vitest';
import {archivedFiles,evidenceType} from '../src/domain/club-archive';
import {safePath} from '../src/domain/file-names';
import type {Entry,Event,Evidence} from '../src/domain/types';

const event=(id:string,name:string,date='2026-11-02')=>({id,name,date}) as Event;
const entry=(id:string,name:string)=>({id,name,eventId:'one'}) as Entry;
const scan=(id:string,changes:Partial<Evidence>={})=>({id,name:id+'.png',mimeType:'image/png',bytes:9,hash:'a'.repeat(64),eventId:'one',entryId:null,kind:'scorecard',...changes}) as Evidence;
const paths=(records:Parameters<typeof archivedFiles>[0])=>archivedFiles(records).map(file=>file.path);

describe('files in a club export',()=>{
 it('names each file after its event and archer',()=>{
  expect(paths({events:[event('one','Winter indoor')],entries:[entry('ana','Ana Ruiz')],evidence:[
   scan('Page 1'),scan('a',{entryId:'ana',slot:'A'}),scan('b',{entryId:'ana',slot:'B',mimeType:'application/pdf'}),
   scan('c',{entryId:'ana',slot:'A',extract:{} as Evidence['extract']}),scan('d',{entryId:'ana',kind:'photo',mimeType:'image/jpeg'}),
   scan('e',{kind:'photo',photoContext:{kind:'group'} as Evidence['photoContext'],mimeType:'image/webp'}),
  ]})).toEqual(['Page 1 scorecard','Ana Ruiz scorecard A','Ana Ruiz scorecard B','Ana Ruiz card copy A','Ana Ruiz photo','Group photo']
   .map((name,i)=>'scans/2026-11-02 Winter indoor/'+name+['.png','.png','.pdf','.png','.jpg','.webp'][i]));
 });

 it('keeps names separate, safe and readable however they’re typed',()=>{
  const names=['Zoë Ångström','../../etc/passwd','CON','a/b\\c:d*?"<>|','.hidden','   ','Ana\u202Egnp.exe','🏹'.repeat(200),'Ana Ruiz','ANA RUIZ'];
  const events=[event('one','../Open: day/1'),event('two','../open: DAY/1'),event('three','')];
  const files=paths({events,entries:names.map((name,i)=>entry('e'+i,name)),evidence:[
   ...names.map((_,i)=>scan('s'+i,{entryId:'e'+i})),scan('again',{entryId:'e8'}),scan('two',{eventId:'two'}),scan('gone',{eventId:'missing'}),
  ]});
  expect(files).toHaveLength(names.length+3);
  expect(new Set(files.map(file=>file.toLowerCase())).size).toBe(files.length);
  for(const file of files){
   expect(safePath(file),file).toBe(true);
   expect(file.split('/')).toHaveLength(3);
   expect(new TextEncoder().encode(file).length).toBeLessThan(500);
  }
  expect(files[0]).toContain('Zoë Ångström');
  expect(files.filter(file=>/ana ruiz scorecard( \(\d\))?\.png/i.test(file))).toHaveLength(3);
 });

 it('says when a scan was withdrawn or given to the wrong archer, and leaves out deleted ones',()=>{
  const files=paths({events:[event('one','Day')],entries:[entry('ana','Ana Ruiz')],evidence:[
   scan('old',{entryId:'ana',withdrawal:{} as Evidence['withdrawal']}),scan('mixed',{entryId:'ana',pauseSharing:{} as never}),scan('gone',{deletion:{} as Evidence['deletion']}),
  ]});
  expect(files).toEqual(['scans/2026-11-02 Day/Ana Ruiz scorecard (withdrawn).png','scans/2026-11-02 Day/mixed (wrong archer).png']);
 });
});

it('reads a file’s type from its own bytes',()=>{
 const bytes=(text:string)=>Uint8Array.from(text,char=>char.charCodeAt(0));
 expect(['%PDF-1.7','\u00ff\u00d8\u00ff\u00e0','\u0089PNG\r\n','RIFF\0\0\0\0WEBPVP8 ','RIFF\0\0\0\0WAVE','<svg>',''].map(text=>evidenceType(bytes(text))))
  .toEqual(['application/pdf','image/jpeg','image/png','image/webp',null,null,null]);
});
