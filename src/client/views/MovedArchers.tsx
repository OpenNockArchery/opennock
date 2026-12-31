interface Archer {id:string;name:string;groupId?:string|null;laneId?:string|null}
interface Named {id:string;name:string}
/** Saving a group moves its archers. Anyone assigned since they were picked is asked about first. */
export function MovedArchers({moved,groups,lanes,leave,move}:{moved:readonly Archer[];groups:readonly Named[];lanes:readonly Named[];leave:(id:string)=>void;move:(id:string)=>void}){
 const place=({groupId,laneId}:Archer)=>groupId?'in '+(groups.find(group=>group.id===groupId)?.name??'another group'):laneId?'on '+(lanes.find(lane=>lane.id===laneId)?.name??'another lane'):'not in a group';
 return <>{moved.map(entry=><div className="notice stack" role="group" aria-label={'Assignment of '+entry.name} key={entry.id}>
  <p>{entry.name} was assigned after you chose them and is now {place(entry)}. Saving would replace that.</p>
  <div className="row"><button type="button" className="btn" onClick={()=>leave(entry.id)}>Leave them there</button>
   <button type="button" className="btn" onClick={()=>move(entry.id)}>Move to this group</button></div>
 </div>)}</>;
}
