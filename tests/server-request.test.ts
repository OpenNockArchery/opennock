import {describe,it,expect} from 'vitest';
import {readJson} from '../src/server/request';
const request=(body:BodyInit)=>new Request('http://localhost/api/test',{method:'POST',body,duplex:'half'} as RequestInit);
describe('bounded request parsing',()=>{
  it('reads UTF-8 objects across chunk boundaries and rejects non-object or malformed input',async()=>{
    const bytes=new TextEncoder().encode('{"name":"弓"}');
    const stream=new ReadableStream({start(controller){for(const byte of bytes)controller.enqueue(new Uint8Array([byte]));controller.close();}});
    expect(await readJson(request(stream),bytes.length)).toEqual({name:'弓'});
    for(const body of ['[]','null','{',new Uint8Array([0xff])])await expect(readJson(request(body))).rejects.toMatchObject({status:400});
  });
  it('caps actual bytes and cancels unread input without trusting Content-Length',async()=>{
    let cancelled=false,pulls=0;
    const stream=new ReadableStream({pull(controller){pulls++;controller.enqueue(new Uint8Array(8));},cancel(){cancelled=true;}},{highWaterMark:0});
    const req=request(stream);req.headers.set('Content-Length','1');
    await expect(readJson(req,10)).rejects.toMatchObject({status:413});
    expect(cancelled).toBe(true);expect(pulls).toBe(2);
    expect(req.body?.locked).toBe(false);
    await expect(readJson(request('{"name":"弓"}'),12)).rejects.toMatchObject({status:413});
  });
  it.each([undefined,'0','1','not-a-number','-1'])('stops a streamed oversized body with Content-Length %s before reading its tail',async contentLength=>{
    let pulls=0,cancellations=0;
    const stream=new ReadableStream<Uint8Array>({
      pull(controller){pulls++;controller.enqueue(new Uint8Array(4));},
      cancel(){cancellations++;},
    },{highWaterMark:0});
    const req=request(stream);if(contentLength!==undefined)req.headers.set('Content-Length',contentLength);
    await expect(readJson(req,8)).rejects.toMatchObject({status:413});
    // The over-limit third chunk is enough to reject, without consuming the
    // unbounded remainder or attempting to parse its malformed JSON bytes.
    expect(pulls).toBe(3);expect(cancellations).toBe(1);expect(req.body?.locked).toBe(false);
  });
  it('rejects an oversized declared length before reading and releases its reader',async()=>{
    let pulls=0,cancellations=0;
    const stream=new ReadableStream<Uint8Array>({
      pull(controller){pulls++;controller.enqueue(new TextEncoder().encode('{}'));controller.close();},
      cancel(){cancellations++;},
    },{highWaterMark:0});
    const req=request(stream);req.headers.set('Content-Length','40000001');
    await expect(readJson(req,40_000_000)).rejects.toMatchObject({status:413});
    expect(pulls).toBe(0);expect(cancellations).toBe(1);expect(req.body?.locked).toBe(false);
  });
  it('accepts the exact byte boundary and preserves a restore envelope across split multibyte characters',async()=>{
    const envelope={bundle:{name:'弓🏹é',journal:[{body:'{"name":"保持"}'}],checksum:'synthetic-checksum'}};
    const text=JSON.stringify(envelope),bytes=new TextEncoder().encode(text);
    expect(bytes.length).toBeGreaterThan(text.length);
    const split=()=>request(new ReadableStream<Uint8Array>({start(controller){
      for(const byte of bytes)controller.enqueue(Uint8Array.of(byte));controller.close();
    }}));
    const exact=split();expect(await readJson(exact,bytes.length)).toEqual(envelope);expect(exact.body?.locked).toBe(false);
    const overflow=split();overflow.headers.set('Content-Length',String(text.length));
    await expect(readJson(overflow,bytes.length-1)).rejects.toMatchObject({status:413});expect(overflow.body?.locked).toBe(false);
  });
  it('releases the reader when incoming bytes fail instead of treating a partial document as received',async()=>{
    const failure=new Error('Synthetic interrupted upload');let pulls=0;
    const req=request(new ReadableStream<Uint8Array>({pull(controller){
      if(pulls++===0)controller.enqueue(new TextEncoder().encode('{"bundle":'));else controller.error(failure);
    }},{highWaterMark:0}));
    await expect(readJson(req)).rejects.toBe(failure);expect(req.body?.locked).toBe(false);
  });
});
