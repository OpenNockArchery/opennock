import {describe,expect,it} from 'vitest';
import {deflateSync,inflateSync} from 'node:zlib';
import {cardExtractSchema,CARD_EXTRACT_MAX_PIXELS,CARD_PAGE_MAX_PIXELS} from '../src/domain/card-extract';
import {encodeCardRaster,validateCardRaster} from '../src/domain/card-raster';

const sig=Uint8Array.from([137,80,78,71,13,10,26,10]);
function crc32(bytes:Uint8Array){let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0;}
function u32(value:number){const bytes=new Uint8Array(4);new DataView(bytes.buffer).setUint32(0,value);return bytes;}
function concat(...parts:Uint8Array[]){const result=new Uint8Array(parts.reduce((sum,p)=>sum+p.length,0));let offset=0;for(const part of parts){result.set(part,offset);offset+=part.length;}return result;}
function chunk(type:string,body:Uint8Array){const data=concat(new TextEncoder().encode(type),body);return concat(u32(body.length),data,u32(crc32(data)));}
function png(width:number,height:number,raw:Uint8Array){return concat(sig,chunk('IHDR',concat(u32(width),u32(height),Uint8Array.from([8,2,0,0,0]))),chunk('IDAT',new Uint8Array(deflateSync(raw))),chunk('IEND',new Uint8Array()));}
function chunks(bytes:Uint8Array){const output:{type:string;body:Uint8Array;start:number;end:number}[]=[];let offset=8;while(offset+12<=bytes.length){const length=new DataView(bytes.buffer,bytes.byteOffset+offset,4).getUint32(0),end=offset+12+length;if(end>bytes.length)break;output.push({type:new TextDecoder().decode(bytes.subarray(offset+4,offset+8)),body:bytes.subarray(offset+8,end-4),start:offset,end});offset=end;}return output;}
const validExtract={originalId:'evidence-1',originalHash:'a'.repeat(64),originalVersion:1,page:1,sourceWidth:1200,sourceHeight:1600,x:100,y:200,width:900,height:1200};

describe('card extract coordinate contract',()=>{
 it('accepts an in-bounds raster copy and rejects malformed or excessive page/rectangle declarations',()=>{
  expect(cardExtractSchema.safeParse(validExtract).success).toBe(true);
  for(const patch of [
   {x:-1},{y:-1},{width:0},{height:0},{x:500,width:701},{y:500,height:1101},
   {sourceWidth:4097},{sourceWidth:2049,sourceHeight:2049},
   {sourceWidth:2000,sourceHeight:2000,x:0,y:0,width:1500,height:1500},{page:0},{page:201},{originalHash:'bad'},{originalVersion:0},{extra:true},
  ])expect(cardExtractSchema.safeParse({...validExtract,...patch}).success,JSON.stringify(patch)).toBe(false);
  expect(CARD_EXTRACT_MAX_PIXELS).toBe(2_000_000);expect(CARD_PAGE_MAX_PIXELS).toBe(4_000_000);
 });
});

describe('canonical private card raster',()=>{
 it('encodes a decodable opaque RGB PNG and flattens transparent pixels onto white',async()=>{
  const rgba=Uint8Array.from([255,0,0,255, 240,20,10,0, 10,100,200,128]);
  const encoded=encodeCardRaster(rgba,3,1);await expect(validateCardRaster(encoded,3,1)).resolves.toBeUndefined();
  expect(Array.from(encoded.subarray(0,8))).toEqual(Array.from(sig));
  expect(chunks(encoded).map(value=>value.type)).toEqual(['IHDR','IDAT','IEND']);
  const raw=inflateSync(Buffer.from(chunks(encoded)[1].body));
  // Independent Node zlib decode: filter byte followed by three opaque RGB pixels.
  expect(Array.from(raw)).toEqual([0,255,0,0,255,255,255,132,177,227]);
 });

 it('rejects oversized/incomplete input, bad CRC, metadata chunks, and trailing file data',async()=>{
  const original=encodeCardRaster(Uint8Array.from([1,2,3,255]),1,1);
  await expect(validateCardRaster(original,1,1)).resolves.toBeUndefined();
  await expect(validateCardRaster(original,2,1)).rejects.toThrow(/dimensions/);
  await expect(validateCardRaster(original.subarray(0,original.length-1),1,1)).rejects.toThrow();
  await expect(validateCardRaster(concat(original,Uint8Array.from([1])),1,1)).rejects.toThrow(/unsupported/);
  const broken=original.slice();broken[broken.length-1]^=1;
  await expect(validateCardRaster(broken,1,1)).rejects.toThrow(/unsupported/);
  const parsed=chunks(original),metadata=chunk('tEXt',new TextEncoder().encode('comment\0private'));
  const withMetadata=concat(original.subarray(0,parsed[2].start),metadata,original.subarray(parsed[2].start));
  await expect(validateCardRaster(withMetadata,1,1)).rejects.toThrow(/unsupported/);
  const extraIdat=concat(sig,chunk('IHDR',concat(u32(1),u32(1),Uint8Array.from([8,2,0,0,0]))),chunk('IDAT',parsed[1].body),chunk('IDAT',new Uint8Array()),chunk('IEND',new Uint8Array()));
  await expect(validateCardRaster(extraIdat,1,1)).rejects.toThrow(/unsupported/);
 });

 it('rejects trailing compressed bytes and bounds decompression to declared pixels',async()=>{
  const canonical=encodeCardRaster(Uint8Array.from([5,6,7,255]),1,1),idat=chunks(canonical)[1].body;
  const withCompressedTail=concat(sig,chunk('IHDR',concat(u32(1),u32(1),Uint8Array.from([8,2,0,0,0]))),chunk('IDAT',concat(idat,Uint8Array.from([0,1,2,3]))),chunk('IEND',new Uint8Array()));
  await expect(validateCardRaster(withCompressedTail,1,1)).rejects.toThrow();
  const width=8,height=8,oversized=png(width,height,new Uint8Array(height*(width*3+1)+1));
  await expect(validateCardRaster(oversized,width,height)).rejects.toThrow(/exceeds its declared size/);
 });

 it('rejects invalid dimensions and incomplete RGBA buffers before encoding',()=>{
  expect(()=>encodeCardRaster(new Uint8Array(4),0,1)).toThrow(/too large/);
  expect(()=>encodeCardRaster(new Uint8Array(4),4097,1)).toThrow(/too large/);
  expect(()=>encodeCardRaster(new Uint8Array(3),1,1)).toThrow(/incomplete/);
  expect(()=>encodeCardRaster(new Uint8Array(4),1600,1300)).toThrow(/too large/);
 });
});
