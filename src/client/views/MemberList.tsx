import {useCallback,useEffect,useRef,useState} from 'react';
import type {FormEvent} from 'react';
import type {Role} from '../../domain/types';
import type {ClubMember} from '../../server/members';
import {api,ApiFailure,post} from '../api';
import {when} from '../PasswordReset';

export const roleNames:readonly [Role,string][]=[['scorer','Scorer'],['coach','Coach'],['participant','Archer or guardian'],['admin','Club admin']];
const described=(roles:readonly Role[])=>roleNames.filter(([role])=>roles.includes(role)).map(([,name])=>name).join(', ');
const scores=(roles:readonly Role[])=>roles.includes('scorer')||roles.includes('admin');
type Password={id:string;link:{id:string;expiresAt:string}|null;resetAt:string|null};
type List={owner:boolean;members:ClubMember[];passwords:Map<string,Password>};
type Open={kind:'roles'|'remove';member:ClubMember;roles:Role[]};
type Result={text:string;failed?:boolean};

/** Everyone who can sign in, what they can do, and the club owner's password links. */
export function MemberList({refresh,onCancelled}:{refresh:()=>Promise<void>;onCancelled:()=>void}){
 const [list,setList]=useState<List|null>(null),[open,setOpen]=useState<Open|null>(null),[made,setMade]=useState<{member:ClubMember;url:string;expiresAt:string}|null>(null);
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[result,setResult]=useState<Result|null>(null);
 const field=useRef<HTMLInputElement>(null),heading=useRef<HTMLHeadingElement>(null),outcome=useRef<HTMLParagraphElement>(null),opener=useRef<string|null>(null),section=useRef<HTMLElement>(null);
 const load=useCallback(async()=>{
  const {owner,members}=await api<{owner:boolean;members:ClubMember[]}>('/admin/members');
  const passwords=owner?(await api<{members:Password[]}>('/admin/password-resets')).members:[];
  setList({owner,members,passwords:new Map(passwords.map(item=>[item.id,item]))});
 },[]);
 useEffect(()=>{void load().catch(cause=>setResult({text:(cause as Error).message,failed:true}));},[load]);
 useEffect(()=>{if(made)field.current?.focus();},[made]);
 // Follow the change on screen: into the panel, back to its button, or to what happened.
 useEffect(()=>{
  if(open)heading.current?.focus();
  else if(opener.current){section.current?.querySelector<HTMLElement>(`[data-opener="${CSS.escape(opener.current)}"]`)?.focus();opener.current=null;}
 },[open?.kind,open?.member.id]);
 useEffect(()=>{if(result&&!made)outcome.current?.focus();},[result]);
 function show(kind:Open['kind'],member:ClubMember){setError('');setResult(null);setMade(null);setOpen({kind,member,roles:[...member.roles]});}
 function cancel(){opener.current=open!.kind+open!.member.id;setError('');setOpen(null);}
 async function change(member:ClubMember,body:{action:'roles';roles:Role[]}|{action:'remove'|'restore'},done:string){
  if(busy)return;setBusy(true);setError('');setResult(null);
  try{
   const {endedAssignments:ended}=await post<{endedAssignments:number}>('/admin/members/'+encodeURIComponent(member.id),{...body,expectedVersion:member.version});
   await load().catch(()=>{});
   setOpen(null);setResult({text:done+(ended?` ${ended} scoring ${ended===1?'assignment':'assignments'} ended.`:'')});
   if(member.roles.includes('admin')&&body.action!=='restore')onCancelled();
   void refresh().catch(()=>{});
  }catch(cause){
   const text=(cause as Error).message;
   // A clear refusal means the list is out of date. Otherwise keep the choices, so trying again sends the same change.
   if(cause instanceof ApiFailure&&[403,404,409].includes(cause.status)){await load().catch(()=>{});setOpen(null);setResult({text,failed:true});}
   else if(body.action==='restore')setResult({text,failed:true});
   else setError(text);
  }finally{setBusy(false);}
 }
 async function password(action:()=>Promise<void>){
  setBusy(true);setError('');setResult(null);setOpen(null);
  try{await action();}catch(cause){setResult({text:(cause as Error).message,failed:true});}
  await load().catch(()=>{});setBusy(false);
 }
 const makeLink=(member:ClubMember)=>password(async()=>{
  setMade(null);
  const {url,expiresAt}=await post<{url:string;expiresAt:string}>('/admin/password-resets',{userId:member.id});
  setMade({member,url,expiresAt});
 });
 const endLink=(id:string)=>password(async()=>{
  await post('/admin/password-resets/'+encodeURIComponent(id)+'/revoke',{});
  setMade(null);setResult({text:'Link turned off.'});
 });
 async function copy(){
  try{await navigator.clipboard.writeText(made!.url);setResult({text:'Link copied.'});}
  catch{field.current?.select();setResult({text:'Couldn’t copy. Copy the selected link instead.'});}
 }
 function save(event:FormEvent){
  event.preventDefault();
  void change(open!.member,{action:'roles',roles:open!.roles},`Access saved for ${open!.member.name}.`);
 }
 function panel({kind,member,roles}:Open){
  const title=<h3 id="member-change" ref={heading} tabIndex={-1}>{kind==='remove'?`Remove ${member.name}?`:`Change access for ${member.name}`}</h3>;
  const invitations=member.roles.includes('admin')&&(kind==='remove'||!roles.includes('admin'))&&<p>Invitations they made that nobody has used yet will be cancelled.</p>;
  const problem=error&&<p role="alert" className="notice error">{error}</p>;
  if(kind==='remove')return <div role="group" aria-labelledby="member-change">{title}
   <p>They’ll be signed out and can’t sign in again. Their scores stay in the club’s records. You can restore their access later.</p>
   <p>Any scores they haven’t sent yet stay on their device.</p>{invitations}{problem}
   <div className="row"><button className="btn danger" type="button" disabled={busy} onClick={()=>void change(member,{action:'remove'},`${member.name} was removed.`)}>{busy?'Removing…':'Remove member'}</button>
    <button className="btn" type="button" disabled={busy} onClick={cancel}>Cancel</button></div></div>;
  const same=roles.length===member.roles.length&&roles.every(role=>member.roles.includes(role));
  return <form aria-labelledby="member-change" onSubmit={save}>{title}
   <fieldset disabled={busy}><legend>What they can do</legend>{roleNames.filter(([role])=>role!=='admin'||list!.owner).map(([role,name])=><label key={role}>
    <input type="checkbox" checked={roles.includes(role)} onChange={e=>setOpen({kind,member,roles:e.target.checked?[...roles,role]:roles.filter(value=>value!==role)})}/>{name}</label>)}</fieldset>
   <div role="status">{!roles.length?<p>Choose at least one, or cancel and remove them instead.</p>:<>
    {roles.includes('admin')&&!member.roles.includes('admin')&&<p>Club admins can manage members, events and everyone’s scores.</p>}
    {scores(member.roles)&&!scores(roles)&&<p>Their scoring assignments will end. Scores already sent stay. An organizer will need to review any scores still on their device.</p>}
    {invitations}</>}</div>
   <p className="muted">This applies straight away. Permissions for one club or event are set separately.</p>{problem}
   <div className="row"><button className="btn primary" disabled={busy||same||!roles.length}>{busy?'Saving…':'Save access'}</button>
    <button className="btn" type="button" disabled={busy} onClick={cancel}>Cancel</button></div></form>;
 }
 function row(member:ClubMember){
  const saved=list!.passwords.get(member.id),current=open?.member.id===member.id&&open;
  const note=member.owner?(member.self?'Club owner · You':'Club owner'):member.self?'You':'';
  return <li key={member.id} className="notice">
   <div className="member-about"><strong>{member.name}</strong><span>{member.email}</span><span>{described(member.roles)}</span>{note&&<small className="muted">{note}</small>}
    {saved?.link?<small className="muted">Link open until {when(saved.link.expiresAt)}</small>:saved?.resetAt&&<small className="muted">Password reset {when(saved.resetAt)}</small>}</div>
   {current?panel(current):(member.canChange||saved)&&<div className="row">
    {member.canChange&&(member.active?<>
     <button className="btn" type="button" disabled={busy} data-opener={'roles'+member.id} aria-label={'Change access for '+member.name} onClick={()=>show('roles',member)}>Change access</button>
     <button className="btn" type="button" disabled={busy} data-opener={'remove'+member.id} aria-label={'Remove '+member.name} onClick={()=>show('remove',member)}>Remove</button>
    </>:<button className="btn" type="button" disabled={busy} aria-label={'Restore access for '+member.name} onClick={()=>void change(member,{action:'restore'},`${member.name} can sign in again.`)}>Restore access</button>)}
    {saved&&<button className="btn" type="button" disabled={busy} aria-label={(saved.link?'Make a new link for ':'Make reset link for ')+member.name} onClick={()=>void makeLink(member)}>{saved.link?'New link':'Make reset link'}</button>}
    {saved?.link&&<button className="btn" type="button" disabled={busy} aria-label={'Turn off link for '+member.name} onClick={()=>void endLink(saved.link!.id)}>Turn off link</button>}</div>}
   {made?.member.id===member.id&&<div role="group" aria-label="New reset link"><p><strong>Link for {member.name}</strong></p>
    <label className="field">Reset link<input ref={field} readOnly value={made.url} onFocus={e=>e.target.select()}/></label>
    <p>Works once, until {when(made.expiresAt)}. You won’t see it again after you leave this page.</p>
    <div className="row"><button className="btn primary" type="button" onClick={()=>void copy()}>Copy</button><button className="btn" type="button" onClick={()=>{setMade(null);setResult(null);}}>Done</button></div>
    {result&&<p role="status">{result.text}</p>}</div>}
  </li>;
 }
 const removed=list?.members.filter(member=>!member.active)??[];
 return <section ref={section} className="panel stack" aria-labelledby="club-members"><h2 id="club-members">Members</h2>
  <p className="muted">Change what someone can do, or remove them. Their past scores always stay.</p>
  {list&&<p className="muted">{list.owner?'If someone forgets their password, make a reset link. Check who you’re giving it to: anyone with the link can use it.':'Only the club owner can change club admins or reset a member’s password.'}</p>}
  {result&&!made&&<p ref={outcome} tabIndex={-1} role={result.failed?'alert':'status'} className={'member-result notice'+(result.failed?' error':'')}>{result.text}</p>}
  {!list?!result&&<p className="muted">Loading members…</p>:<>
   <ul className="member-list" aria-label="Current members">{list.members.filter(member=>member.active).map(row)}</ul>
   {!!removed.length&&<><h3>Removed members</h3><p className="muted">They can’t sign in. Restoring gives back the access they had before.</p><ul className="member-list" aria-label="Removed members">{removed.map(row)}</ul></>}
  </>}
 </section>;
}
