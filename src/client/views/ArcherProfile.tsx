import {useEffect,useRef,useState} from 'react';
import {QrCode} from 'lucide-react';
import type {Bootstrap} from '../../domain/types';
import type {MyProfile,Visibility} from '../../domain/archer-codes';
import {bowChoices} from '../../domain/bows';
import {post,ApiFailure} from '../api';
import {Field} from './shared';
import {PrivateQr,Scanner} from './PrivateQr';

export function accountRequest<T>(data:Bootstrap,body:object,signal?:AbortSignal,path='/archer-profile'){
 return post<T>(path,{...body,siteId:data.siteId,generation:data.generation,actor:data.user.id},{signal});
}

export function ArcherProfile({data}:{data:Bootstrap}){
 const [open,setOpen]=useState(false),[profile,setProfile]=useState<MyProfile>(),[error,setError]=useState('');
 const [purpose,setPurpose]=useState<'ARCHER'|'CLUB'>('ARCHER'),[bow,setBow]=useState('');
 const [ticket,setTicket]=useState<{token:string;expires:number}>(),[busy,setBusy]=useState(false);
 const run=useRef(0);
 useEffect(()=>{
  const id=++run.current,controller=new AbortController();
  void accountRequest<MyProfile>(data,{action:'me'},controller.signal).then(result=>{if(id===run.current)setProfile(result);}).catch(()=>{if(id===run.current)setError('Connect to see your archer code.');});
  return ()=>{++run.current;controller.abort();};
 },[data.siteId,data.generation,data.user.id,open]);
 useEffect(()=>{
  const hide=()=>{if(document.hidden){setTicket(undefined);setOpen(false);}};
  document.addEventListener('visibilitychange',hide);
  const timer=ticket?window.setTimeout(()=>setTicket(undefined),Math.max(0,ticket.expires-Date.now())):undefined;
  return ()=>{window.clearTimeout(timer);document.removeEventListener('visibilitychange',hide);};
 },[ticket]);
 async function send(action:'issue'|'cancel'|'visibility',visibility?:Visibility){
  if(busy)return;
  const id=++run.current;setBusy(true);setError('');
  try{
   if(action==='visibility'){
    const result=await accountRequest<MyProfile>(data,{action,visibility});
    if(id===run.current)setProfile(result);
   }else{
    const result=await accountRequest<{token:string;expires:number}>(data,{action,kind:purpose,...action==='issue'&&purpose==='CLUB'?{bow}:{}});
    if(id===run.current)setTicket(action==='issue'?result:undefined);
   }
  }catch{if(id===run.current)setError('Couldn’t save this change. Try again.');}
  finally{setBusy(false);}
 }
 return <div className="stack">
  <button type="button" className="score-link" aria-expanded={open} disabled={busy} onClick={()=>{setError('');setOpen(!open);setTicket(undefined);}}>
   <QrCode size={18}/>My archer code{profile?' · '+profile.code:''}
  </button>
  {open&&<section className="panel stack" aria-label="Archer profile">
   {profile&&<>
    <h2>{data.user.name} · {profile.code}</h2>
    {profile.clubs.length>0&&<p>{profile.clubs.join(' · ')}</p>}
    <Field label="Who can find me?"><select value={profile.visibility} disabled={busy||!!ticket} onChange={e=>void send('visibility',e.target.value as Visibility)}>
     <option value="private">Private</option><option value="club">Club only</option><option value="public">Public</option>
    </select></Field>
    <p className="muted">{profile.visibility==='private'?'Requires your full name and code, or your QR.':profile.visibility==='club'?'Only current clubmates can search for you.':'Others can see your first name, club and code.'}</p>
    {!ticket?<><div className="row">
     <button type="button" disabled={busy} aria-pressed={purpose==='ARCHER'} onClick={()=>setPurpose('ARCHER')}>Share profile</button>
     <button type="button" disabled={busy} aria-pressed={purpose==='CLUB'} onClick={()=>setPurpose('CLUB')}>Join a club</button>
    </div>
    {purpose==='CLUB'&&<><Field label="Bow type"><select disabled={busy} value={bow} onChange={e=>setBow(e.target.value)}>
     <option value="">Choose a bow</option>{bowChoices.map(b=><option key={b}>{b}</option>)}</select></Field>
     <p>Share only with the club you want to join. They can add you to their roster.</p></>}
    <button type="button" className="btn primary" disabled={busy||purpose==='CLUB'&&!bow} onClick={()=>void send('issue')}>{purpose==='CLUB'?'Create club code':'Show profile QR'}</button>
    </>:<div className="quick-secret stack">
     <strong>{purpose==='ARCHER'?'Add me to a practice':'Join a club'} · One use · 10 minutes</strong>
     <PrivateQr kind={purpose} token={ticket.token}/>
     {purpose==='CLUB'&&<output className="secret-output" aria-label="Club code">{ticket.token}</output>}
     <button type="button" disabled={busy} onClick={()=>void send('cancel')}>Cancel code</button>
    </div>}
   </>}
   {error&&<p role="alert">{error}</p>}
  </section>}
 </div>;
}

export function ClubCode({data,clubId,onAdded}:{data:Bootstrap;clubId:string;onAdded:()=>Promise<void>}){
 const [token,setToken]=useState(''),[preview,setPreview]=useState<{name:string;code:string}>();
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const current=useRef<AbortController|null>(null);
 useEffect(()=>()=>current.current?.abort(),[]);
 async function check(value:string,confirm=false){
  if(current.current)return;
  const controller=current.current=new AbortController();
  setBusy(true);setError('');
  try{
   const result=await accountRequest<{name:string;code:string;added?:boolean}>(data,{token:value,confirm,...confirm?{code:preview?.code}:{}},controller.signal,'/clubs/'+encodeURIComponent(clubId)+'/archer');
   if(!controller.signal.aborted){if(confirm&&result.added)await onAdded();else if(!confirm)setPreview(result);}
  }catch(e){if(!controller.signal.aborted)setError(e instanceof ApiFailure?e.message:'Check the roster before trying again.');}
  finally{current.current=null;setBusy(false);}
 }
 return <div className="stack">
  {preview?<><strong>{preview.name} · {preview.code}</strong>
   <button className="btn primary club-add" type="button" disabled={busy} onClick={()=>void check(token,true)}>Add to club</button></>:<>
   <p>Ask the archer to open My shooting → My archer code → Join a club.</p>
   <Scanner kind="CLUB" disabled={busy} onRead={value=>{setToken(value);void check(value);}}/>
   <Field label="Club code"><input type="password" autoComplete="off" value={token} maxLength={96} disabled={busy} onChange={e=>setToken(e.target.value)}/></Field>
   <button className="btn club-add" type="button" disabled={busy||!token.trim()} onClick={()=>void check(token)}>Check code</button>
  </>}
  {error&&<p role="alert">{error}</p>}
 </div>;
}
