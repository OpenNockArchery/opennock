import {scoreRecordKey, type ScoreEnd, type ScoreOperation} from '../domain/types';
import type {Vault} from './persistence';

type CaptureVault=Pick<Vault,'capture'|'state'>;
type Context=Parameters<Vault['capture']>[0];
type Editable=Pick<ScoreEnd,'marks'|'orderKnown'|'outOfOrder'>;
type Head={revision:number;lastOperationId:string};
export interface CaptureIntent {
  context:Context;
  initial:ScoreEnd;
  description:string;
  scope:string;
  edit:(score:ScoreEnd)=>Editable;
  kind?:ScoreOperation['kind'];
  validate?:(vault:CaptureVault)=>void;
}
interface Pending extends CaptureIntent {
  id:string;
  expected:Head;
  predecessor?:Pending;
  result?:ScoreEnd;
  prepared?:Editable;
}
export interface CaptureSnapshot {
  outstanding:boolean;
  saving:boolean;
  error:string|null;
  recovered:boolean;
  recordKey:string|null;
  source:'paper'|'digital'|null;
  items:{id:string;description:string;scope:string;prepared?:Editable}[];
}

/** An open-page recovery buffer, never a durable save acknowledgement.
 * A failed transaction pauses the entire chain, including already queued taps.
 * Retry uses the same intent and original predecessor, never the current UI scope. */
