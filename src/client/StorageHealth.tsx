import {useEffect,useState,useSyncExternalStore} from 'react';
import {DeviceStorageHealth,type StorageProtection} from './storage-health';

const messages:Record<StorageProtection,string>={
  checking:'Checking browser storage protection…',
  persistent:'This browser won’t delete saved work on its own. Clearing its data deletes anything not sent yet.',
  'best-effort':'If this device runs low on space, the browser may delete work you haven’t sent. Go online to send it.',
  unavailable:'We can’t tell if this browser protects saved work. Go online to send it.',
  unknown:'Couldn’t check this browser’s storage. Try again.',
};
const size=(bytes:number)=>bytes<1024*1024?`${Math.ceil(bytes/1024)} KB`:`${(bytes/(1024*1024)).toFixed(1)} MB`;

export function StorageHealth(){
  const [health]=useState(()=>new DeviceStorageHealth(navigator.storage));
  const state=useSyncExternalStore(health.subscribe,health.snapshot);
  useEffect(()=>{
    const refresh=()=>{if(document.visibilityState==='visible')void health.refresh();};
    refresh();window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',refresh);
    return()=>{window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',refresh);};
  },[health]);
  return <div className="stack">
    <p role="status" aria-label="Device storage protection">{state.requesting?'Requesting browser storage protection…':messages[state.protection]}</p>
    <p className="hint">Don’t score in a private window. Closing it can delete scores you haven’t sent.</p>
    {state.usage!==undefined&&state.quota!==undefined&&<p className="hint">Storage used: about {size(state.usage)} of {size(state.quota)}.</p>}
    <div className="row">
      {state.canRequest&&state.protection!=='persistent'&&<button className="btn" disabled={state.requesting} onClick={()=>void health.request()}>Protect device storage</button>}
      <button className="btn" disabled={state.requesting} onClick={()=>void health.refresh()}>Check device storage</button>
    </div>
  </div>;
}
