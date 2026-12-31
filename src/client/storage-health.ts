export type StorageProtection='checking'|'persistent'|'best-effort'|'unavailable'|'unknown';
export interface StorageHealthState {protection:StorageProtection;requesting:boolean;canRequest:boolean;usage?:number;quota?:number}
type StorageAPI=Partial<Pick<StorageManager,'persisted'|'persist'|'estimate'>>;
type Result<T>={ok:true;value:T}|{ok:false};

// These are browser policy queries, not evidence that a score was saved or sent.
// A stalled API must not leave the device panel or request button stuck forever.
function bounded<T>(work:()=>Promise<T>):Promise<Result<T>>{
  return new Promise(resolve=>{
    let settled=false;
    const finish=(result:Result<T>)=>{if(settled)return;settled=true;clearTimeout(timer);resolve(result);};
    const timer=setTimeout(()=>finish({ok:false}),5000);
    try{work().then(value=>finish({ok:true,value}),()=>finish({ok:false}));}catch{finish({ok:false});}
  });
}
export class DeviceStorageHealth {
  private state:StorageHealthState={protection:'checking',requesting:false,canRequest:false};
  private listeners=new Set<()=>void>();
  private revision=0;
  constructor(private storage:StorageAPI|undefined){}
  snapshot=()=>this.state;
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>{this.listeners.delete(listener);};};
  private update(next:StorageHealthState){this.state=next;for(const listener of this.listeners)listener();}
  private async inspect(request:boolean){
    if(this.state.requesting)return;
    const revision=++this.revision,storage=this.storage;
    const canRequest=typeof storage?.persist==='function';
    if(!storage){this.update({protection:'unavailable',requesting:false,canRequest:false});return;}
    this.update({...this.state,requesting:request&&canRequest,canRequest});
    const method=request&&canRequest?storage.persist:storage.persisted;
    // Invoke persist immediately within the button's user gesture, before awaiting.
    const protection=method?bounded(()=>method.call(storage)):Promise.resolve(null);
    const estimate=storage.estimate?bounded(()=>storage.estimate!()):Promise.resolve(null);
    const [policy,space]=await Promise.all([protection,estimate]);
    if(revision!==this.revision)return;
    const measured=space?.ok?space.value:undefined;
    const usage=Number.isFinite(measured?.usage)&&measured!.usage!>=0?measured!.usage:undefined;
    const quota=Number.isFinite(measured?.quota)&&measured!.quota!>0?measured!.quota:undefined;
    this.update({protection:policy?.ok&&typeof policy.value==='boolean'?(policy.value?'persistent':'best-effort'):method?'unknown':'unavailable',requesting:false,canRequest,usage,quota});
  }
  refresh=()=>this.inspect(false);
  request=()=>this.inspect(true);
}
