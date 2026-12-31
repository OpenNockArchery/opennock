import type {SubmissionOutcome} from '../domain/submission-review';
import {openDB, type DBSchema, type IDBPDatabase} from 'idb';
import {Immer, current, isDraft, type Draft} from 'immer';
import type {Bootstrap, OperationReceipt, ScoreEnd, ScoreOperation} from '../domain/types';
import {scoreRecordKey} from '../domain/types';
import {workspaceAuthSchema} from '../domain/auth-context';
import {orderSettingsDraftPrefix,pendingOrderSettings,reconcileOrderSettings} from './order-settings';
import {detachRetiredScores,recaptureBase} from './retired-scores';
import {carryReviewSettings,combineReviewSettings,reviewSettingsPrefix} from './review-settings';

interface Cipher {iv: number[]; data: ArrayBuffer}
/** `id` names the rows of one vault and never changes. A vault started beside a
 * locked one has its own id and names its account in `userId`. `idSalt` keeps
 * attachment row names stable when the password, and so the salt, changes.
 * `setAside` marks a vault nobody could open yet: its rows are left as they are. */
interface StoredVault {id: string; loginHash: string; salt: number[]; revision: number; format?: 2; cipher: Cipher; userId?: string; idSalt?: number[]; setAside?: string}
interface Fragment {id: string; vaultId: string; cipher: Cipher}
interface VaultDB extends DBSchema {
  vaults: {key: string; value: StoredVault; indexes: {login: string}};
  meta: {key: string; value: string};
  bootstraps: {key: string; value: Fragment; indexes: {vault: string}};
  records: {key: string; value: Fragment; indexes: {vault: string}};
  operations: {key: string; value: Fragment; indexes: {vault: string}};
  drafts: {key: string; value: Fragment; indexes: {vault: string}};
  attachments: {key: string; value: Fragment; indexes: {vault: string}};
}
type Editable = Pick<ScoreEnd, 'marks'|'orderKnown'|'outOfOrder'>;
type SourceContext = Pick<ScoreEnd, 'source'|'sortedImport'|'writtenTotal'|'laneVisitId'|'evidenceId'|'evidencePage'|'orderDeclaration'>;
type History = Editable & Partial<SourceContext>;
export interface LocalScore {score: ScoreEnd; history: History[]; status: 'saved'|'received'|'conflict'|'blocked'|'rejected'; reason?: string}
export interface QueuedOperation {operation: ScoreOperation; conflictingRevision?:number; status: 'pending'|'conflict'|'blocked'|'rejected'; reason?: string; decision?:Omit<SubmissionOutcome,'operationId'>}
export interface LocalState {bootstrap: Bootstrap; records: Record<string, LocalScore>; outbox: QueuedOperation[]; drafts?:Record<string,unknown>; selection: {eventId?: string; roundId?:string; groupId?: string; entryId?: string; end?: number; grantId?: string}; selections?:Record<string,{entryId?:string;end:number}>; metrics: {saves: number; lastSaveMs: number; maxSaveMs: number; syncFailures: number; lastSyncAt: string|null}}
interface Metadata {selection: LocalState['selection']; selections?:LocalState['selections']; metrics:LocalState['metrics']; nextOrder:number; counts:{records:number;operations:number;drafts:number}}
interface IndexedOperation {queued:QueuedOperation; order:number}
const accountOf=(stored:StoredVault)=>stored.userId??stored.id;
/** A vault started beside a locked one does not use the account ID as its own. */
const hasVault=async(db:IDBPDatabase<VaultDB>,userId:string)=>(await db.getAll('vaults')).some(stored=>accountOf(stored)===userId);
/** The password does not open this vault. Nothing was changed. */
export class VaultPasswordError extends Error {
  constructor(cause:unknown,message='This device vault could not be unlocked. Use the password used when this device was first enrolled. Existing stored data was not changed.'){super(message,{cause});}
}
/** A restored site cannot take unsent work from before the restore yet. */
export class SavedWorkHeldError extends Error {
  constructor(when='after this work was saved'){super(`The site was restored ${when}. Everything is still saved on this device, but it can’t be sent yet. Don’t clear this browser’s data, and tell your club owner.`);}
}
export type PreparedDevice={status:'ready'|'missing'|'identity-mismatch'};
export interface UnlockOptions {mode:'existing'|'enroll'}
interface Changes {records:Map<string,LocalScore|undefined>; operations:Map<string,IndexedOperation|undefined>; drafts:Map<string,unknown>; attachments?:Map<string,Uint8Array|undefined>; bootstrap?:Bootstrap; nextOrder:number; combined?:StoredVault}
const encoder = new TextEncoder(), decoder = new TextDecoder(), immer = new Immer({autoFreeze:false});
const fragmentStores = ['bootstraps','records','operations','drafts'] as const;
const writeStores = ['vaults',...fragmentStores] as const;
const maxAttachmentBytes=10_000_000;
let connection: ReturnType<typeof openDB<VaultDB>>|undefined;
function database() {
  return connection??=openDB<VaultDB>('opennock-private-v1',3,{upgrade(db,oldVersion){
    if(oldVersion<1){const vaults=db.createObjectStore('vaults',{keyPath:'id'});vaults.createIndex('login','loginHash',{unique:true});db.createObjectStore('meta');}
    if(oldVersion<2)for(const name of fragmentStores)db.createObjectStore(name,{keyPath:'id'}).createIndex('vault','vaultId');
    if(oldVersion<3)db.createObjectStore('attachments',{keyPath:'id'}).createIndex('vault','vaultId');
  },blocking(){void connection?.then(db=>db.close());connection=undefined;},terminated(){connection=undefined;}});
}
/** Before an app-requested reload, check every account without opening its
 * private records. Drafts can contain unsent orders, practices or paper work.
 * Older vaults without separate fragments need an unlock before we can tell. */
