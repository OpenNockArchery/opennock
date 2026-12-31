import {useCallback,useEffect,useRef,useState} from 'react';
import {z} from 'zod';
import type {Evidence,Entry} from '../../domain/types';
import {editablePageSchema,needsLink,needsPageReview,pageCounts,pageFile,usablePage,
 type EvidencePage,type VersionedFile} from '../../domain/evidence-pages';
import type {Vault} from '../persistence';
import {ApiFailure,post} from '../api';
import {PaperOriginal} from './PaperOriginal';
import {reviewAreas} from '../../domain/card-areas';
import {SharedScorecardPage,sharedAreas} from './SharedScorecardPage';
import {dateTime,Feedback,Field,FullChoice,useAction,type ViewProps} from './shared';
import './ScorecardPages.css';

const labels={
 pending:'Needs review',bound:'Assigned',split:'Cards separated',duplicate:'Duplicate',replaced:'Replaced',excluded:'Excluded',
};
const states=Object.keys(labels) as EvidencePage['status'][];
const draftSchema=z.object({
 _version:z.number().int().positive(),entryId:z.string().nullable(),slot:z.enum(['A','B']).nullable(),
 keep:z.boolean(),hold:z.boolean(),pages:z.array(editablePageSchema.refine(page=>!page.areas||page.status==='split')).max(200),page:z.number().int().positive(),
}).strict();
type Draft=z.infer<typeof draftSchema>;
type PageProps=ViewProps&{
 item:VersionedFile;admin:boolean;canOpen:boolean;vault?:Vault;
 files:VersionedFile[];copies:Evidence[];entries:Entry[];onSaving:(id:string,busy:boolean)=>void;
};
function initial(item:VersionedFile):Draft{
 const {_version,entryId,slot,keep,hold,pages}=item;
 return {_version:_version??0,entryId,slot,keep,hold,pages,page:pages.find(needsPageReview)?.page??1};
}

export function PageTally({pages}:{pages:EvidencePage[]}){
 const counts=pageCounts(pages);
 return <div className="page-tally" role="group" aria-label="Pages reviewed">
  <strong>{counts.reviewed} of {pages.length} reviewed</strong>
  <progress value={counts.reviewed} max={pages.length} aria-label="Pages reviewed"/>
  <div>{states.map(status=>counts[status]>0&&
   <span key={status} data-status={status}>{labels[status]} <b>{counts[status]}</b></span>)}</div>
 </div>;
}
function firstIssue(draft:Draft){
 return draft.pages.find(page=>page.status==='bound'&&(!page.entryId||!draft.slot||!!draft.entryId&&draft.entryId!==page.entryId)||
  needsLink(page.status)&&(!page.linkedPage||!draft.slot));
}

