import {describe,expect,it} from 'vitest';
import {cardImageDimensions} from '../src/client/card-image-bounds';

function concat(...parts:Uint8Array[]){const out=new Uint8Array(parts.reduce((n,p)=>n+p.length,0));let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;}
function be32(value:number){const out=new Uint8Array(4);new DataView(out.buffer).setUint32(0,value);return out;}
function le32(value:number){const out=new Uint8Array(4);new DataView(out.buffer).setUint32(0,value,true);return out;}
function crc32(bytes:Uint8Array){let value=0xffffffff;for(const byte of bytes){value^=byte;for(let bit=0;bit<8;bit++)value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0;}
function png(width:number,height:number){const data=concat(new TextEncoder().encode('IHDR'),be32(width),be32(height),Uint8Array.from([8,2,0,0,0]));return concat(Uint8Array.from([137,80,78,71,13,10,26,10]),be32(13),data,be32(crc32(data)));}
function jpegSof(width:number,height:number,marker=0xc0){return concat(Uint8Array.from([0xff,marker,0,17,8,height>>8,height&255,width>>8,width&255,3,1,0x11,0,2,0x11,0,3,0x11,0]));}
function jpeg(width:number,height:number,extra:Uint8Array[]=[]){return concat(Uint8Array.from([0xff,0xd8]),...extra,jpegSof(width,height),Uint8Array.from([0xff,0xda,0,2]));}
function riffChunk(type:string,body:Uint8Array){return concat(new TextEncoder().encode(type),le32(body.length),body,...(body.length&1?[Uint8Array.from([0])]:[]));}
function webp(...chunks:Uint8Array[]){const body=concat(new TextEncoder().encode('WEBP'),...chunks);return concat(new TextEncoder().encode('RIFF'),le32(body.length),body);}
function vp8(width:number,height:number){return riffChunk('VP8 ',Uint8Array.from([0,0,0,0x9d,1,0x2a,width&255,(width>>8)&0x3f,height&255,(height>>8)&0x3f]));}
function vp8l(width:number,height:number){const w=width-1,h=height-1;return riffChunk('VP8L',Uint8Array.from([0x2f,w&255,((w>>8)&0x3f)|((h&3)<<6),(h>>2)&255,(h>>10)&0x0f]));}
function vp8x(width:number,height:number,flags=0){const w=width-1,h=height-1;return riffChunk('VP8X',Uint8Array.from([flags,0,0,0,w&255,(w>>8)&255,(w>>16)&255,h&255,(h>>8)&255,(h>>16)&255]));}

describe('card image header bounds',()=>{
 it('accepts ordinary camera images and validates each supported header format',()=>{
  expect(cardImageDimensions(png(4000,3000),'image/png')).toEqual({width:4000,height:3000});
  expect(cardImageDimensions(jpeg(4000,3000),'image/jpeg')).toEqual({width:4000,height:3000});
  expect(cardImageDimensions(webp(vp8(4000,3000)),'image/webp')).toEqual({width:4000,height:3000});
  expect(cardImageDimensions(webp(vp8l(4000,3000)),'image/webp')).toEqual({width:4000,height:3000});
  expect(cardImageDimensions(webp(vp8x(4000,3000),vp8(4000,3000)),'image/webp')).toEqual({width:4000,height:3000});
 });

 it('rejects malformed, truncated, unsupported and over-budget PNG/JPEG/WebP headers',()=>{
  expect(()=>cardImageDimensions(png(4096,4096),'image/png')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(png(16385,1),'image/png')).toThrow(/dimensions/);
  const badPng=png(10,10);badPng[29]^=1;
  expect(()=>cardImageDimensions(badPng,'image/png')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(png(2,2).subarray(0,24),'image/png')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(jpeg(4000,4001),'image/jpeg')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(Uint8Array.from([0xff,0xd8,0xff,0xda,0,2]),'image/jpeg')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(webp(vp8l(4096,4096)),'image/webp')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(webp(vp8(100,100)).subarray(0,25),'image/webp')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(Uint8Array.from([1,2,3]),'image/gif')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(new Uint8Array(10_000_001),'image/png')).toThrow(/dimensions/);
 });

 it('rejects contradictory JPEG frame dimensions and WebP canvas/image declarations',()=>{
  expect(()=>cardImageDimensions(jpeg(100,100,[jpegSof(99,100,0xc2)]),'image/jpeg')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(webp(vp8x(100,100),vp8(101,100)),'image/webp')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(webp(vp8(100,100),vp8l(100,100)),'image/webp')).toThrow(/dimensions/);
 });

 it('rejects animated WebP and malformed extended flags/chunk lengths',()=>{
  expect(()=>cardImageDimensions(webp(vp8x(10,10,0x02),vp8(10,10)),'image/webp')).toThrow(/dimensions/);
  expect(()=>cardImageDimensions(webp(riffChunk('ANIM',new Uint8Array(6)),vp8(10,10)),'image/webp')).toThrow(/dimensions/);
  const reserved=webp(vp8x(10,10,0x80),vp8(10,10));
  expect(()=>cardImageDimensions(reserved,'image/webp')).toThrow(/dimensions/);
  const badRiff=webp(vp8(10,10));badRiff[4]++;
  expect(()=>cardImageDimensions(badRiff,'image/webp')).toThrow(/dimensions/);
 });

 it('bounds a synthetic compressed-dimension bomb before any decoder is invoked',()=>{
  // The byte input contains only a valid header and describes a 16 MP raster.
  // Header admission is cheap; a declaration over the pixel budget fails here,
  // before the caller can allocate the decoded pixel buffer.
  expect(cardImageDimensions(png(4000,4000),'image/png')).toEqual({width:4000,height:4000});
  expect(()=>cardImageDimensions(png(4001,4000),'image/png')).toThrow(/dimensions/);
 });
});
