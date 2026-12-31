import {describe,expect,it} from 'vitest';
import type {Club,ClubAuthority,ClubDefinition,ClubMembership,ClubRevision} from '../src/domain/clubs';
import {validateClubHistory} from '../src/server/clubs-portability';

const at='2026-11-22T12:00:00.000Z',actorId='owner',actorName='Owner',reason='Reviewed source declaration',requestHash='a'.repeat(64);
function revision<T>(definition:T,version=1,previousId?:string):ClubRevision<T>{return {id:'revision-'+version,version,...(previousId?{previousId}:{}),at,actorId,actorName,reason,commandId:`00000000-0000-4000-8000-${String(version).padStart(12,'0')}`,requestHash,definition};}
const club=():Club=>{const definition:ClubDefinition={name:'North',active:true};return {id:'north',...definition,revision:1,history:[revision(definition)]};};
const membership=():ClubMembership=>{const definition={clubId:'north',personId:'person',periods:[{id:'first',joinedOn:'2026-01-01',leftOn:null}]};return {id:'membership',...definition,revision:1,history:[revision(definition)]};};
const authority=():ClubAuthority=>{const definition={clubId:'north',userId:actorId,actions:['roster'] as ClubAuthority['actions'],revoked:false,expiresAt:null,issuedSiteId:'source-site',issuedGeneration:1};return {id:'authority',...definition,revision:1,history:[revision(definition)]};};
const row=(collection:string,body:{id:string;revision?:number},version=body.revision??1)=>({collection,entity_id:body.id,version,deleted:0,body:JSON.stringify(body)});
const base=()=>[row('identities',{id:actorId}),row('people',{id:'person'}),row('clubs',club())];

describe('portable club history references and amendments',()=>{
 it('retains corrected dated history and source authority as history',()=>{
  const original=membership(),definition={clubId:'north',personId:'person',periods:[]},changed:ClubMembership={...original,...definition,revision:2,history:[...original.history,revision(definition,2,original.history[0].id)]};
  expect(()=>validateClubHistory([...base(),row('clubMemberships',original),row('clubMemberships',changed),row('clubAuthorities',authority())])).not.toThrow();
  expect(original.periods[0].joinedOn).toBe('2026-01-01');
 });
 it.each(['club','person','account'] as const)('rejects a missing or future %s at the original declaration',kind=>{
  const rows=base();
  if(kind==='club')rows.splice(2,1);if(kind==='person')rows.splice(1,1);
  const body=kind==='account'?{...authority(),userId:'future',history:[revision({...authority().history[0].definition,userId:'future'})]}:membership();
  const collection=kind==='account'?'clubAuthorities':'clubMemberships';
  expect(()=>validateClubHistory([...rows,row(collection,body),row(kind==='account'?'identities':kind==='person'?'people':'clubs',kind==='club'?club():{id:kind==='account'?'future':'person'})])).toThrow(/future/);
 });
 it('rejects a revision whose recorded actor did not yet exist',()=>{
  const body=club();body.history[0].actorId='future';expect(()=>validateClubHistory([row('clubs',body),row('identities',{id:'future'})])).toThrow(/future account/);
 });
 it('rejects an apparently valid later head that rewrites its previous timeline',()=>{
  const first=membership(),changed=structuredClone(first);changed.history[0].definition.periods[0].joinedOn='2025-01-01';changed.periods=changed.history[0].definition.periods;changed.revision=2;changed.history.push(revision(changed.history[0].definition,2,changed.history[0].id));
  expect(()=>validateClubHistory([...base(),row('clubMemberships',first),row('clubMemberships',changed)])).toThrow(/Earlier club history/);
 });
 it('rejects deleted heads and skipped original versions',()=>{
  const original=membership();expect(()=>validateClubHistory([...base(),{...row('clubMemberships',original),deleted:1}])).toThrow(/cannot be deleted/);
  const newer={...original,revision:2,history:[...original.history,revision(original.history[0].definition,2,original.history[0].id)]};expect(()=>validateClubHistory([...base(),row('clubMemberships',newer)])).toThrow(/revision order/);
 });
 it.each(['clubMemberships','clubAuthorities'] as const)('rejects two current identities for one %s scope',collection=>{
  const original=collection==='clubMemberships'?membership():authority();expect(()=>validateClubHistory([...base(),row(collection,original),row(collection,{...original,id:'fork'})])).toThrow(/Two .* identities/);
 });
 it('rejects current projection mismatches and future schema fields',()=>{
  const bad={...membership(),personId:'other'};expect(()=>validateClubHistory([...base(),row('clubMemberships',bad)])).toThrow(/valid history/);
  const extra={...club(),untrustedPermission:true};expect(()=>validateClubHistory([...base(),row('clubs',extra)])).toThrow(/valid history/);
 });
});
