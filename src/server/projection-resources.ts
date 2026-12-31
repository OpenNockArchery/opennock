/** Isolate-local retention/admission, never an account-wide quota or permission cache.
 * Only materialized strings and counters cross requests; no promises, streams or
 * request-owned I/O are shared. D1 binding identity supplies the tenant namespace. */
export interface ProjectionValue {body:string;bytes:number;source:'built'|'edge-hit';expiresAt?:number;revision?:number}
export interface ProjectionLimits {
  entries:number;bytes:number;workspaceEntries:number;workspaceBytes:number;valueBytes:number;
  builds:number;workspaceBuilds:number;waiters:number;workspaceWaiters:number;
}
export const defaultProjectionLimits:Readonly<ProjectionLimits>=Object.freeze({
  entries:128,bytes:16*1024*1024,workspaceEntries:32,workspaceBytes:8*1024*1024,valueBytes:2*1024*1024+256,
  builds:4,workspaceBuilds:1,waiters:128,workspaceWaiters:64,
});
interface Scope {entries:Map<string,Ready>;active:Map<string,Build>;bytes:number;waiters:number}
interface Ready {scope:Scope;key:string;value:ProjectionValue;bytes:number}
interface Build {done:boolean}
export type ProjectionAdmission=
  |{kind:'build';publish(value:ProjectionValue):void;finish(value?:ProjectionValue):void}
  |{kind:'wait';done():boolean;release():void}
  |{kind:'busy';reason:'workspace-builds'|'isolate-builds'|'workspace-waiters'|'isolate-waiters'};

export class ProjectionResources {
  private scopes=new WeakMap<object,Scope>();
  private ready=new Set<Ready>();
  private bytes=0;private builds=0;private waiters=0;
  private limits:ProjectionLimits;
  constructor(limits:Partial<ProjectionLimits>={}){
    this.limits={...defaultProjectionLimits,...limits};
    if(Object.values(this.limits).some(value=>!Number.isSafeInteger(value)||value<1))throw new Error('Projection limits must be positive integers.');
  }
  private scope(workspace:object){
    let scope=this.scopes.get(workspace);
    if(!scope){scope={entries:new Map(),active:new Map(),bytes:0,waiters:0};this.scopes.set(workspace,scope);}
    return scope;
  }
  get(workspace:object,key:string):ProjectionValue|undefined{
    const scope=this.scopes.get(workspace),entry=scope?.entries.get(key);
    if(!entry)return;
    scope!.entries.delete(key);scope!.entries.set(key,entry);
    this.ready.delete(entry);this.ready.add(entry);
    return entry.value;
  }
  private remove(entry:Ready){
    entry.scope.entries.delete(entry.key);entry.scope.bytes-=entry.bytes;
    this.ready.delete(entry);this.bytes-=entry.bytes;
  }
  private retain(scope:Scope,key:string,value:ProjectionValue){
    // UTF-8 wire bytes undercount wide JS strings. This bounds retained string
    // payloads conservatively; object overhead, raw snapshots and responses are
    // additional heap, so this must not be advertised as a total memory bound.
    const bytes=2*(key.length+value.body.length);
    const prior=scope.entries.get(key);if(prior)this.remove(prior);
    if(bytes>Math.min(this.limits.valueBytes,this.limits.workspaceBytes,this.limits.bytes))return;
    const entry:Ready={scope,key,value:Object.freeze({...value}),bytes};
    scope.entries.set(key,entry);scope.bytes+=bytes;this.ready.add(entry);this.bytes+=bytes;
    while(scope.entries.size>this.limits.workspaceEntries||scope.bytes>this.limits.workspaceBytes)this.remove(scope.entries.values().next().value!);
    while(this.ready.size>this.limits.entries||this.bytes>this.limits.bytes)this.remove(this.ready.values().next().value!);
  }
  building(workspace:object,key:string):boolean{
    return this.scopes.get(workspace)?.active.has(key)??false;
  }
  acquire(workspace:object,key:string):ProjectionAdmission{
    const scope=this.scope(workspace),existing=scope.active.get(key);
    if(existing){
      if(scope.waiters>=this.limits.workspaceWaiters)return {kind:'busy',reason:'workspace-waiters'};
      if(this.waiters>=this.limits.waiters)return {kind:'busy',reason:'isolate-waiters'};
      scope.waiters++;this.waiters++;let released=false;
      return {kind:'wait',done:()=>existing.done,release:()=>{if(released)return;released=true;scope.waiters--;this.waiters--;}};
    }
    if(scope.active.size>=this.limits.workspaceBuilds)return {kind:'busy',reason:'workspace-builds'};
    if(this.builds>=this.limits.builds)return {kind:'busy',reason:'isolate-builds'};
    const owned:Build={done:false};scope.active.set(key,owned);this.builds++;
    return {kind:'build',publish:value=>{if(!owned.done)this.retain(scope,key,value);},finish:(value?:ProjectionValue)=>{
      if(owned.done)return;
      try{if(value)this.retain(scope,key,value);}
      finally{owned.done=true;scope.active.delete(key);this.builds--;}
    }};
  }
  stats(workspace?:object){
    const scope=workspace?this.scopes.get(workspace):undefined;
    return workspace?{entries:scope?.entries.size??0,bytes:scope?.bytes??0,builds:scope?.active.size??0,waiters:scope?.waiters??0}:
      {entries:this.ready.size,bytes:this.bytes,builds:this.builds,waiters:this.waiters};
  }
}
