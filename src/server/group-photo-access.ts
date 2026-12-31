import {photoSubjects,type PhotoContextData} from '../domain/photo-evidence';
import {roundIdOf,type Evidence} from '../domain/types';

/** A second upload of the same bytes must not turn a group photo into a
 * single archer's evidence or give a different group access to it. The
 * order of selection and subsequent moves do not change the people shown. */
export function groupPhotoCopiesAgree(files:readonly Evidence[],data:PhotoContextData){
  const scopes=new Map<string,string|null>();
  for(const file of files){
    let scope:string|null=null;
    if(file.photoContext?.kind==='group'){
      const subjects=photoSubjects(file,data);
      if(file.kind!=='photo'||!subjects?.length)return false;
      scope=JSON.stringify([file.eventId,roundIdOf(file),subjects.map(subject=>subject.entryId).sort()]);
    }
    const previous=scopes.get(file.hash);
    if(previous!==undefined&&previous!==scope)return false;
    scopes.set(file.hash,scope);
  }
  return true;
}
