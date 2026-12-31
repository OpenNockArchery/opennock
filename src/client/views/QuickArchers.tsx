import {ShootCodes} from './ShootCodes';
import {bowChoices} from '../../domain/bows';
import {useState} from 'react';
import type {Bootstrap,Person} from '../../domain/types';
import type {RosterInputRow,RosterPreview,RosterSummary} from '../../domain/roster';
import {ApiFailure,post} from '../api';
import type {Vault} from '../persistence';
import {Field} from './shared';

type QuickArcherBatch={phase:'editing'|'reviewing'|'ready'|'committing';names:string;bowType?:string;bows?:string[];bulk?:boolean;source:string;reviewed:boolean;rows?:RosterInputRow[];preview?:RosterPreview};
const fresh=():QuickArcherBatch=>({phase:'editing',names:'',bows:[''],source:'quick-archers',reviewed:false});
const isObject=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==='object'&&!Array.isArray(value);
export function quickArcherKey(data:Bootstrap){return `quick-archers:${data.siteId}:${data.generation}:${data.user.id}`;}
function validRows(value:unknown):value is RosterInputRow[]{return Array.isArray(value)&&value.length>0&&value.length<=1000&&value.every((row,index)=>isObject(row)&&row.row===index+1&&typeof row.externalId==='string'&&row.externalId.length>0&&typeof row.name==='string'&&Array.isArray(row.bowTypes)&&row.bowTypes.length===1&&typeof row.bowTypes[0]==='string'&&isObject(row.fields));}
function validBatch(value:unknown):value is QuickArcherBatch{
 if(!isObject(value)||!['editing','reviewing','ready','committing'].includes(String(value.phase))||typeof value.names!=='string'||(value.bows!==undefined&&(!Array.isArray(value.bows)||value.bows.some(b=>typeof b!=='string')))||typeof value.source!=='string'||typeof value.reviewed!=='boolean')return false;
 if(value.phase==='editing')return value.rows===undefined&&value.preview===undefined;
 if(!validRows(value.rows))return false;
 if(value.phase==='reviewing')return value.preview===undefined;
 return isObject(value.preview)&&typeof value.preview.approval==='string'&&typeof value.preview.expiresAt==='string';
}
function checkedSummary(value:unknown,rows:RosterInputRow[],expected?:RosterPreview):RosterSummary{
 if(!isObject(value)||!Number.isInteger(value.created)||!Number.isInteger(value.updated)||!Number.isInteger(value.unchanged)||!Array.isArray(value.rejected)||!Array.isArray(value.rows)||value.rows.length!==rows.length)throw new Error('The server response could not be checked. Retry this saved batch.');
 const decisions=value.rows as unknown[];
 for(let index=0;index<rows.length;index++){
  const actual=decisions[index],input=rows[index];
  if(!isObject(actual)||actual.row!==input.row||actual.externalId!==input.externalId||actual.name!==input.name||typeof actual.personId!=='string'||!actual.personId||!['created','updated','unchanged'].includes(String(actual.action))||!Array.isArray(actual.reasons)||actual.reasons.length!==0)throw new Error('The server response did not match the saved names and IDs. Retry this saved batch.');
  if(expected){const prior=expected.rows[index];if(!prior||prior.row!==actual.row||prior.externalId!==actual.externalId||prior.name!==actual.name||prior.action!==actual.action||prior.personId!==actual.personId)throw new Error('The imported summary did not match the review. Retry this saved batch.');}
 }
 const created=decisions.filter(row=>isObject(row)&&row.action==='created').length,updated=decisions.filter(row=>isObject(row)&&row.action==='updated').length,unchanged=decisions.filter(row=>isObject(row)&&row.action==='unchanged').length;
 if(value.created!==created||value.updated!==updated||value.unchanged!==unchanged||value.rejected.length!==0||created+updated+unchanged!==rows.length)throw new Error('The server response totals did not match the saved batch. Retry this saved batch.');
 return value as unknown as RosterSummary;
}

