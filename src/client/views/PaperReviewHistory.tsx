import {Fragment,useEffect,useState} from 'react';
import {PaperOriginal} from './PaperOriginal';
import {originalPageMatches} from '../../domain/paper-order';
import type {Bootstrap,ScoreEnd} from '../../domain/types';
import type {ScoreHistoryPage} from '../../domain/score-history';
import {api} from '../api';
import {dateTime} from './shared';

type Context={data:Bootstrap;score:ScoreEnd};
function PreviousScan({data,score,revision,page}:Context&{revision:number;page:number}){
 const [open,setOpen]=useState(false),[fileId,setFileId]=useState<string>();
 useEffect(()=>{
  if(!open)return;
  const controller=new AbortController();
  const search=new URLSearchParams({scoreId:score.id,revision:String(revision)});
  void api<{id:string;page:number}>('/api/paper-review/previous?'+search,{signal:controller.signal}).then(reply=>{
   if(!controller.signal.aborted)setFileId(reply?.page===page&&typeof reply.id==='string'?reply.id:'');
  }).catch(()=>{if(!controller.signal.aborted)setFileId('');});
  return ()=>controller.abort();
 },[open,score.id,revision,page]);
 const file=open&&fileId?data.evidence.find(e=>e.id===fileId):undefined;
 return <div className="previous-scan">
  <button type="button" className="btn" aria-expanded={open} onClick={()=>{setFileId(undefined);setOpen(!open);}}>
   {open?'Close previous scan':'View previous scan'}
  </button>
  {open&&(fileId===undefined?<p role="status">Opening scan…</p>:
    originalPageMatches({...score,evidenceId:fileId,evidencePage:page},file)?
     <PaperOriginal item={file} page={page}/>:<p role="alert">The previous scan is unavailable.</p>)}
 </div>;
}

export function PaperReviewHistory({score,data}:Context){
 const [before,setBefore]=useState<number>(),[page,setPage]=useState<ScoreHistoryPage>(),[retry,setRetry]=useState(0);
 const [error,setError]=useState(''),[busy,setBusy]=useState(true);
 useEffect(()=>{
  const controller=new AbortController();
  const query=new URLSearchParams({scoreId:score.id});
  if(before!==undefined)query.set('before',String(before));
  setError('');setBusy(true);
  void api<ScoreHistoryPage&{revision:number}>('/api/paper-review?'+query,{signal:controller.signal}).then(result=>{
   if(controller.signal.aborted)return;
   if(result.revision!==score.revision)throw Error('The score changed. Refresh to review the current version.');
   setPage(prior=>({rows:before&&prior?[...prior.rows,...result.rows]:result.rows,next:result.next}));
   setBusy(false);
  }).catch(()=>{
   if(controller.signal.aborted)return;
   setPage(undefined);setError('Couldn’t load the history.');setBusy(false);
  });
  return ()=>controller.abort();
 },[score.id,score.revision,before,retry]);
 return <div className="paper-history">
  <h4>Record {score.slot} · {score.keeperName}</h4>
  {page?.rows.map((row,i)=><Fragment key={i}>
   {row.reassignment&&<article>
    <strong>Archer changed{row.reassignment.actor?' by '+row.reassignment.actor:''}</strong>
    <time dateTime={row.reassignment.at}>{dateTime(row.reassignment.at)}</time>
    <p>{row.reassignment.reason}</p>
   </article>}
   <article>
    {row.checker&&row.checkedAt?<><strong>Paper checked by {row.checker}</strong><time dateTime={row.checkedAt}>{dateTime(row.checkedAt)}</time></>:<>
     <strong>{row.kind==='paper-source-change'?'Scan changed':row.kind==='score-correction'?'Corrected':row.kind==='submission-accepted'?'Score accepted after review':row.sortedImport?'Imported from sorted scores':row.source==='paper'?'Transcribed':'Scored'}{row.actor?' by '+row.actor:''}</strong>
     <span>{dateTime(row.at)} · {row.symbols.map(s=>s||'Blank').join('  ')||'No arrows'}</span>
     {row.kind==='paper-source-change'&&row.previousPage&&row.evidencePage&&<span>Previous scan · Page {row.previousPage} → New scan · Page {row.evidencePage}</span>}
     {row.writtenTotal!==undefined&&<span>{row.source==='paper'?'Written':'Entered'} total {row.writtenTotal}
      {row.acceptedTotal!==undefined&&<> · Accepted total {row.acceptedTotal}</>}</span>}
    </>}
    {row.reason&&<p>{row.reason}</p>}
    {row.kind==='paper-source-change'&&row.previousPage&&
     <PreviousScan key={row.revision} score={score} data={data} revision={row.revision} page={row.previousPage}/>}
   </article>
  </Fragment>)}
  {busy&&<p>Loading history…</p>}
  {error&&<p role="alert">{error} <button type="button" className="btn" onClick={()=>{setBefore(undefined);setRetry(n=>n+1);}}>Retry</button></p>}
  {page&&!page.rows.length&&<p>No changes recorded.</p>}
  {page?.next&&!busy&&<button type="button" className="btn" onClick={()=>setBefore(page.next!)}>Earlier changes</button>}
 </div>;
}
