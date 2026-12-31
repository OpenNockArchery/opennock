import {Component,createRef,type ReactNode} from 'react';
import './ReadingAnchor.css';

type Props={revision:number;scope:string;children:ReactNode};
type Snapshot={element:HTMLElement;top:number;scrollX:number;scrollY:number}|null;
/** Receive updates without moving the passage or editor currently being read.
 * The snapshot is taken before React mutates the DOM, not after layout shifted. */
export class ReadingAnchor extends Component<Props,Record<string,never>,Snapshot>{
 private surface=createRef<HTMLDivElement>();
 private lastScrollIntent=-Infinity;
 private touching=false;
 private scrollbarDrag=false;
 private lastUnownedScroll=-Infinity;
 private observedScroll={x:0,y:0};
 private expectedScroll:{x:number;y:number;expires:number}|null=null;
 private lastEditor:HTMLElement|null=null;
 private onFocus=(event:FocusEvent)=>{const target=event.target;if(target instanceof HTMLElement&&target.matches('textarea,input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]),[contenteditable="true"]')&&this.surface.current?.contains(target))this.lastEditor=target;};
 private noteScrollIntent=()=>{this.expectedScroll=null;this.lastScrollIntent=performance.now();};
 private onTouchStart=()=>{this.touching=true;this.noteScrollIntent();};
 private onTouchEnd=()=>{this.touching=false;this.noteScrollIntent();};
 private onPointerDown=(event:PointerEvent)=>{if(event.button===0&&event.clientX>=document.documentElement.clientWidth-24){this.scrollbarDrag=true;this.noteScrollIntent();}};
 private onPointerUp=()=>{if(this.scrollbarDrag){this.scrollbarDrag=false;this.noteScrollIntent();}};
 private resetGesture=()=>{this.touching=false;this.scrollbarDrag=false;this.noteScrollIntent();};
 private onNavigation=(event:MouseEvent)=>{const target=event.target instanceof HTMLElement?event.target:null;if(target?.closest('a[href^="#"],[data-reading-navigation],.round-review-worksheet td[data-label="Observations"] button'))this.noteScrollIntent();};
 private onScroll=()=>{
  const x=window.scrollX,y=window.scrollY,now=performance.now();
  if(x===this.observedScroll.x&&y===this.observedScroll.y)return;
  this.observedScroll={x,y};
  const expected=this.expectedScroll;this.expectedScroll=null;
  // Scroll events arrive after scrollTo returns. Match the committed position,
  // including browser clamping, instead of relying on a synchronous flag.
  if(expected&&now<=expected.expires&&Math.abs(x-expected.x)<.5&&Math.abs(y-expected.y)<.5)return;
  this.lastUnownedScroll=now;
  if(this.touching||this.scrollbarDrag||now-this.lastScrollIntent<180)this.noteScrollIntent();
 };
 private onKeyDown=(event:KeyboardEvent)=>{
  const target=event.target instanceof HTMLElement?event.target:null;
  if(target?.closest('input,textarea,select,[contenteditable="true"]'))return;
  if(['ArrowUp','ArrowDown','PageUp','PageDown','Home','End',' '].includes(event.key))this.noteScrollIntent();
 };
 componentDidMount(){
  this.observedScroll={x:window.scrollX,y:window.scrollY};
  window.addEventListener('wheel',this.noteScrollIntent,{passive:true});
  window.addEventListener('touchstart',this.onTouchStart,{passive:true});
  window.addEventListener('touchmove',this.noteScrollIntent,{passive:true});
  window.addEventListener('touchend',this.onTouchEnd,{passive:true});
  window.addEventListener('touchcancel',this.onTouchEnd,{passive:true});
  window.addEventListener('pointerdown',this.onPointerDown,{passive:true});
  window.addEventListener('pointerup',this.onPointerUp,{passive:true});
  window.addEventListener('pointercancel',this.resetGesture,{passive:true});
  window.addEventListener('blur',this.resetGesture);
  window.addEventListener('click',this.onNavigation);
  window.addEventListener('scroll',this.onScroll,{passive:true});
  window.addEventListener('keydown',this.onKeyDown);
  window.addEventListener('focusin',this.onFocus);
 }
 componentWillUnmount(){
  window.removeEventListener('wheel',this.noteScrollIntent);
  window.removeEventListener('touchstart',this.onTouchStart);
  window.removeEventListener('touchmove',this.noteScrollIntent);
  window.removeEventListener('touchend',this.onTouchEnd);
  window.removeEventListener('touchcancel',this.onTouchEnd);
  window.removeEventListener('pointerdown',this.onPointerDown);
  window.removeEventListener('pointerup',this.onPointerUp);
  window.removeEventListener('pointercancel',this.resetGesture);
  window.removeEventListener('blur',this.resetGesture);
  window.removeEventListener('click',this.onNavigation);
  window.removeEventListener('scroll',this.onScroll);
  window.removeEventListener('keydown',this.onKeyDown);
  window.removeEventListener('focusin',this.onFocus);
 }
 getSnapshotBeforeUpdate(previous:Props):Snapshot{
  const surface=this.surface.current;
  if(!surface||previous.revision===this.props.revision||previous.scope!==this.props.scope||this.touching||this.scrollbarDrag||performance.now()-this.lastScrollIntent<180||performance.now()-this.lastUnownedScroll<40)return null;
  const viewportTop=window.visualViewport?.offsetTop??0,viewportBottom=viewportTop+(window.visualViewport?.height??window.innerHeight);
  const visible=(element:HTMLElement)=>{const box=element.getBoundingClientRect();return box.width>0&&box.height>0&&box.bottom>viewportTop&&box.top<viewportBottom;};
  const active=document.activeElement instanceof HTMLElement?document.activeElement:null;
  const activeVisible=active&&surface.contains(active)&&visible(active)?active:null;
  let element=activeVisible?.matches('textarea,input,[contenteditable="true"]')?activeVisible:this.lastEditor&&surface.contains(this.lastEditor)&&visible(this.lastEditor)?this.lastEditor:null;
  if(!element)element=Array.from(surface.querySelectorAll<HTMLElement>('textarea,[contenteditable="true"]')).find(visible)??activeVisible;
  if(!element){
   // Prefer a small, stable content block near the viewport's leading edge.
   const candidates=Array.from(surface.querySelectorAll<HTMLElement>('textarea,input,select,tr,h2,h3,p,[data-reading-anchor]')).filter(visible);
   element=candidates.find(candidate=>candidate.getBoundingClientRect().top>=viewportTop)??candidates.at(-1)??null;
  }
  return element?{element,top:element.getBoundingClientRect().top,scrollX:window.scrollX,scrollY:window.scrollY}:null;
 }
 componentDidUpdate(_previous:Props,_state:Record<string,never>,snapshot:Snapshot){
  if(!snapshot||!snapshot.element.isConnected||!this.surface.current?.contains(snapshot.element))return;
  // A viewport adjustment outside this commit belongs to the reader/browser.
  if(window.scrollX!==snapshot.scrollX||window.scrollY!==snapshot.scrollY)return;
  const delta=snapshot.element.getBoundingClientRect().top-snapshot.top;
  if(Math.abs(delta)<.5)return;
  this.expectedScroll={x:snapshot.scrollX,y:snapshot.scrollY+delta,expires:performance.now()+500};
  window.scrollTo({left:snapshot.scrollX,top:snapshot.scrollY+delta,behavior:'instant'});
  this.expectedScroll={x:window.scrollX,y:window.scrollY,expires:performance.now()+500};
 }
 render(){return <div className="coaching-reading-surface" ref={this.surface}>{this.props.children}</div>;}
}
