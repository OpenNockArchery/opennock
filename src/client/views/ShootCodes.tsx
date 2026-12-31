import {useEffect,useRef,useState} from 'react';
import {QrCode,ScanLine,Share2,X} from 'lucide-react';
import type {Bootstrap} from '../../domain/types';
import type {ArcherMatch} from '../../domain/archer-codes';
import {accountRequest} from './ArcherProfile';
import {PrivateQr,Scanner} from './PrivateQr';
import {ApiFailure} from '../api';
import './ShootCodes.css';

type Mode='mine'|'join'|'host';
type Purpose='practice'|'roster';
export type Joined=Pick<ArcherMatch,'code'|'name'>;
type Props={data:Bootstrap;purpose?:Purpose;onAdd:(archers:Joined[])=>void;home?:boolean};
type Ticket={token:string;expires:number};
const route='/shoot-join';
const titles={mine:'My archer QR',join:'Join a shoot',host:'Shoot QR'};
export function ShootCodes({data,purpose='practice',onAdd,home}:Props){
 const [mode,setMode]=useState<Mode>();
 const [ticket,setTicket]=useState<Ticket>(),[people,setPeople]=useState<Joined[]>([]);
 const [preview,setPreview]=useState<{host:string;purpose:Purpose}>(),[code,setCode]=useState('');
 const [joined,setJoined]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState('');
 const dialog=useRef<HTMLDialogElement>(null),request=useRef<AbortController|undefined>(undefined);
 const send=<T,>(body:object,signal?:AbortSignal)=>accountRequest<T>(data,body,signal,route);
 useEffect(()=>()=>{
  request.current?.abort();
 },[]);
 function close(){
  request.current?.abort();
  if(mode==='host'&&ticket)void send({action:'close',token:ticket.token}).catch(()=>{});
  if(mode==='mine'&&ticket)void accountRequest(data,{action:'cancel',kind:'ARCHER'}).catch(()=>{});
  dialog.current?.close();
  setMode(undefined);setTicket(undefined);setPeople([]);setPreview(undefined);setCode('');setJoined(false);setError('');setBusy(false);
 }
 async function run(fn:(signal:AbortSignal)=>Promise<void>){
  request.current?.abort();const controller=new AbortController();request.current=controller;
  setBusy(true);setError('');
  try{await fn(controller.signal);}
  catch(e){if(!controller.signal.aborted)setError(e instanceof ApiFailure&&e.status===404?'This code has expired. Ask for a new one.':'Couldn’t connect. Try again.');}
  finally{if(!controller.signal.aborted)setBusy(false);}
 }
 function open(next:Mode){
  setMode(next);dialog.current?.showModal();
  if(next==='join')return;
  void run(async signal=>{
   const result=next==='mine'?await accountRequest<Ticket>(data,{action:'issue',kind:'ARCHER'},signal)
    :await send<Ticket>({action:'create',purpose},signal);
   if(!signal.aborted)setTicket(result);
  });
 }
 function check(value:string){
  setCode(value);
  void run(async signal=>{
   const details=await send<{host:string;purpose:Purpose}>({action:'peek',token:value},signal);
   if(!signal.aborted)setPreview(details);
  });
 }
 useEffect(()=>{
  if(!ticket)return;
  const controller=new AbortController(),{signal}=controller;
  let timer:number;
  const expire=()=>{
   controller.abort();window.clearTimeout(timer);setTicket(undefined);
   setError('This code has expired.');
  };
  const end=window.setTimeout(expire,Math.max(0,ticket.expires-Date.now()));
  async function list(){
   if(signal.aborted)return;
   if(!document.hidden){
    try{
     const result=await send<{archers:Joined[]}>({action:'list',token:ticket!.token},signal);
     if(!signal.aborted){setPeople(result.archers);setError('');}
    }catch(e){
     if(signal.aborted)return;
     if(e instanceof ApiFailure&&e.status===404){expire();return;}
     setError('Waiting to reconnect…');
    }
   }
   if(!signal.aborted)timer=window.setTimeout(list,4000);
  }
  if(mode==='host')void list();
  return ()=>{controller.abort();window.clearTimeout(timer);window.clearTimeout(end);};
 },[mode,ticket]);
 return <>
  <div className={home?'shoot-actions':'shoot-inline'}>
   {home&&<>
    <button type="button" className="btn primary" onClick={()=>open('mine')}><QrCode size={19}/>Show my QR</button>
    <button type="button" className="btn" onClick={()=>open('join')}><ScanLine size={19}/>Join a shoot</button>
   </>}
   <button type="button" className={home?'btn':'score-link'} onClick={()=>open('host')}>
    {home?<Share2 size={19}/>:<QrCode size={18}/>}Show shoot QR
   </button>
  </div>
  <dialog ref={dialog} className="shoot-dialog" aria-labelledby={'shoot-title-'+purpose} onCancel={e=>{e.preventDefault();close();}}>
   {mode&&<div className="stack">
    <header><h2 id={'shoot-title-'+purpose}>{titles[mode]}</h2><button type="button" aria-label="Close" onClick={close}><X size={20}/></button></header>
    {mode==='mine'&&<p>Show this to the scorer to join a practice.</p>}
    {mode==='host'&&<p>Archers can scan this from <strong>Join a shoot</strong> on Home.</p>}
    {ticket&&<>
     <PrivateQr kind={mode==='mine'?'ARCHER':'SHOOT'} token={ticket.token}/>
     <p className="muted">{mode==='mine'?'One use · ':''}Expires at {new Date(ticket.expires).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})}</p>
     {mode==='host'&&<details><summary>Show text code</summary><output className="secret-output" aria-label="Shoot code">{ticket.token}</output></details>}
    </>}
    {mode==='host'&&<>
     <p role="status">{people.length?people.length+(people.length===1?' archer joined':' archers joined'):'Waiting for archers…'}</p>
     <button type="button" className="btn primary" disabled={!people.length} onClick={()=>{close();onAdd(people);}}>
      {purpose==='roster'?'Review names':'Add to practice'}
     </button>
    </>}
    {mode==='join'&&(joined?<><p role="status">You’ve joined {preview?.host}’s shoot.</p><button type="button" className="btn primary" onClick={close}>Done</button></>
     :preview?<><p>{preview.purpose==='roster'?'Share your name and archer code with '+preview.host+' for their roster?':'Share your name and archer code with '+preview.host+' for this practice?'}</p>
      <button className="btn primary" type="button" disabled={busy} onClick={()=>void run(async signal=>{
       await send({action:'join',token:code,purpose:preview.purpose},signal);
       if(!signal.aborted)setJoined(true);
      })}>Join shoot</button></>
     :<><Scanner kind="SHOOT" onRead={check} disabled={busy}/>
      <label className="field">Shoot code<input type="password" autoComplete="off" maxLength={96} value={code} onChange={e=>setCode(e.target.value)}/></label>
      <button type="button" disabled={!code.trim()||busy} onClick={()=>check(code)}>Check code</button></>)}
    {busy&&<span role="status">Connecting…</span>}
    {error&&<p role="alert">{error}</p>}
   </div>}
  </dialog>
 </>;
}
