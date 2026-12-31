import Papa from 'papaparse';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {encodeCardRaster} from '../src/domain/card-raster';
import {archerExportSchema,type ArcherExport} from '../src/domain/archer-export';
import {ApiFailure,ApiTransportFailure} from '../src/client/api';
import {archerFiles,exportFailure,makeArcherZip} from '../src/client/archer-export';
import {buildZip,readZip,safePath} from '../src/client/archive';
import {CardUnavailable} from '../src/client/card-copy-pdf';

afterEach(()=>{vi.useRealTimers();vi.unstubAllGlobals();});
const ref=(id:string,version=1)=>({site:'site-one',id,version});
const card=(id:string,record:'A'|'B'='A',pages=1)=>({ref:ref(id),event:'fall',round:'fall',entry:'entry',record,set:pages>1?'set-1':null,files:[],
 pages:Array.from({length:pages},(_,i)=>({id:i?id+'-'+(i+1):id,page:i+1}))});
const end=(number:number,arrows:string[],total:number,complete=true)=>({ref:ref('end-'+number,2),end:number,record:'A' as const,arrows,order:'unknown' as const,total,complete,source:'digital' as const,scorekeeper:'other' as const,receivedAt:'2026-11-20T10:00:00.000Z'});
const data=():ArcherExport=>archerExportSchema.parse({
 format:'opennock-archer',version:1,savedAt:'2026-12-30T09:00:00.000Z',site:{id:'site-one',previousIds:['site-zero']},
 archer:{ref:ref('jose'),self:true,name:'José: "Pep"',bows:['Recurve'],clubs:[]},
 events:[{ref:ref('fall'),name:'Fall shoot: 11/20',date:'2026-11-20',timezone:'UTC',hold:{state:'cancelled',note:'Range flooded'}}],
 results:[{ref:{...ref('entry',7),round:'fall'},event:'fall',round:{name:'Round 1',number:1},entry:{status:'accepted',archerNumber:'12'},bow:'Recurve',division:'Open',distance:18,unit:'m',face:'40 cm',setupNote:null,
  format:{name:'Short',version:1,ends:2,arrowsPerEnd:4,records:'single',marks:[{symbol:'X',points:10},{symbol:'10',points:10},{symbol:'M',points:0}]},
  status:'official',total:20,official:{total:20,place:2,tied:false,of:9,publishedAt:null},ends:[end(1,['X','10','M',''],20,false),end(2,['?','M','M','M'],0,false)]}],
 goals:[{ref:ref('goal'),type:'process',target:3,unit:'routines',startsOn:null,due:'2026-12-31',text:'Steady release',bow:null,distance:null,distanceUnit:null}],
 notes:[{ref:ref('note'),event:'fall',round:'fall',entry:'entry',end:1,kind:'reflection',text:'=HYPERLINK("http://x")',createdAt:'2026-11-20T10:00:00.000Z',updatedAt:'2026-11-20T10:00:00.000Z'}],
 practice:[{ref:ref('practice-1'),unofficial:true,finished:false,copy:false,name:'José',shotAt:'2026-12-01T10:00:00.000Z',distance:null,unit:'m',arrowsPerEnd:3,ends:[['X','9','M'],[]],total:19,arrows:3}],
 practiceLeftOut:2,scorecards:[card('one'),card('two'),card('three','B',2)],
});
const signal=()=>new AbortController().signal;
const page=async(_card:unknown,{id}:{id:string})=>new TextEncoder().encode(id);
async function open(value=data(),read=page){
 const files=await readZip(await buildZip(archerFiles(value,read,signal())),{files:50,bytes:10_000_000});
 const text=(path:string)=>files.get(path)!.text();
 const sheet=async(path:string)=>Papa.parse<Record<string,string>>((await text(path)).replace(/^\ufeff/,''),{header:true,skipEmptyLines:true}).data;
 return {files,text,sheet};
}

