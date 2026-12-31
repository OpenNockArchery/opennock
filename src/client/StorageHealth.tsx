import {useEffect,useState,useSyncExternalStore} from 'react';
import {DeviceStorageHealth,type StorageProtection} from './storage-health';

const messages:Record<StorageProtection,string>={
  checking:'Checking browser storage protection…',
  persistent:'Browser storage protection is on. Clearing site data still removes records saved only on this device.',
  'best-effort':'Browser storage protection is off. This browser may remove device-only work under storage pressure. Sync when a connection is available.',
  unavailable:'This browser cannot report storage protection. Saved scores remain in its local database; sync when a connection is available.',
  unknown:'Storage protection could not be checked. This does not change saved scores or confirm their delivery. Try checking again.',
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
    <p className="hint">Use a normal browser window for offline scoring. Private browsing can discard device-only work when the private session ends.</p>
    {state.usage!==undefined&&state.quota!==undefined&&<p className="hint">Approximate site usage: {size(state.usage)} of {size(state.quota)} quota, including encrypted records and cached app assets. Quota is not reserved space.</p>}
    <div className="row">
      {state.canRequest&&state.protection!=='persistent'&&<button className="btn" disabled={state.requesting} onClick={()=>void health.request()}>Protect device storage</button>}
      <button className="btn" disabled={state.requesting} onClick={()=>void health.refresh()}>Check device storage</button>
    </div>
  </div>;
}
