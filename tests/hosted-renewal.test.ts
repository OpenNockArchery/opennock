import {afterEach,describe,expect,it,vi} from 'vitest';
import {api,ApiFailure,ApiTransportFailure,setRequestIdentity} from '../src/client/api';
import {HostedRenewalGate} from '../src/client/hosted-renewal';

const requestId='4727b6a1-3885-44b6-934c-f48cd20a681c';
afterEach(()=>{vi.unstubAllGlobals();vi.restoreAllMocks();setRequestIdentity(null);});
async function failure(response:Response|Error){
 vi.stubGlobal('fetch',vi.fn(async()=>{if(response instanceof Error)throw response;return response;}));
 try{await api('/changes');throw Error('Expected API rejection');}catch(error){return error;}
}
describe('explicit hosted session renewal',()=>{
 it('latches a real workspace JSON 401 and suppresses automatic retries without claiming why it happened',async()=>{
  const gate=new HostedRenewalGate(),error=await failure(Response.json({error:'The online account changed.',requestId},{status:401}));
  expect(error).toBeInstanceOf(ApiFailure);expect(gate.failed(error,true)).toBe(true);
  // Timer, focus, visibility, network wake and capture-triggered delivery all
  // use the same automatic gate; local capture itself has no dependency here.
  for(let wake=0;wake<100;wake++)expect(gate.allows()).toBe(false);
  expect(gate.allows(true)).toBe(true);expect(gate.required).toBe(true);
  gate.succeeded();expect(gate.required).toBe(false);expect(gate.allows()).toBe(true);
 });
 it('keeps a latched requirement after a failed deliberate connection probe',()=>{
  const gate=new HostedRenewalGate();gate.failed(new ApiFailure('Sign in',401,requestId),true);
  for(const error of [new ApiTransportFailure('network'),new ApiTransportFailure('timeout'),new ApiFailure('Busy',503,requestId,2000)]){expect(gate.failed(error,true)).toBe(true);expect(gate.allows()).toBe(false);}
  expect(gate.allows(true)).toBe(true);
 });
 it('does not treat a standalone workspace rejection as hosted renewal',async()=>{
  const gate=new HostedRenewalGate(),error=await failure(Response.json({error:'Sign in',requestId},{status:401}));expect(gate.failed(error,false)).toBe(false);expect(gate.allows()).toBe(true);
 });
 it.each([403,409,429,503])('does not turn application status %s into sign-in-required',async status=>{
  const gate=new HostedRenewalGate(),error=await failure(Response.json({error:'Unavailable',requestId},{status,headers:{'Retry-After':'2'}}));expect(gate.failed(error,true)).toBe(false);
 });
 it.each([401,403,503])('does not infer hosted lease expiry from HTML status %s',async status=>{
  const gate=new HostedRenewalGate(),error=await failure(new Response('<html>External access gate</html>',{status,headers:{'Content-Type':'text/html','X-Request-ID':requestId}}));expect(gate.failed(error,true)).toBe(false);
 });
 it('keeps timeout, redirect failure, malformed JSON and unrecognized errors in connection recovery',async()=>{
  const values=[await failure(new TypeError('Failed to fetch')),await failure(new Response('{',{status:401,headers:{'Content-Type':'application/json','X-Request-ID':requestId}})),new ApiTransportFailure('timeout'),new ApiTransportFailure('cancelled'),new ApiFailure('Unidentified response',401),new ApiFailure('Unidentified response',401,'not-a-request-id'),{status:401,requestId}];
  for(const value of values)expect(new HostedRenewalGate().failed(value,true)).toBe(false);
 });
});
