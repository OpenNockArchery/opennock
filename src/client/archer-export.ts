import {archerChoicesSchema,archerExportSchema,type ArcherExport,type ArcherResult} from '../domain/archer-export';
import {sumArrows} from '../domain/quick-practice';
import {api,ApiFailure,ApiTransportFailure} from './api';
import {buildZip,csv,fileName,localDay,type ArchiveFile} from './archive';
import {cardCopyImage,CardUnavailable,type CardReader} from './card-copy-pdf';
import {patiently} from './patient-request';

type Scorecard=ArcherExport['scorecards'][number];
export type PageReader=(card:Scorecard,page:Scorecard['pages'][number],signal:AbortSignal)=>Promise<Uint8Array>;
const statuses:Record<ArcherResult['status'],string>={official:'Official',unofficial:'Unofficial',incomplete:'Not finished','awaiting-check':'Waiting for a check'};
const holds={paused:'Paused',postponed:'Postponed',cancelled:'Cancelled'} as const;
const orders={shot:'As shot',sorted:'Sorted by value',unknown:'As entered'} as const;
const sources={digital:'Digital',paper:'Paper',import:'Imported'} as const;
const yes=(value:boolean)=>value?'Yes':'No';
const plural=(count:number,one:string,many=one+'s')=>count+' '+(count===1?one:many);

/** The four spreadsheets. Each row keeps the IDs that say which record it is. */
export function archerSpreadsheets(data:ArcherExport):ArchiveFile[]{
 const events=new Map(data.events.map(event=>[event.ref.id,event]));
 const about=(id:string)=>{const event=events.get(id);return [event?.name,event?.date,event?.hold?holds[event.hold.state]:''];};
 const eventColumns=['Event','Date','Event status'],refs=['Site ID','Record ID','Version'];
 const ref=(value:{site:string;id:string;version:number})=>[value.site,value.id,value.version];
 const setup=(row:ArcherResult)=>[row.round.name,row.bow,row.division,row.distance,row.unit,row.format.name];
 const setupColumns=['Round','Bow','Division','Distance','Unit','Format'];
 const widest=(counts:number[])=>counts.reduce((most,count)=>Math.max(most,count),0);
 const arrowColumns=(count:number)=>Array.from({length:count},(_,i)=>'Arrow '+(i+1));
 const arrows=(values:readonly string[],count:number)=>Array.from({length:count},(_,i)=>values[i]??'');
 const across=widest(data.results.flatMap(row=>row.ends.map(end=>end.arrows.length)));
 const practiceAcross=widest(data.practice.map(row=>row.arrowsPerEnd));
 const rounds=new Map(data.results.map(row=>[JSON.stringify([row.event,row.ref.round]),row.round.name]));
 return [
  {path:'scores.csv',body:csv([...eventColumns,...setupColumns,'Scorecard','End',...arrowColumns(across),'End total','All arrows entered','Arrow order','Source','Scored by','Result',...refs],
   data.results.flatMap(row=>row.ends.map(end=>[...about(row.event),...setup(row),end.record,end.end,...arrows(end.arrows,across),end.total,yes(end.complete),orders[end.order],sources[end.source],end.scorekeeper==='archer'?data.archer.name:'Another scorer',statuses[row.status],...ref(end.ref)])))},
  {path:'results.csv',body:csv([...eventColumns,...setupColumns,'Target face','Entry status','Total','Result','Official total','Place','Tied','Archers in division','Round ID',...refs],
   data.results.map(row=>[...about(row.event),...setup(row),row.face,row.entry.status,row.total,statuses[row.status],row.official?.total,row.official?.place,
    row.official?.place?yes(row.official.tied):'',row.official?.of,row.ref.round,...ref(row.ref)]))},
  {path:'practice.csv',body:csv(['Date','Name on card','Distance','Unit','End',...arrowColumns(practiceAcross),'End total','Practice total','Finished','Result',...refs],
   data.practice.flatMap(row=>row.ends.map((end,i)=>[localDay(row.shotAt),row.name,row.distance,row.distance===null?'':row.unit,i+1,...arrows(end,practiceAcross),
    end.length?sumArrows(end):null,row.total,yes(row.finished),'Unofficial',...ref(row.ref)])))},
  {path:'notes-and-goals.csv',body:csv(['Type','Text',...eventColumns,'Round','End','Goal target','Goal unit','Bow','Starts','Due','Written',...refs],[
   ...data.goals.map(goal=>['Goal',goal.text,'','','','','',goal.target,goal.unit,goal.bow,goal.startsOn,goal.due,'',...ref(goal.ref)]),
   ...data.notes.map(note=>['Note',note.text,...about(note.event),rounds.get(JSON.stringify([note.event,note.round])),note.end,'','','','','',note.createdAt,...ref(note.ref)]),
  ])},
 ];
}

