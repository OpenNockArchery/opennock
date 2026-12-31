import {matchPreparedSession} from './device-session';
import {useEffect,useRef,useState} from 'react';
import type {Bootstrap,User} from '../domain/types';
import type {WorkspaceAuthContext} from '../domain/auth-context';
import {api} from './api';
import {checkedHostedBootstrap} from './auth-context';
import {canUsePreparedScoring,savedWorkPassword} from './prepared-sign-in';
import {Vault,VaultPasswordError,type PreparedDevice} from './persistence';
import {SourceLinks} from './SourceLinks';

export function LoginFrame({children}:{children:React.ReactNode}){
 return <main className="login-layout"><section className="login-story"><a className="brand" href="/"><span className="brand-mark">◎</span> Open Nock</a><div><p className="eyebrow">Every arrow matters</p><h1>A clear record.<br/>Room to improve.</h1><p>Private records, ready at the range.</p></div><p className="login-footnote">Club scoring · Practice · Coaching</p></section><section className="login-form"><div className="stack">{children}<p className="source-links"><SourceLinks/></p></div></section></main>;
}

export function PreparedUnlock({initialError='',onUnlock,onRetry,onHostedSignIn}:{initialError?:string;onUnlock:(vault:Vault)=>void;onRetry?:()=>void;onHostedSignIn?:()=>void}){
 const [identifier,setIdentifier]=useState(''),[password,setPassword]=useState(''),[error,setError]=useState(initialError),[busy,setBusy]=useState(false),active=useRef(true);
 useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
 async function unlock(event:React.FormEvent){
  event.preventDefault();if(busy)return;setBusy(true);setError('');
  try{
   const prepared=await Vault.prepared(identifier);
   if(!active.current)return;
   if(prepared.status==='missing'){
    if(navigator.onLine&&onHostedSignIn){setPassword('');onHostedSignIn();return;}
    if(navigator.onLine&&onRetry){setPassword('');onRetry();return;}
    throw new Error('Sign in online once to prepare scoring on this device.');
   }
   const vault=await Vault.unlock(identifier,password,undefined,{mode:'existing'});
   if(vault.state.bootstrap.auth?.mode!=='hosted')await matchPreparedSession(vault);
   if(!active.current){await vault.lock();return;}setPassword('');onUnlock(vault);
  }catch(error){if(active.current)setError(error instanceof VaultPasswordError&&!onHostedSignIn?savedWorkPassword:(error as Error).message);}finally{if(active.current)setBusy(false);}
 }
 return <LoginFrame><p className="eyebrow">Open Nock</p><h2>Welcome back</h2><p className="muted">Sign in to open your prepared scoring.</p><form className="stack" onSubmit={unlock}><label className="field">Email<input autoComplete="username" value={identifier} onChange={event=>setIdentifier(event.target.value)} required/></label><label className="field">Password<input type="password" autoComplete="current-password" value={password} onChange={event=>setPassword(event.target.value)} required/></label>{error&&<p className="notice error" role="alert">{error}</p>}<button className="btn primary" disabled={busy}>{busy?'Opening workspace…':'Sign in'}</button></form><p className="hint">Your prepared scoring is available with or without a connection.</p></LoginFrame>;
}