type Props={
 data:Bootstrap;vault:Vault;refresh:()=>Promise<void>;
 onSelect:(people:Person[])=>Promise<void>;onContinue:()=>void;onCancel?:()=>void;
 remaining:number;
};
export function QuickArchers({data,vault,refresh,onSelect,onContinue,onCancel,remaining}:Props){
 const key=quickArcherKey(data),saved=vault.readDraft<unknown>(key),[batch,setBatch]=useState<QuickArcherBatch>(()=>validBatch(saved)?saved:fresh()),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const activeRows=batch.rows??[];
 const lines=batch.names.split(/\r?\n/),bows=batch.bows??lines.map(()=>batch.bowType??'');
 function updateRows(names:string[],bowValues:string[],bulk=false){
  void edit({names:names.join('\n'),bows:bowValues,bulk});
 }

 async function save(next:QuickArcherBatch){setBatch(next);await vault.saveDraft(key,next);}
 /** Someone can return and edit the names before an earlier reply arrives. */
 const replace=async(rows:RosterInputRow[],phases:QuickArcherBatch['phase'][],next?:QuickArcherBatch)=>{
  const own=await vault.replaceDraft<QuickArcherBatch>(key,stored=>phases.includes(stored.phase)&&JSON.stringify(stored.rows)===JSON.stringify(rows),next);
  if(own&&next)setBatch(next);
  return own;
 };
 async function startReview(){
  const names=lines.map(name=>name.trim());
  if(!names.length)throw new Error('Add at least one archer name.');
  if(names.length>remaining)throw new Error('You can add '+remaining+' more to this practice. For a larger list, import a roster and choose who is shooting.');
  if(names.some(name=>name.length>200||/[\u0000-\u001f\u007f]/.test(name)))throw new Error('Each name must be 1–200 plain text characters.');
  if(names.some((name,i)=>!name||!bowChoices.some(b=>b===bows[i])))throw Error('Choose a name and bow for each archer.');
  const rows=names.map((name,index)=>({row:index+1,externalId:crypto.randomUUID(),name,bowTypes:[bows[index]],fields:{}}));
  const next={...batch,phase:'reviewing' as const,source:'quick-archers',reviewed:false,rows};
  await save(next);
  await reviewSaved(next);
 }
 async function reviewSaved(current:QuickArcherBatch){
  if(!current.rows)return;
  const reviewing={...current,phase:'reviewing' as const,preview:undefined},rows=current.rows;setBusy(true);setError('');
  try{
   await save(reviewing);
   const response=await post<RosterPreview>('/api/admin/import/preview',{source:reviewing.source,rows});
   const checked=checkedSummary(response,rows) as RosterPreview;
   if(typeof response.approval!=='string'||!response.approval||typeof response.expiresAt!=='string'||!Number.isFinite(Date.parse(response.expiresAt)))throw new Error('The server review could not be checked. Retry this saved batch.');
   await replace(rows,['reviewing','ready'],{...reviewing,phase:'ready',preview:checked});
  }catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
 }
 async function importSaved(){
  const preview=batch.preview,rows=batch.rows;if(!preview||!rows)return;
  const committing={...batch,phase:'committing' as const,reviewed:true};setBusy(true);setError('');
  try{
   await save(committing);
   const received=await post<RosterSummary>('/api/admin/import',{source:committing.source,rows,approval:preview.approval});
   const checked=checkedSummary(received,rows,preview);
   await refresh();
   const people=checked.rows.map(row=>{
    const matches=vault.state.bootstrap.people.filter(person=>person.id===row.personId&&person.source===committing.source&&person.externalId===row.externalId&&person.name===row.name);
    if(matches.length!==1)throw Error('Could not verify every archer. Retry to check the same list.');
    return matches[0];
   });
   if(new Set(people.map(p=>p.id)).size!==rows.length)throw Error('Two names returned the same archer. Check your roster.');
   // Keep the original retry identities until the selection is durably saved.
   if(!await replace(rows,['ready','committing'],committing))return;
   await onSelect(people);
   await replace(rows,['committing']);
   onContinue();
  }catch(e){if(e instanceof ApiFailure&&e.status===409)await replace(rows,['committing'],{...committing,phase:'reviewing',preview:undefined});setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
 }
 async function edit(patch:Partial<QuickArcherBatch>){const next={...batch,...patch};try{await save(next);setError('');}catch(e){setError(e instanceof Error?e.message:String(e));}}
 async function begin(){setBusy(true);setError('');try{await startReview();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}
 async function cancel(){
  try{await vault.saveDraft(key,undefined);onCancel?.();}
  catch(e){setError(e instanceof Error?e.message:String(e));}
 }
 const typed=batch.names.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
 const duplicates=typed.some((name,i)=>typed.indexOf(name)!==i||data.people.some(p=>p.name===name));
 const count=activeRows.length;
 return <section className="quick-names stack" aria-label="Add archers">
  {batch.phase==='editing'?<>
   {batch.bulk?<><Field label="One archer per line"><textarea rows={4} autoComplete="off" value={batch.names} disabled={busy} onChange={e=>void edit({names:e.target.value})}/></Field>
    <button className="btn" type="button" disabled={busy||!typed.length||typed.length>remaining} onClick={()=>updateRows(typed,typed.map(()=>''))}>Choose bows</button>
   </>:<>
    <ShootCodes data={data} purpose="roster" onAdd={people=>{
     const keep=lines.map((name,i)=>({name,bow:bows[i]})).filter(row=>row.name.trim()||row.bow);
     if(keep.length+people.length>remaining){setError('Too many archers for this practice.');return;}
     updateRows([...keep.map(row=>row.name),...people.map(p=>p.name)],[...keep.map(row=>row.bow),...people.map(()=>'')]);
    }}/>
    {lines.map((name,i)=><div className="archer-row" key={i}>
     <Field label={'Archer '+(i+1)}><input autoComplete="off" required maxLength={200} value={name} disabled={busy} onChange={e=>updateRows(lines.map((n,j)=>i===j?e.target.value:n),bows)}/></Field>
     <Field label={'Bow for '+(name.trim()||'archer '+(i+1))}><select value={bows[i]??''} onChange={e=>updateRows(lines,lines.map((_,j)=>i===j?e.target.value:bows[j]??''))} disabled={busy} required>
      <option value="">Choose a bow</option>{bowChoices.map(bow=><option key={bow}>{bow}</option>)}
     </select></Field>
     {lines.length>1&&<button className="score-link" type="button" aria-label={'Remove archer '+(i+1)} disabled={busy} onClick={()=>updateRows(lines.filter((_,j)=>i!==j),bows.filter((_,j)=>i!==j))}>Remove</button>}
    </div>)}
    {duplicates&&<p className="notice">Duplicate name. Use the roster to select an existing archer.</p>}
    <div className="row">
     <button type="button" className="score-link" disabled={busy||lines.length>=remaining} onClick={()=>updateRows([...lines,''],[...bows,''])}>Add another archer</button>
     {lines.length===1&&!lines[0]&&!bows[0]&&<button type="button" className="score-link" disabled={busy} onClick={()=>void edit({bulk:true})}>Bulk entry</button>}
    </div>
    <button type="button" className="btn primary" disabled={busy} onClick={()=>void begin()}>{busy?'Checking names…':'Review names'}</button>
   </>}
   {onCancel&&<button type="button" className="btn" disabled={busy} onClick={()=>void cancel()}>Choose from roster</button>}
  </>:<>
   <div className="names-preview"><p>{count} {count===1?'archer':'archers'}</p>
    <ol>{activeRows.map(row=><li key={String(row.externalId)}>{String(row.name)} · {Array.isArray(row.bowTypes)?row.bowTypes.join(', '):''}</li>)}</ol>
   </div>
   {batch.phase==='reviewing'&&<button type="button" className="btn" disabled={busy} onClick={()=>void reviewSaved(batch)}>{busy?'Checking names…':'Retry review'}</button>}
   {batch.phase==='ready'&&batch.preview&&<>
    <p className="guide-hint">These names will be added to your roster.</p>
    <button type="button" className="btn primary" disabled={busy} onClick={()=>void importSaved()}>{busy?'Adding archers…':'Add '+count+(count===1?' archer':' archers')+' and continue'}</button>
   </>}
   {batch.phase!=='committing'&&!batch.reviewed&&<button className="btn" type="button" disabled={busy} onClick={()=>void edit({phase:'editing',rows:undefined,preview:undefined})}>Edit names</button>}
   {batch.phase==='committing'&&batch.preview&&<>
    <p className="guide-hint">Checking these names again won’t add duplicates.</p>
    <button type="button" className="btn primary" disabled={busy} onClick={()=>void importSaved()}>{busy?'Saving archers…':'Retry saving archers'}</button>
   </>}
  </>}
  {error&&<p role="alert" className="notice error">{error}</p>}
 </section>;
}
