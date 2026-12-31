import {expect,request,type APIRequestContext} from '@playwright/test';
import {postFixtureLogin} from '../auth-browser';

export const owner={name:'Dana Whitfield',email:'owner@mobile.test',password:'Synthetic-mobile-test-password-83917'};
type StorageState=Awaited<ReturnType<APIRequestContext['storageState']>>;
// Shared across the mobile files in this worker, never written to disk or
// installed in a journey's browser. Every journey still enrolls its own user.
const ownerStates=new Map<string,StorageState>();

export async function withMobileOwner<T>(origin:string,run:(client:APIRequestContext)=>Promise<T>):Promise<T>{
 const client=await request.newContext({baseURL:origin,storageState:ownerStates.get(origin)});
 try{
  const session=await client.get('/api/session');
  expect(session.status(),'Fixture owner session').toBe(200);
  const {initialized,user}=await session.json() as {initialized:boolean;user?:{email:string}};
  if(!initialized||user?.email!==owner.email){
   const options={headers:{Origin:origin},data:owner};
   // Only a confirmed, short 429 is eligible for the shared login helper's
   // bounded retry. Network errors and uncertain login results propagate.
   const response=initialized?await postFixtureLogin(client,options):await client.post('/api/setup',options);
   expect(response.status(),'Fixture owner authentication').toBe(200);
  }
  ownerStates.set(origin,await client.storageState());
  return await run(client);
 }finally{await client.dispose();}
}
