import {useEffect,useState} from 'react';
import QRCode from 'qrcode';
import {audienceUrl,downloadBytes,spectatorHandout} from '../audience-handout';
import type {HoldNotice} from '../../domain/event-hold';
import {Feedback,Field,useAction} from './shared';
import './AudienceShare.css';

function CopyLink({url}:{url:string}){
 const [message,setMessage]=useState('');
 async function copy(){
  try{await navigator.clipboard.writeText(url);setMessage('Link copied.');}
  catch{setMessage('Select the link above and copy it.');}
 }
 return <div className="row"><button type="button" className="btn" onClick={()=>void copy()}>Copy link</button>
  {message&&<span role="status">{message}</span>}
 </div>;
}

/** The current link, its QR code and the printable handout. Changing the link belongs to the caller. */
export function AudienceShare({audience,token,event,identity,live,published}:{audience:'spectator'|'venue';token:string;
 event:{name:string;date:string;status:string;hold?:HoldNotice};identity:'names'|'numbers';live:boolean;published:boolean}){
 const url=audienceUrl(location.origin,token,audience);
 const [qr,setQr]=useState({url:'',image:''}),[message,setMessage]=useState(''),action=useAction();
 useEffect(()=>{
  let active=true;
  void QRCode.toDataURL(url,{width:320,margin:4}).then(image=>{if(active)setQr({url,image});})
   .catch(()=>{if(active)setMessage('The QR image could not be generated. The readable link remains available.');});
  return()=>{active=false;};
 },[url]);
 const image=qr.url===url?qr.image:'';
 async function pdf(){
  const result=await spectatorHandout({name:event.name,date:event.date,status:event.status,hold:event.hold,url});
  downloadBytes('open-nock-spectator-handout.pdf',result.bytes,'application/pdf');
 }
 function saveQr(){
  const link=document.createElement('a');
  link.href=image;link.download='open-nock-spectator-qr.png';link.click();
 }
 return <>
  <a href={url} target="_blank" rel="noreferrer">Open {audience} results</a>
  <Field label={`${audience} link`}><input readOnly value={url} onFocus={event=>event.target.select()}/></Field>
  <CopyLink key={url} url={url}/>
  {image&&<img width={180} height={180} src={image} alt={`QR code for the ${audience} results link`}/>}
  <p className="muted">{identity==='numbers'?'Archer numbers':'Names'} · {live?'Live scores':published?'Published scores only':'Scores hidden'}</p>
  {audience==='spectator'&&<div className="row">
   <button type="button" className="btn" disabled={action.busy} onClick={()=>void action.run(pdf,'Spectator handout downloaded.')}>Download spectator handout PDF</button>
   <button type="button" className="btn" disabled={!image} onClick={saveQr}>Download spectator QR</button>
  </div>}
  {message&&<p role="status">{message}</p>}
  <Feedback action={action}/>
 </>;
}
