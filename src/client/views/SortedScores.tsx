import {useRef,useState} from 'react';
import type {Preset} from '../../domain/types';
import {sortedFileLimit,sortedHeader,sortedRow,type SortedRow} from '../sorted-scores';
import {Field} from './shared';

type Props={preset:Preset;name:string;end:number;disabled:boolean;onImport:(row:SortedRow)=>void};

export function SortedScores({preset,name,end,disabled,onImport}:Props){
 const [preview,setPreview]=useState<SortedRow>();
 const [message,setMessage]=useState(''),[reading,setReading]=useState(false);
 const input=useRef<HTMLInputElement>(null),upload=useRef<HTMLInputElement>(null);
 const selection=useRef(0);
 function update(value:string){
  setPreview(undefined);setMessage('');
  if(!value.trim())return;
  try{setPreview(sortedRow(value,preset,end));}
  catch(error){setMessage((error as Error).message);}
 }
 async function readFile(file?:File){
  const current=++selection.current;
  if(input.current)input.current.value='';
  update('');setReading(false);
  if(!file)return;
  if(file.size>sortedFileLimit){setMessage('Choose a scorecard smaller than 128 KB.');return;}
  setReading(true);
  try{
   const values=await file.text();
   if(current===selection.current){
    if(!values.trim())setMessage('The scorecard is empty.');
    else update(values);
   }
  }catch{if(current===selection.current)setMessage('Couldn’t open this file.');}
  finally{if(current===selection.current)setReading(false);}
 }
 return <details className="sorted-scores">
  <summary>Import sorted scores</summary>
  <div className="stack">
   <Field label={preset.arrowsPerEnd+' arrows · low to high or high to low'}>
    <input ref={input} maxLength={2400} disabled={disabled} autoComplete="off" spellCheck={false}
     onChange={event=>{
      selection.current++;setReading(false);
      if(upload.current)upload.current.value='';
      update(event.target.value);
     }}/>
   </Field>
   <Field label="Or choose a CSV file">
    <input type="file" ref={upload} disabled={disabled} accept=".csv,text/csv" onChange={event=>void readFile(event.target.files?.[0])}/>
   </Field>
   <details><summary>CSV format</summary>
    <p>One row per end. The total is optional.</p>
    <code>{sortedHeader(preset.arrowsPerEnd).join(',')},Total</code>
   </details>
   {message&&<p role="alert" className="error">{message}</p>}
   {reading&&<p role="status">Reading file…</p>}
   {preview&&<div className="sorted-preview">
    <div role="status">
     <strong>{name} · End {end}</strong>
     <p>{preview.symbols.join(' · ')} {preview.total===undefined?'· Incomplete':' = '+preview.total}</p>
     {preview.writtenTotal!==undefined&&<p className={preview.total!==undefined&&preview.total!==preview.writtenTotal?'error':''}>Written total {preview.writtenTotal}</p>}
     <small>Shooting order unknown</small>
    </div>
    <button type="button" className="btn primary" disabled={disabled||reading} onClick={()=>onImport(preview)}>Import end {end}</button>
   </div>}
  </div>
 </details>;
}
