import {useEffect,useRef,useState} from 'react';
import type {Bootstrap} from '../../domain/types';
import type {LiveField,LiveRow} from '../../domain/live-event';
import {api,ApiFailure,ServerCooldown} from '../api';

export const livePath=(eventId:string)=>'/event-management/'+encodeURIComponent(eventId)+'/live';
type Selection={roundId:string;entryId:string};
type Unchanged=Pick<LiveField,'siteId'|'generation'|'eventId'|'revision'>&{unchanged:true};
type Anchor={key:string;offset:number};
const fingerprint=(row:LiveRow)=>JSON.stringify(row);
const delay=6000;
export function useLiveEvent(data:Bootstrap,eventId:string,onDenied:()=>void,initialRound=''){
 const [choice,select]=useState<Selection>({roundId:initialRound,entryId:''});
 const [field,setField]=useState<LiveField>();
 const [updated,updateTime]=useState(0),[failedSince,failed]=useState(0);
 const [changes,highlight]=useState<string[]>([]),[message,announce]=useState('');
 const [error,setError]=useState(''),[busy,setBusy]=useState(false);
 const cooldown=useRef(new ServerCooldown()),deny=useRef(onDenied),wake=useRef(()=>{});
 const body=useRef<HTMLDivElement>(null),anchor=useRef<Anchor[]|null>(null);
 deny.current=onDenied;
 const {roundId,entryId}=choice;
 useEffect(()=>{
  let cancelled=false,inFlight=false,last:LiveField|undefined,timer:number,fade:number;
  const controller=new AbortController();
  function retry(after:number){window.clearTimeout(timer);timer=window.setTimeout(load,after);}
  async function load(){
   if(cancelled||inFlight||document.hidden)return;
   if(cooldown.current.remaining()){retry(cooldown.current.remaining());return;}
   inFlight=true;
   if(!last)setBusy(true);
   try{
    const query=new URLSearchParams();
    if(roundId||last)query.set('roundId',roundId||last!.roundId);
    if(entryId)query.set('entryId',entryId);
    if(last)query.set('since',String(last.revision));
    const result=await api<LiveField|Unchanged>(livePath(eventId)+'?'+query,{signal:controller.signal,timeoutMs:12000,cache:'no-store'});
    if(cancelled)return;
    if(result.siteId!==data.siteId||result.generation!==data.generation||result.eventId!==eventId||
      result.revision<(last?.revision??0)||('unchanged' in result?result.revision!==last?.revision:
      roundId&&result.roundId!==roundId||result.selected&&result.selected.id!==entryId)){
     cancelled=true;setField(undefined);deny.current();return;
    }
    if(!('unchanged' in result)){
     const previous=last;
     if(previous){
      const oldRows=new Map(previous.rows.map(row=>[row.id,fingerprint(row)]));
      const edited=result.rows.filter(row=>oldRows.get(row.id)!==fingerprint(row)).map(row=>row.id);
      const removed=previous.rows.length+result.rows.filter(r=>!oldRows.has(r.id)).length-result.rows.length;
      if(edited.length||removed){
       window.clearTimeout(fade);highlight(edited);
       const n=edited.length+removed;
       announce(n===1?'1 entry changed':n+' entries changed');
       fade=window.setTimeout(()=>{highlight([]);announce('');},3500);
       const container=body.current;
       if(container&&container.scrollTop>0){
        const box=container.getBoundingClientRect();
        const edge=Math.max(box.top,container.querySelector('thead th')?.getBoundingClientRect().bottom??0);
        // Keep the next visible row as a fallback when a status change
        // removes the top row from a filtered list.
        const visible:Anchor[]=[];
        for(const row of container.querySelectorAll<HTMLElement>('[data-live-entry]')){
         const rect=row.getBoundingClientRect();
         if(rect.top>=box.bottom)break;
         if(rect.bottom>edge)visible.push({key:row.dataset.liveEntry!,offset:rect.top-box.top});
        }
        anchor.current=visible;
       }
      }
     }
     last=result;setField(result);
    }
    failed(0);setError('');updateTime(Date.now());retry(delay);
   }catch(cause){
    if(cancelled)return;
    if(cause instanceof ApiFailure&&[401,403,404].includes(cause.status)){
     cancelled=true;setField(undefined);deny.current();return;
    }
    cooldown.current.failed(cause);
    failed(since=>since||Date.now());
    setError(cause instanceof ApiFailure&&cause.status===413?'This round is too large to display.':'Couldn’t update live scores.');
    retry(Math.max(cooldown.current.remaining(),cause instanceof ApiFailure&&cause.status===409?1000:delay));
   }finally{inFlight=false;if(!cancelled)setBusy(false);}
  }
  const refresh=()=>void load();
  wake.current=refresh;
  anchor.current=null;highlight([]);announce('');setError('');void load();
  window.addEventListener('online',refresh);document.addEventListener('visibilitychange',refresh);
  return ()=>{
   cancelled=true;controller.abort();window.clearTimeout(timer);window.clearTimeout(fade);
   window.removeEventListener('online',refresh);document.removeEventListener('visibilitychange',refresh);
  };
 },[data.siteId,data.generation,data.user.id,eventId,roundId,entryId]);
 useEffect(()=>{if(data.revision>(field?.revision??-1))wake.current();},[data.revision]);
 return {field,updated,failedSince,error,busy,body,anchor,changes,message,choice,refreshField:()=>wake.current(),
  openEntry:(id:string)=>select({roundId:field?.roundId??roundId,entryId:id}),
  chooseRound:(id:string)=>{setField(undefined);select({roundId:id,entryId:''});}
 };
}
