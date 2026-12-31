import {useMemo,useState} from 'react';
import {post} from '../api';
import {parseRosterFile,rosterHeaders,mapRosterRows,suggestRosterMapping,type RosterWorkbook,type RosterMapping} from '../roster';
import {validateRosterRows,rosterSource,type RosterPreview,type RosterSummary,type RosterInputRow} from '../../domain/roster';
import {Field} from './shared';
export function RosterImport({refresh}:{refresh:()=>Promise<void>}){
  const [workbook,setWorkbook]=useState<RosterWorkbook|null>(null),[sheetIndex,setSheetIndex]=useState(''),[mapping,setMapping]=useState<RosterMapping>({externalId:'',name:'',bowTypes:''});
  const [source,setSource]=useState('club-roster'),[preview,setPreview]=useState<RosterPreview|null>(null),[result,setResult]=useState<RosterSummary|null>(null),[error,setError]=useState(''),[busy,setBusy]=useState(false),[page,setPage]=useState(0);
  const sheet=sheetIndex!==''?workbook?.sheets[Number(sheetIndex)]:undefined;
  const local=useMemo(()=>{
    if(!sheet)return {headers:[] as string[],rows:[] as RosterInputRow[],decisions:[] as ReturnType<typeof validateRosterRows>['decisions'],error:''};
    let headers:string[]=[];
    try{headers=rosterHeaders(sheet);const rows=mapRosterRows(sheet,mapping);return {headers,rows,decisions:validateRosterRows(rows).decisions,error:''};}
    catch(e){return {headers,rows:[] as RosterInputRow[],decisions:[] as ReturnType<typeof validateRosterRows>['decisions'],error:e instanceof Error?e.message:String(e)};}
  },[sheet,mapping]);
  let sourceError='';try{rosterSource(source);}catch(e){sourceError=(e as Error).message;}
  const decisions=(result??preview)?.rows??local.decisions,eligible=local.decisions.filter(r=>r.action!=='rejected').length,excluded=decisions.filter(r=>r.action==='rejected').length;
  const pageCount=Math.max(1,Math.ceil(decisions.length/25)),shown=decisions.slice(Math.min(page,pageCount-1)*25,(Math.min(page,pageCount-1)+1)*25);
  function invalidate(){setPreview(null);setResult(null);setError('');setPage(0);}
  function selectSheet(value:string,book=workbook){invalidate();setSheetIndex(value);let next:RosterMapping={externalId:'',name:'',bowTypes:''};if(value!==''&&book){try{next=suggestRosterMapping(rosterHeaders(book.sheets[Number(value)]));}catch{}}setMapping(next);}
  async function load(file:File){
    invalidate();setWorkbook(null);setSheetIndex('');setBusy(true);
    try{if(file.size>5_000_000)throw Error('Choose a file smaller than 5 MB.');const book=await parseRosterFile(file.name,new Uint8Array(await file.arrayBuffer()));setWorkbook(book);selectSheet(book.sheets.length===1?'0':'',book);}
    catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}
  }
  async function review(){setBusy(true);setError('');setResult(null);setPreview(null);try{setPreview(await post<RosterPreview>('/api/admin/import/preview',{source,rows:local.rows}));}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}
  async function apply(){if(!preview)return;setBusy(true);setError('');try{const received=await post<RosterSummary>('/api/admin/import',{source,rows:local.rows,approval:preview.approval});setResult(received);setPreview(null);await refresh();}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}
  return <section className="panel stack"><h2>Import roster</h2>
    <p>Choose a CSV or Excel file, match the ID and name columns, then review the roster.</p>
    <details><summary>File and matching details</summary><div className="stack"><p className="muted">Save IDs as text to keep leading zeros. Numeric IDs are skipped. Replace formulas with values. Files can have up to 20 sheets, 1,000 rows per sheet and 50 columns. Maximum size is 5 MB or 20 MB uncompressed.</p><p className="muted">Use the same source and ID to update an archer. Linked accounts, past entries and unmapped fields stay intact. Extra columns are saved as profile text.</p></div></details>
    <Field label="Roster file"><input type="file" accept=".csv,.xlsx,text/csv" disabled={busy} onChange={e=>{const file=e.target.files?.[0];if(file)void load(file);}}/></Field>
    {workbook&&<Field label="Worksheet"><select disabled={busy} value={sheetIndex} onChange={e=>selectSheet(e.target.value)}><option value="">Choose a worksheet</option>{workbook.sheets.map((s,i)=><option key={i} value={i}>{s.name} ({Math.max(0,s.cells.length-1)} data rows)</option>)}</select></Field>}
    {sheet&&<><div className="grid"><Field label="Source identity"><input disabled={busy} value={source} onChange={e=>{invalidate();setSource(e.target.value);}}/></Field>
      {(['externalId','name','bowTypes'] as const).map(key=><Field key={key} label={{externalId:'ID column',name:'Name column',bowTypes:'Bow types column (optional)'}[key]}><select disabled={busy} value={mapping[key]} onChange={e=>{invalidate();setMapping(value=>({...value,[key]:e.target.value}));}}><option value="">{key==='bowTypes'?'Preserve current bow types':'Choose column'}</option>{local.headers.map(header=><option key={header} value={header}>{header}</option>)}</select></Field>)}
    </div></>}
    {local.error&&<p role="alert" className="notice error">{local.error}</p>}{sourceError&&<p className="error">{sourceError}</p>}
    {!!decisions.length&&<><p>{decisions.length} rows reviewed; {excluded} excluded. {preview||result?`${(result??preview)!.created} created, ${(result??preview)!.updated} updated, ${(result??preview)!.unchanged} unchanged.`:`${eligible} ready for server review.`}</p>
      <div className="table-wrap"><table><thead><tr><th>Source row</th><th>ID</th><th>Name</th><th>Outcome</th><th>Review details</th></tr></thead><tbody>{shown.map((row,i)=><tr key={row.row+':'+i}><td>{row.row}</td><td>{row.externalId||'Blank'}</td><td>{row.name||'Blank'}</td><td>{row.action==='rejected'?'Excluded':preview||result?row.action:'Ready for server review'}</td><td>{row.reasons.join(' ')||'No row issues found.'}</td></tr>)}</tbody></table></div>
      <div className="row"><button type="button" className="btn" disabled={page===0} onClick={()=>setPage(p=>Math.max(0,p-1))}>Previous rows</button><span>Page {Math.min(page,pageCount-1)+1} of {pageCount}</span><button type="button" className="btn" disabled={page>=pageCount-1} onClick={()=>setPage(p=>p+1)}>Next rows</button></div>
    </>}
    {sheet&&<button type="button" className="btn" disabled={busy||!eligible||!!local.error||!!sourceError} onClick={()=>void review()}>{busy?'Working…':preview?'Prepare a new server review':'Review with server'}</button>}
    {preview&&<div className="notice stack"><p>Server review: create {preview.created}, update {preview.updated}, unchanged {preview.unchanged}, exclude {preview.rejected.length}. Nothing has been imported yet. Review expires {new Date(preview.expiresAt).toLocaleTimeString()}.</p>
      <button type="button" className="btn primary" disabled={busy} onClick={()=>void apply()}>Confirm import of {preview.created+preview.updated+preview.unchanged} eligible people</button>
    </div>}
    {result&&<p role="status" className="notice">Import received: created {result.created}; updated {result.updated}; unchanged {result.unchanged}; excluded {result.rejected.length}. No partial import is left pending.</p>}
    {error&&<p role="alert" className="notice error">{error}</p>}
  </section>;
}
