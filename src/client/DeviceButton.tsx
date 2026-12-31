import {useEffect,useState} from 'react';
import {MonitorSmartphone,WifiOff} from 'lucide-react';

export const NOTICE_AFTER_MS=120_000;

/** Connectivity is advisory. Only an actual sync clears an outage. This clock
 * changes the indicator, never the retry schedule or a mark's receipt state. */
export function useDelayedNotice(since:number|null){
  const [announced,setAnnounced]=useState<number|null>(null);
  useEffect(()=>{
    if(since===null){setAnnounced(null);return;}
    let timer:number|undefined;
    const check=()=>{
      window.clearTimeout(timer);
      const remaining=since+NOTICE_AFTER_MS-Date.now();
      if(remaining<=0)setAnnounced(since);
      else timer=window.setTimeout(check,remaining);
    };
    check();
    window.addEventListener('pageshow',check);
    document.addEventListener('visibilitychange',check);
    return ()=>{
      window.clearTimeout(timer);
      window.removeEventListener('pageshow',check);
      document.removeEventListener('visibilitychange',check);
    };
  },[since]);
  return since!==null&&since===announced;
}

export function DeviceButton({since,online,signInRequired,open,toggle}:{
  since:number|null;online:boolean;signInRequired:boolean;open:boolean;toggle:()=>void;
}){
  const delayed=useDelayedNotice(since);
  const label=signInRequired?'Sign-in needed':delayed?(online?'Sync delayed':'Offline'):'';
  return <button type="button" className={'connection'+(label?' offline':'')} aria-expanded={open}
      onClick={toggle} title="Device and sync" aria-label={label?'Device and sync, '+label:'Device and sync'}>
    {delayed&&!signInRequired?<WifiOff aria-hidden="true" size={17}/>:<MonitorSmartphone aria-hidden="true" size={18}/>}
    <span role="status">{label}</span>
  </button>;
}
