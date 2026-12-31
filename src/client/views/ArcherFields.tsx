import {useState} from 'react';
import type {Person,User} from '../../domain/types';
import {Field} from './shared';
import {bowChoices} from '../../domain/bows';
import './ArcherFields.css';

type Selection='bowTypes'|'guardianIds'|'coachIds';
type Props={
 archer:Person;
 accounts:User[];
 directory:'loading'|'ready'|'failed';
 changeName:(value:string)=>void;
 change:(key:Selection,value:string[])=>void;
};

function Accounts({label,hint,options,selected,status,change}:{label:string;hint:string;options:User[];
 selected:string[];status:Props['directory'];change:(ids:string[])=>void}){
 const [filter,setFilter]=useState('');
 const query=filter.trim().toLocaleLowerCase();
 const matches=options.filter(u=>selected.includes(u.id)||[u.name,u.email].some(v=>v.toLocaleLowerCase().includes(query)));
 const unavailable=selected.filter(id=>!options.some(u=>u.id===id));
 const chosen=matches.filter(u=>selected.includes(u.id));
 const others=matches.filter(u=>!selected.includes(u.id));
 return <fieldset className="person-accounts">
  <legend>{label}</legend>
  <p className="muted">{hint}</p>
  {status!=='ready'?<p role="status">{status==='loading'?'Loading accounts…':'Connect and reopen this form to change access.'}</p>:<>
   {options.length>6&&<input type="search" aria-label={'Find '+label.toLocaleLowerCase()} placeholder="Search by name or email" value={filter} onChange={e=>setFilter(e.target.value)} onKeyDown={e=>{if(e.key==='Enter')e.preventDefault();}}/>}
   {!options.length?<p className="muted">{label==='Coaches'?'No coaches have joined yet.':'Invite an adult first.'}</p>
    :!matches.length&&<p>No matching accounts.</p>}
   <div className="person-choices">
    {[...chosen,...others.slice(0,20)].map(user=><label key={user.id}>
     <input type="checkbox" checked={selected.includes(user.id)} onChange={e=>change(e.target.checked?[...selected,user.id]:selected.filter(id=>id!==user.id))}/>
     <span>{user.name}<small>{user.email}</small></span>
    </label>)}
   </div>
   {others.length>20&&<p className="muted">Showing the first 20 matches. Search to narrow the list.</p>}
   {!!unavailable.length&&<p className="notice">{unavailable.length} unavailable {unavailable.length===1?'account is':'accounts are'} still linked.
    <button type="button" className="score-link" onClick={()=>change(selected.filter(id=>!unavailable.includes(id)))}>Remove unavailable links</button>
   </p>}
  </>}
 </fieldset>;
}

export function ArcherFields({archer,accounts,directory,change,changeName}:Props){
 const count=archer.guardianIds.length+archer.coachIds.length;
 return <div className="stack archer-fields">
  <Field label="Full name"><input required maxLength={200} autoComplete="off" value={archer.name} onChange={e=>changeName(e.target.value)}/></Field>
  <fieldset className="person-bows">
   <legend>Bow types</legend>
   <p className="muted">Choose all the bows this archer shoots.</p>
   <div className="person-choices">
    {[...new Set([...bowChoices,...archer.bowTypes])].map(bow=><label key={bow}>
     <input type="checkbox" checked={archer.bowTypes.includes(bow)} onChange={e=>change('bowTypes',e.target.checked?[...archer.bowTypes,bow]:archer.bowTypes.filter(b=>b!==bow))}/>
     {bow}
    </label>)}
   </div>
  </fieldset>
  <details className="person-access">
   <summary>Account access{count?' ('+count+')':' · optional'}</summary>
   <Accounts label="Archer or guardian" hint="Choose the accounts allowed to follow this archer’s club scores and progress."
    options={accounts} selected={archer.guardianIds} status={directory} change={ids=>change('guardianIds',ids)}/>
   <Accounts label="Coaches" hint="Choose who can coach this archer. Private practices stay private."
    options={accounts.filter(u=>u.roles.includes('coach'))} selected={archer.coachIds} status={directory} change={ids=>change('coachIds',ids)}/>
  </details>
 </div>;
}
