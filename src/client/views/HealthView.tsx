import {useCallback,useLayoutEffect,useRef,useState} from 'react';
import type {Health,HealthResponse} from '../../domain/types';
import {api} from '../api';
import {ClubExport,ClubImport,type Notice} from './ClubTransfer';
import {dateTime} from './shared';
import type {ViewProps} from './shared';

type Report={revision:number}&({health:HealthResponse}|{error:string});

type HealthProps=ViewProps&{onLateScores?:(eventId:string)=>void};
export function HealthView(props:HealthProps) {
 const {data}=props;
 // Only a short message outlives the panel. An import replaces the club, and
 // its message still has to be read afterwards.
 const [saved,setSaved]=useState<Notice&{target:string}>();
 const target=JSON.stringify([data.siteId,data.user.id]);
 if(!data.user.roles.includes('admin'))return <p className="notice">Administrator access is required.</p>;
 // Another account or a replaced club starts again, and stops any transfer.
 return <HealthPanel key={JSON.stringify([target,data.generation])} {...props} notice={saved?.target===target?saved:undefined}
  onNotice={notice=>setSaved(notice&&{...notice,target})}/>;
}

type Notices={notice?:Notice;onNotice:(notice?:Notice)=>void};
function HealthPanel({data,refresh,notice,onNotice,onLateScores}:HealthProps&Notices){
 const {generation,revision}=data;
 const [saved,setReport]=useState<Report|null>(null),[exporting,setExporting]=useState(false),[importing,setImporting]=useState(false);
 // A report belongs to one revision. Drop it as soon as anything changes,
 // because the change may be an assignment that limits what this person sees.
 const report=saved?.revision===revision?saved:null,busy=exporting||importing;
 // An export copies one snapshot, so it stays open while people score. Only a
 // report that limits this person takes it away. The server checks every file.
 const [canExport,setCanExport]=useState(false);
 const current=useRef<AbortController|null>(null);
 const load=useCallback(async()=>{
  current.current?.abort();
  const request=new AbortController(),{signal}=request;
  current.current=request;
  setReport(null);
  try{
   const health=await api<HealthResponse>('/api/health',{signal});
   if(signal.aborted)return;
   if(health.status!=='limited'&&health.generation!==generation)throw Error('This club changed. Reload to continue.');
   setReport({revision,health});setCanExport(health.status!=='limited');
  }catch(error){
   if(!signal.aborted)setReport({revision,error:error instanceof Error?error.message:'Could not load system health.'});
  }
 },[generation,revision]);
 useLayoutEffect(()=>{void load();return ()=>current.current?.abort();},[load]);
 // An export can finish several changes after it started. Reload for today's
 // revision, not the one it began with.
 const latest=useRef(load);
 useLayoutEffect(()=>{latest.current=load;});
 const full=report&&'health' in report&&report.health.status!=='limited'?report.health:undefined;
 const transfer={reload:()=>latest.current(),onNotice,busy};
 return <div className="stack">
  <header className="row spread"><h1>System health</h1><button className="btn" disabled={busy} onClick={()=>{onNotice();void load();}}>Refresh</button></header>
  {notice&&<p role={notice.error?'alert':'status'} className={notice.error?'error':'notice'}>{notice.text}</p>}
  {!report?<p role="status">Checking…</p>:'error' in report?<p className="error" role="alert">{report.error}</p>:
   report.health.status==='limited'&&<section className="panel stack">
    <p>Details are hidden while you’re scoring.</p>
    <div className="grid"><p>Database <strong>{report.health.database}</strong></p><p>Build <strong>{report.health.build}</strong></p></div>
   </section>}
  {full?.canImport&&<ClubImport key={revision} {...transfer} onBusy={setImporting} target={data} refresh={refresh}/>}
  {full&&<HealthDetails health={full} revision={revision} onLateScores={onLateScores}/>}
  {canExport&&<ClubExport key="export" {...transfer} onBusy={setExporting}/>}
 </div>;
}

function HealthDetails({health,revision,onLateScores}:{health:Health;revision:number;onLateScores?:HealthProps['onLateScores']}){
 return <>
  <section className="panel stack">
   <h2>Status <span className="badge">{health.status}</span></h2>
   <div className="grid">
    <p>Database <strong>{health.database}</strong></p>
    <p>Changes received <strong>{health.receivedOperations}</strong></p>
    <p>Conflicts <strong>{health.conflicts}</strong></p>
    <p>Changes rejected <strong>{health.rejectedOperations}</strong></p>
    <p>Cards to review <strong>{health.pendingEvidence}</strong></p>
    <p>Storage used <strong>{(health.evidenceBytes/1_000_000).toFixed(2)} MB</strong></p>
   </div>
   <p>Last change received {dateTime(health.lastReceiptAt)}</p>
   <p>Last export {dateTime(health.lastExportAt)}</p>
   {health.alerts.length?health.alerts.map(a=><p role="status" className={a.severity==='error'?'error':'notice'} key={a.code}>{a.message}</p>):<p className="notice">No alerts.</p>}
   {onLateScores&&health.waitingScores.length>0&&<div className="row" role="group" aria-label="Unaccepted scores by event">{health.waitingScores.map(row=>
    <button className="btn" key={row.eventId} onClick={()=>onLateScores(row.eventId)}>Review {row.name} · {row.count}</button>)}</div>}
   <p className="muted">Before publishing, check that every scoring device has sent its scores.</p>
  </section>
  <details className="panel">
   <summary>Technical details</summary>
   <p className="muted">Build {health.build} · Generation {health.generation} · Revision {revision}</p>
   <h2>Recent requests</h2>
   <div className="table-wrap"><table>
    <thead><tr><th>Time</th><th>Route</th><th>Status</th><th>Duration</th><th>Request ID</th></tr></thead>
    <tbody>{health.requests.slice(-30).reverse().map((r,i)=><tr key={r.requestId+i}>
     <td>{dateTime(r.at)}</td><td>{r.method} {r.route}</td><td>{r.status}</td><td>{r.durationMs.toFixed(1)} ms</td><td><code>{r.requestId}</code></td>
    </tr>)}</tbody>
   </table></div>
   <p className="muted">This list shows a sample of requests.</p>
  </details>
 </>;
}
