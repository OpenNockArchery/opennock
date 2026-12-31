import {useEffect,useState} from 'react';
import type {Bootstrap} from '../../domain/types';
import {currentCoachingRoster,type CoachingRoster} from '../../domain/cohorts';
import {api} from '../api';
import {checkedClubList,type ClubList} from '../club-commands';

type Choice=ClubList['clubs'][number]['club'];
type Directory={key:string;clubs:Choice[];error?:boolean};
type Selection={key:string;roster?:CoachingRoster;error?:string};

// A draft may remember a chosen club ID. Roster data stays in memory and is
// valid only for this account and exactly the same received score snapshot.
export function useTrackerClubs(data:Bootstrap,clubId:string|undefined){
 const enabled=data.hasClubAccess&&data.user.roles.some(role=>role==='coach'||role==='admin');
 const scope=JSON.stringify([data.siteId,data.generation,data.user.id,data.user.roles]);
 const [online,setOnline]=useState(()=>navigator.onLine);
 const [request,setRequest]=useState(0);
 const [directory,setDirectory]=useState<Directory>();
 const [selection,setSelection]=useState<Selection>();
 const retry=()=>setRequest(n=>n+1);
 const key=JSON.stringify([scope,clubId,data.revision,request]);
 useEffect(()=>{
  const resume=()=>{setOnline(navigator.onLine);retry();};
  const offline=()=>{setOnline(false);setDirectory(undefined);setSelection(undefined);};
  const visibility=()=>{if(!document.hidden)resume();};
  window.addEventListener('online',resume);
  window.addEventListener('offline',offline);
  document.addEventListener('visibilitychange',visibility);
  return ()=>{
   window.removeEventListener('online',resume);
   window.removeEventListener('offline',offline);
   document.removeEventListener('visibilitychange',visibility);
  };
 },[]);
 useEffect(()=>{
  if(!enabled||!online){setDirectory(undefined);return;}
  const controller=new AbortController(),{signal}=controller;
  void api('/clubs',{signal}).then(reply=>{
   if(signal.aborted)return;
   const list=checkedClubList(reply,data);
   setDirectory({key:scope,clubs:list.clubs.filter(row=>row.actions.includes('roster')).map(row=>row.club)});
  }).catch(()=>{if(!signal.aborted)setDirectory({key:scope,clubs:[],error:true});});
  return ()=>controller.abort();
 },[enabled,scope,data.revision,request,online]);
 useEffect(()=>{
  if(!clubId||!enabled||!online){setSelection(undefined);return;}
  const controller=new AbortController(),{signal}=controller;
  let timer:ReturnType<typeof setTimeout>|undefined;
  void api<CoachingRoster>('/coaching/club-roster?clubId='+encodeURIComponent(clubId),{signal}).then(roster=>{
   if(signal.aborted)return;
   if(!currentCoachingRoster(roster,data,clubId,Date.now()))throw Error();
   setSelection({key,roster});
   if(roster.expiresAt)timer=setTimeout(retry,Math.min(2_147_483_647,Math.max(0,Date.parse(roster.expiresAt)-Date.now())));
  }).catch(error=>{
   if(signal.aborted)return;
   setSelection({key,error:error?.status===413?'This club has more than 500 archers. Choose a coaching team or individual archers.':'Club roster unavailable. Check your access or try again.'});
  });
  return ()=>{controller.abort();clearTimeout(timer);};
 },[key,enabled,online]);
 const catalog=enabled&&online&&directory?.key===scope?directory:undefined;
 const result=enabled&&online&&selection?.key===key?selection:undefined;
 const message=clubId?(!online?'Reconnect to check club membership for these rounds.':!enabled?'Club roster access is required.':result?.error):undefined;
 return {clubs:catalog?.clubs??[],directoryError:catalog?.error,roster:result?.roster,message,retry};
}