describe('the archer ZIP',()=>{
 it('has the readme, four spreadsheets, each scorecard and the JSON',async()=>{
  const zip=await open(),folder='scorecards/2026-11-20 Fall shoot 11 20/';
  // Two copies of the same record never overwrite each other.
  const cards=[folder+'Round 1 - Recurve - scorecard A.png',folder+'Round 1 - Recurve - scorecard A 2.png',folder+'Round 1 - Recurve - scorecard B - page 1.png',folder+'Round 1 - Recurve - scorecard B - page 2.png'];
  expect([...zip.files.keys()].sort()).toEqual([...cards,'README.txt','notes-and-goals.csv','open-nock-archer.json','practice.csv','results.csv','scores.csv'].sort());
  for(const path of zip.files.keys())expect(safePath(path)).toBe(true);
  expect(await Promise.all(cards.map(zip.text))).toEqual(['one','two','three','three-2']);
  const json=archerExportSchema.parse(JSON.parse(await zip.text('open-nock-archer.json')));
  expect(json.scorecards.map(row=>row.files)).toEqual([[cards[0]],[cards[1]],cards.slice(2)]);
  expect({...json,scorecards:[]}).toEqual({...data(),scorecards:[]});
 });
 it('keeps X, 10, M, blank and unreadable arrows apart in the spreadsheets',async()=>{
  const zip=await open(),scores=await zip.sheet('scores.csv'),arrows=(row:Record<string,string>)=>[1,2,3,4].map(i=>row['Arrow '+i]);
  expect(scores.map(arrows)).toEqual([['X','10','M',''],['?','M','M','M']]);
  expect(scores[0]).toMatchObject({Event:'Fall shoot: 11/20','Event status':'Cancelled',Bow:'Recurve',Distance:'18',End:'1','End total':'20','All arrows entered':'No',Result:'Official','Site ID':'site-one','Record ID':'end-1',Version:'2'});
  expect(await zip.sheet('results.csv')).toMatchObject([{Total:'20',Place:'2',Tied:'No','Archers in division':'9',Result:'Official','Record ID':'entry','Round ID':'fall'}]);
  const practice=await zip.sheet('practice.csv');
  expect(practice.map(row=>[row['Arrow 1'],row['Arrow 2'],row['Arrow 3'],row['End total'],row.Result,row.Finished,row.Distance])).toEqual([['X','9','M','19','Unofficial','No',''],['','','','','Unofficial','No','']]);
  const notes=await zip.sheet('notes-and-goals.csv');
  expect(notes.map(row=>[row.Type,row.Text,row.Round])).toEqual([['Goal','Steady release',''],['Note','\'=HYPERLINK("http://x")','Round 1']]);
 });
 it('says plainly what was left out',async()=>{
  const readme=await (await open()).text('README.txt');
  for(const text of ['Open Nock scores for José: "Pep"','Saved 2026-12-30','always unofficial','- Notes a coach wrote about you and hasn’t shared.','2 practice sessions where no row was marked as yours'])expect(readme).toContain(text);
  expect(readme).not.toContain('couldn’t be opened');
 });
 it('leaves out one withdrawn scorecard and says so, but stops on any other failure',async()=>{
  const without=(error:Error)=>async(card:unknown,part:{id:string})=>{if(part.id==='three-2')throw error;return page(card,part);};
  const zip=await open(data(),without(new CardUnavailable()));
  expect([...zip.files.keys()].filter(path=>path.startsWith('scorecards/'))).toHaveLength(2);
  expect(JSON.parse(await zip.text('open-nock-archer.json')).scorecards[2].files).toEqual([]);
  expect(await zip.text('README.txt')).toContain('1 scorecard that couldn’t be opened');
  await expect(open(data(),without(Error('Try again.')))).rejects.toThrow('Try again.');
 });
 it('works with an empty record',async()=>{
  const zip=await open({...data(),events:[],results:[],goals:[],notes:[],practice:[],practiceLeftOut:0,scorecards:[]});
  expect([...zip.files.keys()]).toHaveLength(6);
  for(const path of ['scores.csv','results.csv','practice.csv','notes-and-goals.csv'])expect(await zip.sheet(path)).toEqual([]);
 });
});

