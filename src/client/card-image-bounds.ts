const MAX_BYTES=10_000_000;
export const CARD_IMAGE_MAX_PIXELS=16_000_000;
const MAX_DIMENSION=16_384;
function fail():never{throw new Error('This image has invalid or unsupported dimensions. Choose a smaller PNG, JPEG or WebP image.');}
function dimensions(width:number,height:number){if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>MAX_DIMENSION||height>MAX_DIMENSION||width*height>CARD_IMAGE_MAX_PIXELS)fail();return {width,height};}
function be32(bytes:Uint8Array,offset:number){return new DataView(bytes.buffer,bytes.byteOffset+offset,4).getUint32(0);}
function le24(bytes:Uint8Array,offset:number){return bytes[offset]|(bytes[offset+1]<<8)|(bytes[offset+2]<<16);}
function le32(bytes:Uint8Array,offset:number){return new DataView(bytes.buffer,bytes.byteOffset+offset,4).getUint32(0,true);}
function crc32(bytes:Uint8Array){let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0;}
function parsePng(bytes:Uint8Array){
 const signature=[137,80,78,71,13,10,26,10];if(bytes.length<33||!signature.every((value,index)=>bytes[index]===value)||be32(bytes,8)!==13||String.fromCharCode(...bytes.subarray(12,16))!=='IHDR')fail();
 if(crc32(bytes.subarray(12,29))!==be32(bytes,29))fail();
 const width=be32(bytes,16),height=be32(bytes,20),depth=bytes[24],color=bytes[25],depths:Record<number,number[]>={0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]};
 if(!depths[color]?.includes(depth)||bytes[26]!==0||bytes[27]!==0||bytes[28]>1)fail();return dimensions(width,height);
}
const sofMarkers=new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf]);
function parseJpeg(bytes:Uint8Array){
 if(bytes.length<4||bytes[0]!==0xff||bytes[1]!==0xd8)fail();let offset=2,found:{width:number;height:number}|undefined;
 while(offset<bytes.length){
  if(bytes[offset++]!==0xff)fail();while(offset<bytes.length&&bytes[offset]===0xff)offset++;if(offset>=bytes.length)fail();const marker=bytes[offset++];
  if(marker===0x00||marker===0xd8||marker===0xd9||marker>=0xd0&&marker<=0xd7)fail();
  if(marker===0xda)break;
  if(offset+2>bytes.length)fail();const length=(bytes[offset]<<8)|bytes[offset+1];if(length<2||offset+length>bytes.length)fail();
  if(sofMarkers.has(marker)){
   if(length<8)fail();const precision=bytes[offset+2],height=(bytes[offset+3]<<8)|bytes[offset+4],width=(bytes[offset+5]<<8)|bytes[offset+6],components=bytes[offset+7];if(!precision||!components||length!==8+3*components)fail();const next=dimensions(width,height);if(found&&(found.width!==next.width||found.height!==next.height))fail();found=next;
  }
  offset+=length;
 }
 if(!found)fail();return found;
}
function parseWebp(bytes:Uint8Array){
 if(bytes.length<20||String.fromCharCode(...bytes.subarray(0,4))!=='RIFF'||String.fromCharCode(...bytes.subarray(8,12))!=='WEBP'||le32(bytes,4)!==bytes.length-8)fail();
 const end=bytes.length;let offset=12,canvas:{width:number;height:number}|undefined,image:{width:number;height:number}|undefined,extended=false;
 while(offset<end){
  if(offset+8>end)fail();const type=String.fromCharCode(...bytes.subarray(offset,offset+4)),size=le32(bytes,offset+4),start=offset+8,bodyEnd=start+size,next=bodyEnd+(size&1);if(bodyEnd<start||next>end)fail();const body=bytes.subarray(start,bodyEnd);
  if(type==='VP8X'){
   if(extended||offset!==12||size!==10)fail();extended=true;const flags=body[0];if(flags&0x02||flags&0xc1)fail();canvas=dimensions(1+le24(body,4),1+le24(body,7));
  }else if(type==='ANIM'||type==='ANMF')fail();
  else if(type==='VP8 '){
   if(image||size<10||(body[0]&1)!==0||body[3]!==0x9d||body[4]!==0x01||body[5]!==0x2a)fail();image=dimensions(((body[7]&0x3f)<<8)|body[6],((body[9]&0x3f)<<8)|body[8]);
  }else if(type==='VP8L'){
   if(image||size<5||body[0]!==0x2f||(body[4]&0xe0)!==0)fail();const width=1+body[1]+((body[2]&0x3f)<<8),height=1+(body[2]>>>6)+(body[3]<<2)+((body[4]&0x0f)<<10);image=dimensions(width,height);
  }
  if(size&1&&bytes[bodyEnd]!==0)fail();offset=next;
 }
 if(offset!==end||!image||extended&&!canvas)fail();if(canvas&&(canvas.width!==image.width||canvas.height!==image.height))fail();return canvas??image;
}
/** Read bounded image headers before asking the browser to allocate a decoded bitmap. */
export function cardImageDimensions(bytes:Uint8Array,mimeType:string):{width:number;height:number}{
 if(bytes.length>MAX_BYTES)fail();if(mimeType==='image/png')return parsePng(bytes);if(mimeType==='image/jpeg')return parseJpeg(bytes);if(mimeType==='image/webp')return parseWebp(bytes);return fail();
}
