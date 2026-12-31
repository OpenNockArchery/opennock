import {useEffect,useRef,useState} from 'react';
import type {WorkspaceAuthContext,WorkspaceDestination} from '../domain/auth-context';
import {api} from './api';
import {checkedDestinations} from './auth-context';

export function WorkspaceSwitcher({auth,onNavigate}:{auth:Extract<WorkspaceAuthContext,{mode:'hosted'}>;onNavigate:(destination:WorkspaceDestination)=>Promise<void>}){
 const [open,setOpen]=useState(false),[items,setItems]=useState<WorkspaceDestination[]>([]),[error,setError]=useState(''),[busy,setBusy]=useState(false),request=useRef<AbortController|null>(null);
 useEffect(()=>()=>request.current?.abort(),[]);
 async function show(){setOpen(true);setItems([]);setError('');setBusy(true);request.current?.abort();const controller=new AbortController();request.current=controller;try{const result=checkedDestinations(await api<unknown>(auth.directoryPath,{signal:controller.signal}),location.origin);if(!controller.signal.aborted)setItems(result);}catch(error){if(!controller.signal.aborted)setError((error as Error).message);}finally{if(!controller.signal.aborted)setBusy(false);}}
 function close(){request.current?.abort();setOpen(false);setItems([]);setError('');setBusy(false);}
 return <section className="panel stack" aria-label="Workspace switching"><div className="row spread"><h2>Your workspaces</h2>{open?<button className="btn" onClick={close}>Close workspace list</button>:<button className="btn" onClick={()=>void show()}>Switch workspace</button>}</div><p>Current workspace: <strong>{auth.workspace.name}</strong></p>{open&&<><p className="muted">Your saved scores stay here. Opening another workspace locks this one first; unlock the destination with its own device password.</p>{busy&&<p role="status">Loading your workspaces…</p>}{error&&<p className="notice error" role="alert">{error}</p>}{items.map(item=><button key={item.id} className="btn" style={{whiteSpace:'normal',overflowWrap:'anywhere',justifyContent:'flex-start'}} disabled={item.origin===location.origin} onClick={()=>void onNavigate(item)} aria-label={`Open workspace ${item.name}`}>{item.name}{item.origin===location.origin?' · Current workspace':''}</button>)}{!busy&&!error&&!items.length&&<p>No other owned active workspaces are available.</p>}{error&&<button className="btn" onClick={()=>void show()}>Retry workspace list</button>}</>}</section>;
}