describe('making the file',()=>{
 const png=encodeCardRaster(new Uint8ClampedArray([3,56,92,255]),1,1);
 function server(archers:(string|null)[],value:unknown={...data(),scorecards:[card('one')]}){
  const asked:string[]=[];
  vi.stubGlobal('fetch',async(url:string)=>{
   asked.push(url);
   if(url.startsWith('/api/card-copies/'))return new Response(png as BodyInit,{headers:{'Content-Type':'image/png'}});
   return Response.json(url.endsWith('/archers')?{archers:archers.map(person=>({person,name:person??'Me'}))}:value);
  });
  return asked;
 }
 const reader={siteId:'site-one',userId:'pat'};
 it('asks for one archer, adds the picture and checks the link again',async()=>{
  const asked=server([null,'jo se']),steps:string[]=[];
  const {name,blob}=await makeArcherZip(reader,'jo se',signal(),text=>steps.push(text));
  expect(name).toBe('Open Nock José Pep 2026-12-30.zip');
  expect(asked).toEqual(['/api/archer-export?archer=jo%20se','/api/card-copies/one','/api/archer-export/archers']);
  expect(steps).toEqual(['Collecting scores…','Adding scorecard 1 of 1…','Finishing…']);
  const files=await readZip(blob,{files:20,bytes:1_000_000}),path=[...files.keys()].find(path=>path.endsWith('.png'))!;
  expect(new Uint8Array(await files.get(path)!.arrayBuffer())).toEqual(new Uint8Array(png));
 });
 it('waits for a turn when the server is busy, then carries on',async()=>{
  vi.useFakeTimers();
  const asked=server([null]),steps:string[]=[],answer=globalThis.fetch;let busy=2;
  vi.stubGlobal('fetch',async(url:string)=>url.startsWith('/api/archer-export')&&busy-->0?Response.json({error:'Please try again shortly.'},{status:busy?429:503,headers:{'Retry-After':'20'}}):answer(url));
  const making=makeArcherZip(reader,null,signal(),text=>steps.push(text));
  await vi.advanceTimersByTimeAsync(19_000);expect(asked).toEqual([]);
  await vi.advanceTimersByTimeAsync(30_000);
  await making;
  expect(steps).toEqual(['Collecting scores…','Waiting for a turn…','Waiting for a turn…','Collecting scores…','Adding scorecard 1 of 1…','Finishing…']);
 });
 it('stops waiting as soon as it’s cancelled, and doesn’t wait when there’s no connection',async()=>{
  const asked:string[]=[],request=new AbortController();
  vi.stubGlobal('fetch',async(url:string)=>{asked.push(url);return Response.json({error:'Busy'},{status:429,headers:{'Retry-After':'60'}});});
  const making=makeArcherZip(reader,null,request.signal,text=>{if(text==='Waiting for a turn…')queueMicrotask(()=>request.abort());});
  await expect(making).rejects.toMatchObject({name:'AbortError'});expect(asked).toHaveLength(1);
  vi.stubGlobal('fetch',async()=>{throw new TypeError('Failed to fetch');});
  await expect(makeArcherZip(reader,null,signal(),()=>{})).rejects.toBeInstanceOf(ApiTransportFailure);
 });
 it('makes no file if the link ended or the reply isn’t the documented format',async()=>{
  server([null]);
  await expect(makeArcherZip(reader,'child',signal(),()=>{})).rejects.toThrow('isn’t linked');
  server([null],{...data(),secret:'unexpected'});
  await expect(makeArcherZip(reader,null,signal(),()=>{})).rejects.toThrow();
 });
 it('explains failures without technical words',()=>{
  expect(exportFailure(new ApiTransportFailure('network'))).toContain('Check your connection');
  expect(exportFailure(new ApiFailure('x',429))).toContain('busy');
  expect(exportFailure(new ApiFailure('Something changed.',409))).toBe('Something changed.');
  for(const error of [new ApiFailure('SQL',500),new Error('zod')])expect(exportFailure(error)).toBe('Couldn’t make your file. Try again.');
 });
});