export function archerReadme(data:ArcherExport,missingCards:number){
 const saved=data.scorecards.length-missingCards;
 return [
  'Open Nock scores for '+data.archer.name,
  'Saved '+localDay(data.savedAt),
  '',
  'This is a copy of '+(data.archer.self?'your':'this archer’s')+' own record. It’s private, so keep it somewhere safe.',
  '',
  'What’s here',
  '- scores.csv: every end, with arrows in the order they were entered.',
  '- results.csv: one row for each round, with the total and official place if it was published.',
  '- practice.csv: '+plural(data.practice.length,'practice card')+'. Practice is always unofficial.',
  '- notes-and-goals.csv: '+plural(data.notes.length,'note')+' and '+plural(data.goals.length,'goal')+'.',
  ...(saved?['- scorecards: '+plural(saved,'scorecard picture',saved===1?undefined:'scorecards as pictures')+'.']:[]),
  '- open-nock-archer.json: the same record in a format other Open Nock sites can read.',
  '',
  'Reading the arrows',
  'M is a miss and scores zero. An empty arrow wasn’t entered. A ? couldn’t be read. X and 10 are kept apart.',
  '"Not finished" means some arrows are missing. "Waiting for a check" means the scores haven’t been agreed yet.',
  '',
  'What’s left out',
  '- Other archers’ names and scores.',
  data.archer.self?'- Notes a coach wrote about you and hasn’t shared.':'- Notes a coach wrote about this archer and hasn’t shared, even if you’re that coach.',
  '- Older notes that don’t say who they were for'+(data.archer.self?', unless you wrote them':'')+'.',
  '- Scores still waiting to be sent from a phone or tablet.',
  ...(data.practiceLeftOut?['- '+plural(data.practiceLeftOut,'practice session')+' where no row was marked as yours.']:[]),
  ...(missingCards?['- '+plural(missingCards,'scorecard')+' that couldn’t be opened.']:[]),
  '',
 ].join('\r\n');
}

/** Each picture is fetched, added and released before the next one. The
 * written files come last, so they describe what was really saved. */
export async function* archerFiles(data:ArcherExport,read:PageReader,signal:AbortSignal,progress:(done:number,total:number)=>void=()=>{},finished:()=>Promise<void>=async()=>{}):AsyncGenerator<ArchiveFile>{
 const used=new Set<string>(),folders=new Map<string,string>();
 const unique=(name:string,extension='')=>{
  let path=name+extension;
  for(let i=2;used.has(path.toLowerCase());i++)path=name+' '+i+extension;
  used.add(path.toLowerCase());return path;
 };
 const scorecards:Scorecard[]=[];let missing=0;
 for(const [index,card] of data.scorecards.entries()){
  signal.throwIfAborted();progress(index,data.scorecards.length);
  const event=data.events.find(event=>event.ref.id===card.event),result=data.results.find(row=>row.ref.id===card.entry&&row.ref.round===card.round);
  let pages:Uint8Array[];
  try{pages=[];for(const page of card.pages)pages.push(await read(card,page,signal));}
  catch(error){
   if(!(error instanceof CardUnavailable))throw error;
   // It was withdrawn a moment ago, or its picture is damaged. Keep the rest.
   missing++;scorecards.push(card);continue;
  }
  let folder=folders.get(card.event);
  if(!folder)folders.set(card.event,folder=unique('scorecards/'+fileName([event?.date,event?.name].filter(Boolean).join(' '),'event')));
  const files:string[]=[];
  for(const [i,body] of pages.entries()){
   const name=[result?.round.name,result?.bow,'scorecard '+card.record,pages.length>1?'page '+(i+1):''].filter(Boolean).join(' - ');
   const path=unique(folder+'/'+fileName(name,'scorecard'),'.png');
   files.push(path);yield {path,body};
  }
  scorecards.push({...card,files});
 }
 await finished();
 yield {path:'README.txt',body:archerReadme(data,missing)};
 yield* archerSpreadsheets(data);
 yield {path:'open-nock-archer.json',body:JSON.stringify(archerExportSchema.parse({...data,scorecards}),null,1)};
}

export const loadArchers=async(signal?:AbortSignal)=>archerChoicesSchema.parse(await api<unknown>('/archer-export/archers',{signal})).archers;

export async function makeArcherZip(reader:CardReader,person:string|null,signal:AbortSignal,progress:(text:string)=>void){
 // Many archers download after one event. Wait as long as the server asks, then carry on.
 const turn=async<T,>(text:string,request:()=>Promise<T>)=>{progress(text);return patiently(request,signal,busy=>progress(busy?'Waiting for a turn…':text),0);};
 const data=archerExportSchema.parse(await turn('Collecting scores…',()=>api<unknown>('/archer-export'+(person===null?'':'?archer='+encodeURIComponent(person)),{signal,timeoutMs:60_000})));
 const read:PageReader=async(card,page,signal)=>new Uint8Array(await (await cardCopyImage(reader,page,card.set??undefined,signal)).arrayBuffer());
 const blob=await buildZip(archerFiles(data,read,signal,(done,total)=>progress('Adding scorecard '+(done+1)+' of '+total+'…'),async()=>{
  if(!data.scorecards.length)return;
  // Pictures can take a while. Don't hand over a file if the link has since ended.
  const archers=await turn('Finishing…',()=>loadArchers(signal));
  if(person!==null&&!archers.some(archer=>archer.person===person))throw new ApiFailure('This archer isn’t linked to your account any more.',403);
 }),signal);
 return {name:fileName('Open Nock '+data.archer.name+' '+localDay(data.savedAt),'Open Nock scores')+'.zip',blob};
}

export function exportFailure(error:unknown){
 if(error instanceof ApiTransportFailure)return 'Couldn’t reach Open Nock. Check your connection and try again.';
 if(error instanceof ApiFailure&&[429,503].includes(error.status))return 'Open Nock is busy. Wait a minute, then try again.';
 if(error instanceof ApiFailure&&[401,403,409].includes(error.status))return error.message;
 return 'Couldn’t make your file. Try again.';
}
