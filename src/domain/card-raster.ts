import {zlibSync} from 'fflate';
import {CARD_EXTRACT_MAX_PIXELS} from './card-extract';

const signature=new Uint8Array([137,80,78,71,13,10,26,10]);
const equal=(a:Uint8Array,b:Uint8Array)=>a.length===b.length&&a.every((value,index)=>value===b[index]);
const u32=(value:number)=>{const bytes=new Uint8Array(4);new DataView(bytes.buffer).setUint32(0,value);return bytes;};
function join(parts:Uint8Array[]){const bytes=new Uint8Array(parts.reduce((total,part)=>total+part.length,0));let offset=0;for(const part of parts){bytes.set(part,offset);offset+=part.length;}return bytes;}
function crc(bytes:Uint8Array){let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0;}
function chunk(type:string,body:Uint8Array){const data=join([new TextEncoder().encode(type),body]);return join([u32(body.length),data,u32(crc(data))]);}
function dimensions(width:number,height:number){if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1||width>4096||height>4096||width*height>CARD_EXTRACT_MAX_PIXELS)throw Error('This card is too large. Select a smaller area.');}
function encodeRows(rows:Uint8Array,width:number,height:number){return join([signature,chunk('IHDR',join([u32(width),u32(height),new Uint8Array([8,2,0,0,0])])),chunk('IDAT',zlibSync(rows,{level:6})),chunk('IEND',new Uint8Array())]);}
/** A flattened, opaque RGB PNG. No alpha, text, metadata, attachments or hidden layers. */
export function encodeCardRaster(rgba:Uint8Array|Uint8ClampedArray,width:number,height:number):Uint8Array<ArrayBuffer>{
 dimensions(width,height);if(rgba.length!==width*height*4)throw Error('The selected card pixels are incomplete.');
 const rows=new Uint8Array(height*(width*3+1));
 for(let y=0;y<height;y++)for(let x=0;x<width;x++){const source=(y*width+x)*4,target=y*(width*3+1)+1+x*3,alpha=rgba[source+3]/255;for(let channel=0;channel<3;channel++)rows[target+channel]=Math.round(rgba[source+channel]*alpha+255*(1-alpha));}
 return encodeRows(rows,width,height);
}
/** Only our canonical raster encoding is accepted. Bounded streaming inflate
 * rejects bombs; re-encoding rejects extra compressed data and covert chunks. */
export async function validateCardRaster(bytes:Uint8Array,width:number,height:number):Promise<void>{
 dimensions(width,height);if(bytes.length>10_000_000||!equal(bytes.subarray(0,8),signature))throw Error('The card copy must be a flattened PNG.');
 let offset=8,idat:Uint8Array|undefined;
 for(const expected of ['IHDR','IDAT','IEND']){
  if(offset+12>bytes.length)throw Error('The card image is incomplete.');
  const length=new DataView(bytes.buffer,bytes.byteOffset+offset,4).getUint32(0),end=offset+12+length;
  if(end>bytes.length)throw Error('The card image is incomplete.');
  const data=bytes.subarray(offset+4,end-4),type=new TextDecoder().decode(data.subarray(0,4)),body=data.subarray(4);
  if(type!==expected||crc(data)!==new DataView(bytes.buffer,bytes.byteOffset+end-4,4).getUint32(0))throw Error('The card image contains unsupported content.');
  if(expected==='IHDR'&&!equal(body,join([u32(width),u32(height),new Uint8Array([8,2,0,0,0])])))throw Error('The card dimensions do not match the selected area.');
  if(expected==='IDAT')idat=body;
  if(expected==='IEND'&&body.length)throw Error('The card image contains unsupported content.');
  offset=end;
 }
 if(offset!==bytes.length||!idat?.length)throw Error('The card image contains unsupported content.');
 const expected=height*(width*3+1),rows=new Uint8Array(expected),reader=new Blob([new Uint8Array(idat)]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();let size=0;
 try{while(true){const {value,done}=await reader.read();if(done)break;if(size+value.length>expected){await reader.cancel();throw Error('The card image exceeds its declared size.');}rows.set(value,size);size+=value.length;}}
 finally{reader.releaseLock();}
 if(size!==expected||Array.from({length:height},(_,y)=>rows[y*(width*3+1)]).some(filter=>filter!==0)||!equal(bytes,encodeRows(rows,width,height)))throw Error('The card image contains unsupported content.');
}
