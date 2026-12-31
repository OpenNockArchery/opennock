import {useCallback,useEffect,useRef,useState} from 'react';
import {api,ApiFailure,post} from './api';
import {useAuthCooldown} from './auth-cooldown';
import {LoginFrame} from './HostedLogin';
import {finishSignOut,signOutPending} from './pending-logout';
import {SavedWorkHeldError,type Vault} from './persistence';

const parameter='reset';
/** Take the secret out of the address bar and history before anything renders.
 * It then exists only in this page's memory. */
export function takeResetToken():string|null{
 const token=new URLSearchParams(location.hash.slice(1)).get(parameter);
 if(token!==null)history.replaceState({},'',location.pathname+location.search);
 return token;
}
export const when=(value:string)=>new Date(value).toLocaleString(undefined,{dateStyle:'medium',timeStyle:'short'});

export function ResetPassword({token,onDone}:{token:string;onDone:()=>void}){
 const [password,setPassword]=useState(''),[repeat,setRepeat]=useState(''),[state,setState]=useState<'form'|'busy'|'done'|'unknown'>('form'),[error,setError]=useState('');
 const cooldown=useAuthCooldown();
 async function submit(event:React.FormEvent){
  event.preventDefault();if(state==='busy'||!cooldown.ready())return;
  if(password!==repeat){setError('The two passwords don’t match.');return;}
  setState('busy');setError('');
  let sent=false;
  try{
   if(!navigator.onLine)throw Error('Connect to the internet to change your password.');
   if(signOutPending())await finishSignOut();
   sent=true;
   await post('/password-reset',{token,password},{timeoutMs:20_000});
   setPassword('');setRepeat('');setState('done');
  }catch(cause){
   cooldown.failed(cause);
   // Without a clear refusal the change may have been saved.
   const refused=cause instanceof ApiFailure&&(cause.status<500||cause.status===503);
   if(sent&&!refused){setState('unknown');return;}
   setError((cause as Error).message);setState('form');
  }
 }
 if(state==='done')return <LoginFrame><h2>Password changed</h2><p>You’re signed out everywhere. Sign in with your new password.</p><p className="hint">A device with saved work may ask for your old password once.</p><button className="btn primary" onClick={onDone}>Go to sign in</button></LoginFrame>;
 if(state==='unknown')return <LoginFrame><h2>Check your new password</h2><p role="alert" className="notice">The reply didn’t arrive, so we can’t tell if your password changed. Try signing in with the new one. If it doesn’t work, come back and use the link again.</p><button className="btn primary" onClick={()=>setState('form')}>Try again</button><button className="btn" onClick={onDone}>Go to sign in</button></LoginFrame>;
 return <LoginFrame><h2>Choose a new password</h2><p className="muted">This signs you out on every device. If you use an authenticator, you’ll still need it.</p>
  <form className="stack" onSubmit={submit}>
   <label className="field">New password<input type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={password} onChange={e=>setPassword(e.target.value)}/></label>
   <label className="field">New password again<input type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={repeat} onChange={e=>setRepeat(e.target.value)}/></label>
   <p className="hint">Use at least 12 characters.</p>
   {error&&<p className="notice error" role="alert">{error}</p>}
   {cooldown.seconds>0&&<p className="hint">Try again in {cooldown.seconds} seconds.</p>}
   <button className="btn primary" disabled={state==='busy'||cooldown.seconds>0}>{state==='busy'?'Saving…':'Save new password'}</button>
  </form>
  <button className="score-link" type="button" disabled={state==='busy'} onClick={onDone}>Go to sign in</button>
 </LoginFrame>;
}

/** The new password was accepted, but this device's saved work is still under
 * the old one. Nothing is changed until the member chooses. */
