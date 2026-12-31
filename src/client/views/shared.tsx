import type {PendingRound} from '../review-access';
import {useLayoutEffect,useRef,useState} from 'react';
import type {ReactNode} from 'react';
import type {Bootstrap} from '../../domain/types';
export type ViewProps = {data:Bootstrap;refresh:()=>Promise<void>;pendingRounds?:readonly PendingRound[]};
export function useAction(refresh?:()=>Promise<void>) {
 const [busy,setBusy]=useState(false),[error,setError]=useState(''),[message,setMessage]=useState('');
 async function run(fn:()=>Promise<unknown>, success='Saved.') {setBusy(true);setError('');setMessage('');try {await fn();if(refresh)await refresh();setMessage(success);}catch(e){setError(e instanceof Error?e.message:String(e));}finally{setBusy(false);}}
 return {busy,error,message,run,setError,setMessage};
}
export function Feedback({action}:{action:ReturnType<typeof useAction>}) {return <>{action.error&&<p role="alert" className="error">{action.error}</p>}{action.message&&<p role="status" className="notice">{action.message}</p>}</>;}
export function Field({label,children}:{label:string;children:ReactNode}) {return <label className="field"><span>{label}</span>{children}</label>;}
/** Shows a choice in full under its select when the closed select cuts it off. Screen readers already get the whole value. */
export function FullChoice({text}:{text:string}) {
 const mark=useRef<HTMLElement>(null),[cut,setCut]=useState(false);
 useLayoutEffect(()=>{
  const select=mark.current?.parentElement?.querySelector<HTMLElement>('select'),context=document.createElement('canvas').getContext('2d');
  if(!select||!context)return;
  const measure=()=>{
   if(!select.clientWidth)return;
   const style=getComputedStyle(select);
   // Safari can leave the combined font value empty.
   context.font=[style.fontStyle,style.fontWeight,style.fontSize,style.fontFamily].join(' ');
   // The browser's arrow takes up to 24px.
   setCut(context.measureText(text).width>select.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight)-24);
  };
  measure();
  const watch=new ResizeObserver(measure);watch.observe(select);return ()=>watch.disconnect();
 },[text]);
 return <small ref={mark} aria-hidden="true" className="full-choice">{cut&&text}</small>;
}
export function Empty({children}:{children:ReactNode}) {return <p className="muted">{children}</p>;}
export function dateTime(value:string|null|undefined) {return value?new Date(value).toLocaleString():'Not available';}
export function download(name:string,content:string,mime='application/json') {const url=URL.createObjectURL(new Blob([content],{type:mime}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
export const id=()=>crypto.randomUUID();