export function HostedLogin({auth,user,initialError,onUnlock}:{auth:Extract<WorkspaceAuthContext,{mode:'hosted'}>;user:User|null;initialError:string;onUnlock:(vault:Vault)=>void}){
 const [prepared,setPrepared]=useState<PreparedDevice|null>(null),[password,setPassword]=useState(''),[confirm,setConfirm]=useState(''),[error,setError]=useState(initialError),[busy,setBusy]=useState(false),[acknowledged,setAcknowledged]=useState(false),[hasPrepared,setHasPrepared]=useState<boolean|null>(null);
 const request=useRef<AbortController|null>(null),active=useRef(true),identity=auth.deviceIdentity;
 useEffect(()=>{active.current=true;return()=>{active.current=false;request.current?.abort();};},[]);
 useEffect(()=>{let cancelled=false;setPrepared(null);if(identity)void Vault.prepared(identity.loginIdentifier,identity.userId).then(value=>{if(!cancelled)setPrepared(value);}).catch(error=>{if(!cancelled)setError((error as Error).message);});return()=>{cancelled=true;};},[identity?.loginIdentifier,identity?.userId]);
 useEffect(()=>{let cancelled=false;void Vault.hasPrepared().then(value=>{if(!cancelled)setHasPrepared(value);}).catch(error=>{if(!cancelled){setError((error as Error).message);setHasPrepared(false);}});return()=>{cancelled=true;};},[]);
 const enrollment=prepared?.status==='missing';
 async function openDevice(event:React.FormEvent){
  event.preventDefault();if(busy||!identity||!prepared||prepared.status==='identity-mismatch')return;
  if(enrollment&&(!acknowledged||password.length<12||password!==confirm)){setError('Choose matching device passwords of at least 12 characters and confirm that you can keep this password.');return;}
  const controller=new AbortController();request.current=controller;setBusy(true);setError('');
  try{
   let data:Bootstrap;
   try{data=checkedHostedBootstrap(await api<Bootstrap>('/bootstrap',{signal:controller.signal,timeoutMs:5000}),auth);}
   catch(cause){
    if(!enrollment&&canUsePreparedScoring(cause)){
     const vault=await Vault.unlock(identity.loginIdentifier,password,undefined,{mode:'existing'});
     if(!active.current||controller.signal.aborted){await vault.lock();return;}setPassword('');onUnlock(vault);return;
    }
    throw cause;
   }
   const vault=await Vault.unlock(identity.loginIdentifier,password,data,{mode:enrollment?'enroll':'existing'});
   if(!active.current||controller.signal.aborted){await vault.lock();return;}setPassword('');setConfirm('');onUnlock(vault);
  }catch(error){if(!controller.signal.aborted)setError((error as Error).message);}finally{if(active.current){setBusy(false);request.current=null;}}
 }
 if(!user||!identity){
  if(hasPrepared===null)return <LoginFrame><p role="status">Opening Open Nock…</p></LoginFrame>;
  if(hasPrepared)return <PreparedUnlock initialError={initialError} onUnlock={onUnlock} onHostedSignIn={()=>location.assign(auth.signInPath)}/>;
  return <LoginFrame><p className="eyebrow">{auth.workspace.name}</p><h2>Sign in to Open Nock</h2><p className="muted">Sign in to prepare scoring on this device.</p><button className="btn primary" onClick={()=>location.assign(auth.signInPath)}>Continue to hosted sign-in</button>{error&&<p className="notice error" role="alert">{error}</p>}</LoginFrame>;
 }
 return <LoginFrame><p className="eyebrow">{auth.workspace.name}</p><h2>Sign in to Open Nock</h2><p className="muted">Signed in as {user.name}. Use this browser’s device password to open its saved records. The device password is never sent to hosted sign-in.</p><p className="hint">Device sign-in identifier: <strong style={{overflowWrap:'anywhere'}}>{identity.loginIdentifier}</strong></p>{!prepared?<p role="status">Checking this browser’s saved records…</p>:prepared.status==='identity-mismatch'?<p className="notice error" role="alert">This browser has a different saved device identity. Its records were retained. Unlock them with the original identifier; a new vault will not replace them.</p>:<form className="stack" onSubmit={openDevice}><h3>{enrollment?'Prepare this browser':'Open your saved records'}</h3><label className="field">Device password<input type="password" autoComplete={enrollment?'new-password':'current-password'} minLength={enrollment?12:1} required value={password} onChange={event=>setPassword(event.target.value)}/></label>{enrollment&&<><label className="field">Confirm device password<input type="password" autoComplete="new-password" minLength={12} required value={confirm} onChange={event=>setConfirm(event.target.value)}/></label><label className="check-label"><input type="checkbox" checked={acknowledged} onChange={event=>setAcknowledged(event.target.checked)}/> I will keep this device password. Hosted account recovery cannot unlock these browser records.</label></>}<button className="btn primary" disabled={busy||enrollment&&!acknowledged}>{busy?'Opening workspace…':enrollment?'Prepare and sign in':'Sign in'}</button></form>}{error&&<p className="notice error" role="alert">{error}</p>}<p className="hint">Each workspace keeps its own encrypted browser records. Switching workspaces does not move queued scores or device passwords.</p></LoginFrame>;
}
