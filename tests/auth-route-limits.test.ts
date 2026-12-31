import {describe,expect,it} from 'vitest';
import {memoryAdapter} from 'better-auth/adapters/memory';
import {normalizePathname} from '@better-auth/core/utils/url';
import {auth,authRouteBuckets} from '../src/server/auth';
import type {Env} from '../src/server/db';

const ordinary={window:10,max:100},sensitive={window:10,max:3};
const key=(path:string,source='198.51.100.42')=>`${source}|${normalizePathname('https://club.example.test/api/auth'+path,'/api/auth')}`;
async function configuredBuckets(){
  // Real installed endpoint metadata, with an in-memory adapter only to avoid
  // performing unrelated D1/session work while inspecting the route contract.
  const env={DB:memoryAdapter({}) as unknown as D1Database,APP_ENV:'local',APP_ORIGIN:'https://club.example.test',BETTER_AUTH_SECRET:'synthetic-route-test-secret'.repeat(3)} as Env;
  const instance=auth(env,new Request(env.APP_ORIGIN!));await instance.$context;
  return authRouteBuckets(Object.values(instance.api));
}

describe('bounded authentication route namespaces',()=>{
  it('consolidates thousands of unknown paths into one source bucket without using a real endpoint budget',async()=>{
    const bucket=await configuredBuckets();
    const unknown=Array.from({length:5000},(_,index)=>bucket(key(`/not-a-route-${index}`),ordinary));
    expect(new Set(unknown.map(item=>item.key)).size).toBe(1);
    expect(unknown.every(item=>item.rule.max===100&&item.rule.window===10)).toBe(true);
    expect(bucket(key('/sign-in/not-a-route'),sensitive)).toEqual(unknown[0]);
    expect(bucket(key('/sign-in/email'),sensitive).key).not.toBe(unknown[0].key);
    expect(bucket(key('/not-a-route','198.51.100.43'),ordinary).key).not.toBe(unknown[0].key);
  });

  it('allows shared venue sources while retaining other sensitive-route rules and upstream normalization',async()=>{
    const bucket=await configuredBuckets(),email=bucket(key('/sign-in/email'),sensitive),factor=bucket(key('/two-factor/verify-totp'),sensitive);
    expect(email.rule).toEqual(ordinary);expect(factor.rule).toEqual(ordinary);expect(email.key).not.toBe(factor.key);
    expect(bucket(key('/change-password'),sensitive).rule).toEqual(sensitive);
    expect(bucket(key('/sign-in/email/?redirect=anything'),sensitive)).toEqual(email);
    expect(bucket(key('/sign-in/../sign-in/email'),sensitive)).toEqual(email);
    expect(bucket(key('/two-factor/verify-totp?unused=anything'),sensitive)).toEqual(factor);
  });

  it('uses one installed parameter-route template across arbitrary provider and reset-token values',async()=>{
    const bucket=await configuredBuckets(),callbacks=new Set<string>(),resets=new Set<string>();
    for(let index=0;index<5000;index++){
      callbacks.add(bucket(key(`/callback/provider-${index}`),ordinary).key);
      resets.add(bucket(key(`/reset-password/token-${index}`),ordinary).key);
    }
    expect(callbacks.size).toBe(1);expect(resets.size).toBe(1);
    const callback=[...callbacks][0],reset=[...resets][0],unknown=bucket(key('/missing'),ordinary).key;
    expect(callback).not.toBe(unknown);expect(reset).not.toBe(unknown);expect(callback).not.toBe(reset);
    expect(callback).toContain('/callback/:id');expect(reset).toContain('/reset-password/:token');
    expect(callback).not.toContain('provider-');expect(reset).not.toContain('token-');
    expect(bucket(key('/callback/provider%2Fwith%2Fslashes'),ordinary).key).toBe(callback);
  });

  it('keeps encoded and malformed unknown paths bounded without decoding them into sensitive routes',async()=>{
    const bucket=await configuredBuckets(),email=bucket(key('/sign-in/email'),sensitive).key,unknown=bucket(key('/missing'),ordinary).key;
    for(const path of ['/sign-in%2Femail','/sign-in/%65mail','/%73ign-in/email','/sign-in/email%2Fextra','/bad%ZZ','/sign-in//email']){
      expect(bucket(key(path),ordinary).key).toBe(unknown);
      expect(bucket(key(path),ordinary).key).not.toBe(email);
    }
    expect(bucket('malformed-library-key',sensitive)).toEqual({key:'["no-trusted-ip","unknown"]',rule:ordinary});
  });

  it('excludes server-only metadata and separates reserved unknown state from a similarly named real route',()=>{
    const bucket=authRouteBuckets([{path:'/server-secret',options:{metadata:{SERVER_ONLY:true}}},{path:'/unknown'},{options:{}}]);
    expect(bucket(key('/server-secret'),sensitive)).toEqual(bucket(key('/missing'),ordinary));
    expect(bucket(key('/unknown'),ordinary).key).not.toBe(bucket(key('/missing'),ordinary).key);
  });
});