export async function canReloadForUpdate():Promise<boolean>{
  try{
    const db=await database();
    const tx=db.transaction(['vaults','bootstraps','operations','drafts','attachments'],'readonly');
    const [vaults,bootstraps,operations,drafts,attachments]=await Promise.all([
      tx.objectStore('vaults').count(),tx.objectStore('bootstraps').count(),
      tx.objectStore('operations').count(),tx.objectStore('drafts').count(),
      tx.objectStore('attachments').count(),tx.done
    ]);
    return vaults===bootstraps&&operations===0&&drafts===0&&attachments===0;
  }catch{
    // Leave the existing app open if the browser cannot confirm storage state.
    return false;
  }
}
const random = (n:number) => crypto.getRandomValues(new Uint8Array(n));
async function hash(value:string) {return [...new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(value)))].map(n=>n.toString(16).padStart(2,'0')).join('');}
async function derive(password:string,salt:number[],extractable=false) {
  const material=await crypto.subtle.importKey('raw',encoder.encode(password),'PBKDF2',false,['deriveKey']);
  return crypto.subtle.deriveKey({name:'PBKDF2',salt:new Uint8Array(salt),iterations:310000,hash:'SHA-256'},material,{name:'AES-GCM',length:256},extractable,['encrypt','decrypt']);
}
async function encrypt(value:unknown,key:CryptoKey,aad:string):Promise<Cipher> {
  const iv=random(12);return {iv:[...iv],data:await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(aad)},key,encoder.encode(JSON.stringify(value)))};
}
async function encryptBytes(value:Uint8Array,key:CryptoKey,aad:string):Promise<Cipher> {
  const iv=random(12),copy=new Uint8Array(value.byteLength);copy.set(value);
  return {iv:[...iv],data:await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(aad)},key,copy)};
}
async function decrypt<T>(cipher:Cipher,key:CryptoKey,aad:string):Promise<T> {
  return JSON.parse(decoder.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(cipher.iv),additionalData:encoder.encode(aad)},key,cipher.data))) as T;
}
async function decryptBytes(cipher:Cipher,key:CryptoKey,aad:string):Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(cipher.iv),additionalData:encoder.encode(aad)},key,cipher.data));
}
async function batched<T,R>(values:T[],work:(value:T)=>Promise<R>):Promise<R[]> {
  const result:R[]=[];
  for(let offset=0;offset<values.length;offset+=64)result.push(...await Promise.all(values.slice(offset,offset+64).map(work)));
  return result;
}
function metadata(state:LocalState,nextOrder:number,counts:Metadata['counts']):Metadata {return {selection:state.selection,selections:state.selections,metrics:state.metrics,nextOrder,counts};}
function sourceContext(score:SourceContext):SourceContext {return {source:score.source,...(score.sortedImport?{sortedImport:true}:{}),writtenTotal:score.writtenTotal,laneVisitId:score.laneVisitId,evidenceId:score.evidenceId,evidencePage:score.evidencePage,orderDeclaration:score.orderDeclaration};}
function operationKey(operation:ScoreOperation) {return scoreRecordKey(operation);}
/** Saved without anyone writing something that could be lost: remembered
 * choices, copies of server data, and forms the app started or finished by
 * itself. These never stop two vaults from being combined. */
function holdsNoWork(key:string,value:unknown):boolean {
  if(value===null||key==='paperSelection'||['paper-view:','paper-card-index:','progress-season:','personal-comparison:','round-review:'].some(prefix=>key.startsWith(prefix)))return true;
  const draft=value as Record<string,any>;
  // A practice already on the server can be read again.
  if(key.startsWith('quick-practice:'))return draft.dirty===false;
  // The setup guide saves itself when it opens, and stays after it finishes.
  if(key.startsWith('club-setup:'))return !!draft.plan?.complete||!draft.plan&&!draft.clubCommand&&!draft.clubName&&!draft.organizerName&&
    !Object.keys(draft.archers??{}).length&&!draft.distance&&!draft.face&&!draft.customFace&&!draft.division&&
    ['Club practice','Practice'].includes(draft.name)&&draft.ends==='10'&&draft.arrows==='3'&&draft.policy==='single'&&draft.scorerIds?.length===1;
  if(key.startsWith('event-command:')){
    const [,,,area,form]=JSON.parse(key.slice('event-command:'.length)) as string[];
    // A round check can be run again. Its form is filled in by that check.
    return area==='operations'&&(form==='publication-review'||form==='publish'&&!draft.submitted&&!String(draft.reason??'').trim());
  }
  return false;
}
const staleMessage='This account was changed in another tab. Lock and unlock to load its saved state before continuing.';
export async function deviceId():Promise<string> {const db=await database(),tx=db.transaction('meta','readwrite',{durability:'strict'});let id=await tx.store.get('device');if(!id){id=crypto.randomUUID();await tx.store.put(id,'device');}await tx.done;return id;}

/** Changed encrypted fragments and their revision commit in one transaction.
 * Crypto runs before the transaction. Saved and memory change only after commit.
 * Capture does not serialize, encrypt or scan the accumulated outbox. */
