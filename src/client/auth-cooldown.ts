import {useEffect,useRef,useState} from 'react';
import {ServerCooldown} from './api';

/** A displayed countdown never overrides the absolute server deadline. Local
 * vault unlock remains separate and does not depend on online admission. */
export function useAuthCooldown(){
  const gate=useRef(new ServerCooldown()),[seconds,setSeconds]=useState(0);
  const update=()=>setSeconds(Math.ceil(gate.current.remaining()/1000));
  useEffect(()=>{
    if(!seconds)return;
    const timer=setInterval(update,250);
    return()=>clearInterval(timer);
  },[seconds>0]);
  return {seconds,ready:()=>gate.current.remaining()===0,failed:(error:unknown)=>{gate.current.failed(error);update();}};
}
