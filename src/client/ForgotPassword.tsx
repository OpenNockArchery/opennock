import {useEffect,useRef,useState} from 'react';
import {ApiFailure,post} from './api';
import {useAuthCooldown} from './auth-cooldown';

const RESEND_SECONDS=30;
/** The code goes to an email address. The reply never says whether it has an account. */
export function ForgotPassword({initialEmail,request,redeem,before,doneHint='A device with saved work may ask for your old password once.',onBack,onEmail}:{initialEmail:string;request:string;redeem:string;before?:()=>Promise<void>;doneHint?:string;onBack:()=>void;onEmail:(email:string)=>void}){
 const [step,setStep]=useState<'email'|'code'|'done'|'unknown'>('email'),[email,setEmail]=useState(initialEmail),[code,setCode]=useState(''),[password,setPassword]=useState(''),[repeat,setRepeat]=useState('');
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState(''),[wait,setWait]=useState(0),[signedOut,setSignedOut]=useState(true),asking=useAuthCooldown(),saving=useAuthCooldown();
 const heading=useRef<HTMLHeadingElement>(null),active=useRef(true);
 useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
 useEffect(()=>heading.current?.focus(),[step]);
 useEffect(()=>{if(!wait)return;const timer=setTimeout(()=>setWait(wait-1),1000);return()=>clearTimeout(timer);},[wait]);
 async function run(cooldown:typeof asking,action:()=>Promise<void>){
  if(busy||!cooldown.ready())return;
  setBusy(true);setError('');setMessage('');
  try{if(!navigator.onLine)throw Error('Connect to the internet to change your password.');await before?.();await action();}
  catch(cause){if(active.current){cooldown.failed(cause);setError((cause as Error).message);}}
  finally{if(active.current)setBusy(false);}
 }
 const send=(again:boolean)=>run(asking,async()=>{
  await post(request,{email:email.trim()},{timeoutMs:20_000});
  if(!active.current)return;
  setCode('');setWait(RESEND_SECONDS);setStep('code');if(again)setMessage('Use the newest email you get. Older codes may stop working.');
 });
 const save=()=>run(saving,async()=>{
  if(password!==repeat)throw Error('The two passwords don’t match.');
  let reply:{signedOut?:boolean};
  try{reply=await post<{signedOut?:boolean}>(redeem,{email:email.trim(),code:code.replace(/\s/g,''),password},{timeoutMs:20_000});}
  catch(cause){
   // Without a clear refusal the change may have been saved.
   if(cause instanceof ApiFailure&&(cause.status<500||cause.status===503))throw cause;
   if(active.current)setStep('unknown');return;
  }
  if(!active.current)return;
  setCode('');setPassword('');setRepeat('');setSignedOut(reply.signedOut!==false);setStep('done');
 });
 const back=()=>{onEmail(email.trim());onBack();};
 const title=<T extends string>(text:T)=><h2 ref={heading} tabIndex={-1}>{text}</h2>;
 const problem=error&&<p className="notice error" role="alert">{error}</p>;
 if(step==='done')return <>{title('Password changed')}<p>{signedOut?'You’re signed out everywhere. Sign in with your new password.':'Sign in with your new password. We couldn’t sign you out everywhere just now. Any club still open signs out within 15 minutes.'}</p><p className="hint">{doneHint}</p><button className="btn primary" onClick={back}>Go to sign in</button></>;
 if(step==='unknown')return <>{title('Check your new password')}<p role="alert" className="notice">The reply didn’t arrive, so we can’t tell if your password changed. Try signing in with the new one. If it doesn’t work, come back and ask for a new code.</p><button className="btn primary" onClick={back}>Go to sign in</button><button className="btn" onClick={()=>{setCode('');setStep('email');}}>Ask for a new code</button></>;
 if(step==='email')return <>{title('Forgot your password?')}<p className="muted">We’ll email you a code to choose a new one.</p>
  <form className="stack" onSubmit={event=>{event.preventDefault();void send(false);}}>
   <label className="field">Email<input type="email" autoComplete="username" required maxLength={320} value={email} onChange={e=>setEmail(e.target.value)}/></label>
   {problem}<button className="btn primary" disabled={busy||asking.seconds>0}>{busy?'Sending…':'Email me a code'}</button>
  </form><button className="score-link" type="button" disabled={busy} onClick={back}>Back to sign in</button></>;
 return <>{title('Check your email')}<p className="muted" style={{overflowWrap:'anywhere'}}>If {email.trim()} has an account here, look for an email with a code. It can take a minute, so check your spam folder too.</p>
  <form className="stack" onSubmit={event=>{event.preventDefault();void save();}}>
   <label className="field">Code from the email<input inputMode="numeric" autoComplete="one-time-code" pattern="\s*(\d\s*){6}" title="Enter the 6 digits from the email" maxLength={12} required value={code} onChange={e=>setCode(e.target.value)}/></label>
   <label className="field">New password<input type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={password} onChange={e=>setPassword(e.target.value)}/></label>
   <label className="field">New password again<input type="password" autoComplete="new-password" minLength={12} maxLength={128} required value={repeat} onChange={e=>setRepeat(e.target.value)}/></label>
   <p className="hint">Use at least 12 characters. This signs you out on every device. If you use an authenticator, you’ll still need it.</p>
   {problem}{message&&<p role="status">{message}</p>}
   <button className="btn primary" disabled={busy||saving.seconds>0}>{busy?'Saving…':'Save new password'}</button>
  </form>
  <button className="btn" type="button" disabled={busy||wait>0||asking.seconds>0} onClick={()=>void send(true)}>{wait>0?`Send a new code in ${wait}s`:'Send a new code'}</button>
  <button className="score-link" type="button" disabled={busy} onClick={()=>{setError('');setMessage('');setCode('');setStep('email');}}>Use a different email</button>
  <button className="score-link" type="button" disabled={busy} onClick={back}>Back to sign in</button></>;
}
