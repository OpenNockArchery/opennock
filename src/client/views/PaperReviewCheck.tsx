import {useEffect,useRef,useState,type ReactNode} from 'react';
import type {ScoreEnd} from '../../domain/types';
import {paperCheckCurrent} from '../../domain/paper-check';
import {ApiFailure,post} from '../api';
import {checkInput,type CheckInput} from '../paper-card-review';
import {dateTime,id} from './shared';

type CheckProps={
 ready:boolean;busy:boolean;onBusy:(value:boolean)=>void;
 refresh:()=>Promise<void>;onChanged?:()=>void;onPending?:(value:boolean)=>void;
};
type Props=CheckProps&{
 paper:ScoreEnd;other:ScoreEnd;evidenceVersion?:number;draftSlot?:string;changed:boolean;
};
type ActionProps=CheckProps&{inputs:CheckInput[];title:string;label:string;children?:ReactNode};
type Status='idle'|'sending'|'retry'|'changed'|'refresh'|'refreshing'|'tooLarge';

export function CheckAction(props:ActionProps){
 return <Submission key={JSON.stringify(props.inputs)} {...props}/>;
}

/** Retry the exact command(s) for these score revisions and page. Only the
 * refreshed authorized snapshot can show a completed check. */
function Submission({ready,busy,onBusy,refresh,onChanged,onPending,inputs,title,label,children}:ActionProps){
 const [checks]=useState(()=>inputs.map(input=>({...input,id:id()})));
 const [status,setStatus]=useState<Status>('idle');
 const submitting=useRef(false);
 const refreshOnly=status==='changed'||status==='refresh'||status==='refreshing';
 const disabled=busy||status==='tooLarge'||!refreshOnly&&(!ready||!checks.length);
 const pending=refreshOnly||status==='retry';
 useEffect(()=>{
  onPending?.(pending);
  return ()=>onPending?.(false);
 },[pending,onPending]);
 async function confirm(refreshFirst=false){
  if(submitting.current||(refreshFirst?busy:disabled))return;
  submitting.current=true;onBusy(true);
  try{
   if(!refreshOnly&&!refreshFirst){
    setStatus('sending');
    try{
     if(checks.length===1)await post('/api/paper-checks',checks[0]);
     else await post('/api/paper-card-checks',{checks});
    }catch(error){
     if(error instanceof ApiFailure&&[400,401,403,404,409].includes(error.status)){
      setStatus('changed');onChanged?.();
     }else if(error instanceof ApiFailure&&error.status===413&&checks.length>1)setStatus('tooLarge');
     else setStatus('retry');
     return;
    }
   }
   setStatus('refreshing');
   try{
    await refresh();
    setStatus(refreshFirst||status==='changed'?'idle':'refresh');
   }catch{setStatus(refreshFirst?'retry':status==='changed'?'changed':'refresh');}
  }finally{submitting.current=false;onBusy(false);}
 }
 return <section className="paper-check" aria-label="Paper check">
  <div>
   <strong>{title}</strong>
   {status==='retry'?<p role="alert">Couldn’t confirm the check. Try again.</p>:
    status==='changed'?<p role="alert">The scores or your access changed. Refresh before checking again.</p>:
    status==='refresh'?<p role="alert">Refresh to see whether the check was saved.</p>:
    status==='tooLarge'?<p role="alert">Select fewer ends and try again.</p>:children}
  </div>
  {onPending&&status==='retry'&&<button type="button" className="btn" disabled={busy} onClick={()=>void confirm(true)}>Refresh scores</button>}
  <button type="button" className="btn primary" disabled={disabled} onClick={()=>void confirm()}>
   {status==='sending'?'Checking…':status==='refreshing'?'Refreshing…':refreshOnly?'Refresh scores':status==='retry'?'Retry paper check':label}
  </button>
 </section>;
}

export function PaperReviewCheck({paper,other,evidenceVersion,ready,draftSlot,changed,...rest}:Props){
 const stamp=paper.paperCheck;
 if(stamp&&paperCheckCurrent(paper,other))return <section className="paper-check checked" aria-label="Paper check">
  <strong>Paper checked by {stamp.checkerName}</strong><time dateTime={stamp.at}>{dateTime(stamp.at)}</time>
 </section>;
 if(!paper.canCheckPaper)return null;
 return <CheckAction {...rest} ready={ready&&!draftSlot} inputs={evidenceVersion?[checkInput(paper,other,evidenceVersion)]:[]}
  title="Paper check pending" label="Confirm paper check">
  {draftSlot?<p>Finish or discard the correction on record {draftSlot} first.</p>:
   (changed||stamp)&&<p>The records changed. Check the card again.</p>}
 </CheckAction>;
}
