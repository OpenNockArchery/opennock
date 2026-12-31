import Papa from 'papaparse';
import {describe,expect,it} from 'vitest';
import {clubSpreadsheets,type ClubCollections} from '../src/client/club-spreadsheets';
import {standings} from '../src/domain/scoring';
import type {ScoreEnd} from '../src/domain/types';
import {publicationInputs} from './publications-fixture';

type Row=Record<string,string>;
function read(data:ClubCollections){
 const files=new Map(clubSpreadsheets(data).map(file=>[file.path.replace('spreadsheets/',''),file.body as string]));
 const rows=(name:string)=>{
  const {data,errors}=Papa.parse<Row>(files.get(name)!.replace(/^\ufeff/,''),{header:true,skipEmptyLines:true});
  expect(errors).toEqual([]);
  return data;
 };
 return {files,archers:rows('archers.csv'),events:rows('events.csv'),scores:rows('scores.csv'),results:rows('results.csv')};
}
/** Three archers, two scorers each, two ends of three arrows. */
function club(){
 const {event,round,preset,entries,laneVisits,scores}=publicationInputs(3,2);
 preset.arrowsPerEnd=3;
 if(!preset.marks.some(mark=>mark.symbol==='X'))preset.marks.push({symbol:'X',points:10,tieOrder:99});
 const marks=(...symbols:string[])=>symbols.map((symbol,i)=>({id:'m'+i,symbol}));
 for(const score of scores)score.marks=marks('X','9','M');
 const data:ClubCollections={events:[event],rounds:[round],presets:[preset],entries,scores,laneVisits,
  people:entries.map((entry,i)=>({id:entry.archerId+i,name:entry.name,bowTypes:[],fields:{},coachIds:[],guardianIds:[]}))};
 const at=(entry:number,end:number,slot:'A'|'B')=>scores.find(score=>score.entryId==='entry-'+entry&&score.end===end&&score.slot===slot)!;
 const of=(rows:Row[],entry:number)=>rows.filter(row=>row['Entry ID']==='entry-'+entry&&row['Round ID']===round.id);
 return {data,event,round,preset,entries,laneVisits,scores,marks,at,of};
}

