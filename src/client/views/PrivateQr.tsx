import {useEffect,useRef,useState} from 'react';
import {ScanLine} from 'lucide-react';
import QRCode from 'qrcode';
import {qrPayload,readTicket,type QrKind} from '../../domain/archer-codes';
import './PrivateQr.css';

export function PrivateQr({kind,token}:{kind:QrKind;token:string}){
 const [image,setImage]=useState<{token:string;src:string}>();
 useEffect(()=>{
  let active=true;
  void QRCode.toDataURL(qrPayload(kind,token),{width:320,margin:4,errorCorrectionLevel:'M'})
   .then(src=>{if(active)setImage({token,src});}).catch(()=>{if(active)setImage({token,src:''});});
  return ()=>{active=false;};
 },[kind,token]);
 if(!image||image.token!==token)return <span role="status">Preparing code…</span>;
 return image.src?<img className="private-qr" alt="Single-use QR code" src={image.src}/>:<p>Use the text code below.</p>;
}

// Only an explicit tap opens the camera. Neither the pixels nor the ticket go
// to a third-party reader, a navigation URL, persistent storage or diagnostics.
export function Scanner({kind,onRead,disabled}:{kind:QrKind;onRead:(token:string)=>void;disabled?:boolean}){
 const [open,setOpen]=useState(false),[error,setError]=useState('');
 const video=useRef<HTMLVideoElement>(null),accept=useRef(onRead);
 useEffect(()=>{accept.current=onRead;},[onRead]);
 useEffect(()=>{
  if(!open||disabled)return;
  let stopped=false,stream:MediaStream|undefined,timer:number|undefined;
  const player=video.current!,canvas=document.createElement('canvas');
  const stop=()=>{
   stopped=true;window.clearTimeout(timer);stream?.getTracks().forEach(track=>track.stop());
   player.srcObject=null;canvas.width=canvas.height=0;
  };
  const cancel=()=>{stop();setOpen(false);};
  const hide=()=>{if(document.hidden)cancel();};
  async function start(){
   try{
    stream=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:'environment'}}});
    if(stopped){stop();return;}
    player.srcObject=stream;
    const [,reader]=await Promise.all([player.play(),import('jsqr')]);
    if(stopped)return;
    const ctx=canvas.getContext('2d',{willReadFrequently:true});
    if(!ctx)throw Error();
    const read=()=>{
     if(stopped)return;
     try{
      const w=player.videoWidth,h=player.videoHeight;
      if(w&&h&&player.readyState>=2){
       const scale=Math.min(1,720/Math.max(w,h));
       const width=canvas.width=Math.round(w*scale),height=canvas.height=Math.round(h*scale);
       ctx.drawImage(player,0,0,width,height);
       const result=reader.default(ctx.getImageData(0,0,width,height).data,width,height,{inversionAttempts:'dontInvert'});
       if(result){
        const value=readTicket(kind,result.data);
        if(value){cancel();accept.current(value);return;}
        setError(kind==='SHOOT'?'Scan the organizer’s shoot QR.':kind==='CARD'?'Scan the QR for one scorecard.':kind==='CLUB'?'Ask the archer to choose Join a club.':'Scan an archer’s profile QR.');
       }
      }
      timer=window.setTimeout(read,180);
     }catch{cancel();setError('Couldn’t scan. Enter the code instead.');}
    };
    read();
   }catch{if(!stopped){cancel();setError('Camera unavailable. Enter the code instead.');}}
  }
  void start();
  document.addEventListener('visibilitychange',hide);window.addEventListener('pagehide',cancel);
  return ()=>{stop();document.removeEventListener('visibilitychange',hide);window.removeEventListener('pagehide',cancel);};
 },[open,disabled,kind]);
 return <div className="scanner">
  {open&&!disabled&&<video muted playsInline ref={video} aria-label="QR scanner"/>}
  <button type="button" disabled={disabled} className="btn" onClick={()=>{setError('');setOpen(!open);}}>
   <ScanLine size={18}/>{open?'Stop scanning':'Scan QR code'}
  </button>
  {error&&<p role="status">{error}</p>}
 </div>;
}
