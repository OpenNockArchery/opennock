import type {HoldNotice} from '../domain/event-hold';
import {eventStanding,eventWhen} from './event-hold';
import QRCode from 'qrcode';
export function audienceUrl(origin:string,token:string,audience:'spectator'|'venue') {
  const url=new URL('/',origin);url.searchParams.set('public',token);url.searchParams.set('audience',audience);return url.toString();
}
/** Prefer word boundaries; only a token wider than a full line needs splitting. */
export function wrapHandoutText(text:string,measure:(text:string)=>number,width=499):string[]{
  const lines:string[]=[];
  for(const paragraph of text.split(/\r?\n/)){
    let line='';
    for(const word of paragraph.match(/\S+/gu)??[]){
      const joined=line?`${line} ${word}`:word;
      if(measure(joined)<=width){line=joined;continue;}
      if(line){lines.push(line);line='';}
      if(measure(word)<=width){line=word;continue;}
      for(const character of Array.from(word)){
        if(line&&measure(line+character)>width){lines.push(line);line='';}
        line+=character;
      }
    }
    if(line)lines.push(line);
  }
  return lines;
}
export function layoutHandoutTitle(name:string,measure:(text:string,size:number)=>number){
  for(let size=23;size>=10;size--){
    const lines:string[]=[];let line='';
    for(const character of Array.from(name)){if(character==='\n'||measure(line+character,size)>499){lines.push(line);line=character==='\n'?'':character;}else line+=character;}
    if(line)lines.push(line);
    if(lines.length*size*1.3<=112)return {lines,size,height:Math.max(size*1.3,lines.length*size*1.3)};
  }
  throw new Error('The event title is too long for this handout. Use a shorter event title.');
}
export function renderHandoutTitle(name:string){
  const canvas=document.createElement('canvas'),context=canvas.getContext('2d');if(!context)throw new Error('This browser could not render the event title for printing.');
  const layout=layoutHandoutTitle(name,(text,size)=>{context.font=`600 ${size}px sans-serif`;return context.measureText(text).width;});
  canvas.width=1497;canvas.height=Math.ceil(layout.height*3);context.scale(3,3);context.fillStyle='#ffffff';context.fillRect(0,0,499,layout.height);context.fillStyle='#192b38';context.font=`600 ${layout.size}px sans-serif`;context.textBaseline='top';
  layout.lines.forEach((line,index)=>context.fillText(line,0,index*layout.size*1.3));
  return {url:canvas.toDataURL('image/png'),height:layout.height};
}
export async function spectatorHandout(input:{name:string;date:string;status:string;hold?:HoldNotice;url:string;titleImage?:{url:string;height:number}}) {
  const {PDFDocument,StandardFonts,rgb}=await import('pdf-lib');
  const document=await PDFDocument.create(),font=await document.embedFont(StandardFonts.Helvetica),bold=await document.embedFont(StandardFonts.HelveticaBold);
  document.setTitle(`${input.name} spectator handout`);document.setSubject('Unlisted spectator viewing instructions');
  const page=document.addPage([595.28,841.89]);
  const printable=(text:string)=>Array.from(text).map(character=>{try{font.encodeText(character);return character;}catch{return '?';}}).join('');
  const line=(text:string,y:number,size=12,strong=false)=>page.drawText(printable(text),{x:48,y,size,font:strong?bold:font,color:rgb(.1,.17,.22)});
  function wrapped(text:string,y:number,size=12){
    for(const textLine of wrapHandoutText(printable(text),value=>font.widthOfTextAtSize(value,size))){line(textLine,y,size);y-=size*1.45;}
    return y;
  }
  line('OPEN NOCK',785,14,true);
  const title=input.titleImage??renderHandoutTitle(input.name),titleImage=await document.embedPng(title.url);
  page.drawImage(titleImage,{x:48,y:755-title.height,width:499,height:title.height});
  let y=wrapped(`${eventWhen(input)} · ${eventStanding(input)}`,755-title.height-22,12);
  y=wrapped('Scan the QR code or open the readable link below. No account is needed.',y-15,13);
  const qr=await QRCode.toDataURL(input.url,{width:600,margin:4,errorCorrectionLevel:'M'}),image=await document.embedPng(qr);
  page.drawImage(image,{x:177.64,y:y-230,width:240,height:240});y-=250;
  y=wrapped(input.url,y,10);
  y=wrapped('The organizer controls which results and identities appear. When live viewing is off, this link shows event information and any permitted published results.',y-24,12);
  y=wrapped('This unlisted link can be forwarded. It grants viewing only; it does not grant scoring or access to private profiles, notes or source evidence.',y-15,12);
  wrapped('Event details can change. Open the link for the current date and status. Replaced or revoked links and printed QR codes stop working.',y-15,12);
  return {bytes:await document.save(),qr};
}
export function downloadBytes(name:string,bytes:Uint8Array,mime:string){
  const url=URL.createObjectURL(new Blob([new Uint8Array(bytes)],{type:mime})),link=document.createElement('a');link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
}
