import {createHash} from 'node:crypto';
import type {AdminSnapshot} from './admin-read';
import type {Bundle,ClubRecords} from './portability';

export type RestoreUpload=AdminSnapshot&{
 id:string;parts:number;checksum:string;metadataDigest:string;pages:number;rows:number;files:number;attempt:string
};

// Hash the exact JSON exported by this site. Avoid constructing a second copy
// of every history row in a single string and then in a single byte array.
export function archiveDigest(body:Omit<Bundle|ClubRecords,'checksum'>){
 const digest=createHash('sha256');
 digest.update('{');
 let separator='';
 for(const [name,value] of Object.entries(body)){
  if(value===undefined)continue;
  digest.update(separator+JSON.stringify(name)+':');
  separator=',';
  if(!Array.isArray(value)){digest.update(JSON.stringify(value));continue;}
  digest.update('[');
  let page='';
  for(let i=0;i<value.length;i++){
   page+=(i?',':'')+JSON.stringify(value[i]);
   if(page.length>=131072){digest.update(page);page='';}
  }
  digest.update(page+']');
 }
 return digest.update('}').digest('hex');
}

export function uploadGuard(job:RestoreUpload,actor:string){
 return {
  sql:` AND EXISTS(SELECT 1 FROM restore_jobs WHERE id=? AND site_id=? AND generation=? AND revision=?
    AND actor_id=? AND checksum=? AND next_part=? AND page_count=? AND row_count=? AND attempt=?
    AND expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now') AND receipt IS NULL
    AND page_count=(SELECT count(*) FROM restore_pages WHERE job_id=restore_jobs.id)
    AND file_count=? AND file_count=(SELECT count(*) FROM restore_files WHERE job_id=restore_jobs.id AND received=1))`,
  args:[job.id,job.siteId,job.generation,job.revision,actor,job.checksum,job.parts,job.pages,job.rows,job.attempt,job.files],
 };
}

const authorized='EXISTS(SELECT 1 FROM mutations WHERE id=?)';
// The job is append-only. The batch first compares the last upload nonce, then
// issues a new marker for this attempt. All inserts depend on that marker.
// The source journal must be inserted in its original sequence.
export function copyHistory(db:D1Database,job:RestoreUpload,marker:string,generation:number,actor:string,at:string){
 const from=(kind:string)=>`FROM restore_pages p CROSS JOIN json_each(p.payload) r
   WHERE p.job_id=? AND p.kind='${kind}' AND ${authorized}`;
 const ordered='ORDER BY p.part,p.slot,r.key';
 const prefix=marker+':',link="coalesce(?||json_extract(r.value,'$.mutation_id'),?)";
 const fields=(names:string)=>names.split(' ').map(name=>"json_extract(r.value,'$."+name+"')").join(',');
 return [
  db.prepare(`INSERT INTO mutations(id,generation,actor_id,at)
    SELECT DISTINCT ?||json_extract(r.value,'$.mutation_id'),?,?,? ${from('journal')}`)
   .bind(prefix,generation,actor,at,job.id,marker),
  db.prepare(`INSERT INTO journal(mutation_id,generation,collection,entity_id,version,body,deleted,at)
    SELECT ?||json_extract(r.value,'$.mutation_id'),?,${fields('collection entity_id version body deleted at')}
    ${from('journal')} ${ordered}`).bind(prefix,generation,job.id,marker),
  db.prepare(`INSERT INTO audit(id,mutation_id,generation,kind,actor_id,at,entry_id,before_json,after_json,reason)
    SELECT ?||json_extract(r.value,'$.id'),${link},?,${fields('kind actor_id at entry_id before_json after_json reason')}
    ${from('audit')} ${ordered}`).bind(prefix,prefix,marker,generation,job.id,marker),
  db.prepare(`INSERT INTO operations(generation,id,payload_hash,body,receipt,status,entry_id,actor_id,received_at,mutation_id)
    SELECT ?,${fields('id payload_hash body receipt status entry_id actor_id received_at')},${link}
    ${from('operations')} ${ordered}`).bind(generation,prefix,marker,job.id,marker),
 ];
}

// Write validated projections with their destination-specific grant, evidence
// and link changes. Keep the number of bound statements independent of arrows.
export function projectionWriter(db:D1Database,generation:number,marker:string,statements:D1PreparedStatement[]){
 let rows:string[]=[],size=2;
 function flush(){
  if(!rows.length)return;
  statements.push(db.prepare(`INSERT INTO aggregates(generation,collection,id,version,event_id,entry_id,keeper_id,body,deleted)
    SELECT ?,${Array.from({length:8},(_,i)=>"json_extract(value,'$["+i+"]')").join(',')}
    FROM json_each(?) WHERE ${authorized}`).bind(generation,'['+rows.join(',')+']',marker));
  rows=[];size=2;
 }
 return {flush,add(fields:(string|number|null)[]){
  const row=JSON.stringify(fields),length=new TextEncoder().encode(row).byteLength;
  if(size+length>=500000)flush();
  rows.push(row);size+=length+1;
 }};
}

export function recordCompletion(db:D1Database,job:RestoreUpload,generation:number,marker:string,
 expected:{journal:number;audit:number;operations:number;aggregates:number},result:unknown){
 // A mismatch violates the row_count constraint and aborts the entire batch,
 // even if the SQL engine reported success for a partial insert.
 return [
  db.prepare(`UPDATE restore_jobs SET receipt=?,row_count=CASE WHEN
    (SELECT count(*) FROM journal WHERE generation=?)=? AND
    (SELECT count(*) FROM audit WHERE generation=?)=? AND
    (SELECT count(*) FROM operations WHERE generation=?)=? AND
    (SELECT count(*) FROM aggregates WHERE generation=?)=? AND
    EXISTS(SELECT 1 FROM site WHERE id=1 AND generation=?)
    THEN row_count ELSE -1 END WHERE id=? AND ${authorized}`)
   .bind(JSON.stringify({metadataDigest:job.metadataDigest,result}),generation,expected.journal,
    generation,expected.audit,generation,expected.operations,generation,expected.aggregates,generation,job.id,marker),
  db.prepare(`DELETE FROM restore_pages WHERE job_id=? AND ${authorized}`).bind(job.id,marker),
 ];
}
