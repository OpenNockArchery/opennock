import {useEffect,useId,useState} from 'react';
import {areaBounds,areaConflict,areasCurrent,overlappingAreas,reviewAreas} from '../../domain/card-areas';
import type {EvidencePage,VersionedFile} from '../../domain/evidence-pages';
import type {Entry,Evidence} from '../../domain/types';
import {PaperOriginal} from './PaperOriginal';
import './SharedScorecardPage.css';

// Store a canonical ID list, but number the regions in reading order. Keep
// those numbers stable while the reviewer rotates or zooms the original.
export function sharedAreas(item:VersionedFile,page:EvidencePage,copies:Evidence[],entries:Entry[]){
 const files=reviewAreas(item,page.page,copies);
 const ids=files.map(file=>file.id);
 const rows=files.map(file=>({file,entry:entries.find(entry=>entry.id===file.entryId),bounds:areaBounds(file.extract!)}))
  .sort((a,b)=>a.bounds.y-b.bounds.y||a.bounds.x-b.bounds.x);
 const conflict=areaConflict(rows.map(row=>row.file))??(rows.some(row=>!row.entry)?'Check the archer on each card.':undefined);
 const current=areasCurrent(page,files);
 const key=JSON.stringify([item.id,item.hash,item._version,page.page,ids]);
 return {rows,ids,conflict,current,key};
}
type Props={
 item:VersionedFile;page:EvidencePage;areas:ReturnType<typeof sharedAreas>;
 onCount:(count:number)=>void;onViewed:(page:number,key:string,ready:boolean)=>void;
};
export function SharedScorecardPage({item,page,areas,onCount,onViewed}:Props){
 const [ready,setReady]=useState(false),[shown,setShown]=useState(true),[invalid,setInvalid]=useState(false);
 const summaryId=useId(),number=page.page,count=page.areas?.count??0;
 const {rows,conflict,current,key}=areas,total=rows.length;
 const missing=count-total,changed=count>=2&&missing===0&&!current&&!conflict;
 const overlaps=new Set<number>();
 if(conflict&&total<=200)rows.forEach((a,i)=>{
  for(let j=0;j<i;j++){
   const b=rows[j];
   if(a.file.hash===b.file.hash||overlappingAreas(a.file.extract!,b.file.extract!)){overlaps.add(i);overlaps.add(j);}
  }
 });
 useEffect(()=>{onViewed(number,key,ready);},[number,key,ready,onViewed]);
 return <section className="shared-page" aria-label={'Shared page '+number}>
  <PaperOriginal page={number} item={item} title={'Page '+number+' with saved areas'} onReady={setReady}
   tools={<button type="button" className="btn" disabled={!ready} onClick={()=>setShown(!shown)}>
    {shown?'Hide outlines':'Show outlines'}
   </button>}
   overlay={rotation=>shown&&rows.map(({file},i)=>{
    const box=areaBounds(file.extract!,rotation);
    return <span key={file.id} aria-hidden="true" className="area-outline" data-conflict={overlaps.has(i)}
     style={{left:box.x*100+'%',top:box.y*100+'%',width:box.width*100+'%',height:box.height*100+'%'}}>
     <b>{i+1}</b>
    </span>;
   })}/>
  <div className="area-check">
   <label className="field"><span>Areas on page {number}</span>
    <input type="number" inputMode="numeric" min={2} max={200} step={1} required value={count||''}
     aria-describedby={summaryId} onChange={event=>{
      const n=event.currentTarget.valueAsNumber;
      const bad=!!event.currentTarget.value&&(!Number.isInteger(n)||n<0||n>200);
      setInvalid(bad);onCount(bad||!n?0:n);
     }}/>
   </label>
   <div id={summaryId} className="area-count" role="status">
    <strong>{count?total+' of '+count+' areas saved':total+(total===1?' area saved':' areas saved')}</strong>
    {invalid||count===1?<p>Enter a number from 2 to 200.</p>:
     count>0&&missing>0?<p>{missing} missing. Check the page for another card.</p>:
     count>0&&missing<0?<p>More areas saved than expected. Check the count.</p>:
     changed?<p>The saved areas changed. Check the outlines again.</p>:null}
   </div>
   {conflict&&<p role="alert" className="area-issue">{conflict}</p>}
   <ol aria-label="Saved areas">
    {rows.map(({file,entry},i)=><li key={file.id} data-conflict={overlaps.has(i)}>
     <b aria-hidden="true">{i+1}</b>
     <span>{entry?<><strong>{entry.name}</strong> · #{entry.archerNumber} · {entry.bow}</>:'Unknown archer'} · <span className="area-record">Record {file.slot}</span></span>
    </li>)}
   </ol>
   {changed&&<button type="button" className="btn" disabled={!ready||!shown} onClick={()=>onCount(count)}>Confirm updated areas</button>}
  </div>
 </section>;
}
