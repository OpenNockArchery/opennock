import {useState} from 'react';
import type {LocalState,Vault} from './persistence';
import {pendingOrderSettings,retryOrderSetting} from './order-settings';

export function PendingOrderSettings({state,vault,canRetry=false}:{state:LocalState;vault?:Vault;canRetry?:boolean}){
 const [error,setError]=useState(''),[retrying,setRetrying]=useState<string>();
 const items=pendingOrderSettings(state);
 async function retry(id:string){
  if(!vault)return;setRetrying(id);setError('');
  try{await retryOrderSetting(vault,id);}catch(error){setError(error instanceof Error?error.message:'The setting could not be retried.');}finally{setRetrying(undefined);}
 }
 if(!items.length)return null;
 return <section className="stack" aria-label="Shooting order settings awaiting receipt"><h3>Shooting order settings</h3>
  {items.map(item=><article className="panel stack" key={item.command.commandId}>
   <h4>{state.bootstrap.entries.find(entry=>entry.id===item.scope.entryId)?.name??'Archer setting'}</h4>
   <p>{item.command.round?`From end ${item.command.round.firstEnd}`:'Future rounds'} · {(item.command.round??item.command.preference)?.enabled?'Shooting order recorded':'Shooting order unknown'}</p>
   <p>{item.reason??'Waiting to send. Scores retain the setting used when they were entered.'}</p>
   {vault&&canRetry&&item.status!=='pending'&&<button type="button" className="btn" disabled={!!retrying} onClick={()=>void retry(item.command.commandId)}>Retry setting</button>}
   <details><summary>Original saved setting</summary><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',fontSize:'.8rem'}}>{JSON.stringify({command:item.command,scope:item.scope,actorId:item.actorId,submittedAt:item.submittedAt,dependencies:item.dependencies},null,2)}</pre></details>
  </article>)}
  {error&&<p className="notice error" role="alert">{error}</p>}
 </section>;
}
