import {Component,createRef} from 'react';
import type {HoldNotice as Hold} from '../../domain/event-hold';
import {holdTitle} from '../event-hold';
import './HoldNotice.css';

/** Whether the event is going ahead, in the organizer's words. Shows nothing while it runs normally. */
export function HoldNotice({hold,className='notice',scoring=false}:{hold?:Hold;className?:string;scoring?:boolean}){
 return hold?<div className={className+' event-hold'} role="status" aria-label="Event status">
  <strong>{holdTitle(hold)}</strong>{hold.note&&<p>{hold.note}</p>}{scoring&&<p>{SCORING}</p>}
 </div>:null;
}
const SCORING='You can still finish and save scores.';
/** Arrives above the keypad without moving a key from under the scorer's finger, then stays in view.
 * It keeps to two lines so the archer and end stay visible. A longer note opens with a tap. */
export class ScoringHold extends Component<{hold?:Hold},Record<string,never>,{keypad:Element;top:number}|null>{
 private surface=createRef<HTMLDivElement>();
 getSnapshotBeforeUpdate(previous:{hold?:Hold}){
  const keypad=JSON.stringify(previous.hold)!==JSON.stringify(this.props.hold)&&this.surface.current?.parentElement?.querySelector('.capture-grid');
  return keypad?{keypad,top:keypad.getBoundingClientRect().top}:null;
 }
 componentDidUpdate(_props:unknown,_state:unknown,before:{keypad:Element;top:number}|null){
  const moved=before?.keypad.isConnected?before.keypad.getBoundingClientRect().top-before.top:0;
  if(Math.abs(moved)>=1)window.scrollBy({top:moved,behavior:'instant'});
 }
 render(){
  const {hold}=this.props,title=hold&&holdTitle(hold);
  return <>
   <div ref={this.surface} className="scoring-hold" role="status" aria-label="Event status">
    {hold&&(hold.note?<details key={JSON.stringify(hold)} className="notice event-hold"><summary><span><strong>{title}</strong> · {hold.note}</span></summary></details>:
     <div className="notice event-hold"><strong>{title}</strong></div>)}
   </div>
   {hold&&<p className="scoring-hold-hint">{SCORING}</p>}
  </>;
 }
}
