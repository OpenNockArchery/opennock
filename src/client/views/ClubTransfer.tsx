import {useLayoutEffect,useRef,useState} from 'react';
import {roundIdOf,type Entry,type ScoreEnd} from '../../domain/types';
import {ApiFailure} from '../api';
import {saveFile} from '../archive';
import {clubExportFailure,EXPORT_LEFT,makeClubZip} from '../club-export';
import {IMPORTING,readRestorePreview,restoreSite,type RestorePreview} from '../staged-restore';
import {Field,dateTime} from './shared';
import type {ViewProps} from './shared';

export type Notice={text:string;error?:true};
type Transfer={busy:boolean;onBusy:(busy:boolean)=>void;reload:()=>Promise<void>;onNotice:(notice?:Notice)=>void};
type Progress=(text:string)=>void;

/** One job at a time. It stops with its panel, whatever took the panel away. */
function useJob({busy,onBusy,onNotice}:Transfer,left?:string){
 const [progress,setProgress]=useState(''),[error,setError]=useState('');
 const job=useRef<AbortController>(undefined),leave=useRef(()=>{});
 useLayoutEffect(()=>{leave.current=()=>{onBusy(false);if(left)onNotice({text:left,error:true});};});
 useLayoutEffect(()=>()=>{if(job.current){job.current.abort();job.current=undefined;leave.current();}},[]);
 function end(){job.current=undefined;onBusy(false);setProgress('');}
 /** The work may return what to do once the job is over. */
 async function run(work:(signal:AbortSignal,progress:Progress)=>Promise<void|(()=>void)>,failed:(error:unknown)=>void){
  if(job.current||busy)return;
  const own=job.current=new AbortController();
  onBusy(true);setError('');setProgress('Starting…');
  let after:void|(()=>void);
  try{after=await work(own.signal,text=>{if(job.current===own)setProgress(text);});}
  catch(problem){after=()=>failed(problem);}
  if(job.current!==own)return;
  end();after?.();
 }
 function cancel(message:string){
  if(!job.current)return;
  job.current.abort();end();setError(message);
 }
 return {progress,error,setError,run,cancel};
}
function JobStatus({job,onCancel}:{job:ReturnType<typeof useJob>;onCancel?:()=>void}){
 return <>
  {job.progress&&<div className="row club-transfer-progress"><p role="status">{job.progress}</p>{onCancel&&<button className="btn" onClick={onCancel}>Cancel</button>}</div>}
  {job.error&&<p role="alert" className="error">{job.error}</p>}
 </>;
}
const accessChanged=(error:unknown)=>error instanceof ApiFailure&&[401,403,409].includes(error.status);

export function ClubExport(props:Transfer){
 const {busy,reload,onNotice}=props;
 // New scores don't close this panel. Losing access to the club's records does.
 const job=useJob(props,EXPORT_LEFT);
 function start(){
  onNotice();
  void job.run(async(signal,progress)=>{
   const {name,blob,problem}=await makeClubZip(signal,progress);
   signal.throwIfAborted();
   saveFile(name,blob);
   return ()=>{onNotice({text:'Export downloaded. Keep it somewhere private.'+(problem?' '+problem:'')});void reload();};
  },error=>{
   const text=clubExportFailure(error);
   if(!accessChanged(error))return job.setError(text);
   onNotice({text,error:true});void reload();
  });
 }
 return <section className="panel stack club-transfer" aria-label="Export club data">
  <h2>Export club data</h2>
  <p>Download a ZIP with spreadsheets of your archers, events, scores and results, plus every scan and photo. People can keep scoring while it’s made.</p>
  {!job.progress&&<button className="btn primary" disabled={busy} onClick={start}>Download ZIP</button>}
  <JobStatus job={job} onCancel={()=>job.cancel('Export cancelled. No file was saved.')}/>
 </section>;
}

function contents({bundle}:RestorePreview){
 const entries=bundle.collections.entries as Entry[],scores=bundle.collections.scores as ScoreEnd[];
 return {
  Events:bundle.collections.events.length,
  Archers:bundle.collections.people?.length||new Set(entries.map(entry=>entry.archerId)).size,
  // Two scorers can each keep a record of the same end.
  Ends:new Set(scores.map(score=>JSON.stringify([score.eventId,roundIdOf(score),score.entryId,score.end]))).size,
  Files:bundle.evidenceFiles.length,
 };
}
export function ClubImport(props:Transfer&Pick<ViewProps,'refresh'>&{target:ViewProps['data']}){
 const {target,busy,reload,refresh,onNotice}=props,[preview,setPreview]=useState<RestorePreview|null>(null);
 const input=useRef<HTMLInputElement>(null),job=useJob(props);
 // The server may already be finishing, so there’s nothing left to cancel.
 const [finishing,setFinishing]=useState(false);
 function clear(){setPreview(null);setFinishing(false);if(input.current)input.current.value='';}
 const failed=(error:unknown)=>{
  const text=error instanceof Error?error.message:'Couldn’t import this file. Try again.';
  clear();
  if(!accessChanged(error))return job.setError(text);
  onNotice({text,error:true});void reload();
 };
 function choose(file:File){
  setPreview(null);onNotice();
  void job.run(async(signal,progress)=>{
   progress('Checking the file…');
   const value=await readRestorePreview(file,signal,progress);
   signal.throwIfAborted();
   setPreview(value);
  },failed);
 }
 function start(){
  if(!preview)return;
  void job.run(async(signal,progress)=>{
   await restoreSite(preview,target,signal,text=>{if(text===IMPORTING)setFinishing(true);progress(text);});
   clear();
   onNotice({text:'Club imported. Invite members and assign scorers again.'});
   try{await refresh();}catch{throw Error('Club imported. Reload to see it.');}
  },failed);
 }
 return <section className="panel stack club-transfer" aria-label="Import a club">
  <h2>Import a club</h2>
  <p>Start this new club from an Open Nock export. Choose the ZIP you downloaded from your other club.</p>
  <Field label="Club export"><input ref={input} type="file" accept=".zip,.json,application/zip,application/json" disabled={busy} onChange={event=>{const file=event.target.files?.[0];if(file)choose(file);}}/></Field>
  {preview&&<>
   <div className="import-summary">
    <strong>Exported {dateTime(preview.bundle.createdAt)}</strong>
    <dl>{Object.entries(contents(preview)).map(([name,count])=><div key={name}><dt>{name}</dt><dd>{count.toLocaleString()}</dd></div>)}</dl>
   </div>
   <p>Members and sign-ins aren’t in the export. You’ll invite people again afterwards.</p>
   {!job.progress&&<button className="btn primary" disabled={busy} onClick={start}>Import club</button>}
  </>}
  <JobStatus job={job} onCancel={finishing?undefined:()=>{clear();job.cancel('Import cancelled. Nothing was added.'+(preview?' Choose the same file to carry on.':''));}}/>
 </section>;
}
