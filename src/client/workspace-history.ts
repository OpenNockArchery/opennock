import {useLayoutEffect,useRef} from 'react';

const pages=['home','shooting','quick','events','clubs','score','checkin','results','coaching','evidence','admin','health','account'] as const;
export type Page=typeof pages[number];
export type AdminSection='setup'|'people'|'import'|'invites'|'advanced';
type Route={page:Page;section?:AdminSection};
type Entry=Route&{trail:string;index:number};
const storageKey='opennock.navigation';
const isWorkspace=()=>location.pathname==='/'&&!location.search&&!location.hash;

export function clearWorkspaceHistory(){
 try{sessionStorage.removeItem(storageKey);}catch{/* Browser storage is optional. */}
}

// Entries contain only allowlisted destinations and a random, per-login tab
// marker. No account, event, archer, score or ticket is written to the URL.
function readEntry(state:unknown,trail:string):Entry|undefined{
 const e=(state as {openNock?:Entry}|null)?.openNock;
 if(!e||e.trail!==trail||!Number.isSafeInteger(e.index)||e.index<0||!pages.includes(e.page))return;
 const section=e.page==='admin'&&e.section&&['setup','people','import','invites','advanced'].includes(e.section)?e.section:undefined;
 return {trail,index:e.index,page:e.page,section};
}
export function initialWorkspaceEntry():Entry{
 let marker:string|null=null;
 try{marker=sessionStorage.getItem(storageKey);}catch{/* A private tab can still navigate in memory. */}
 const trail=marker||crypto.randomUUID();
 const saved=marker&&isWorkspace()?readEntry(history.state,trail):undefined;
 return saved??{trail,index:0,page:'home'};
}

export function restoreWorkspaceEntry(from:Entry,state:unknown,visit:(route:Route)=>boolean):Entry{
 if(!isWorkspace())return from;
 const target=readEntry(state,from.trail);
 if(target?.index===from.index)return from;
 // Old entries from a different sign-in cannot select a previous account's page.
 const next=target??{trail:from.trail,index:0,page:'home' as const};
 if(!visit(next)){
  // popstate arrives after the browser moves. Return to the unsaved work
  // without remounting its editor or inserting another history entry.
  if(target)history.go(from.index-target.index);
  else history.pushState({openNock:from},'');
  return from;
 }
 if(!target)history.replaceState({openNock:next},'');
 return next;
}

export function useWorkspaceHistory(initial:Entry,page:Page,section:AdminSection|undefined,restore:(route:Route)=>boolean){
 const cursor=useRef(initial),visit=useRef(restore);
 useLayoutEffect(()=>{visit.current=restore;});
 useLayoutEffect(()=>{
  if(!isWorkspace())return;
  const {trail}=initial;
  try{sessionStorage.setItem(storageKey,trail);}catch{/* Refresh starts at Home if storage is disabled. */}
  const backOrForward=(event:PopStateEvent)=>{
   cursor.current=restoreWorkspaceEntry(cursor.current,event.state,visit.current);
  };
  window.addEventListener('popstate',backOrForward);
  return ()=>window.removeEventListener('popstate',backOrForward);
 },[initial]);

 // Record the committed view once, including Home shortcuts into club setup.
 // A successful traversal already placed the cursor at that view.
 useLayoutEffect(()=>{
  if(!isWorkspace())return;
  const from=cursor.current,nextSection=page==='admin'?section:undefined;
  const changed=from.page!==page||from.section!==nextSection;
  const current=readEntry(history.state,initial.trail);
  if(!changed&&current)return;
  const push=changed&&!!current;
  const next={trail:initial.trail,index:from.index+Number(push),page,section:nextSection};
  if(push)history.pushState({openNock:next},'');
  else history.replaceState({openNock:next},'');
  cursor.current=next;
 },[initial,page,section]);

 const previous=useRef(page);
 useLayoutEffect(()=>{
  if(previous.current===page)return;
  previous.current=page;
  const main=document.querySelector<HTMLElement>('main.main-content');
  if(main&&!main.contains(document.activeElement))main.focus({preventScroll:true});
 },[page]);
}