export function ScorecardPages({data,refresh,item,admin,canOpen,vault,entries,copies,files,onSaving}:PageProps){
 const draftKey='scan-review:'+JSON.stringify([data.siteId,data.generation,data.user.id,item.id,item.hash,admin]);
 const [draft,setDraft]=useState<Draft|undefined>(()=>{
  const parsed=draftSchema.safeParse(vault?.readDraft(draftKey));
  if(!parsed.success||parsed.data.pages.length!==item.pageCount||!parsed.data.pages.every((page,i)=>page.page===item.pages[i]?.page))return;
  return parsed.data;
 });
 const [open,setOpen]=useState(false),[focused,setFocused]=useState<number>(),[writeError,setWriteError]=useState(false);
 const [viewed,setViewed]=useState<number>();
 const [saved,setSaved]=useState<Draft>();
 const action=useAction(),sequence=useRef(0),saving=useRef(false),localError=useRef(false);
 const unsaved=useRef(false),mounted=useRef(true),submitting=useRef(false);
 const stored=saved&&saved._version>(item._version??0)?saved:initial(item);
 const form=draft??stored;
 const stale=!!draft&&(item._version??0)>draft._version;
 // A count belongs only to the exact set of approved areas. Remember
 // previews across page jumps in this open review, never across a reload.
 const [seen,setSeen]=useState<Record<number,string>>({});
 const noteView=useCallback((page:number,key:string,ready:boolean)=>{
  setSeen(previous=>previous[page]===(ready?key:'')?previous:{...previous,[page]:ready?key:''});
 },[]);
 const checks=new Map<number,ReturnType<typeof sharedAreas>>();
 if(open&&admin&&canOpen)for(const page of form.pages)if(page.status==='split')
  checks.set(page.page,sharedAreas(item,page,copies,entries));
 function incomplete(page:EvidencePage){
  const check=checks.get(page.page);
  return page.status==='split'&&(!check?.current||!!check.conflict);
 }
 function needsPreview(page:EvidencePage){
  return page.status==='split'&&seen[page.page]!==checks.get(page.page)?.key;
 }
 const areaIssue=form.pages.find(p=>incomplete(p)||!!draft&&needsPreview(p));
 const selectedNumber=focused??draft?.page??form.pages.find(p=>needsPageReview(p)||incomplete(p))?.page??form.page;
 const active=form.pages.find(page=>page.page===selectedNumber)??form.pages[0];
 const paged=form.pages.length>2;
 const hasSplit=form.pages.some(p=>p.status==='split');
 const issue=firstIssue(form);
 const busy=action.busy||stale;
 const names=new Map(entries.map(entry=>[entry.id,entry.name]));
 const main:VersionedFile={...item,...form,_version:form._version+1};
 const currentFiles=[main,...files.filter(file=>file.id!==item.id&&pageFile(file))];
 const candidates=admin?currentFiles.flatMap(file=>file.pages
  .filter(page=>page.status==='bound'&&page.entryId&&file.slot&&(!file.entryId||file.entryId===page.entryId))
  .map(page=>({file,page,value:JSON.stringify([file.id,page.page])}))):[];
 function block(){
  const blocked=saving.current||submitting.current||localError.current;
  if(unsaved.current!==blocked){unsaved.current=blocked;onSaving(item.id,blocked);}
 }
 useEffect(()=>{
  mounted.current=true;
  const warn=(event:BeforeUnloadEvent)=>{if(unsaved.current){event.preventDefault();event.returnValue='';}};
  window.addEventListener('beforeunload',warn);
  return ()=>{mounted.current=false;window.removeEventListener('beforeunload',warn);if(unsaved.current)onSaving(item.id,false);};
 },[item.id,onSaving]);
 async function persist(value?:Draft){
  const revision=++sequence.current;
  saving.current=true;block();
  try{
   await vault?.saveDraft(draftKey,value);
   if(mounted.current&&sequence.current===revision){localError.current=false;setWriteError(false);}
  }catch{
   if(mounted.current&&sequence.current===revision){localError.current=true;setWriteError(true);}
  }finally{if(mounted.current&&sequence.current===revision){saving.current=false;block();}}
 }
 function change(patch:Partial<Draft>,page=selectedNumber){
  const next={...form,...patch,page};
  setDraft(next);setFocused(page);action.setError('');action.setMessage('');void persist(next);
 }
 function patchPage(page:EvidencePage,next:Partial<EvidencePage>,extra:Partial<Draft>={}){
  change({...extra,pages:form.pages.map(value=>value.page===page.page?{...value,...next}:value)},page.page);
 }
 function decide(page:EvidencePage,status:EvidencePage['status']){
  patchPage(page,{status,areas:status==='split'?{count:0,copyIds:[]}:undefined,linkedPage:undefined,entryId:status==='bound'?page.entryId??form.entryId??undefined:undefined},
   status==='split'?{entryId:null,slot:item.slot}:{});
  if(needsLink(status))setViewed(page.page);
  else if(status==='split')setViewed(undefined);
 }
 function canSplit(page:number){
  return admin&&canOpen&&reviewAreas(item,page,copies).length>0;
 }
 function reset(){
  setDraft(undefined);setFocused(undefined);setViewed(undefined);action.setError('');action.setMessage('');void persist();
 }
 function selectPage(page:number){
  setFocused(page);setViewed(page);
 }
 function selectNext(){
  const index=form.pages.indexOf(active);
  const next=[...form.pages.slice(index+1),...form.pages.slice(0,index)].find(needsAttention);
  if(next)selectPage(next.page);
 }
 const filesById=new Map(currentFiles.map(file=>[file.id,file]));
 function related(page:EvidencePage){
  const link=page.linkedPage;
  if(!admin||!link)return;
  const target=filesById.get(link.evidenceId);
  const retained=target?.pages.find(p=>p.page===link.page);
  if(!target||!retained||!usablePage(main,page,target,retained))return;
  const prior=item.pages.find(p=>p.page===page.page)?.linkedPage;
  if(link.version!==target._version&&!(prior?.evidenceId===link.evidenceId&&prior.page===link.page&&prior.version===link.version))return;
  return target;
 }
 const invalid=form.pages.find(page=>needsLink(page.status)&&page.linkedPage&&!related(page));
 const needsAttention=(page:EvidencePage)=>needsPageReview(page)||page===issue||page===invalid||incomplete(page)||!!draft&&needsPreview(page);
 const blocked=issue??invalid??areaIssue;
 const canSave=!!draft&&!busy&&!blocked&&!!form._version;
 async function submit(){
  if(!draft||!canSave||submitting.current)return;
  const {page:position,...body}=draft;
  submitting.current=true;block();
  try{
   const {evidence}=await post<{evidence:VersionedFile}>('/api/evidence/'+encodeURIComponent(item.id),body);
   if(evidence.id!==item.id||evidence.hash!==item.hash||evidence._version!==draft._version+1)throw Error('Refresh to check the saved pages.');
   setSaved({...initial(evidence),page:position});setDraft(undefined);
   await persist();await refresh();
  }catch(error){
   if(error instanceof ApiFailure&&error.status===409)await refresh().catch(()=>{});
   throw error;
  }finally{submitting.current=false;if(mounted.current)block();}
 }
 function editor(page:EvidencePage){
  const number=page.page,areas=checks.get(number);
  const linked=needsLink(page.status);
  const target=related(page);
  const valid=candidates.filter(({file,page:kept})=>usablePage(main,{...page,entryId:undefined},file,kept));
  const chosen=target&&valid.find(option=>option.file.id===target.id&&option.page.page===page.linkedPage!.page);
  const pageLabel=(option:typeof valid[number])=>[option.file.id===main.id?'This file':option.file.name,'Page '+option.page.page,names.get(option.page.entryId!),option.file.slot].join(' · ');
  return <fieldset key={number} className="page-decision">
   <legend>Page {number}</legend>
   <div className="page-fields">
    <Field label={'Page '+number+' status'}>
     <select value={page.status} disabled={item.pages.some(p=>p.page===number&&p.status==='split')}
      onChange={e=>decide(page,e.target.value as EvidencePage['status'])}>
      {states.filter(state=>state===page.status||(state==='split'?canSplit(number):!needsLink(state)||admin))
       .map(state=><option key={state} value={state}>{labels[state]}</option>)}
     </select>
    </Field>
    {page.status==='bound'&&<Field label={'Page '+number+' entry'}>
     <select value={page.entryId??''} onChange={e=>patchPage(page,{entryId:e.target.value||undefined})}>
      <option value="">Choose an archer</option>
      {entries.filter(entry=>!form.entryId||form.entryId===entry.id).map(e=><option key={e.id} value={e.id}>{e.name} · #{e.archerNumber} · {e.bow}</option>)}
     </select>
    </Field>}
    {linked&&admin&&<Field label={page.status==='duplicate'?'Original page':'Replacement page'}>
     <select value={target?JSON.stringify([target.id,page.linkedPage!.page]):''} onChange={e=>{
      const choice=valid.find(option=>option.value===e.target.value);
      patchPage(page,{entryId:choice?.page.entryId,linkedPage:choice?{
       evidenceId:choice.file.id,page:choice.page.page,version:choice.file._version!,
      }:undefined},choice?{slot:choice.file.slot}:{});
     }}>
      <option value="">Choose a page</option>
      {valid.map(option=><option key={option.value} value={option.value}>
       {pageLabel(option)}
      </option>)}
     </select>
     <FullChoice text={chosen?pageLabel(chosen):''}/>
    </Field>}
    <Field label={'Page '+number+' review note'}><input maxLength={2000} value={page.note??''}
     onChange={e=>patchPage(page,{note:e.target.value||undefined})}/></Field>
   </div>
   {linked&&!valid.length&&<p className="muted">Assign the page you want to keep first.</p>}
   {linked&&invalid?.page===number&&<p role="alert">That page changed. Choose the one to keep again.</p>}
   {areas&&<SharedScorecardPage item={item} page={page} areas={areas} onViewed={noteView}
    onCount={count=>patchPage(page,{areas:{count,copyIds:areas.ids.length<=200?areas.ids:[]}})}/>}
   {!areas&&!paged&&canOpen&&<button className="btn" type="button" aria-expanded={viewed===number}
    onClick={()=>setViewed(viewed===number?undefined:number)}>{viewed===number?'Hide page':'Preview page '+number}</button>}
  </fieldset>;
 }
 const preview=paged?active:form.pages.find(p=>p.page===viewed),target=preview&&related(preview);
 const readOnly=!admin&&item.pages.some(page=>needsLink(page.status)||page.status==='split');
 if(readOnly)return null;
 return <details className="sheet-review" onToggle={e=>{setOpen(e.currentTarget.open);if(!e.currentTarget.open)setSeen({});}}>
  <summary>Page review</summary>
  {open&&<form aria-label={'Review '+item.name} onSubmit={e=>{e.preventDefault();if(canSave)void action.run(submit,'Evidence review saved.');}}>
   <fieldset disabled={busy} className="review-fields">
    <div className="page-fields">
     <Field label="Archer"><select disabled={hasSplit} value={form.entryId??''} onChange={e=>change({entryId:e.target.value||null})}>
      <option value="">Shared or unassigned</option>
      {entries.map(e=><option key={e.id} value={e.id}>{e.name} · #{e.archerNumber} · {e.bow}</option>)}
     </select></Field>
     <Field label="Paper record"><select disabled={hasSplit} value={form.slot??''} onChange={e=>change({slot:e.target.value as 'A'|'B'||null})}>
      <option value="">Unassigned</option><option value="A">Record A</option><option value="B">Record B</option>
     </select></Field>
    </div>
    {form.pages.length>1&&<PageTally pages={form.pages.map(p=>incomplete(p)?{page:p.page,status:'pending'}:p)}/>}
    {paged&&<div className="page-jump">
     <Field label="Review page"><select value={active.page} onChange={e=>selectPage(Number(e.target.value))}>
      {form.pages.map(p=><option key={p.page} value={p.page}>Page {p.page} · {incomplete(p)?labels.pending:labels[p.status]}{p.entryId&&names.has(p.entryId)?' · '+names.get(p.entryId):''}</option>)}
     </select></Field>
     <button type="button" disabled={!form.pages.some(p=>p!==active&&needsAttention(p))} onClick={selectNext}>Next to review</button>
    </div>}
    <div className="decision-editor">{(paged?[active]:form.pages).map(editor)}</div>
    {canOpen&&preview&&preview.status!=='split'&&<div key={preview.page} className="page-comparison">
     <PaperOriginal item={item} page={preview.page} title="Selected page"/>
     {target&&preview.linkedPage&&<PaperOriginal item={target} page={preview.linkedPage.page} title="Page to keep"/>}
    </div>}
    {admin&&<div className="row">
     <label><input type="checkbox" checked={form.hold} onChange={e=>change({hold:e.target.checked})}/> Hold for review</label>
     {item.expiresAt&&<label><input type="checkbox" checked={form.keep} onChange={e=>change({keep:e.target.checked})}/> Keep after {dateTime(item.expiresAt)}</label>}
    </div>}
   </fieldset>
   {stale?<p role="alert" className="notice">This file changed. <button type="button" onClick={reset}>Load current review</button></p>:
    blocked&&(blocked!==areaIssue||paged&&blocked.page!==active.page)&&<button type="button" onClick={()=>selectPage(blocked.page)}>
     Check page {blocked.page}{blocked===areaIssue?' · Check the areas':!form.slot?' · Choose a record':issue?.entryId&&form.entryId&&issue.entryId!==form.entryId?' · Check the archer':''}
    </button>}
   {writeError&&<p role="alert" className="error">Couldn’t save on this device. <button type="button" onClick={()=>void persist(draft)}>Try again</button></p>}
   <div className="row">
    <button className="btn primary" disabled={!canSave}>Save evidence review</button>
    {draft&&!stale&&<button type="button" disabled={busy} onClick={reset}>Discard changes</button>}
   </div>
   <Feedback action={action}/>
  </form>}
 </details>;
}