export function OldPasswordStep({onOpen,onSkip,onCancel}:{onOpen:(password:string)=>Promise<void>;onSkip:()=>Promise<void>;onCancel:()=>void}){
 const [password,setPassword]=useState(''),[skipping,setSkipping]=useState(false),[busy,setBusy]=useState(false),[held,setHeld]=useState(false),[error,setError]=useState('');
 const heading=useRef<HTMLHeadingElement>(null);
 useEffect(()=>heading.current?.focus(),[skipping]);
 async function run(action:()=>Promise<void>){
  if(busy)return;setBusy(true);setError('');
  try{await action();}catch(cause){setError((cause as Error).message);setHeld(cause instanceof SavedWorkHeldError);setBusy(false);}
 }
 if(skipping)return <><h2 ref={heading} tabIndex={-1}>Continue without the saved work?</h2>
  <p>The work saved here before your password changed will stay on this device, locked. Any scores in it that weren’t sent won’t be sent.</p>
  {held?<p>It can’t be opened yet because the site was restored after it was saved. Don’t clear this browser’s data, and keep your old password. You’ll need both later.</p>:
   <p>Nobody can read it without the old password, including your club owner. If you remember it, open <strong>Account security</strong> and try again. Don’t clear this browser’s data.</p>}
  {error&&<p className="notice error" role="alert">{error}</p>}
  <button className="btn primary" disabled={busy} onClick={()=>void run(onSkip)}>{busy?'Opening workspace…':'Continue without it'}</button>
  <button className="btn" disabled={busy} onClick={()=>{setSkipping(false);setError('');}}>Back</button></>;
 return <><h2 ref={heading} tabIndex={-1}>Enter your old password</h2>
  <p>You’re signed in, but the work saved on this device is still locked with your old password. Enter it once to open that work and send any scores that are waiting.</p>
  <form className="stack" onSubmit={event=>{event.preventDefault();void run(()=>onOpen(password));}}>
   <label className="field">Old password<input type="password" autoComplete="off" required value={password} onChange={e=>setPassword(e.target.value)}/></label>
   {error&&<p className="notice error" role="alert">{error}</p>}
   <button className="btn primary" disabled={busy}>{busy?'Opening saved work…':'Open saved work'}</button>
  </form>
  <button className="btn" disabled={busy} onClick={()=>{setSkipping(true);setError('');}}>{held?'Continue without it':'I don’t know my old password'}</button>
  <button className="score-link" type="button" disabled={busy} onClick={onCancel}>Back to sign in</button></>;
}

type Reset={id:string;at:string;by:string|null;email:boolean;seen:boolean};
function useLastReset(online:boolean){
 const [reset,setReset]=useState<Reset|null>(null),loaded=useRef(false);
 useEffect(()=>{
  if(!online||loaded.current)return;
  const controller=new AbortController();
  void api<{reset:Reset|null}>('/password-reset/last',{signal:controller.signal}).then(value=>{loaded.current=true;setReset(value.reset);}).catch(()=>{});
  return()=>controller.abort();
 },[online]);
 return [reset,setReset] as const;
}
function resetText({at,by,email}:Reset){return `Your password was reset on ${when(at)} with a ${email?'code sent to your email':`link made by ${by??'your club owner'}`}.`;}

export function PasswordResetNotice({online}:{online:boolean}){
 const [reset,setReset]=useLastReset(online),[busy,setBusy]=useState(false);
 if(!reset||reset.seen)return null;
 async function dismiss(){
  setBusy(true);
  try{await post('/password-reset/seen',{id:reset!.id});setReset({...reset!,seen:true});}catch{/* Keep it until the server records it. */}
  setBusy(false);
 }
 return <section className="notice row spread account-notice" role="status" aria-label="Password reset"><p>{resetText(reset)} If this wasn’t you, tell your club owner.</p><button className="btn" disabled={busy} onClick={()=>void dismiss()}>OK</button></section>;
}
export function LastPasswordReset(){
 const [reset]=useLastReset(true);
 return reset?<section className="panel stack"><h2>Password</h2><p>{resetText(reset)}</p></section>:null;
}

export function useLockedWork(vault:Vault){
 const [count,setCount]=useState(0);
 const reload=useCallback(()=>vault.lockedWork().then(setCount).catch(()=>{}),[vault]);
 useEffect(()=>{void reload();},[reload]);
 return [count,reload] as const;
}
export function LockedWork({vault,onRecovered}:{vault:Vault;onRecovered:()=>void}){
 const [count,reload]=useLockedWork(vault),[password,setPassword]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[opened,setOpened]=useState(false);
 async function submit(event:React.FormEvent){
  event.preventDefault();if(busy)return;setBusy(true);setError('');
  try{await vault.recoverLockedWork(password);setPassword('');setOpened(true);onRecovered();}
  catch(cause){setError((cause as Error).message);}
  finally{await reload();setBusy(false);}
 }
 if(!count&&!opened)return null;
 return <section className="panel stack" aria-label="Earlier saved work"><h2>Earlier saved work</h2>
  {opened&&<p role="status">Your earlier work is open again. Unsent scores will be sent now.</p>}
  {count>0&&<><p>Work from before your password changed is still locked on this device. It can only be opened with the password you used then.</p>
   <form className="stack" onSubmit={submit}><label className="field">Old password<input type="password" autoComplete="off" required value={password} onChange={e=>setPassword(e.target.value)}/></label>
    {error&&<p className="notice error" role="alert">{error}</p>}
    <button className="btn primary" disabled={busy}>{busy?'Opening saved work…':'Open saved work'}</button></form></>}
 </section>;
}