export class Vault {
  private tail:Promise<unknown>=Promise.resolve();
  private closed=false;
  private suspended=false;
  private listeners=new Set<()=>void>();
  private operations=new Map<string,IndexedOperation>();
  private operationsByRecord=new Map<string,Set<string>>();
  private fragmentIds=new Map<string,string>();
  private bootstrapJSON:string;
  private constructor(private stored:StoredVault,private key:CryptoKey,public state:LocalState,private nextOrder:number,private counts:Metadata['counts'],indexed:IndexedOperation[],private loginIdentifier:string) {
    this.bootstrapJSON=JSON.stringify(state.bootstrap);
    for(const item of indexed)this.indexOperation(item.queued.operation.id,item);
  }
  private indexOperation(id:string,value:IndexedOperation|undefined) {
    const old=this.operations.get(id);
    if(old){const key=operationKey(old.queued.operation),ids=this.operationsByRecord.get(key);ids?.delete(id);if(!ids?.size)this.operationsByRecord.delete(key);}
    if(!value){this.operations.delete(id);return;}
    this.operations.set(id,value);const key=operationKey(value.queued.operation),ids=this.operationsByRecord.get(key)??new Set<string>();ids.add(id);this.operationsByRecord.set(key,ids);
  }
  private async fragmentId(store:typeof fragmentStores[number],key:string) {
    if(store==='bootstraps')return this.stored.id;
    if(store==='operations')return this.stored.id+':'+key;
    const cacheKey=store+':'+key;
    let id=this.fragmentIds.get(cacheKey);if(!id){id=this.stored.id+':'+await hash(cacheKey);this.fragmentIds.set(cacheKey,id);}return id;
  }
  private async attachmentId(key:string) {
    return hash(this.stored.id+':'+(this.stored.idSalt??this.stored.salt).join(',')+':attachment:'+key);
  }
  private async fragment(store:typeof fragmentStores[number],id:string,value:unknown):Promise<Fragment> {return {id,vaultId:this.stored.id,cipher:await encrypt(value,this.key,this.stored.id+':'+store+':'+id)};}
  static async prepared(loginIdentifier:string,userId?:string):Promise<PreparedDevice> {
    const db=await database(),hashed=await hash(loginIdentifier.trim().toLowerCase()),found=await db.getFromIndex('vaults','login',hashed);
    if(found)return {status:userId&&accountOf(found)!==userId?'identity-mismatch':'ready'};
    if(userId&&await hasVault(db,userId))return {status:'identity-mismatch'};
    return {status:'missing'};
  }
  /** A locked screen can choose its sign-in flow without reading identities or records. */
  static async hasPrepared():Promise<boolean> {return (await (await database()).count('vaults'))>0;}
  // Only the temporary key used for wrapping is extractable. The live vault
  // and every key unwrapped on a subsequent visit stay non-extractable.
  async wrapForSession(password:string,wrappingKey:CryptoKey){
    const iv=random(12),temporary=await derive(password,this.stored.salt,true);
    const wrapped=await crypto.subtle.wrapKey('raw',temporary,wrappingKey,{name:'AES-GCM',iv});
    return {iv:[...iv],wrapped:[...new Uint8Array(wrapped)]};
  }
  /** Read and decrypt one stored vault. A wrong password never changes it. */
  private static async open(id:string,password:string|CryptoKey,loginIdentifier:string):Promise<Vault> {
    const db=await database(),tx=db.transaction(writeStores,'readonly'),existing=await tx.objectStore('vaults').get(id);
    if(!existing)throw new Error('This device vault is unavailable. Its stored data was not changed.');
    const fragments=existing.format===2?await Promise.all(fragmentStores.map(store=>tx.objectStore(store).index('vault').getAll(existing.id))):null;
    await tx.done;
    const key=typeof password==='string'?await derive(password,existing.salt):password;
    // The first record tells a different password apart from damaged data.
    let first:Metadata|LocalState;
    try{first=await decrypt<Metadata|LocalState>(existing.cipher,key,existing.format===2?existing.id+':metadata':existing.id);}
    catch(error){throw new VaultPasswordError(error);}
    try {
      if(existing.format===2&&fragments){
        const meta=first as Metadata,[bootstraps,records,operations,drafts]=fragments;
        if(bootstraps.length!==1||records.length!==meta.counts.records||operations.length!==meta.counts.operations||drafts.length!==meta.counts.drafts)throw new Error('Missing fragments');
        const decode=<T>(store:typeof fragmentStores[number],item:Fragment)=>decrypt<T>(item.cipher,key,existing.id+':'+store+':'+item.id);
        const boot=await decode<Bootstrap>('bootstraps',bootstraps[0]);
        const decodedRecords=await batched(records,item=>decode<{key:string;value:LocalScore}>('records',item));
        const indexed=await batched(operations,item=>decode<IndexedOperation>('operations',item));indexed.sort((a,b)=>a.order-b.order);
        const decodedDrafts=await batched(drafts,item=>decode<{key:string;value:unknown}>('drafts',item));
        if(new Set(decodedRecords.map(r=>r.key)).size!==records.length||new Set(indexed.map(q=>q.queued.operation.id)).size!==operations.length||new Set(indexed.map(q=>q.order)).size!==operations.length||new Set(decodedDrafts.map(d=>d.key)).size!==drafts.length||indexed.some(q=>!Number.isSafeInteger(q.order)||q.order<0||q.order>=meta.nextOrder))throw new Error('Invalid fragments');
        const state:LocalState={bootstrap:boot,records:Object.fromEntries(decodedRecords.map(r=>[r.key,r.value])),outbox:indexed.map(item=>item.queued),drafts:Object.fromEntries(decodedDrafts.map(d=>[d.key,d.value])),selection:meta.selection,selections:meta.selections,metrics:meta.metrics};
        return new Vault(existing,key,state,meta.nextOrder,meta.counts,indexed,loginIdentifier);
      }
      const state=first as LocalState;
      const indexed=state.outbox.map((queued,order)=>({queued,order}));
      if(new Set(indexed.map(item=>item.queued.operation.id)).size!==indexed.length)throw new Error('Duplicate legacy operations');
      const vault=new Vault(existing,key,state,indexed.length,{records:0,operations:0,drafts:0},[],loginIdentifier);
      const changes:Changes={bootstrap:state.bootstrap,records:new Map(Object.entries(state.records)),operations:new Map(indexed.map(item=>[item.queued.operation.id,item])),drafts:new Map(Object.entries(state.drafts??{})),nextOrder:indexed.length};
      await vault.commit(state,changes);
      return vault;
    }catch(error){
      if(error instanceof Error&&error.message===staleMessage)throw error;
      throw new Error('This device vault could not be unlocked. Use the password used when this device was first enrolled. Existing stored data was not changed.',{cause:error});
    }
  }
  static async unlock(email:string,password:string|CryptoKey,bootstrap?:Bootstrap,options?:UnlockOptions):Promise<Vault> {
    if(!crypto.subtle)throw new Error('Use localhost or a trusted HTTPS origin to enable private offline storage.');
    const db=await database(),hashed=await hash(email.trim().toLowerCase()),found=await db.getFromIndex('vaults','login',hashed);
    if(bootstrap?.auth){
      const auth=workspaceAuthSchema.safeParse(bootstrap.auth);
      if(!auth.success||auth.data.mode==='hosted'&&(!auth.data.deviceIdentity||auth.data.deviceIdentity.userId!==bootstrap.user.id||auth.data.workspace.siteId!==bootstrap.siteId||await hash(auth.data.deviceIdentity.loginIdentifier.trim().toLowerCase())!==hashed))throw new Error('The workspace device identity does not match. Stored records were not changed.');
    }
    if(found){
      if(options?.mode==='enroll')throw new Error('This account already has a prepared device vault. Unlock its original records; a new password cannot replace them.');
      if(bootstrap&&bootstrap.user.id!==accountOf(found))throw new Error('Account identity changed. Stored scores require recovery.');
      const vault=await Vault.open(found.id,password,email.trim().toLowerCase());
      try{if(bootstrap)await vault.refresh(bootstrap);}catch(error){await vault.lock();throw error;}return vault;
    }
    if(typeof password!=='string'||options?.mode==='existing')throw new Error('No prepared device vault matches this identifier. Sign in online and explicitly prepare this browser; existing stored data was not changed.');
    if(!bootstrap)throw new Error('Sign in online once before using this device offline.');
    if(await hasVault(db,bootstrap.user.id))throw new Error('This account is already prepared under its original device sign-in identifier. Existing stored data was not changed.');
    return Vault.create(hashed,email.trim().toLowerCase(),password,bootstrap);
  }
  /** Add an empty vault. With `locked`, set that vault aside in the same
   * transaction: every encrypted row stays exactly as it was. */
  private static async create(loginHash:string,loginIdentifier:string,password:string,bootstrap:Bootstrap,locked?:StoredVault):Promise<Vault> {
    const id=locked?bootstrap.user.id+'~'+crypto.randomUUID():bootstrap.user.id,salt=[...random(16)],key=await derive(password,salt);
    const state:LocalState={bootstrap,records:{},outbox:[],selection:{},metrics:{saves:0,lastSaveMs:0,maxSaveMs:0,syncFailures:0,lastSyncAt:null}};
    const counts={records:0,operations:0,drafts:0};
    const stored:StoredVault={id,loginHash,salt,revision:0,format:2,cipher:await encrypt(metadata(state,0,counts),key,id+':metadata'),...(locked?{userId:bootstrap.user.id}:{})};
    const vault=new Vault(stored,key,state,0,counts,[],loginIdentifier),boot=await vault.fragment('bootstraps',stored.id,bootstrap),db=await database(),tx=db.transaction(writeStores,'readwrite',{durability:'strict'});
    try{
      const vaults=tx.objectStore('vaults');
      if(locked){
        const current=await vaults.get(locked.id);
        if(!current||current.revision!==locked.revision||current.loginHash!==loginHash)throw new Error(staleMessage);
        await vaults.put({...current,loginHash:'set-aside:'+current.id,revision:current.revision+1,setAside:new Date().toISOString()});
      }
      await vaults.add(stored);await tx.objectStore('bootstraps').add(boot);await tx.done;
    }catch(error){try{tx.abort();}catch{}await tx.done.catch(()=>{});throw error;}
    return vault;
  }
  /** The server accepted a new password, but this device's vault still needs the
   * old one. Open it with the old password and protect everything with the new
   * one. The device keeps one complete vault whichever step is interrupted. */
  static async reprotect(oldPassword:string,newPassword:string,bootstrap:Bootstrap):Promise<Vault> {
    const found=await Vault.locate(bootstrap);
    const vault=await Vault.open(found.id,oldPassword,bootstrap.user.email.trim().toLowerCase());
    // Check it against the current site first. A refusal then changes nothing.
    try{await vault.refresh(bootstrap);await vault.changePassword(newPassword);return vault;}
    catch(error){await vault.lock();throw error;}
  }
  /** Carry on without the old password. The locked vault stays on the device. */
  static async startBeside(newPassword:string,bootstrap:Bootstrap):Promise<Vault> {
    const found=await Vault.locate(bootstrap);
    return Vault.create(found.loginHash,bootstrap.user.email.trim().toLowerCase(),newPassword,bootstrap,found);
  }
  private static async locate(bootstrap:Bootstrap):Promise<StoredVault> {
    if(bootstrap.auth?.mode==='hosted')throw new Error('Hosted workspaces keep their separate device password.');
    const db=await database(),found=await db.getFromIndex('vaults','login',await hash(bootstrap.user.email.trim().toLowerCase()));
    if(!found||accountOf(found)!==bootstrap.user.id)throw new Error('This account’s saved work was not found on this device. Nothing was changed.');
    return found;
  }
  /** Encrypt every row again under a new salt and password, then swap them all in
   * one transaction. An interruption leaves the vault under the old password. */
  private changePassword(password:string):Promise<void> {return this.enqueue(async()=>{
    const db=await database(),id=this.stored.id,oldKey=this.key,salt=[...random(16)],key=await derive(password,salt);
    const names=[...fragmentStores,'attachments'] as const,tx=db.transaction(['vaults',...names],'readonly');
    const current=await tx.objectStore('vaults').get(id),rows=await Promise.all(names.map(store=>tx.objectStore(store).index('vault').getAll(id)));
    await tx.done;
    if(!current||current.revision!==this.stored.revision)throw new Error(staleMessage);
    const next:Fragment[][]=[];
    for(const [index,store]of names.entries()){
      const aad=(row:Fragment)=>new TextEncoder().encode(id+':'+store+':'+row.id);
      const reseal=async(row:Fragment):Promise<Fragment>=>{
        const iv=random(12),plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:new Uint8Array(row.cipher.iv),additionalData:aad(row)},oldKey,row.cipher.data);
        return {...row,cipher:{iv:[...iv],data:await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad(row)},key,plain)}};
      };
      // Photos can be several megabytes each, so convert those one at a time.
      if(store==='attachments'){const converted:Fragment[]=[];for(const row of rows[index])converted.push(await reseal(row));next.push(converted);}
      else next.push(await batched(rows[index],reseal));
    }
    const stored:StoredVault={...this.stored,salt,idSalt:this.stored.idSalt??this.stored.salt,revision:this.stored.revision+1,cipher:await encrypt(metadata(this.state,this.nextOrder,this.counts),key,id+':metadata')};
    const write=db.transaction(['vaults',...names],'readwrite',{durability:'strict'});
    try{
      const latest=await write.objectStore('vaults').get(id);
      if(!latest||latest.revision!==this.stored.revision)throw new Error(staleMessage);
      for(const [index,store]of names.entries())for(const row of next[index])await write.objectStore(store).put(row);
      await write.objectStore('vaults').put(stored);await write.done;
    }catch(error){try{write.abort();}catch{}await write.done.catch(()=>{});throw error;}
    this.stored=stored;this.key=key;
  });}
  /** How many earlier vaults for this account still need an old password. */
  async lockedWork():Promise<number> {
    const account=accountOf(this.stored),all=await (await database()).getAll('vaults');
    return all.filter(item=>item.setAside&&accountOf(item)===account).length;
  }
  /** Try an old password on the work set aside earlier. Everything it opens
   * joins this vault, and its rows leave the old one, in one transaction. */
  async recoverLockedWork(oldPassword:string):Promise<number> {
    const account=accountOf(this.stored),all=await (await database()).getAll('vaults');
    let recovered=0;
    for(const item of all.filter(item=>item.setAside&&accountOf(item)===account)){
      let locked:Vault;
      try{locked=await Vault.open(item.id,oldPassword,this.loginIdentifier);}
      catch(error){if(error instanceof VaultPasswordError)continue;throw error;}
      try{await this.combine(locked);recovered++;}finally{await locked.lock();}
    }
    if(!recovered)throw new VaultPasswordError(undefined,'That password doesn’t open the saved work. Nothing was changed.');
    // Apply the same checks as any reconnecting device before delivery.
    await this.refresh(this.state.bootstrap);
    return recovered;
  }
  private combine(locked:Vault):Promise<void> {return this.enqueue(async()=>{
    const from=locked.state,here=this.state;
    if(from.bootstrap.user.id!==here.bootstrap.user.id||from.bootstrap.siteId!==here.bootstrap.siteId)throw new Error('The saved work belongs to another account or site. It was not changed.');
    if(from.bootstrap.generation!==here.bootstrap.generation)throw new SavedWorkHeldError();
    const changes:Changes={records:new Map(),operations:new Map(),drafts:new Map(),attachments:new Map(),nextOrder:this.nextOrder,combined:locked.stored};
    // Both copies may hold unsent edits to one end. Finish sending the current
    // ones first; the server then compares the earlier edits as usual.
    if([...locked.operationsByRecord.keys()].some(key=>this.operationsByRecord.has(key)))throw new Error('This device has unsent changes to the same ends. Sync or resolve those first, then try again. The earlier work was not changed.');
    for(const [key,record]of Object.entries(from.records))if(locked.operationsByRecord.has(key)||!here.records[key])changes.records.set(key,record);
    for(const queued of from.outbox)if(!this.operations.has(queued.operation.id))changes.operations.set(queued.operation.id,{queued,order:changes.nextOrder++});
    const settings=(drafts:LocalState['drafts'])=>Object.entries(drafts??{}).filter(([key])=>key.startsWith(orderSettingsDraftPrefix)).map(([,value])=>(value as {order:number}).order);
    const shift=Math.max(-1,...settings(here.drafts))+1;
    for(const [key,value]of Object.entries(from.drafts??{})){
      const mine=here.drafts?.[key];
      if(mine!==undefined&&key.startsWith(reviewSettingsPrefix)){
        // Settings never stop recovery, but one that was never saved to the
        // account must not disappear behind this device's newer copy.
        const combined=combineReviewSettings(here.bootstrap,key,mine,value);
        if(combined!==mine)changes.drafts.set(key,combined);
        continue;
      }
      if(mine!==undefined){
        if(JSON.stringify(mine)===JSON.stringify(value)||holdsNoWork(key,value))continue;
        if(!holdsNoWork(key,mine))throw new Error('This device has a newer unfinished form for the same record. Save or discard that form, then try again. The earlier work was not changed.');
      }
      changes.drafts.set(key,key.startsWith(orderSettingsDraftPrefix)?{...(value as object),order:(value as {order:number}).order+shift}:value);
      const bytes=await locked.storedAttachment(key);if(bytes)changes.attachments!.set(key,bytes);
    }
    const files=await (await database()).countFromIndex('attachments','vault',locked.stored.id);
    if(files!==changes.attachments!.size)throw new Error('Some saved photos could not be matched to their forms. The earlier work was not changed.');
    const next:LocalState={...here,
      records:{...here.records,...Object.fromEntries(changes.records)} as LocalState['records'],
      outbox:[...here.outbox,...[...changes.operations.values()].map(item=>item!.queued)],
      drafts:{...here.drafts,...Object.fromEntries(changes.drafts)}};
    await this.commit(next,changes);
  });}
  private async storedAttachment(key:string):Promise<Uint8Array|undefined> {
    const id=await this.attachmentId(key),row=await (await database()).get('attachments',id);
    return row?decryptBytes(row.cipher,this.key,this.stored.id+':attachments:'+id):undefined;
  }
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return()=>this.listeners.delete(listener);};
  snapshot=()=>this.state;
  readDraft<T>(key:string):T|undefined{return this.state.drafts?.[key] as T|undefined;}
  async saveDraft(key:string,value:unknown):Promise<void>{await this.mutate(state=>{state.drafts??={};if(value===undefined)delete state.drafts[key];else state.drafts[key]=value;});}
  /** Someone can reopen a form and change its draft before an earlier reply arrives.
   * A reply replaces only its own draft, checked in the same step as the write. False means it was left alone. */
  async replaceDraft<T>(key:string,own:(stored:T)=>boolean,value?:unknown):Promise<boolean>{return this.mutate(state=>{
    const stored=state.drafts?.[key] as T|undefined;if(!stored||!own(stored))return false;
    if(value===undefined)delete state.drafts![key];else state.drafts![key]=value;return true;
  },{skipUnchanged:true});}
  async saveAttachmentDraft(key:string,value:unknown,bytes:Uint8Array):Promise<void>{
    if(!key||key.length>1024||['__proto__','prototype','constructor'].includes(key))throw new Error('Invalid encrypted draft key.');
    if(value===undefined)throw new Error('An attachment draft must include its associated draft value.');
    if(!(bytes instanceof Uint8Array)||bytes.byteLength>maxAttachmentBytes)throw new Error('An attachment must be 10,000,000 bytes or smaller.');
    const copy=new Uint8Array(bytes.byteLength);copy.set(bytes);
    await this.enqueue(async()=>{
      const next=immer.produce(this.state,draft=>{draft.drafts??={};draft.drafts[key]=value;});
      await this.commit(next,{records:new Map(),operations:new Map(),drafts:new Map([[key,value]]),attachments:new Map([[key,copy]]),nextOrder:this.nextOrder});
    });
  }
  async readDraftAttachment(key:string):Promise<Uint8Array|undefined>{
    return this.enqueue(async()=>{
      if(!Object.hasOwn(this.state.drafts??{},key))return undefined;
      const id=await this.attachmentId(key),db=await database(),tx=db.transaction(['vaults','attachments'],'readonly');
      const [current,stored]=await Promise.all([tx.objectStore('vaults').get(this.stored.id),tx.objectStore('attachments').get(id)]);
      await tx.done;
      if(!current||current.revision!==this.stored.revision)throw new Error(staleMessage);
      if(!stored||stored.vaultId!==this.stored.id)throw new Error('The saved attachment is unavailable. Keep this draft for recovery.');
      let result:Uint8Array;
      try{result=await decryptBytes(stored.cipher,this.key,this.stored.id+':attachments:'+id);}
      catch(error){throw new Error('The saved attachment could not be unlocked. Keep this draft for recovery.',{cause:error});}
      if(result.byteLength>maxAttachmentBytes)throw new Error('The saved attachment exceeds the supported size. Keep this draft for recovery.');
      const verify=await db.get('vaults',this.stored.id);
      if(!verify||verify.revision!==this.stored.revision)throw new Error(staleMessage);
      if(!Object.hasOwn(this.state.drafts??{},key))throw new Error('The attachment draft changed while it was being read. Lock and unlock before continuing.');
      return result;
    });
  }
  async deleteAttachmentDraft(key:string):Promise<void>{
    if(!key||key.length>1024||['__proto__','prototype','constructor'].includes(key))throw new Error('Invalid encrypted draft key.');
    await this.enqueue(async()=>{
      const next=immer.produce(this.state,draft=>{if(draft.drafts)delete draft.drafts[key];});
      await this.commit(next,{records:new Map(),operations:new Map(),drafts:new Map([[key,undefined]]),attachments:new Map([[key,undefined]]),nextOrder:this.nextOrder});
    });
  }
  private enqueue<T>(run:()=>Promise<T>):Promise<T> {if(this.closed||this.suspended)return Promise.reject(new Error('Unlock this device before saving.'));const result=this.tail.then(()=>{if(this.closed)throw new Error('Unlock this device before saving.');return run();});this.tail=result.catch(()=>{});return result;}
  private async commit(next:LocalState,changes:Changes):Promise<void> {
    const start=performance.now(),counts={...this.counts};
    for(const [key,value]of changes.records)counts.records+=value?(this.stored.format!==2||!this.state.records[key]?1:0):(this.state.records[key]?-1:0);
    for(const [id,value]of changes.operations)counts.operations+=value?(!this.operations.has(id)?1:0):(this.operations.has(id)?-1:0);
    for(const [key,value]of changes.drafts)counts.drafts+=value!==undefined?(this.stored.format!==2||!Object.hasOwn(this.state.drafts??{},key)?1:0):(Object.hasOwn(this.state.drafts??{},key)?-1:0);
    type Prepared={store:typeof fragmentStores[number];id:string;fragment?:Fragment};
    const jobs:{store:typeof fragmentStores[number];key:string;value:unknown}[]=[];
    if(changes.bootstrap)jobs.push({store:'bootstraps',key:this.stored.id,value:changes.bootstrap});
    for(const [key,value]of changes.records)jobs.push({store:'records',key,value:value===undefined?undefined:{key,value}});
    for(const [key,value]of changes.operations)jobs.push({store:'operations',key,value});
    for(const [key,value]of changes.drafts)jobs.push({store:'drafts',key,value:value===undefined?undefined:{key,value}});
    const prepared:Prepared[]=await batched(jobs,async job=>{const id=await this.fragmentId(job.store,job.key);return {store:job.store,id,fragment:job.value===undefined?undefined:await this.fragment(job.store,id,job.value)};});
    const preparedAttachments=await batched([...(changes.attachments??new Map())],async([key,bytes])=>{
      const id=await this.attachmentId(key);
      return {id,fragment:bytes===undefined?undefined:{id,vaultId:this.stored.id,cipher:await encryptBytes(bytes,this.key,this.stored.id+':attachments:'+id)}};
    });
    const stored:StoredVault={...this.stored,format:2,revision:this.stored.revision+1,cipher:await encrypt(metadata(next,changes.nextOrder,counts),this.key,this.stored.id+':metadata')};
    const transactionStores:Array<(typeof writeStores)[number]|'attachments'>=changes.attachments?.size||changes.combined? [...writeStores,'attachments']:[...writeStores];
    const db=await database(),tx=db.transaction(transactionStores,'readwrite',{durability:'strict'});
    try{
      const current=await tx.objectStore('vaults').get(this.stored.id);
      if(!current||current.revision!==this.stored.revision)throw new Error(staleMessage);
      for(const item of prepared){const store=tx.objectStore(item.store);if(item.fragment)await store.put(item.fragment);else await store.delete(item.id);}
      for(const item of preparedAttachments){const store=tx.objectStore('attachments');if(item.fragment)await store.put(item.fragment);else await store.delete(item.id);}
      if(changes.combined){
        const {id,revision}=changes.combined,other=await tx.objectStore('vaults').get(id);
        if(!other||other.revision!==revision)throw new Error(staleMessage);
        for(const name of [...fragmentStores,'attachments'] as const)for(const key of await tx.objectStore(name).index('vault').getAllKeys(id))await tx.objectStore(name).delete(key);
        await tx.objectStore('vaults').delete(id);
      }
      await tx.objectStore('vaults').put(stored);await tx.done;
    }catch(error){try{tx.abort();}catch{}await tx.done.catch(()=>{});throw error;}
    this.stored=stored;this.counts=counts;this.nextOrder=changes.nextOrder;
    for(const [id,value]of changes.operations)this.indexOperation(id,value);
    if(changes.bootstrap)this.bootstrapJSON=JSON.stringify(changes.bootstrap);
    const elapsed=performance.now()-start;
    this.state={...next,metrics:{...next.metrics,lastSaveMs:elapsed,maxSaveMs:Math.max(next.metrics.maxSaveMs,elapsed)}};
    for(const listener of this.listeners)listener();
  }
  async mutate<T>(change:(next:LocalState)=>T,options:{skipUnchanged?:boolean}={}):Promise<T> {return this.enqueue(async()=>{
    let result:T;
    const next=immer.produce(this.state,draft=>{const value=change(draft as LocalState);result=(isDraft(value)?current(value as Draft<T>):value) as T;});
    if(options.skipUnchanged&&next===this.state)return result!;
    const changes:Changes={records:new Map(),operations:new Map(),drafts:new Map(),attachments:new Map(),nextOrder:this.nextOrder};
    if(next.bootstrap!==this.state.bootstrap&&JSON.stringify(next.bootstrap)!==this.bootstrapJSON)changes.bootstrap=next.bootstrap;
    if(next.records!==this.state.records)for(const key of new Set([...Object.keys(this.state.records),...Object.keys(next.records)]))if(next.records[key]!==this.state.records[key])changes.records.set(key,next.records[key]);
    if(next.drafts!==this.state.drafts)for(const key of new Set([...Object.keys(this.state.drafts??{}),...Object.keys(next.drafts??{})]))if(next.drafts?.[key]!==this.state.drafts?.[key]){changes.drafts.set(key,next.drafts?.[key]);if(next.drafts?.[key]===undefined)changes.attachments?.set(key,undefined);}
    if(next.outbox!==this.state.outbox){
      const remaining=new Set(this.operations.keys()),seen=new Set<string>();
      for(const queued of next.outbox){const id=queued.operation.id;if(seen.has(id))throw new Error('A queued operation ID must be unique.');seen.add(id);remaining.delete(id);const old=this.operations.get(id);if(old?.queued!==queued)changes.operations.set(id,{queued,order:old?.order??changes.nextOrder++});}
      for(const id of remaining)changes.operations.set(id,undefined);
    }
    await this.commit(next,changes);return result!;
  });}
  async refresh(bootstrap:Bootstrap) {
    const auth=bootstrap.auth?workspaceAuthSchema.safeParse(bootstrap.auth):undefined;
    const loginIdentifier=auth?.success&&auth.data.mode==='hosted'&&auth.data.deviceIdentity?auth.data.deviceIdentity.loginIdentifier.trim().toLowerCase():undefined;
    await this.mutate(state=>{
    if(bootstrap.user.id!==accountOf(this.stored)||bootstrap.siteId!==state.bootstrap.siteId)throw new Error('The online account or site changed. Sign in with this device account before syncing; saved work is retained.');
    if(auth&&!auth.success||auth?.success&&auth.data.mode==='hosted'&&(!auth.data.deviceIdentity||auth.data.deviceIdentity.userId!==accountOf(this.stored)||auth.data.workspace.siteId!==bootstrap.siteId||loginIdentifier!==this.loginIdentifier)||state.bootstrap.auth?.mode==='hosted'&&(auth?.data?.mode!=='hosted'||auth.data.workspace.id!==state.bootstrap.auth.workspace.id))throw new Error('The workspace device identity changed. Saved work is retained; lock and verify sign-in before syncing.');
    // Concurrent refreshes can arrive in reverse order. Check inside the write
    // queue so a delayed snapshot cannot restore older scores or permissions.
    if(bootstrap.generation<state.bootstrap.generation)throw new Error('A delayed response belongs to an earlier site generation. Current device records were retained; retry sync.');
    if(bootstrap.generation===state.bootstrap.generation&&bootstrap.revision<state.bootstrap.revision)return;
    const generationChanged=bootstrap.generation!==state.bootstrap.generation;
    if(generationChanged&&state.outbox.length)throw new SavedWorkHeldError('while this device has pending scores');
    if(generationChanged&&pendingOrderSettings(state).length)throw new SavedWorkHeldError('while this device has pending work');
    if(generationChanged&&Object.keys(state.drafts??{}).some(key=>key.startsWith('paper-card-command:')||key.startsWith('paper-card-editor:')))throw new SavedWorkHeldError('while this device has pending paper cards');
    const earlierGeneration=state.bootstrap.generation;
    if(JSON.stringify(bootstrap)!==this.bootstrapJSON)state.bootstrap=bootstrap;
    if(generationChanged)carryReviewSettings(state,earlierGeneration);
    if(!generationChanged)detachRetiredScores(state);
    reconcileOrderSettings(state);
    const remoteByKey=new Map(bootstrap.scores.map(score=>[scoreRecordKey(score),score]));
    for(const [key,local]of Object.entries(state.records)){
      if(this.operationsByRecord.has(key))continue;
      const remote=remoteByKey.get(key);
      if(remote&&(generationChanged||remote.revision>=local.score.revision)){
        const content=(score:ScoreEnd)=>JSON.stringify({marks:score.marks,orderKnown:score.orderKnown,outOfOrder:score.outOfOrder,...sourceContext(score)});
        const sameOwnHead=!generationChanged&&!!remote.lastOperationId&&remote.lastOperationId===local.score.lastOperationId&&remote.revision===local.score.revision&&content(remote)===content(local.score);
        const status=remote.conflict||remote.contextReview?'conflict':'received';
        if(generationChanged||JSON.stringify(remote)!==JSON.stringify(local.score)||local.status!==status)state.records[key]={score:remote,history:sameOwnHead&&!remote.conflict?local.history:[],status,reason:remote.contextReview?.reason??(remote.conflict?'Another version was received. Review this record with an administrator.':undefined)};
      }else if(generationChanged&&!remote)delete state.records[key];
    }
  },{skipUnchanged:true});}
  async capture(context:Omit<ScoreOperation,'id'|'baseRevision'|'predecessorId'|'marks'|'orderKnown'|'outOfOrder'|'kind'|'clientAt'>&{keeperName:string;actorId:string},initial:ScoreEnd,edit:(score:ScoreEnd)=>Editable,kind:ScoreOperation['kind']='marks',expected?:Pick<ScoreEnd,'revision'|'lastOperationId'>&{validate?:()=>void}):Promise<ScoreEnd> {
    return this.enqueue(async()=>{
      expected?.validate?.();
      const key=scoreRecordKey(context),local=this.state.records[key];
      if(scoreRecordKey(initial)!==key||initial.eventId!==context.eventId||initial.slot!==context.slot)throw new Error('The selected round or keeper changed. Select the intended record before saving.');
      if(local&&['conflict','blocked','rejected'].includes(local.status))throw new Error('Resolve this record before entering another mark. Your saved record is retained.');
      const remote=!local&&(expected||this.state.bootstrap.retiredScores?.length)?this.state.bootstrap.scores.find(score=>scoreRecordKey(score)===key):undefined;
      const previous=local?.score??remote??initial,history=local?.history??[];
      const base=(!local&&!remote?recaptureBase(this.state.bootstrap,context,initial,kind):undefined)??previous;
      if(expected&&(context.siteId!==this.state.bootstrap.siteId||context.generation!==this.state.bootstrap.generation||context.actorId!==this.state.bootstrap.user.id))throw new Error('The account or restored site changed. These unsaved changes retain their original context; record them separately before discarding.');
      if(expected&&(previous.revision!==expected.revision||previous.lastOperationId!==expected.lastOperationId))throw new Error('This score changed after the unsaved action. It cannot be retried over the newer record. Record the intended changes separately before discarding and reviewing the current score.');
      if(previous.contextReview)throw new Error('Resolve this record before entering another mark. Its captured context needs review.');
      if((previous.lastOperationId||previous.marks.length||local)&&(previous.source!==context.source||previous.sortedImport!==context.sortedImport||previous.evidenceId!==context.evidenceId||previous.evidencePage!==context.evidencePage))throw new Error('This record retains its original source and evidence page. Use the original workflow or an attributable source review.');
      if(kind==='undo'&&!history.length)throw new Error('There is no local edit to undo for this end.');
      const edited=kind==='undo'?history[history.length-1]:edit(structuredClone(previous));
      const revised:Editable={marks:structuredClone(edited.marks),orderKnown:edited.orderKnown,outOfOrder:edited.outOfOrder};
      const source=kind==='undo'&&'source'in edited?sourceContext(edited as SourceContext):sourceContext(context);
      // Ordinary edits and Undo stay with the first captured setup, including unknown legacy context.
      if(previous.lastOperationId||previous.marks.length||local){source.laneVisitId=previous.laneVisitId;source.source=previous.source;source.evidenceId=previous.evidenceId;source.evidencePage=previous.evidencePage;source.orderDeclaration=previous.orderDeclaration;if(previous.sortedImport)source.sortedImport=true;}
      if(source.sortedImport&&(source.source!=='paper'||!source.evidenceId||!source.evidencePage||source.orderDeclaration||
          revised.orderKnown||revised.outOfOrder||kind==='sequence'||kind==='order'))
        throw new Error('Keep the original card and leave shooting order unknown for a sorted import.');
      if(previous.orderDeclaration&&revised.orderKnown!==previous.orderKnown)throw new Error('This end retains its recorded shooting order. An official can correct it in score review.');
      const {keeperName,actorId,...operationContext}=context;
      const operation:ScoreOperation={...operationContext,...source,...revised,id:crypto.randomUUID(),baseRevision:base.revision,predecessorId:base.lastOperationId||null,kind,clientAt:new Date().toISOString()};
      const score:ScoreEnd={...previous,...revised,...source,eventId:context.eventId,roundId:context.roundId,policyDeclarationId:context.policyDeclarationId,entryId:context.entryId,keeperId:context.keeperId,slot:context.slot,end:context.end,id:previous.id||key,revision:base.revision+1,lastOperationId:operation.id,clientAt:operation.clientAt,receivedAt:'',keeperName,actorId};
      const record:LocalScore={score,history:kind==='undo'?history.slice(0,-1):[...history,{marks:previous.marks,orderKnown:previous.orderKnown,outOfOrder:previous.outOfOrder,...sourceContext(previous)}].slice(-100),status:'saved'};
      const queued:QueuedOperation={operation,status:'pending'};
      const next:LocalState={...this.state,records:{...this.state.records,[key]:record},outbox:[...this.state.outbox,queued],metrics:{...this.state.metrics,saves:this.state.metrics.saves+1}};
      await this.commit(next,{records:new Map([[key,record]]),operations:new Map([[operation.id,{queued,order:this.nextOrder}]]),drafts:new Map(),nextOrder:this.nextOrder+1});return score;
    });
  }
  async receipt(receipts:OperationReceipt[]) {await this.enqueue(async()=>{
    const changes:Changes={records:new Map(),operations:new Map(),drafts:new Map(),nextOrder:this.nextOrder};
    for(const receipt of receipts){
      const indexed=changes.operations.has(receipt.operationId)?changes.operations.get(receipt.operationId):this.operations.get(receipt.operationId);if(!indexed)continue;
      const queued=indexed.queued,key=operationKey(queued.operation),local=changes.records.get(key)??this.state.records[key];
      if(receipt.status==='received'||receipt.status==='duplicate'){
        if(!Number.isSafeInteger(receipt.revision)||receipt.revision!==queued.operation.baseRevision+1||!receipt.receivedAt||!Number.isFinite(Date.parse(receipt.receivedAt)))throw new Error('The server receipt was incomplete or inconsistent. Your saved operation remains queued.');
        changes.operations.set(receipt.operationId,undefined);
        if(local?.score.lastOperationId===receipt.operationId)changes.records.set(key,{...local,status:'received',reason:undefined,score:{...local.score,receivedAt:receipt.receivedAt,revision:receipt.revision!}});
      }else if(receipt.status==='blocked'&&['concurrent-change','predecessor-pending','declaration-pending'].includes(receipt.retry??'')){
        // This is no receipt: keep the exact pending command and its descendants.
        // An old delayed response must never reopen a record needing reconciliation.
        if(queued.status!=='pending')continue;
      }else{
        changes.operations.set(receipt.operationId,{...indexed,queued:{...queued,status:receipt.status,reason:receipt.reason,...(receipt.status==='conflict'&&receipt.conflictingRevision?{conflictingRevision:receipt.conflictingRevision}:{})}});
        if(local)changes.records.set(key,{...local,status:receipt.status,reason:receipt.reason});
        for(const id of this.operationsByRecord.get(key)??[]){
          if(id===receipt.operationId)continue;
          const next=changes.operations.has(id)?changes.operations.get(id):this.operations.get(id);
          if(next&&next.order>indexed.order)changes.operations.set(id,{...next,queued:{...next.queued,status:'blocked',reason:'An earlier operation needs reconciliation.'}});
        }
      }
    }
    const records=changes.records.size?{...this.state.records,...Object.fromEntries(changes.records)} as LocalState['records']:this.state.records;
    const outbox=changes.operations.size?this.state.outbox.flatMap(q=>{if(!changes.operations.has(q.operation.id))return [q];const item=changes.operations.get(q.operation.id);return item?[item.queued]:[];}):this.state.outbox;
    await this.commit({...this.state,records,outbox,metrics:{...this.state.metrics,lastSyncAt:new Date().toISOString()}},changes);
  });}
  /** Freeze new writes before draining already-accepted transactions for departure. */
  suspend(){this.suspended=true;}
  resume(){if(!this.closed)this.suspended=false;}
  async drain(){await this.tail;}
  async lock(){this.suspend();await this.tail;this.closed=true;this.listeners.clear();this.operations.clear();this.operationsByRecord.clear();this.fragmentIds.clear();this.key=null as unknown as CryptoKey;this.state=null as unknown as LocalState;this.bootstrapJSON='';this.loginIdentifier='';}
}
