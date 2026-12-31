import {describe,it,expect} from 'vitest';
import {requestMeasurement,projectionMeasurement} from '../src/server/observability';
const requestId=(bucket:number)=>bucket.toString(16).padStart(8,'0')+'-0000-4000-8000-000000000000';
describe('bounded request diagnostics',()=>{
  it('samples successful result and revision polling without a database write for every viewer',()=>{
    for(const route of ['/api/public/:token','/api/events/:id/results','/api/changes']){
      for(const status of [200,304]){
        const samples=Array.from({length:1000},(_,index)=>requestMeasurement(route,'GET',status,25,requestId(index)));
        expect(samples.filter(sample=>sample.record)).toHaveLength(10);
        expect(samples.filter(sample=>sample.persist)).toHaveLength(10);
        expect(samples.every(sample=>sample.sampleRate===100)).toBe(true);
      }
    }
  });
  it('keeps all slow-poll logs without making overload write one metric per viewer',()=>{
    const samples=Array.from({length:1000},(_,index)=>requestMeasurement('/api/public/:token','GET',200,2000,requestId(index)));
    expect(samples.every(sample=>sample.record)).toBe(true);
    expect(samples.filter(sample=>sample.persist)).toHaveLength(10);
    expect(requestMeasurement('/api/operations','POST',200,2000,requestId(1)).persist).toBe(true);
    expect(requestMeasurement('/api/public/:token','GET',503,2000,requestId(1)).persist).toBe(false);
  });
  it('logs capacity denials without D1 writes and samples failed viewer diagnostics',()=>{
    for(const route of ['/api/public/:token','/api/operations'])for(const status of [429,503]){
      const samples=Array.from({length:1000},(_,index)=>requestMeasurement(route,route.includes('public')?'GET':'POST',status,2000,requestId(index)));
      expect(samples.every(sample=>sample.record)).toBe(true);
      expect(samples.some(sample=>sample.persist)).toBe(false);
    }
    for(const status of [401,403,404,409,500]){
      const samples=Array.from({length:1000},(_,index)=>requestMeasurement('/api/public/:token','GET',status,10,requestId(index)));
      expect(samples.every(sample=>sample.record)).toBe(true);
      expect(samples.filter(sample=>sample.persist)).toHaveLength(10);
      expect(requestMeasurement('/api/operations','POST',status,10,requestId(1)).persist).toBe(true);
    }
  });
  it('retains every failure, slow poll and mutation including conflict/revocation decisions',()=>{
    for(const status of [401,403,404,409,429,500,503])expect(requestMeasurement('/api/public/:token','GET',status,1,requestId(1))).toMatchObject({record:true,sampleRate:1,reason:'error'});
    for(const status of [200,304])expect(requestMeasurement('/api/public/:token','GET',status,1000,requestId(1))).toMatchObject({record:true,sampleRate:1,reason:'slow'});
    for(const route of ['/api/operations','/api/events/:id/audiences','/api/export','/api/health','/api/event-management/configuration','/api/event-management/registration','/api/event-management/authority'])expect(requestMeasurement(route,route==='/api/operations'?'POST':'GET',200,1,requestId(1))).toMatchObject({record:true,sampleRate:1});
  });
  it('lets a caller without an account write only samples, except for server faults',()=>{
    for(const status of [200,400,401,403,404]){
      const samples=Array.from({length:1000},(_,index)=>requestMeasurement('/api/session',status===200?'GET':'POST',status,2000,requestId(index),false));
      expect(samples.filter(sample=>sample.persist).length).toBeLessThan(30);expect(samples.every(sample=>sample.record)).toBe(true);
    }
    expect(requestMeasurement('/api/session','GET',500,1,requestId(1),false).persist).toBe(true);
  });
  it('only emits allowlisted cache diagnostics and retains malformed internal request IDs',()=>{
    expect(projectionMeasurement('shared')).toBe('shared');
    expect(projectionMeasurement('edge-hit')).toBe('edge-hit');
    for(const value of [null,'user@example.test','token-secret','hit:private-event'])expect(projectionMeasurement(value)).toBeUndefined();
    expect(requestMeasurement('/api/public/:token','GET',200,1,'invalid').record).toBe(true);
  });
});