describe('club spreadsheets',()=>{
 it('gives each end its own row, with arrows in order and X, M, 0, blank and unreadable kept apart',()=>{
  const {data,preset,at,marks,of}=club();
  preset.marks.push({symbol:'0',points:0,tieOrder:100});
  at(0,1,'A').marks=marks('X','M','10');at(0,1,'B').marks=marks('X','M','10');
  at(0,2,'A').marks=marks('0','','?');at(0,2,'B').marks=[];
  const {scores}=read(data),rows=of(scores,0);
  expect(rows.map(row=>[row.End,row.Record,row['Arrow 1'],row['Arrow 2'],row['Arrow 3'],row['End total'],row['End status']])).toEqual([
   ['1','A','X','M','10','20','Complete'],['1','B','X','M','10','20','Complete'],
   ['2','A','0','','?','0','Incomplete'],['2','B','','','','','Incomplete'],
  ]);
  expect(rows[0]!.Scorekeeper).not.toBe(rows[1]!.Scorekeeper);
 });

 it('names no record when only one is kept',()=>{
  const {data,round,scores,of}=club();
  round.policyDeclarations=[{...round.policyDeclarations[0]!,policy:'single'}];
  data.scores=scores.filter(score=>score.slot==='A');
  const {scores:rows,events,results}=read(data);
  expect(of(rows,0).map(row=>[row.Record,row['End status']])).toEqual([['','Complete'],['','Complete']]);
  expect(events.find(row=>row['Round ID']===round.id)!['Records for each end']).toBe('1');
  expect(of(results,0)[0]).toMatchObject({Result:'Unofficial','Current total':'38'});
 });

 it('shows a corrected end once, as it stands now',()=>{
  const {data,scores,at,marks,of}=club();
  const before=structuredClone(at(1,1,'A'));
  Object.assign(at(1,1,'A'),{revision:3,marks:marks('8','8','8')});
  Object.assign(at(1,1,'B'),{marks:marks('8','8','8')});
  const rows=of(read(data).scores,1);
  expect(rows).toHaveLength(4);
  expect(rows[0]).toMatchObject({'Arrow 1':'8','End total':'24',Version:'3'});
  expect(before.marks[0]!.symbol).toBe('X');
  expect(scores).toHaveLength(12);
 });

 it('says when the shooting order isn’t known, and keeps the total written on a paper card',()=>{
  const {data,at,of}=club();
  Object.assign(at(0,1,'A'),{orderKnown:true,outOfOrder:false});
  Object.assign(at(0,1,'B'),{orderKnown:false,source:'paper',writtenTotal:19});
  Object.assign(at(0,2,'A'),{sortedImport:true,source:'paper'});
  const rows=of(read(data).scores,0);
  expect(rows.map(row=>row['Arrow order']).slice(0,3)).toEqual(['As shot','As entered','Sorted by value']);
  expect(rows[1]).toMatchObject({Source:'Paper','Total written on card':'19'});
 });

 it('never calls an incomplete, disputed, unchecked or unpublished result official',()=>{
  const {data,at,marks,scores,of}=club();
  at(0,2,'A').marks=marks('X');at(0,2,'B').marks=marks('X');
  at(1,1,'B').marks=marks('9','9','9');
  data.scores=scores.filter(score=>!(score.entryId==='entry-2'&&score.end===2&&score.slot==='B'));
  const {scores:ends,results}=read(data);
  expect([0,1,2].map(i=>of(results,i)[0]!.Result)).toEqual(['Unofficial, incomplete','Unofficial, disputed','Unofficial, waiting for the second record or a check']);
  expect(of(ends,1)[0]!['End status']).toBe('Disputed');
  expect(of(ends,2).at(-1)!['End status']).toBe('Waiting for the second record');
  for(const row of results){expect(row['Official total']).toBe('');expect(row['Official place']).toBe('');expect(row['Published']).toBe('');}
 });

 it('leaves a total blank when nothing was entered, but keeps a real zero',()=>{
  const {data,scores,marks,of}=club();
  for(const score of scores)if(score.entryId==='entry-1')score.marks=marks('M','M','M');
  data.scores=scores.filter(score=>score.entryId!=='entry-0');
  const {results}=read(data);
  expect(of(results,0)[0]).toMatchObject({Result:'No scores','Current total':''});
  expect(of(results,1)[0]).toMatchObject({Result:'Unofficial','Current total':'0'});
 });

 it('takes official totals only from the published copy, and says when scores have changed since',()=>{
  const {data,round,preset,entries,laneVisits,scores,at,marks,of}=club();
  entries[2]!.status='dnf';
  const results=standings(entries,scores,preset,'double',round.id,laneVisits,{round,assignments:[],schemes:[]});
  Object.assign(round,{status:'closed',publication:{at:'2026-11-22T18:00:00.000Z',actorId:'owner',revision:9,snapshotId:'final'}});
  data.publications=[{id:'final',at:'2026-11-22T18:00:00.000Z',results:structuredClone(results)}];
  for(const slot of ['A','B'] as const)Object.assign(at(1,1,slot),{revision:2,marks:marks('M','M','M')});
  const {results:rows,events}=read(data);
  expect(of(rows,0)[0]).toMatchObject({Result:'Official','Official total':'38','Official place':'1',Note:''});
  expect(of(rows,1)[0]).toMatchObject({Result:'Official','Official total':'38','Current total':'19'});
  expect(of(rows,1)[0]!.Note).toContain('changed since');
  // Someone who didn't finish has no official result.
  expect(of(rows,2)[0]).toMatchObject({'Archer status':'Did not finish','Official total':'','Official place':''});
  expect(of(rows,2)[0]!.Result).toMatch(/^Unofficial/);
  expect(events.find(row=>row['Round ID']===round.id)!.Results).toBe('Published 2026-11-22');
  data.publications=[];
  const missing=of(read(data).results,0)[0]!;
  expect(missing.Result).toBe('Unofficial');expect(missing.Note).toContain('missing');
 });

 it('shows a cancelled event as cancelled',()=>{
  const {data,event}=club();
  event.hold={state:'cancelled'} as typeof event.hold;
  expect(read(data).results[0]!['Event status']).toContain('Cancelled');
 });

 it('keeps awkward names in one cell, and stops a name from running as a formula',()=>{
  const {data,entries,of}=club(),name='=HYPERLINK("http://x","Zoë, \n""O’Neil""")';
  entries[0]!.name=name;data.people[0]!.name=name;
  data.people[1]!.name='+1 555';data.people[1]!.externalId='007';
  const {files,scores,archers}=read(data);
  expect(of(scores,0)[0]!.Archer).toBe("'"+name);
  expect(archers.map(row=>row.Archer)).toContain("'+1 555");
  expect(archers.find(row=>row.Archer==="'+1 555")!['Member ID']).toBe('007');
  for(const body of files.values())expect(body.startsWith('\ufeff')).toBe(true);
 });

 it('lists each archer’s own fields, even when two share a name',()=>{
  const {data,entries}=club(),field={id:'level',version:1,name:'Level',description:'',type:'choice' as const,options:[{id:'one',label:'Level one'}],scope:'site' as const,placement:'profile' as const,editors:['admin' as const]};
  data.people[0]!.fields={Level:'old',Team:'Blue'};
  data.people[0]!.id=entries[0]!.archerId;
  data.fieldDefinitions=[field,{...field,id:'member',name:'Member',type:'boolean',options:[]}] as ClubCollections['fieldDefinitions'];
  data.profileFieldValues=[{id:'1',personId:data.people[0]!.id,fieldId:'level',fieldVersion:1,value:'one',actorId:'a',at:'2026-01-01T00:00:00Z'},
   {id:'2',personId:data.people[0]!.id,fieldId:'member',fieldVersion:1,value:false,actorId:'a',at:'2026-01-01T00:00:00Z'}];
  const row=read(data).archers.find(item=>item['Archer ID']===data.people[0]!.id)!;
  expect(row).toMatchObject({Level:'old',Team:'Blue','Level (2)':'Level one',Member:'No'});
 });

 it('works for a new club with nothing in it',()=>{
  const {files,scores}=read({people:[],events:[],rounds:[],presets:[],entries:[],scores:[] as ScoreEnd[],laneVisits:[]});
  expect(files.size).toBe(4);expect(scores).toEqual([]);
 });
});
