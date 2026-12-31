import {useEffect,useState} from 'react';
import type {ConflictPage} from '../../domain/score-history';
import type {ScoreEnd} from '../../domain/types';
import {api} from '../api';
import {ScoreVersions,versionOf} from './ScoreVersions';

type RecordInfo=Pick<ScoreEnd,'id'|'revision'|'conflict'|'marks'|'writtenTotal'|'orderKnown'|'outOfOrder'> & {
 _version?:number;conflictVersion?:number
};
export function useConflictReview(score:RecordInfo,eventId?:string){
 const version=score.conflictVersion??score._version;
 const key=score.conflict?JSON.stringify([eventId,score.id,score.revision,version]):'';
 const [view,setView]=useState<{key:string;page?:ConflictPage;error?:boolean}>();
 const [retry,setRetry]=useState(0);
 useEffect(()=>{
  if(!key){setView(undefined);return;}
  const controller=new AbortController();
  const query=new URLSearchParams({scoreId:score.id,...(eventId?{eventId}:{})});
  setView({key});
  void api<ConflictPage>('/score-conflicts?'+query,{signal:controller.signal}).then(page=>{
   if(controller.signal.aborted)return;
   if(page.scoreId!==score.id||page.revision!==score.revision||version!==page.version||!page.alternatives.length)throw Error();
   setView({key,page});
  }).catch(()=>{if(!controller.signal.aborted)setView({key,error:true});});
  return ()=>controller.abort();
 },[key,eventId,score.id,score.revision,version,retry]);
 const active=key&&key===view?.key?view:undefined,page=active?.page;
 const [more,setMore]=useState<{key:string;busy?:boolean;error?:boolean}>();
 async function earlier(){
  if(!page?.next)return;
  const query=new URLSearchParams({scoreId:score.id,before:String(page.next),...(eventId?{eventId}:{})});
  setMore({key,busy:true});
  try{
   const next=await api<ConflictPage>('/score-conflicts?'+query);
   if(next.scoreId!==score.id||next.revision!==score.revision||next.version!==version||!next.alternatives.length)throw Error();
   setView(prior=>prior===active?{key,page:{...next,alternatives:[...page.alternatives,...next.alternatives]}}:prior);
   setMore({key});
  }catch{setMore({key,error:true});}
 }
 const ready=!score.conflict||!!page&&!page.next;
 const panel=score.conflict&&<section aria-label="Conflicting scores" className="panel score-conflicts">
  <h4>Conflicting scores</h4>
  {page&&<ScoreVersions rows={[
   {label:'Current score',value:versionOf(score)},
   ...page.alternatives.map(value=>({label:'Other version',value}))
  ]}/>}
  {!page&&(active?.error?<p role="alert">Couldn’t load the other version. <button type="button" className="btn" onClick={()=>setRetry(n=>n+1)}>Retry</button></p>:<p role="status">Loading changes…</p>)}
  {page?.next&&<div>
   {more?.key===key&&more.error&&<p role="alert">Couldn’t load earlier changes.</p>}
   <button className="btn" type="button" disabled={more?.key===key&&more.busy} onClick={()=>void earlier()}>Review earlier edits</button>
  </div>}
 </section>;
 return {ready,version:ready?page?.version:undefined,panel};
}
