import {useRef,useState} from 'react';
import type {VersionedFile} from '../../domain/evidence-pages';
import {ApiFailure,post} from '../api';
import type {ViewProps} from './shared';

type Props=ViewProps&{
 item:VersionedFile; onSaving:(id:string,saving:boolean)=>void;
 onPaused:()=>void; paused:boolean;
};

export function ScanAccess({item,data,refresh,onSaving,onPaused,paused}:Props){
 const [reviewVersion,setReviewVersion]=useState<number>(),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const confirm=reviewVersion!==undefined&&reviewVersion===item._version;
 const posting=useRef(false);
 async function hide(){
  const version=item._version;
  if(!version||!confirm||paused||posting.current)return;
  const id='pause:'+item.id;
  posting.current=true;setBusy(true);setError('');onSaving(id,true);
  try{
   const {evidence}=await post<{evidence:VersionedFile}>('/evidence/'+encodeURIComponent(item.id)+'/pause-sharing',
    {_version:version,reason:'wrong-archer'});
   const receipt=evidence.pauseSharing;
   if(evidence.id!==item.id||evidence.hash!==item.hash||evidence._version!==version+1||
      receipt?.originalVersion!==version||receipt.actorId!==data.user.id||receipt.reason!=='wrong-archer'||
      !Number.isFinite(Date.parse(receipt.at)))throw Error();
   onPaused();
   try{await refresh();}
   catch{setError('Sharing paused. Reconnect to refresh the file list.');}
  }catch(cause){
   if(cause instanceof ApiFailure&&[403,404,409].includes(cause.status)){
    setReviewVersion(undefined);setError('The file or your access changed. Refresh before trying again.');
    await refresh().catch(()=>{});
   }else setError('Couldn’t confirm the change. Reconnect and try again.');
  }finally{
   posting.current=false;setBusy(false);onSaving(id,false);
  }
 }
 return <section className="stack" aria-label="Scan access">
  {paused?<div role="status">
   <strong>Sharing paused</strong>
   <p>Only administrators can open this scan. Scores are unchanged.</p>
  </div>:confirm?<div className="notice stack">
   <strong>Filed under the wrong archer?</strong>
   <p>Hide all pages of <b>{item.name}</b> and their copies from everyone except administrators. Scores stay as recorded.</p>
   <p>You can’t undo this here or recall downloads.</p>
   <div className="row">
    <button type="button" className="btn danger" disabled={busy} onClick={()=>void hide()}>Hide scan and copies</button>
    <button type="button" className="btn" disabled={busy} onClick={()=>{setReviewVersion(undefined);setError('');}}>Cancel</button>
   </div>
  </div>:<div className="row">
   <button type="button" className="btn" disabled={!item._version} onClick={()=>setReviewVersion(item._version)}>Pause sharing</button>
  </div>}
  {error&&<p role="alert" className="error">{error}</p>}
 </section>;
}
