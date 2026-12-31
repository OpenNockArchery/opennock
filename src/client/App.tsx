import {ForgotPassword} from './ForgotPassword';
import {showFocusedSection} from './section-row';
import {assignmentActive,scopedPaperAssignment} from '../domain/scoring-assignments';
import {reviewAccess} from './review-access';
import {finishSignOut,queueSignOut,signOutPending} from './pending-logout';
import type {Joined} from './views/ShootCodes';
import {clearWorkspaceHistory,initialWorkspaceEntry,useWorkspaceHistory,type Page,type AdminSection} from './workspace-history';
import {deviceSessionBinding,discardExpiredSession,forgetDeviceSession,hasDeviceSession,matchPreparedSession,resumeDeviceSession,startDeviceSession,watchDeviceSession} from './device-session';
import type {ReviewTarget} from '../domain/season';
import {QuickPracticeView} from './views/QuickPracticeView';
import {deliverPractices,localPractices,prunePractices} from './quick-practice';
import {deliverReviewSettings} from './review-settings';
import {SetupWizard} from './views/SetupWizard';
import {EventsView} from './views/EventsView';
import {ClubsView} from './views/ClubsView';
import {useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {flushSync} from 'react-dom';
import {LogOut, Menu, Settings2, X} from 'lucide-react';
import {destinationIcons} from './destination-icons';
import {grantAllows,roundIdOf} from '../domain/types';
import type {Bootstrap, User} from '../domain/types';
import type {WorkspaceDestination} from '../domain/auth-context';
import {api, ApiFailure, ApiTransportFailure, checkedReceipts, post, setRequestIdentity, SyncRetryGate} from './api';
import {canUsePreparedScoring,savedWorkPassword} from './prepared-sign-in';
import {canReloadForUpdate,SavedWorkHeldError,Vault,VaultPasswordError} from './persistence';
import {OldPasswordStep,PasswordResetNotice,ResetPassword,takeResetToken,useLockedWork} from './PasswordReset';
import {evidenceUploadsNeedingRecovery,pendingEvidenceUploads,useEvidenceUploadDelivery} from './evidence-uploads';
import {paperCardCommandsNeedingRecovery,pendingPaperCardCommands,usePaperCardDelivery} from './paper-card-commands';
import {Scoring} from './Scoring';
import {DeviceButton} from './DeviceButton';
import {Home,type ScoringStartDestination} from './ScoringStart';
import {Account} from './Account';
import {activateOfflineUpdateWhenSafe,repairOfflineShell,useOfflineShell} from './offline-shell';
import {StorageHealth} from './StorageHealth';
import {useAuthCooldown} from './auth-cooldown';
import {checkedDestinations,checkedSession,type WorkspaceSession} from './auth-context';
import {HostedLogin,PreparedUnlock} from './HostedLogin';
import {SourceLinks} from './SourceLinks';
import {HostedRenewalGate} from './hosted-renewal';
import {hostedSignInFailure,scoringAccessEnded} from './pending-work';
import {PendingWork} from './PendingWork';
import {pendingOrderSettings,nextReadyOrderSetting,receiveOrderSetting,markOrderSettingFailed} from './order-settings';
import {outcomesKey,readyToSend,receiveOutcomes} from './submission-outcomes';
import {CaptureRecoveryRegistry,type ScoreCaptureQueue} from './score-capture';
import {AdminView, CheckInView, CoachingView, EvidenceView, HealthView, PublicResultsView, ResultsView} from './views';

export default function App(){
  const query=new URLSearchParams(location.search), publicToken=query.get('public');
  const [invite,setInvite]=useState(()=>new URLSearchParams(location.hash.slice(1)).get('invite')??query.get('invite'));
  useEffect(()=>{if(invite){const url=new URL(location.href);url.hash='';url.searchParams.delete('invite');history.replaceState({},'',url.pathname+url.search);}},[invite]);
  const [resetToken,setResetToken]=useState(takeResetToken);
  useEffect(()=>{
    // Pasting a link into an open tab changes only the fragment.
    const opened=()=>{const token=takeResetToken();if(token)setResetToken(token);};
    window.addEventListener('hashchange',opened);return()=>window.removeEventListener('hashchange',opened);
  },[]);
  const [callbackFailure]=useState(()=>hostedSignInFailure(location.search));
  const [callbackAccessReview,setCallbackAccessReview]=useState(!!callbackFailure?.recoveryOnly);
  const confirmWorkspaceAccess=useCallback(()=>setCallbackAccessReview(false),[]);
  const [vault,setVault]=useState<Vault|null>(null),[session,setSession]=useState<WorkspaceSession|null>(null),[bootError,setBootError]=useState(callbackFailure?.message??''),[discovered,setDiscovered]=useState(false),[discoveryAttempt,setDiscoveryAttempt]=useState(0);
  const [locking,setLocking]=useState<'locking'|'signing-out'|null>(null);
  const openVault=useRef<Vault|null>(null);openVault.current=vault;
  const lockRequest=useRef(false),lockTransition=useRef<Promise<void>|null>(null),captureRecovery=useRef(new CaptureRecoveryRegistry());
  const [captures,setCaptures]=useState<ScoreCaptureQueue|null>(null);
  const shell=useOfflineShell(),updateAttempted=useRef(false),interacted=useRef(false),updateSafe=useRef(false);
  updateSafe.current=discovered&&!!session&&!session.user&&!publicToken&&!vault&&!locking&&!invite&&!resetToken&&!callbackFailure&&!captureRecovery.current.hasOutstanding();
  useEffect(()=>{
    const touch=()=>{interacted.current=true;};
    window.addEventListener('pointerdown',touch,{capture:true});window.addEventListener('keydown',touch,{capture:true});window.addEventListener('input',touch,{capture:true});
    return()=>{window.removeEventListener('pointerdown',touch,{capture:true});window.removeEventListener('keydown',touch,{capture:true});window.removeEventListener('input',touch,{capture:true});};
  },[]);
  useEffect(()=>{
    // A locked page may still be resuming a session, offline, or holding
    // unsent scores for a different account. Only request an update once
    // we know this is an untouched, online, signed-out screen.
    const safe=()=>updateSafe.current&&!interacted.current&&navigator.onLine&&!signOutPending()&&!deviceSessionBinding();
    if(shell.status!=='update-ready'||updateAttempted.current||!safe())return;
    updateAttempted.current=true;
    void canReloadForUpdate().then(clear=>{
      if(clear&&safe())return activateOfflineUpdateWhenSafe(safe);
    });
  },[shell.status,discovered,session]);
  function finishVaultLock(current:Vault){
    current.suspend();
    const transition=(async()=>{try{await captureRecovery.current.release(current);}finally{await current.lock();}})();
    lockTransition.current=transition;
    const clear=()=>{if(lockTransition.current===transition)lockTransition.current=null;};void transition.then(clear,clear);
    return transition;
  }
  useEffect(()=>{
    // A locked or different account must still warn before losing another
    // account's retained unsaved memory. This exposes only a boolean.
    const warn=(event:BeforeUnloadEvent)=>{if(captureRecovery.current.hasOutstanding()){event.preventDefault();event.returnValue='';}};
    window.addEventListener('beforeunload',warn);
    return()=>window.removeEventListener('beforeunload',warn);
  },[]);
  useEffect(()=>{
    if(!vault)return;
    const hide=()=>{
      const auth=vault.state?.bootstrap.auth??session?.auth;vault.suspend();setRequestIdentity(null);
      // A bfcache snapshot must contain the locked screen, never decrypted rows.
      flushSync(()=>{setVault(null);setSession(auth?{user:null,initialized:true,auth,setupAllowed:session?.setupAllowed??false,passwordEmail:session?.passwordEmail??false,...(session?.demo?{demo:session.demo}:{})}:null);setDiscovered(true);setLocking('locking');});
      void finishVaultLock(vault).then(()=>setLocking(null),()=>{setBootError('This device is locked. Some unsaved changes require review after unlocking the original account.');setLocking(null);});
    };
    window.addEventListener('pagehide',hide);return()=>window.removeEventListener('pagehide',hide);
  },[vault,session?.auth]);
  useEffect(()=>{
    if(!vault)return;
    return watchDeviceSession(vault,()=>void lockCurrentVault(true));
  },[vault]);
  async function lockCurrentVault(expired=false,notice=''){
    if(notice&&(lockRequest.current||openVault.current!==vault)){
      // Already locked, but the account change since then left a new session behind.
      // Anyone who signed in meanwhile signs in again. That is safer than keeping it.
      queueSignOut();await finishSignOut().catch(()=>{});return;
    }
    if(!vault||lockRequest.current)return;
    const auth=vault.state.bootstrap.auth??session?.auth;
    clearWorkspaceHistory();
    const hasScores=vault.state.outbox.length>0||localPractices(vault.state).some(item=>item.dirty)||!!captures?.snapshot().outstanding;
    if(expired)discardExpiredSession(vault);
    else {queueSignOut();forgetDeviceSession();}
    lockRequest.current=true;flushSync(()=>setLocking('locking'));
    try{
      await finishVaultLock(vault);flushSync(()=>{setVault(null);setLocking('signing-out');});
      if(!expired&&navigator.onLine)await finishSignOut().catch(()=>{});
      if(captures?.snapshot().outstanding)setBootError('Keep this page open. Sign back in to save your changes.');
      else if(notice)setBootError(notice+(hasScores?' Scores saved on this device will sync then.':''));
      else if(hasScores)setBootError('Some scores are saved on this device. Sign back in to sync them.');
      else setBootError(expired?'Sign in again to continue.':'');
    }finally{
      lockRequest.current=false;
      setRequestIdentity(null);
      setVault(null);setSession(auth?{user:null,initialized:true,auth,setupAllowed:session?.setupAllowed??false,passwordEmail:session?.passwordEmail??false,...(session?.demo?{demo:session.demo}:{})}:null);setDiscovered(true);setLocking(null);
    }
  }
  async function leaveCurrentVault(target:string){
    if(!vault||lockRequest.current)return;const auth=vault.state.bootstrap.auth??session?.auth;
    flushSync(()=>setLocking('locking'));
    clearWorkspaceHistory();
    forgetDeviceSession();
    await finishVaultLock(vault);setRequestIdentity(null);
    flushSync(()=>{setVault(null);setSession(auth?{user:null,initialized:true,auth,setupAllowed:session?.setupAllowed??false,passwordEmail:session?.passwordEmail??false,...(session?.demo?{demo:session.demo}:{})}:null);setDiscovered(true);});
    try{location.assign(target);}catch{setBootError('This device is locked. The destination could not be opened; retry the connection.');setLocking(null);}
  }
  useEffect(()=>{
    // Some browsers change navigator.onLine without firing an online event.
    // Watch that flag only while an offline sign-out is waiting. Once online,
    // leave subsequent network retries to the normal backoff below.
    if(!discovered||locking||navigator.onLine||!signOutPending())return;
    const timer=window.setInterval(()=>{
      if(!navigator.onLine)return;
      window.clearInterval(timer);
      if(signOutPending())void finishSignOut().catch(()=>{});
    },2000);
    return()=>window.clearInterval(timer);
  },[discovered,locking]);
  useEffect(()=>{
    const finish=()=>{if(navigator.onLine&&signOutPending())void finishSignOut().catch(()=>{});};
    window.addEventListener('online',finish);
    window.addEventListener('pageshow',finish);
    const timer=window.setInterval(finish,30_000);
    if(publicToken)finish();
    return()=>{window.removeEventListener('online',finish);window.removeEventListener('pageshow',finish);window.clearInterval(timer);};
  },[publicToken]);
  useEffect(()=>{
    if(publicToken||resetToken)return;
    const controller=new AbortController(),{signal}=controller;
    const priorBinding=deviceSessionBinding();
    setDiscovered(false);
    const nextSession=async()=>{
      if(navigator.onLine&&signOutPending())await finishSignOut();
      return api<unknown>('/session',{signal,timeoutMs:5000});
    };
    void nextSession().then(async value=>{
      if(signal.aborted)return;
      const discoveredSession=checkedSession(value);
      const next=signOutPending()?{...discoveredSession,user:null}:discoveredSession;
      setSession(next);
      if(!next.user&&next.auth.mode==='local')discardExpiredSession(priorBinding);
      if(next.user&&!invite&&!callbackFailure&&next.auth.mode==='local'){
        const unlocked=await resumeDeviceSession(next.user.id,signal).catch(()=>undefined);
        if(signal.aborted){if(unlocked)await unlocked.lock();return;}
        if(unlocked)acceptUnlock(unlocked);
      }
      setBootError(next.user?'':callbackFailure?.message??'');
      setDiscovered(true);
    }).catch(e=>{
      if(signal.aborted)return;
      setBootError(canUsePreparedScoring(e)?'':e instanceof Error?e.message:'Sign-in is unavailable. Your scores are saved on this device.');
      setSession(null);setDiscovered(true);
    });
    return()=>controller.abort();
  },[publicToken,resetToken,discoveryAttempt,callbackFailure]);
  const acceptUnlock=(unlocked:Vault)=>{if(lockTransition.current){void unlocked.lock();return;}setCaptures(captureRecovery.current.acquire(unlocked));setRequestIdentity(unlocked.state.bootstrap.user.id,unlocked.state.bootstrap.siteId);setInvite(null);setVault(unlocked);};
  const retryDiscovery=()=>setDiscoveryAttempt(value=>value+1);
  if(publicToken)return <PublicResultsView token={publicToken} audience={query.get('audience')==='venue'?'venue':'spectator'}/>;
  if(locking)return <main className="loading"><div className="brand-mark">◎</div><p>{locking==='signing-out'?'Device locked. Finishing sign-out…':'Locking device…'}</p></main>;
  if(vault&&captures)return <>{resetToken&&<p className="notice" role="status">Lock and sign out to use the password link you opened.</p>}<Workspace vault={vault} captures={captures} onLock={lockCurrentVault} onLeave={leaveCurrentVault} initialAccessReview={vault.state.bootstrap.auth?.mode==='hosted'&&callbackAccessReview&&!session?.user} onAccessRestored={confirmWorkspaceAccess}/></>;
  if(resetToken)return <ResetPassword token={resetToken} onDone={()=>setResetToken(null)}/>;
  if(!discovered)return <main className="loading"><div className="brand-mark">◎</div><p>Opening Open Nock…</p></main>;
  if(!session)return <PreparedUnlock initialError={bootError} onUnlock={acceptUnlock} onRetry={retryDiscovery}/>;
  if(session.auth.mode==='hosted')return <HostedLogin auth={session.auth} user={session.user} initialError={bootError} onUnlock={acceptUnlock}/>;
  return <Login setupAllowed={session.setupAllowed??false} passwordEmail={session.passwordEmail??false} initialized={session.initialized} user={session.user} initialError={bootError} invite={invite} onUnlock={acceptUnlock}/>;
}

function Login({initialized,setupAllowed,passwordEmail,user,initialError,invite,onUnlock}:{initialized:boolean;setupAllowed:boolean;passwordEmail:boolean;user:User|null;initialError:string;invite:string|null;onUnlock:(vault:Vault)=>void}){
  const [name,setName]=useState(''),[email,setEmail]=useState(user?.email??''),[password,setPassword]=useState(''),[code,setCode]=useState(''),[mfa,setMfa]=useState(false),[recovery,setRecovery]=useState(false),[error,setError]=useState(initialError),[busy,setBusy]=useState(false);
  const loginRequest=useRef<AbortController|null>(null);
  const cooldown=useAuthCooldown();
  useEffect(()=>()=>loginRequest.current?.abort(),[]);
  const [independent,setIndependent]=useState(false),[remember,setRemember]=useState(false);
  const canJoin=initialized&&setupAllowed&&!invite&&!user&&['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  const joining=canJoin&&independent;
  // The server accepted this password, but the vault here needs an older one.
  const [oldWork,setOldWork]=useState<Bootstrap|null>(null),[forgot,setForgot]=useState(false);
  const create=(!initialized&&setupAllowed)||!!invite||joining;
  async function acceptUnlock(controller:AbortController,loginEmail:string,loginPassword:string,data?:Bootstrap){
    let unlocked:Vault;
    try{unlocked=await Vault.unlock(loginEmail,loginPassword,data,data?undefined:{mode:'existing'});}
    catch(error){
      if(!(error instanceof VaultPasswordError))throw error;
      if(!data||data.auth?.mode==='hosted')throw new Error(savedWorkPassword);
      if(!controller.signal.aborted&&loginRequest.current===controller)setOldWork(data);
      return false;
    }
    return openUnlocked(controller,unlocked,loginPassword,data);
  }
  async function openUnlocked(controller:AbortController,unlocked:Vault,loginPassword:string,data?:Bootstrap){
    if(controller.signal.aborted||loginRequest.current!==controller){await unlocked.lock();return false;}
    if(data&&data.auth?.mode!=='hosted'){
      // A blocked storage API or a dropped connection must not discard a
      // successful password unlock or prevent offline scoring.
      clearWorkspaceHistory();
      try{await startDeviceSession(unlocked,loginPassword,remember,controller.signal);}
      catch(e){
        if(e instanceof ApiFailure&&(e.status===401||e.status===403)){await unlocked.lock();throw e;}
      }
      if(controller.signal.aborted||loginRequest.current!==controller){await unlocked.lock();return false;}
    }else await matchPreparedSession(unlocked,remember);
    onUnlock(unlocked);return true;
  }
  async function finishOldWork(unlock:(data:Bootstrap)=>Promise<Vault>){
    if(!oldWork||loginRequest.current)return;
    const controller=new AbortController();loginRequest.current=controller;
    try{await openUnlocked(controller,await unlock(oldWork),password,oldWork);}
    catch(error){
      if(error instanceof VaultPasswordError)throw new Error('That isn’t the old password for this device. Nothing was changed.');
      if(error instanceof SavedWorkHeldError)throw error;
      // The vault may already use the new password, so start from sign-in.
      if(!controller.signal.aborted){setOldWork(null);setMfa(false);setCode('');setError((error as Error).message);}
    }
    finally{if(loginRequest.current===controller)loginRequest.current=null;}
  }
  function leaveOldWork(){queueSignOut();void finishSignOut().catch(()=>{});setOldWork(null);setPassword('');setMfa(false);setCode('');}
  async function submit(e:React.FormEvent){e.preventDefault();if(loginRequest.current||!cooldown.ready()&&(create||mfa))return;const controller=new AbortController();loginRequest.current=controller;setBusy(true);setError('');
    try{
      if(!navigator.onLine||!cooldown.ready()){
        // A browser can wrongly report that it is offline. Without saved work here
        // there is nothing to unlock, so let the server answer.
        if(!create&&!mfa&&(!cooldown.ready()||(await Vault.prepared(email)).status==='ready')){await acceptUnlock(controller,email,password);return;}
        if(controller.signal.aborted)return;
      }
      let result:{user?:User;twoFactorRedirect?:boolean};
      try{
        if(signOutPending())await finishSignOut();
        if(controller.signal.aborted)return;
        if(mfa)result=await post(recovery?'/auth/two-factor/verify-backup-code':'/auth/two-factor/verify-totp',{code,trustDevice:false},{signal:controller.signal,timeoutMs:5000});
        else result=await post(joining?'/archers/register':invite?'/invites/accept':!initialized&&setupAllowed?'/setup':'/login',{name,email,password,...(invite?{token:invite}:{}),...(joining?{adult:true}:{})},{signal:controller.signal,timeoutMs:create?20000:5000});
        if(result.twoFactorRedirect){setMfa(true);return;}
        const data=await api<Bootstrap>('/bootstrap',{signal:controller.signal,timeoutMs:5000});
        if(result.user&&result.user.id!==data.user.id||!invite&&data.user.email.trim().toLowerCase()!==email.trim().toLowerCase()){
          throw new Error('Account identity changed. Sign in again.');
        }
        if(!await acceptUnlock(controller,data.user.email,password,data))return;
      }catch(e){
        cooldown.failed(e);
        if(!controller.signal.aborted&&!create&&!mfa&&canUsePreparedScoring(e)){
          // Includes losing connectivity after sign-in but before bootstrap.
          // No account or vault is created from this fallback.
          if((await Vault.prepared(email)).status==='ready'){await acceptUnlock(controller,email,password);return;}
        }
        if(e instanceof ApiTransportFailure&&e.kind!=='cancelled'&&!navigator.onLine)throw new Error(mfa?'Reconnect to finish verifying your sign-in.':create?'Connect to the internet to create your account.':'Connect to the internet to sign in on this device for the first time.');
        throw e;
      }
      setPassword('');
      if(invite)history.replaceState({},'',location.pathname);
    }catch(e){cooldown.failed(e);if(!controller.signal.aborted)setError((e as Error).message);}finally{if(loginRequest.current===controller){loginRequest.current=null;setBusy(false);}}
  }
  return <main className="login-layout">
    <section className="login-story">
      <a className="brand" href="/"><span className="brand-mark">◎</span> Open Nock</a>
      <div><p className="eyebrow">Every arrow matters</p><h1>A clear record.<br/>Room to improve.</h1><p>Score together, keep the original record, and turn practice into progress.</p></div>
      <p className="login-footnote">Scoring · Practice · Coaching</p>
    </section>
    <section className="login-form"><div className="stack">{oldWork?<OldPasswordStep
      onOpen={old=>finishOldWork(data=>Vault.reprotect(old,password,data))}
      onSkip={()=>finishOldWork(data=>Vault.startBeside(password,data))} onCancel={leaveOldWork}/>:forgot&&passwordEmail?<ForgotPassword initialEmail={email} request="/password-code" redeem="/password-code/redeem"
      before={async()=>{if(signOutPending())await finishSignOut();}} onEmail={value=>{setEmail(value);setPassword('');setError('');}} onBack={()=>setForgot(false)}/>:<>
      <p className="eyebrow">Your workspace</p>
      <h2>{mfa?'Verify your sign-in':joining?'Create an archer account':invite?'Accept your invitation':create?'Create your account':'Welcome back'}</h2>
      <p className="muted">{joining?'Score privately and join a club whenever you’re ready.':create?'Create your account to start scoring.':'Sign in to score and review your rounds.'}</p>
      <form onSubmit={submit} className="stack">
        {create&&!mfa&&<label className="field">Your name<input autoComplete="name" value={name} required onChange={e=>setName(e.target.value)}/></label>}
        {!mfa&&<>
          <label className="field">Email<input type="email" autoComplete="username" value={email} required onChange={e=>setEmail(e.target.value)}/></label>
          <label className="field">Password<input type="password" autoComplete={create?'new-password':'current-password'} minLength={create?12:1} required value={password} onChange={e=>setPassword(e.target.value)}/></label>
        </>}
        {mfa&&<>
          <label className="field">{recovery?'Recovery code':'Authenticator code'}<input inputMode={recovery?'text':'numeric'} autoComplete="one-time-code" required value={code} onChange={e=>setCode(e.target.value)}/></label>
          <button type="button" className="btn" disabled={busy} onClick={()=>{setRecovery(!recovery);setCode('');setError('');}}>{recovery?'Use an authenticator code':'Use a recovery code'}</button>
        </>}
        {!mfa&&<label className="check-label"><input type="checkbox" checked={remember} onChange={e=>setRemember(e.target.checked)}/>Keep me signed in for 14 days</label>}
        {joining&&<label className="check-label"><input type="checkbox" required/>I’m 18 or older</label>}
        {error&&<div className="notice error" role="alert">{error}</div>}
        {cooldown.seconds>0&&<p className="hint">Online sign-in can be retried in {cooldown.seconds} seconds.</p>}
        <button className="btn primary" disabled={busy||cooldown.seconds>0&&(create||mfa)}>{busy?'Opening workspace…':mfa?'Verify':create?'Create account':'Sign in'}</button>
      </form>
      {canJoin&&!mfa&&<button className="score-link" type="button" disabled={busy} onClick={()=>{setIndependent(!independent);setError('');setPassword('');}}>{joining?'Back to sign in':'Create an archer account'}</button>}
      <p className="hint">{create?'Use at least 12 characters. This password also protects the private records saved on this device.':'Use your password to open scores offline.'}</p>
      {initialized&&!create&&!mfa&&<div><button className="score-link" type="button" disabled={busy} aria-expanded={passwordEmail?undefined:forgot} onClick={()=>setForgot(!forgot)}>Forgot your password?</button>
        {forgot&&<p className="notice" role="status">Ask your club owner for a reset link. They can make one in Clubs, under Invitations.</p>}</div>}
      {!initialized&&!setupAllowed&&!invite&&<p className="notice">The owner is preparing this workspace. Use your invitation when it is ready.</p>}
    </>}<p className="source-links"><SourceLinks/></p></div></section>
  </main>;
}

// Expire prepared access while the device is idle or offline too. A sleeping
// tab may resume after its timer was due. Server checks remain authoritative.
function useAssignmentExpiry(data:Bootstrap){
  const [,refreshTime]=useState(0);
  const now=Date.now();
  let next=Infinity;
  for(const grant of data.grants){
    if(grant.userId===data.user.id&&assignmentActive(grant,now))next=Math.min(next,Date.parse(grant.expiresAt));
  }
  useEffect(()=>{
    if(!Number.isFinite(next))return;
    let timer:number;
    function check(){
      window.clearTimeout(timer);
      const remaining=next-Date.now();
      if(remaining>0)timer=window.setTimeout(check,Math.min(remaining,2147483647));
      else refreshTime(n=>n+1);
    }
    check();
    window.addEventListener('pageshow',check);
    document.addEventListener('visibilitychange',check);
    return ()=>{
      window.clearTimeout(timer);
      window.removeEventListener('pageshow',check);
      document.removeEventListener('visibilitychange',check);
    };
  },[next]);
}

function Workspace({vault,captures,onLock,onLeave,initialAccessReview=false,onAccessRestored}:{vault:Vault;captures:ScoreCaptureQueue;onLock:(expired?:boolean,notice?:string)=>Promise<void>;onLeave:(target:string)=>Promise<void>;initialAccessReview?:boolean;onAccessRestored:()=>void}){
  const state=useSyncExternalStore(vault.subscribe,vault.snapshot),data=state.bootstrap;
  useAssignmentExpiry(data);
  const offlineShell=useOfflineShell();
  const unsavedRef=useRef(captures.snapshot().outstanding);
  const departing=useRef(false);
  const [unsaved,setUnsaved]=useState(captures.snapshot().outstanding),[navigationError,setNavigationError]=useState(''),[leaving,setLeaving]=useState(false);
  const onUnsavedChange=useCallback((value:boolean)=>{unsavedRef.current=value;setUnsaved(value);if(!value)setNavigationError('');},[]);
  const [reviewTarget,setReviewTarget]=useState<ReviewTarget>(),[lateScores,setLateScores]=useState<string>();
  const [checkInEventId,setCheckInEventId]=useState<string>();
  const [initialEntry]=useState(initialWorkspaceEntry);
  const [adminSection,setAdminSection]=useState<AdminSection|undefined>(initialEntry.section);
  const [manageGroupId,setManageGroupId]=useState<string>(),[page,setPage]=useState<Page>(initialEntry.page),[online,setOnline]=useState(navigator.onLine),[syncError,setSyncError]=useState(''),[syncing,setSyncing]=useState(false),[navOpen,setNavOpen]=useState(false),[deviceOpen,setDeviceOpen]=useState(false);
  const inFlight=useRef<Promise<void>|null>(null),alive=useRef(true),retryGate=useRef(new SyncRetryGate()),syncRequest=useRef<AbortController|null>(null),resumePending=useRef<'automatic'|'manual'|null>(null),resumeSync=useRef<(explicitRetry?:boolean)=>void>(()=>{});
  const outcomesChecked=useRef('');
  const orderPreparationDenied=useRef(new Set<string>()),[orderPreparationNotice,setOrderPreparationNotice]=useState('');
  const renewal=useRef(new HostedRenewalGate()),[signInRequired,setSignInRequired]=useState(false);
  const [accessReview,setAccessReview]=useState(initialAccessReview),[showSavedWork,setShowSavedWork]=useState(false);
  const [interruptedSince,setInterruptedSince]=useState<number|null>(()=>navigator.onLine?null:Date.now());
  const [lastCheckedAt,setLastCheckedAt]=useState<string|null>(null);
  const refresh=useCallback(async(signal?:AbortSignal)=>{
    try{const next=await api<Bootstrap>('/bootstrap',{signal});if(signal?.aborted)return;await vault.refresh(next);if(alive.current)setLastCheckedAt(new Date().toISOString());}
    catch(error){if(alive.current&&!signal?.aborted&&renewal.current.failed(error,vault.state.bootstrap.auth?.mode==='hosted'))setSignInRequired(true);throw error;}
  },[vault]);
  const retryUploads=useEvidenceUploadDelivery(vault,refresh,!accessReview&&!signInRequired&&!leaving);
  const retryCards=usePaperCardDelivery(vault,!accessReview&&!signInRequired&&!leaving);
  useEffect(()=>{
    const clean=()=>{void prunePractices(vault)?.catch(()=>setSyncError('Could not remove expired practice data on this device.'));};
    clean();const timer=setInterval(clean,60000);
    return ()=>clearInterval(timer);
  },[vault]);
  const pendingCount=localPractices(state).filter(d=>d.dirty).length+state.outbox.length+pendingOrderSettings(state).length+pendingEvidenceUploads(vault).length+evidenceUploadsNeedingRecovery(vault).length+pendingPaperCardCommands(vault).length+paperCardCommandsNeedingRecovery(vault).length;
  const sync=useCallback(async(force=false,explicitRetry=false)=>{
    if(departing.current||!alive.current||document.visibilityState!=='visible'||accessReview&&!explicitRetry||!renewal.current.allows(explicitRetry))return;
    // navigator.onLine is a hint. An explicit Retry can probe the server even
    // when the operating system reports offline (for example on a local LAN).
    if(!retryGate.current.allows(navigator.onLine,force))return;
    if(inFlight.current){if(force&&syncRequest.current?.signal.aborted)resumePending.current=explicitRetry?'manual':resumePending.current??'automatic';return inFlight.current;}
    if(explicitRetry){orderPreparationDenied.current.clear();setOrderPreparationNotice('');}
    const controller=new AbortController();syncRequest.current=controller;
    const run=async()=>{
      setSyncing(true);
      try{
        let delivered=false;
        while(alive.current&&!controller.signal.aborted&&(navigator.onLine||force)){
          const setting=nextReadyOrderSetting(vault.state);
          if(setting){
            try{
              const result=await post<unknown>('/scoring/order-settings',setting.command,{signal:controller.signal,timeoutMs:15000});
              if(controller.signal.aborted)return;
              await receiveOrderSetting(vault,setting,result);delivered=true;
            }catch(error){
              if(controller.signal.aborted)throw error;
              if(error instanceof ApiFailure&&[400,403,409,413].includes(error.status)){
                await markOrderSettingFailed(vault,setting,error.message,error.status===409?'conflict':'blocked');
              }else throw error;
            }
            continue;
          }
          const queued=readyToSend(vault.state).slice(0,40);
          if(!queued.length)break;
          const operations=queued.map(q=>q.operation);
          const result=await post<unknown>('/operations',{operations},{signal:controller.signal,timeoutMs:15000});
          if(controller.signal.aborted)return;
          const receipts=checkedReceipts(result,operations);
          await vault.receipt(receipts);
          if(receipts.some(receipt=>receipt.status==='blocked'&&receipt.retry))throw new ApiFailure('Scores remain saved on this device. Another update is finishing; delivery will retry automatically.',409);
          delivered=true;
        }
        if(alive.current&&!controller.signal.aborted&&(navigator.onLine||force)){
          // Older assignments are prepared automatically once online. Existing
          // captured scores keep their original unknown declaration.
          const current=vault.state.bootstrap;
          const missing=current.grants.flatMap(grant=>{
            const event=current.events.find(event=>event.id===grant.eventId),round=current.rounds?.find(round=>round.id===roundIdOf(grant));
            if(grant.revoked||grant.userId!==current.user.id||grant.keeperId!==current.user.id||grant.mode==='paper'||!grantAllows(grant,'score')||Date.parse(grant.expiresAt)<=Date.now()||!event||['closed','published'].includes(event.status)||!round||round.status==='closed'||round.publication)return [];
            const entryId=grant.entryIds.find(id=>current.entries.some(entry=>entry.id===id&&entry.status==='accepted')&&!current.orderRecords?.some(record=>record.eventId===grant.eventId&&record.roundId===roundIdOf(grant)&&record.entryId===id&&record.keeperId===grant.keeperId&&record.slot===grant.slot&&record.source==='digital'));
            const key=JSON.stringify([current.generation,current.user.roles,grant]);
            return entryId&&!orderPreparationDenied.current.has(key)?[{key,request:{siteId:current.siteId,generation:current.generation,grantId:grant.id,entryId}}]:[];
          }).slice(0,4);
          for(let prepared=0;prepared<4&&missing.length;prepared++){
            const {key,request}=missing.shift()!;
            try{const result=await post<{remaining?:boolean}>('/scoring/order-records/prepare',request,{signal:controller.signal,timeoutMs:15000});if(result.remaining)missing.push({key,request});}
            catch(error){if(!(error instanceof ApiFailure)||![403,413].includes(error.status))throw error;orderPreparationDenied.current.add(key);if(error.status===413)setOrderPreparationNotice('This assignment could not be prepared. Existing scoring remains available.');}
            if(controller.signal.aborted)return;
            delivered=true;
          }
          await deliverPractices(vault,controller.signal);
          if(controller.signal.aborted)return;
          const changes=delivered?{changed:true,generation:vault.state.bootstrap.generation}:await api<{changed:boolean;generation:number}>(`/changes?after=${vault.state.bootstrap.revision}`,{signal:controller.signal,timeoutMs:15000});
          if(changes.changed||changes.generation!==vault.state.bootstrap.generation)await refresh(controller.signal);
          if(!controller.signal.aborted&&outcomesKey(vault.state)!==outcomesChecked.current){
            await receiveOutcomes(vault,controller.signal);
            if(!controller.signal.aborted)outcomesChecked.current=outcomesKey(vault.state);
          }
          // Scores and the latest records come first. Settings wait quietly.
          if(!controller.signal.aborted&&await deliverReviewSettings(vault,controller.signal,refresh)&&!controller.signal.aborted)await refresh(controller.signal);
          if(!controller.signal.aborted){retryGate.current.succeeded();renewal.current.succeeded();setSignInRequired(false);setAccessReview(false);onAccessRestored();setSyncError('');setInterruptedSince(null);setLastCheckedAt(new Date().toISOString());}
        }
      }catch(e){
        // A visibility/offline abort can race an already received 429/503.
        // Preserve its server cooldown even when the UI suppresses the error.
        if(alive.current&&(!controller.signal.aborted||e instanceof ApiFailure&&e.retryAfterMs!==undefined))retryGate.current.failed(e);
        if(alive.current&&!controller.signal.aborted){
          if(e instanceof ApiFailure&&e.status===401&&hasDeviceSession(vault)){
            void onLock(true);return;
          }
          if(renewal.current.failed(e,vault.state.bootstrap.auth?.mode==='hosted'))setSignInRequired(true);
          setInterruptedSince(previous=>previous??Date.now());
          setSyncError(e instanceof ApiFailure?e.message:'Server unavailable. Scores stay saved on this device and will retry automatically.');
          await vault.mutate(s=>{s.metrics.syncFailures++;}).catch(()=>{});
        }
      }finally{
        if(alive.current)setSyncing(false);inFlight.current=null;syncRequest.current=null;
        if(resumePending.current){const explicit=resumePending.current==='manual';resumePending.current=null;if(alive.current)queueMicrotask(()=>resumeSync.current(explicit));}
      }
    };
    inFlight.current=run();return inFlight.current;
  },[vault,refresh,accessReview,onAccessRestored]);
  resumeSync.current=explicitRetry=>void sync(true,explicitRetry);
  useEffect(()=>{
    alive.current=true;
    const pause=()=>{syncRequest.current?.abort();};
    const wake=()=>{if(document.visibilityState==='visible')void sync(true);};
    const network=()=>{
      setOnline(navigator.onLine);
      if(navigator.onLine)wake();
      else{setInterruptedSince(previous=>previous??Date.now());pause();}
    };
    const visibility=()=>{if(document.visibilityState==='visible')wake();else pause();};
    window.addEventListener('online',network);window.addEventListener('offline',network);
    window.addEventListener('pageshow',wake);window.addEventListener('pagehide',pause);window.addEventListener('focus',wake);document.addEventListener('visibilitychange',visibility);
    const timer=setInterval(()=>{if(document.visibilityState==='visible')void sync();},1000);
    void sync();
    return()=>{alive.current=false;pause();clearInterval(timer);window.removeEventListener('online',network);window.removeEventListener('offline',network);window.removeEventListener('pageshow',wake);window.removeEventListener('pagehide',pause);window.removeEventListener('focus',wake);document.removeEventListener('visibilitychange',visibility);};
  },[sync]);
  const [lockedWork,reloadLockedWork]=useLockedWork(vault);
  const capture=captures.snapshot(),paperRecovery=capture.outstanding&&capture.source==='paper';
  const admin=data.user.roles.includes('admin'),coach=admin||data.user.roles.includes('coach'),guardian=data.user.roles.includes('participant')&&data.people.some(person=>person.guardianIds.includes(data.user.id));
  const hasTask=(action:Parameters<typeof grantAllows>[1])=>data.grants.some(g=>g.userId===data.user.id&&assignmentActive(g)&&grantAllows(g,action));
  const tabs:{id:keyof typeof destinationIcons;label:string;visible:boolean}[]=[
    {id:'home',label:'Home',visible:true},
    {id:'score',label:'Score',visible:admin||hasTask('score')||pendingOrderSettings(state).length>0},
    {id:'checkin',label:'Check-in',visible:admin||hasTask('check-in')||hasTask('assign-lane')},
    {id:'results',label:'Results',visible:true},
    {id:'quick',label:'Quick practice',visible:true},
    {id:'shooting',label:'My shooting',visible:true},
    {id:'coaching',label:coach?'Coaching':'Progress',visible:coach||guardian},
    {id:'evidence',label:'Paper & photos',visible:paperRecovery||admin||hasTask('score')||hasTask('correct')},
    {id:'events',label:'Events',visible:admin||!!data.hasEventAccess},
    {id:'clubs',label:'Clubs',visible:admin||!!data.hasClubAccess},
    {id:'admin',label:'Club setup',visible:admin},
    {id:'health',label:'System health',visible:admin},
  ];
  const active=paperRecovery?'evidence':unsaved?page:page==='account'||tabs.some(t=>t.id===page&&t.visible)?page:tabs.find(t=>t.visible)!.id;
  useWorkspaceHistory(initialEntry,active,adminSection,route=>{
    if(accessReview||!canLeaveScoring())return false;
    const next=route.page==='account'||tabs.some(t=>t.id===route.page&&t.visible)?route.page:'home';
    setManageGroupId(undefined);setAdminSection(next==='admin'?route.section:undefined);
    navigate(next);
    return true;
  });
  const {records,outbox}=state;
  const scoring=active==='score';
  const review=useMemo(()=>scoring?{data,pendingRounds:[]}:reviewAccess({bootstrap:data,records,outbox}),[scoring,data,records,outbox]);
  // An administrator still needs the original assignments to revoke them.
  // The transcription screen only gets the entries this account may enter.
  const visible=useMemo(()=>{
    if(!admin||active!=='evidence')return review.data;
    const {grants,user}=review.data;
    const scoped=grants.map(g=>g.userId===user.id?scopedPaperAssignment(g,grants):g);
    return {...review.data,grants:scoped};
  },[active,admin,review.data]);
  const props={...review,data:visible,refresh};
  const [quickStart,setQuickStart]=useState<Joined[]|'card'>();
  useEffect(()=>{if(active!=='quick')setQuickStart(undefined);},[active]);
  function openClub(section?:AdminSection){
    if(!canLeaveScoring())return;
    setManageGroupId(undefined);setAdminSection(section);
    navigate(section?'admin':'clubs');
  }
  const clubActive=active==='clubs'||active==='admin'||active==='health';
  const clubTabs:[AdminSection|undefined,string][]=[[undefined,'Club list'],['setup','Set up a practice'],['people','People'],['import','Import roster'],['invites','Invitations'],['advanced','Advanced settings']];
  const activeClubTab=active==='clubs'?undefined:active==='health'||manageGroupId?'advanced':adminSection??'setup';
  useEffect(()=>{
    if(!clubActive)return;
    const tab=document.querySelector<HTMLElement>('.club-nav button[aria-pressed="true"]');
    const nav=tab?.parentElement;
    if(!tab||!nav||nav.scrollWidth<=nav.clientWidth)return;
    const rect=tab.getBoundingClientRect(),bounds=nav.getBoundingClientRect();
    if(rect.left<bounds.left||rect.right>bounds.right)nav.scrollLeft+=rect.left-bounds.left-8;
  },[activeClubTab,clubActive]);
  function sectionButton(t:typeof tabs[number]){
    const Icon=destinationIcons[t.id];
    const selected=!accessReview&&(active===t.id||t.id==='clubs'&&clubActive);
    return <button key={t.id} aria-current={selected?'page':undefined} className={selected?'active':''} disabled={accessReview} onClick={()=>t.id==='clubs'?openClub():navigate(t.id)}>
      <Icon size={19} aria-hidden="true"/><span>{t.label}</span>
    </button>;
  }
  const navItems=tabs.filter(t=>t.visible&&t.id!=='admin'&&t.id!=='health');
  const eventLink=navItems.find(t=>t.id==='events');
  function canLeaveScoring(){if(departing.current)return false;if(!unsavedRef.current)return true;setNavigationError('Score or paper changes are not yet saved. Keep this page open. Retry the local save or explicitly discard the unsaved changes before leaving.');setNavOpen(false);return false;}
  function navigate(next:Page){if(accessReview||next!==active&&!canLeaveScoring())return;setShowSavedWork(false);setReviewTarget(undefined);setCheckInEventId(undefined);setLateScores(undefined);setPage(next);setNavOpen(false);setDeviceOpen(false);window.scrollTo(0,0);}
  function openScoringStart(destination:ScoringStartDestination){
    if(destination==='setup'||destination==='people'||destination==='import'){
      if(!canLeaveScoring())return;
      setManageGroupId(undefined);setAdminSection(destination);navigate('admin');
    }else navigate(destination);
  }
  function reviewSavedWork(){if(!canLeaveScoring())return;setShowSavedWork(true);setNavOpen(false);}
  async function departure(action:()=>Promise<void>){
    if(!canLeaveScoring())return;
    departing.current=true;alive.current=false;resumePending.current=null;syncRequest.current?.abort();vault.suspend();flushSync(()=>setLeaving(true));
    try{
      await vault.drain();if(inFlight.current)await inFlight.current;
      if(unsavedRef.current)throw new Error('Score changes are not yet saved. Keep this page open and resolve them before leaving.');
      await action();
    }catch(error){vault.resume();departing.current=false;alive.current=true;setLeaving(false);setNavigationError((error as Error).message);}
  }
  async function lock(){await departure(onLock);}
  // Confirming an authenticator ends the session it was set up in, so sign in again.
  // Syncing, navigation and Lock wait while the code is checked.
  async function confirmAuthenticator(code:string){
    if(!canLeaveScoring())throw new Error('Save or discard your unsaved changes first.');
    if(!navigator.onLine)throw new Error('Connect to the internet to confirm your authenticator.');
    let notice='Your authenticator is on. Sign in with your password and a new code.';
    departing.current=true;resumePending.current=null;syncRequest.current?.abort();
    try{
      if(inFlight.current)await inFlight.current;
      await post('/auth/two-factor/verify-totp',{code,trustDevice:false},{timeoutMs:10000});
    }catch(error){
      if(error instanceof ApiFailure&&error.status>=400&&error.status<500)throw error;
      // The server may have accepted the code and started a new session. End it too.
      notice='The connection dropped while your code was checked. Sign in again. If you’re asked for a code, your authenticator is on.';
    }finally{departing.current=false;}
    const locked=()=>onLock(false,notice);
    if(alive.current)await departure(locked);else await locked();
  }
  async function openWorkspace(destination:WorkspaceDestination){
    const validated=checkedDestinations({workspaces:[destination]},location.origin)[0];
    if(validated.origin===location.origin)return;
    await departure(()=>onLeave(validated.origin));
  }
  async function openHostedAccount(ownershipCommandId?:string){const auth=data.auth;if(ownershipCommandId&&!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(ownershipCommandId))throw new Error('The ownership recovery command is invalid.');if(auth?.mode==='hosted')await departure(()=>onLeave(auth.accountSecurityPath+(ownershipCommandId?'?ownership='+encodeURIComponent(ownershipCommandId):'')));}
  async function renewHostedSignIn(){const auth=data.auth;if(auth?.mode==='hosted')await departure(()=>onLeave(auth.signInPath));}
  async function reconnectAccess(){
    await departure(()=>onLeave('/api/access/reauth'));
  }
  if(leaving)return <main className="loading"><div className="brand-mark">◎</div><p>Keeping device records safe before leaving…</p></main>;
  return <div className="app-shell"><header className="topbar"><a href="/" onClick={e=>{e.preventDefault();navigate('home');}} aria-label="Open Nock" className="brand"><span className="brand-mark">◎</span><span>Open Nock</span></a><div className="topbar-actions"><DeviceButton since={interruptedSince} online={online} signInRequired={signInRequired} open={deviceOpen} toggle={()=>setDeviceOpen(value=>!value)}/><button className="user-name" onClick={()=>navigate('account')} aria-label="Account security" disabled={accessReview}>{data.user.name}</button><button className="icon-btn" onClick={()=>void lock()} aria-label="Lock and sign out"><LogOut size={19}/></button><button className="icon-btn mobile-menu" aria-label="Toggle navigation" onClick={()=>setNavOpen(!navOpen)}>{navOpen?<X/>:<Menu/>}</button></div></header>
    <div className="workspace"><nav className={`sidebar ${navOpen?'open':''}`} aria-label="Main navigation"><div className="nav-caption">At the range</div>{navItems.filter(t=>['home','score','quick','shooting'].includes(t.id)).map(sectionButton)}
      <div role="group" aria-label="Events" className="event-nav">
       {eventLink?sectionButton(eventLink):<div className="nav-caption">Events</div>}
       <div>{navItems.filter(t=>t.id==='checkin'||t.id==='results').map(sectionButton)}</div>
      </div>
      {navItems.filter(t=>['coaching','evidence','clubs'].includes(t.id)).map(sectionButton)}
      <button className="mobile-account-link" disabled={accessReview} onClick={()=>navigate('account')}><Settings2 size={19}/>Account security</button></nav><main className="main-content" tabIndex={-1}>
    {page==='score'&&active==='home'&&!showSavedWork&&!accessReview&&<p className="notice" role="status">Your scoring access ended. Ask the organizer for a new assignment.</p>}
    {navigationError&&<p className="notice error" role="alert">{navigationError}</p>}
    {data.auth?.mode!=='hosted'&&<PasswordResetNotice online={online}/>}
    {lockedWork>0&&active==='home'&&!showSavedWork&&<section className="notice row spread account-notice" aria-label="Earlier saved work"><p>Work from before your password changed is still locked on this device. Unsent scores in it haven’t been sent.</p><button className="btn" onClick={()=>navigate('account')}>Enter old password</button></section>}
    {deviceOpen&&<section className="panel device-health"><div className="row spread"><h2>This device</h2><button aria-label="Close device status" onClick={()=>setDeviceOpen(false)}><X size={18}/></button></div><p role="status" aria-label="Delivery status">{!online?'Offline. ':syncError?'Sync delayed. ':''}{unsaved?'Changes not yet saved':pendingCount?pendingCount+' unsynced '+(pendingCount===1?'change':'changes'):'All changes synced'}</p><div className="grid"><div><strong>{pendingCount}</strong><p>Unsynced changes</p></div><div><strong>{state.metrics.lastSaveMs.toFixed(0)} ms</strong><p>Last save time</p></div><div><strong>{state.metrics.syncFailures}</strong><p>Connection failures</p></div></div><div className="row device-actions">{!signInRequired&&<button className="btn" onClick={()=>void sync(true,true)} disabled={syncing}>Retry sync</button>}<button className="btn" onClick={reviewSavedWork}>Review saved work</button></div>{syncError&&<p className="notice">{syncError}</p>}{orderPreparationNotice&&<p className="notice">{orderPreparationNotice}</p>}{state.outbox.some(q=>q.decision)&&<p className="notice">The organizer reviewed your saved scores. Open saved work to finish.</p>}{state.outbox.some(q=>!q.decision&&scoringAccessEnded(q))&&<p className="notice error">Your scoring access ended. Open saved work to review your scores with the organizer.</p>}{state.outbox.some(q=>q.status!=='pending'&&!q.decision&&!scoringAccessEnded(q))&&<p className="notice error">Some scores need review. Check your saved work.</p>}{pendingOrderSettings(state).some(item=>item.status!=='pending')&&<p className="notice error">A shooting order setting needs review. Open saved work to see the original setting and any affected scores.</p>}{pendingCount>0&&<p className="hint">Reopen the app to resume syncing. Keep this device’s app data until you’ve checked your scores.</p>}<StorageHealth/></section>}
    {deviceOpen&&<div className="notice" role="status" aria-label="Offline preparation"><p>{offlineShell.message}</p>{offlineShell.canRepair&&<button className="btn" disabled={offlineShell.status==='repairing'} onClick={()=>void repairOfflineShell()}>Repair cached app assets</button>}</div>}
    {deviceOpen&&syncError&&online&&!signInRequired&&<div className="notice"><p>Open Nock couldn’t send your saved work. It’s still on this device. Reconnect, and sign in again if you’re asked to.</p><button className="btn" onClick={()=>void reconnectAccess()}>Reconnect</button></div>}
    {!accessReview&&!showSavedWork&&clubActive&&<div className="club-header">
      <h1>Clubs</h1>
      {admin&&<nav aria-label="Administration sections" className="club-nav" onFocus={showFocusedSection}>
        {clubTabs.map(([section,label])=><button key={label} aria-pressed={activeClubTab===section} onClick={()=>openClub(section)}>{label}</button>)}
      </nav>}
    </div>}
    {accessReview||showSavedWork?<PendingWork state={state} vault={vault} refresh={refresh} onClose={accessReview?undefined:()=>setShowSavedWork(false)}/>:active==='home'?<Home data={data} selection={state.selection} onOpen={openScoringStart} onPractice={initial=>{setQuickStart(initial);navigate('quick');}}/>:active==='account'?<Account {...props} vault={vault} onConfirmAuthenticator={confirmAuthenticator} onRecovered={()=>{void reloadLockedWork();void sync(true);}} onHostedAccount={openHostedAccount} onWorkspace={openWorkspace}/>:active==='quick'||active==='shooting'?<QuickPracticeView initial={quickStart} key={JSON.stringify([active,data.siteId,data.generation,data.user.id])} personal={active==='shooting'} openHistory={()=>navigate('shooting')} vault={vault} sync={sync} onUnsavedChange={onUnsavedChange}/>:active==='score'?<Scoring vault={vault} captures={captures} sync={sync} onUnsavedChange={onUnsavedChange} onOpen={openScoringStart} onRoundReview={target=>{if(!canLeaveScoring())return;navigate('coaching');setReviewTarget(target);}} onReviewSavedWork={reviewSavedWork}/>:active==='checkin'?<CheckInView {...props} vault={vault} initialEventId={checkInEventId} onOpen={openScoringStart} onManageGroup={admin?(groupId:string)=>{if(!canLeaveScoring())return;setManageGroupId(groupId);setAdminSection(undefined);navigate('admin');}:undefined}/>:active==='results'?<ResultsView {...props} onOpen={openScoringStart} vault={vault}/>:active==='coaching'?<CoachingView {...props} initial={reviewTarget} vault={vault} freshness={{online,interruptedSince,lastCheckedAt}}/>:active==='evidence'?<EvidenceView {...props} vault={vault} captures={captures} onReviewSavedWork={reviewSavedWork} onUnsavedChange={onUnsavedChange} sync={sync} retryUploads={()=>retryUploads(true)} retryCards={retryCards}/>:active==='events'?<EventsView {...props} vault={vault} onCheckIn={eventId=>{navigate('checkin');setCheckInEventId(eventId);}} lateScores={lateScores}/>:active==='clubs'?<ClubsView {...props} vault={vault}/>:active==='admin'?<AdminView hideNavigation onSection={openClub} onHealth={()=>navigate('health')} key={manageGroupId??adminSection??'admin'} {...props} vault={vault} setup={<SetupWizard {...props} vault={vault} onManageEvents={()=>navigate('events')} onOpenScoring={async eventId=>{await refresh();await vault.mutate(state=>{state.selection={eventId,roundId:eventId,end:1};});navigate('score');window.scrollTo(0,0);}}/>} initialGroupId={manageGroupId} initialSection={adminSection} onHostedAccount={openHostedAccount}/>:<HealthView {...props} onLateScores={eventId=>{if(!canLeaveScoring())return;navigate('events');setLateScores(eventId);}}/>}
    {accessReview&&data.auth?.mode==='hosted'&&<section className="notice" aria-label="Workspace access review"><p><strong>Workspace access needs review.</strong> Hosted sign-in did not restore access. This view keeps your original saved work available without creating new scores or automatically retrying delivery.</p><p>Ask the workspace owner to review your membership and assignments. Then sign in again and unlock with this browser’s original device password.</p><div className="row"><button className="btn primary" onClick={()=>void renewHostedSignIn()}>Sign in again</button><button className="btn" disabled={syncing} onClick={()=>void sync(true,true)}>Check current access</button></div></section>}{!accessReview&&signInRequired&&data.auth?.mode==='hosted'&&<section className="notice" aria-label="Hosted sign-in needed"><p role="status"><strong>Sign in again to send saved scores.</strong> You can keep scoring on this device. Queued scores stay here until the server receives them.</p><p>Offline access uses the last saved permissions. If membership or an assignment changed, the server will retain or reject the original work for review; signing in does not restore old assignments.</p><button className="btn" onClick={reviewSavedWork}>Review saved work</button><p>Sign in as {data.user.email}, then unlock this workspace with its original device password. This device locks before sign-in opens.</p><div className="row"><button className="btn primary" onClick={()=>void renewHostedSignIn()}>Sign in again</button><button className="btn" disabled={syncing} onClick={()=>void sync(true,true)}>Retry sync</button></div></section>}
    </main></div><footer className="app-footer"><span>Open Nock · Archery scoring</span><SourceLinks/></footer></div>;
}