export class ScoreCaptureQueue {
  private pending:Pending[]=[];
  private running=false;
  private failure:string|null=null;
  private listeners=new Set<()=>void>();
  private value:CaptureSnapshot={outstanding:false,saving:false,error:null,recovered:false,recordKey:null,source:null,items:[]};
  private paused=false;
  private recovered=false;
  private active:Promise<void>|null=null;
  private vault:CaptureVault|null;
  private readonly identity:{userId:string;siteId:string};
  constructor(vault:CaptureVault,private onOutstanding:(value:boolean)=>void=()=>{},private onSaved:()=>void=()=>{}){
    this.vault=vault;this.identity={userId:vault.state.bootstrap.user.id,siteId:vault.state.bootstrap.siteId};
  }
  /** A new key and state come only from a successful unlock. No old vault is revived. */
  attach(vault:CaptureVault){
    if(vault.state.bootstrap.user.id!==this.identity.userId||vault.state.bootstrap.siteId!==this.identity.siteId)throw new Error('These unsaved changes belong to another device account or workspace.');
    if(this.vault&&this.vault!==vault)throw new Error('Finish locking the original device account before reopening its unsaved changes.');
    this.vault=vault;this.paused=false;this.publish();
  }
  connect(onOutstanding:(value:boolean)=>void,onSaved:()=>void){
    this.onOutstanding=onOutstanding;this.onSaved=onSaved;onOutstanding(this.pending.length>0);
    return()=>{if(this.onOutstanding===onOutstanding){this.onOutstanding=()=>{};this.onSaved=()=>{};}};
  }
  /** Page lifecycle retention is memory only. Stop new captures synchronously,
   * settle any accepted local transaction, then drop the old vault/callbacks.
   * lock() still clears its key and decrypted durable state. */
  async pauseAndDetach(){
    this.paused=true;this.onOutstanding=()=>{};this.onSaved=()=>{};this.listeners.clear();
    if(this.active)await this.active;
    this.vault=null;
    if(this.pending.length){this.recovered=true;this.failure=this.failure??'The page locked before these changes were saved.';}
    this.publish();
  }
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};};
  snapshot=()=>this.value;
  private publish(){
    const outstanding=this.pending.length>0;
    // Synchronous: parent navigation must be guarded before the first await.
    if(outstanding!==this.value.outstanding)this.onOutstanding(outstanding);
    this.value={outstanding,saving:this.running,error:this.failure,recovered:this.recovered,recordKey:this.pending[0]?scoreRecordKey(this.pending[0].context):null,source:this.pending[0]?.context.source??null,items:this.pending.map(item=>({id:item.id,description:item.description,scope:item.scope,prepared:item.prepared&&structuredClone(item.prepared)}))};
    this.listeners.forEach(listener=>listener());
  }
  enqueue(intent:CaptureIntent):void {
    if(this.paused||!this.vault)throw new Error('Unlock the original device account before entering a score.');
    const key=scoreRecordKey(intent.context),last=this.pending.at(-1);
    // Disabled controls may not have rendered yet. Retain such a tap rather
    // than silently dropping it, and require review before another write.
    if(last&&scoreRecordKey(last.context)!==key&&!this.failure)this.failure='The displayed scoring record changed during saving. This new tap has not been saved. Review every retained archer and end below before retrying.';
    const predecessor=[...this.pending].reverse().find(item=>scoreRecordKey(item.context)===key);
    const previous=this.vault.state.records[key]?.score??intent.initial;
    this.pending.push({...intent,id:crypto.randomUUID(),context:structuredClone(intent.context),initial:structuredClone(intent.initial),expected:{revision:previous.revision,lastOperationId:previous.lastOperationId},predecessor});
    this.publish();
    void this.drain();
  }
  async retry(){
    if(this.running||!this.failure||this.paused||!this.vault)return;
    this.failure=null;
    await this.drain();
  }
  discard():boolean {
    if(this.running||!this.failure)return false;
    this.pending=[];this.failure=null;this.recovered=false;this.publish();return true;
  }
  private drain():Promise<void>{
    if(this.running||this.failure||this.paused||!this.vault)return Promise.resolve();
    const vault=this.vault;
    this.running=true;this.publish();
    const run=async()=>{
      while(this.pending.length&&!this.failure&&!this.paused){
        const intent=this.pending[0];
        try{
          const expected=intent.predecessor?.result??intent.expected;
          const edit=(score:ScoreEnd)=>{
            intent.prepared??=structuredClone(intent.edit(score));
            return structuredClone(intent.prepared);
          };
          if(intent.kind==='undo'){
            const history=vault.state.records[scoreRecordKey(intent.context)]?.history;
            const previous=history?.at(-1);
            if(previous&&!intent.prepared)intent.prepared=structuredClone({marks:previous.marks,orderKnown:previous.orderKnown,outOfOrder:previous.outOfOrder});
          }
          intent.result=await vault.capture(intent.context,intent.initial,edit,intent.kind??'marks',{revision:expected.revision,lastOperationId:expected.lastOperationId,validate:()=>intent.validate?.(vault)});
          this.pending.shift();
          // Receipt delivery is independent of local commit and cannot invalidate it.
          if(!this.paused)try{this.onSaved();}catch{/* The durable local record remains saved. */}
          this.publish();
        }catch(error){this.failure=error instanceof Error?error.message:String(error);break;}
      }
      this.running=false;if(!this.pending.length)this.recovered=false;this.publish();
    };
    const active=run();this.active=active;
    const clear=()=>{if(this.active===active)this.active=null;};void active.then(clear,clear);
    return active;
  }
}

/** Only this still-living document retains the unsaved actions. The registry
 * exposes none until that exact account/site has unlocked successfully. It is
 * not persistent storage and cannot survive a reload or process termination. */
export class CaptureRecoveryRegistry {
  private queues=new Map<string,ScoreCaptureQueue>();
  /** A document-wide departure guard may inspect this without revealing any
   * retained account, archer, mark or action while the device is locked. */
  hasOutstanding():boolean {return [...this.queues.values()].some(queue=>queue.snapshot().outstanding);}
  private key(vault:CaptureVault){return JSON.stringify([vault.state.bootstrap.siteId,vault.state.bootstrap.user.id]);}
  acquire(vault:CaptureVault):ScoreCaptureQueue {
    const key=this.key(vault),queue=this.queues.get(key)??new ScoreCaptureQueue(vault);
    queue.attach(vault);this.queues.set(key,queue);return queue;
  }
  async release(vault:CaptureVault):Promise<void>{
    const key=this.key(vault),queue=this.queues.get(key);if(!queue)return;
    await queue.pauseAndDetach();if(!queue.snapshot().outstanding&&this.queues.get(key)===queue)this.queues.delete(key);
  }
}
