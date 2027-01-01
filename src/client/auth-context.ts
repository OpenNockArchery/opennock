import {workspaceAuthSchema,type WorkspaceAuthContext,type WorkspaceDestination} from '../domain/auth-context';
import type {Bootstrap,User} from '../domain/types';

export interface WorkspaceSession {user:User|null;initialized:boolean;setupAllowed?:boolean;passwordEmail?:boolean;demo?:{accountLimit:number};auth:WorkspaceAuthContext}
/** Missing discovery data is not evidence that this origin accepts passwords. */
export function checkedSession(input:unknown):WorkspaceSession {
 if(!input||typeof input!=='object')throw new Error('Sign-in isn’t working right now. You can still open work saved on this device.');
 const value=input as Partial<WorkspaceSession>,auth=workspaceAuthSchema.safeParse(value.auth);
 if(!auth.success||typeof value.initialized!=='boolean'||value.user!==null&&(!value.user||typeof value.user.id!=='string'||typeof value.user.email!=='string'||typeof value.user.name!=='string'||!Array.isArray(value.user.roles)))throw new Error('Sign-in isn’t working right now. You can still open work saved on this device.');
 if(auth.data.mode==='hosted'&&value.user&&(!auth.data.deviceIdentity||auth.data.deviceIdentity.userId!==value.user.id))throw new Error('This account doesn’t match this device. Sign in again. Your saved work hasn’t changed.');
 if(value.setupAllowed!==undefined&&typeof value.setupAllowed!=='boolean'||value.passwordEmail!==undefined&&typeof value.passwordEmail!=='boolean'||value.demo!==undefined&&(!value.demo||value.demo.accountLimit!==10))throw new Error('Sign-in isn’t working right now. You can still open work saved on this device.');
 return {user:value.user,initialized:value.initialized,...(value.setupAllowed!==undefined?{setupAllowed:value.setupAllowed}:{}),...(value.passwordEmail?{passwordEmail:true}:{}),...(value.demo?{demo:value.demo}:{}),auth:auth.data};
}
export function checkedHostedBootstrap(data:Bootstrap,auth:Extract<WorkspaceAuthContext,{mode:'hosted'}>):Bootstrap {
 const current=workspaceAuthSchema.safeParse(data.auth);
 if(!current.success||current.data.mode!=='hosted'||!current.data.deviceIdentity||!auth.deviceIdentity||
  current.data.workspace.id!==auth.workspace.id||current.data.workspace.siteId!==auth.workspace.siteId||data.siteId!==auth.workspace.siteId||
  current.data.deviceIdentity.userId!==auth.deviceIdentity.userId||current.data.deviceIdentity.loginIdentifier!==auth.deviceIdentity.loginIdentifier||data.user.id!==auth.deviceIdentity.userId)
  throw new Error('Your club or account changed. Sign in again. Your saved work hasn’t changed.');
 return data;
}
/** Navigation accepts only exact origins returned by the same-origin directory.
 * This list supplies navigation, never credentials or local workspace authority. */
export function checkedDestinations(input:unknown,currentOrigin:string):WorkspaceDestination[] {
 if(!input||typeof input!=='object'||!Array.isArray((input as {workspaces?:unknown}).workspaces))throw new Error('Couldn’t load your workspaces. Try again.');
 const values=(input as {workspaces:unknown[]}).workspaces;if(values.length>1000)throw new Error('Couldn’t load your workspaces. Try again.');
 const ids=new Set<string>(),origins=new Set<string>(),sites=new Set<string>();
 return values.map(value=>{
  if(!value||typeof value!=='object')throw new Error('Couldn’t load your workspaces. Try again.');
  const item=value as WorkspaceDestination;
  if(typeof item.id!=='string'||!item.id||item.id.length>200||typeof item.siteId!=='string'||!item.siteId||item.siteId.length>200||typeof item.name!=='string'||!item.name||item.name.length>100||typeof item.origin!=='string'||item.origin.length>300)throw new Error('Couldn’t load your workspaces. Try again.');
  let url:URL;try{url=new URL(item.origin);}catch{throw new Error('Couldn’t load your workspaces. Try again.');}
  if(url.origin!==item.origin||url.username||url.password||!(url.protocol==='https:'||new URL(currentOrigin).protocol==='http:'&&url.protocol==='http:')||ids.has(item.id)||origins.has(item.origin)||sites.has(item.siteId))throw new Error('Couldn’t load your workspaces. Try again.');
  ids.add(item.id);origins.add(item.origin);sites.add(item.siteId);return {id:item.id,siteId:item.siteId,name:item.name,origin:item.origin};
 });
}
