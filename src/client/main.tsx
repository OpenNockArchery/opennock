import './validation-runtime';
import React from 'react';
import {createRoot} from 'react-dom/client';
import App from './App';
import IdentityApp from './IdentityApp';
import {prepareOfflineShell} from './offline-shell';
import './styles.css';
import './scoring.css';

class ErrorBoundary extends React.Component<{children:React.ReactNode},{error:string}> {
  state={error:''};
  static getDerivedStateFromError(error:Error){return {error:error.message};}
  render(){return this.state.error?<main className="loading"><h1>Open Nock needs to reopen</h1><p>Saved device records are retained. Reload to unlock them again.</p><button className="btn primary" onClick={()=>location.reload()}>Reload workspace</button></main>:this.props.children;}
}
const identityPage=location.pathname==='/account'||location.pathname.startsWith('/account/');
createRoot(document.getElementById('root')!).render(<ErrorBoundary>{identityPage?<IdentityApp/>:<App/>}</ErrorBoundary>);
if(!identityPage){
  if(document.readyState==='complete')void prepareOfflineShell();
  else window.addEventListener('load',()=>{void prepareOfflineShell();},{once:true});
}
