import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {describe,expect,it} from 'vitest';
import {activeClubAuthority,clubMembershipAt,isClubDate,isClubTimestamp,validateClub,validateClubAppend,validateClubAuthority,validateClubMembership,validateClubMembershipDefinition,type Club,type ClubAuthority,type ClubAuthorityDefinition,type ClubDefinition,type ClubMembership,type ClubMembershipDefinition,type ClubMembershipPeriod,type ClubRevision} from '../src/domain/clubs';
import {clubAuthorityDefinitionSchema,clubAuthoritySchema,clubDefinitionSchema,clubMembershipDefinitionSchema,clubMembershipSchema,clubSchema} from '../src/server/clubs-schema';

const at='2026-11-22T12:00:00.000Z';
const command=(version:number)=>`00000000-0000-4000-8000-${String(version).padStart(12,'0')}`;
function revision<T>(definition:T,version=1):ClubRevision<T>{return {id:'revision-'+version,version,...(version>1?{previousId:'revision-'+(version-1)}:{}),at,actorId:'admin',actorName:'Club administrator',reason:'Record reviewed source information',commandId:command(version),requestHash:'a'.repeat(64),definition:structuredClone(definition)};}
function club(definition:ClubDefinition={name:'North club',active:true}):Club {return {id:'club-north',...definition,revision:1,history:[revision(definition)]};}
const period=(id='p1',joinedOn='2026-01-01',leftOn:string|null=null):ClubMembershipPeriod=>({id,joinedOn,leftOn});
function member(periods=[period()],scope={clubId:'club-north',personId:'person-a'}):ClubMembership {const definition={...scope,periods};return {id:'membership-'+scope.clubId,...structuredClone(definition),revision:1,history:[revision(definition)]};}
function authority(change:Partial<ClubAuthorityDefinition>={}):ClubAuthority {const definition:ClubAuthorityDefinition={clubId:'club-north',userId:'adult-a',actions:['roster'],revoked:false,expiresAt:null,issuedSiteId:'site-a',issuedGeneration:1,...change};return {id:'authority',...definition,revision:1,history:[revision(definition)]};}
function amendMember(previous:ClubMembership,definition:ClubMembershipDefinition):ClubMembership {return {...previous,...structuredClone(definition),revision:previous.revision+1,history:[...structuredClone(previous.history),revision(definition,previous.revision+1)]};}
const scope={clubId:'club-north',personId:'person-a'};
const permission={siteId:'site-a',generation:1,clubId:'club-north',userId:'adult-a',action:'roster' as const,at};
const activation={generation:1,authorityId:'authority',authorityVersion:1};

describe('strict versioned clubs and affiliation definitions',()=>{
 it('accepts complete canonical heads without adding account or person fields',()=>{
  expect(clubSchema.parse(club())).toEqual(club());expect(clubMembershipSchema.parse(member())).toEqual(member());expect(clubAuthoritySchema.parse(authority())).toEqual(authority());
  expect(clubDefinitionSchema.safeParse({name:'North club',active:true,userId:'adult-a'}).success).toBe(false);
  expect(clubMembershipDefinitionSchema.safeParse({...scope,periods:[],roles:['admin']}).success).toBe(false);
  expect(clubAuthorityDefinitionSchema.safeParse({...authority().history[0].definition,actions:['fields']}).success).toBe(false);
 });
 it.each(['2026-02-29','2024-02-30','2026-13-01','2026-01-00','0000-01-01','2026-1-01','2026-01-01T00:00:00Z'])('rejects the invalid effective date %s',date=>{
  expect(isClubDate(date)).toBe(false);expect(clubMembershipSchema.safeParse(member([period('p',date)])).success).toBe(false);
 });
 it('accepts leap days but requires exact UTC timestamp semantics without coercion',()=>{
  expect(isClubDate('2024-02-29')).toBe(true);expect(isClubTimestamp(at)).toBe(true);
  for(const value of ['2026-11-22T12:00:00Z','2026-11-22T12:00:00.000+00:00','2026-02-30T12:00:00.000Z',1,null])expect(isClubTimestamp(value)).toBe(false);
  expect(clubSchema.safeParse({...club(),active:'true'}).success).toBe(false);expect(clubSchema.safeParse({...club(),revision:'1'}).success).toBe(false);
 });
 it('rejects invalid, overlapping or duplicated periods while allowing adjacent and unsorted periods',()=>{
  for(const periods of [[period('p','2026-02-01','2026-02-01')],[period('p','2026-02-02','2026-02-01')],[period('p'),period('q','2026-02-01')],[period('p','2026-01-01','2026-03-01'),period('q','2026-02-28','2026-04-01')],[period('p','2026-01-01','2026-02-01'),period('p','2026-02-01')]])expect(validateClubMembershipDefinition({...scope,periods}).length).toBeGreaterThan(0);
  const valid=[period('later','2026-02-01'),period('earlier','2026-01-01','2026-02-01')];expect(clubMembershipSchema.safeParse(member(valid)).success).toBe(true);expect(valid[0].id).toBe('later');
 });
 it('requires complete current heads to match their latest definitions',()=>{
  for(const value of [{...club(),name:'Changed without history'},{...club(),active:false},{...club(),revision:2},{...club(),history:[]},{...club(),unexpected:true}])expect(validateClub(value).length).toBeGreaterThan(0);
  expect(validateClubMembership({...member(),periods:[]}).length).toBeGreaterThan(0);expect(validateClubAuthority({...authority(),revoked:true}).length).toBeGreaterThan(0);
 });
 it('requires attributed reasons, distinct commands, immutable revision IDs and exact predecessors',()=>{
  const previous=member(),next=amendMember(previous,{...scope,periods:[period('p1','2026-01-02')]});
  for(const mutate of [(value:ClubMembership)=>{value.history[1].version=3;},(value:ClubMembership)=>{value.history[1].id=value.history[0].id;},(value:ClubMembership)=>{value.history[1].previousId='wrong';},(value:ClubMembership)=>{value.history[1].commandId=value.history[0].commandId;},(value:ClubMembership)=>{value.history[1].reason=' ';},(value:ClubMembership)=>{value.history[1].actorName='';},(value:ClubMembership)=>{value.history[1].requestHash='not-a-hash';}]){const changed=structuredClone(next);mutate(changed);expect(clubMembershipSchema.safeParse(changed).success).toBe(false);}
  const initial=member();initial.history[0].previousId='not-an-original';expect(validateClubMembership(initial).length).toBeGreaterThan(0);
 });
 it('allows clock skew without letting wall clocks replace revision order',()=>{
  const original=member(),next=amendMember(original,{...scope,periods:[period('p1','2026-02-01')]});next.history[1].at='2020-01-01T00:00:00.000Z';expect(validateClubAppend(original,next)).toEqual([]);expect(clubMembershipAt([next],scope,'2026-01-15').status).toBe('not-member');
 });
 it('rejects moving an existing affiliation or authority to another identity even with a coherent latest head',()=>{
  const original=member(),moved=amendMember(original,{...scope,personId:'other',periods:original.periods});expect(validateClubMembership(moved).length).toBeGreaterThan(0);expect(validateClubAppend(original,member([], {clubId:'club-south',personId:'person-a'})).length).toBeGreaterThan(0);
  const a=authority(),definition={...a.history[0].definition,userId:'other'},changed={...a,...definition,revision:2,history:[...a.history,revision(definition,2)]};expect(validateClubAuthority(changed).length).toBeGreaterThan(0);
 });
 it('retains exact prior timelines through date correction and withdrawal of erroneous affiliation',()=>{
  const original=member(),before=structuredClone(original),corrected=amendMember(original,{...scope,periods:[period('p1','2026-02-01','2026-03-01')]}),withdrawn=amendMember(corrected,{...scope,periods:[]});
  expect(validateClubAppend(original,corrected)).toEqual([]);expect(validateClubAppend(corrected,withdrawn)).toEqual([]);expect(original).toEqual(before);expect(withdrawn.history[0].definition.periods).toEqual(before.periods);expect(clubMembershipAt([original],scope,'2026-01-15').status).toBe('member');expect(clubMembershipAt([corrected],scope,'2026-01-15').status).toBe('not-member');expect(clubMembershipAt([withdrawn],scope,'2026-02-15').status).toBe('not-member');
  const tampered=structuredClone(corrected);tampered.history[0].reason='Retroactively substituted history';expect(validateClubMembership(tampered)).toEqual([]);expect(validateClubAppend(original,tampered)).toContain('Previously recorded history cannot be edited or erased.');
 });
 it('bounds periods, revision count, identifiers and encoded Unicode history',()=>{
  expect(clubMembershipDefinitionSchema.safeParse({...scope,periods:Array.from({length:101},(_,i)=>period(String(i),'2026-01-01','2026-01-02'))}).success).toBe(false);
  expect(clubSchema.safeParse({...club(),id:'x'.repeat(201)}).success).toBe(false);expect(clubSchema.safeParse({...club(),id:' bad '} ).success).toBe(false);
  const definition=club().history[0].definition,big:Club={...club(),revision:200,history:Array.from({length:200},(_,i)=>({...revision(definition,i+1),reason:'😀'.repeat(1000)}))};expect(JSON.stringify(big).length).toBeLessThan(512*1024);expect(new TextEncoder().encode(JSON.stringify(big)).length).toBeGreaterThan(512*1024);expect(validateClub(big)).toContain('The encoded club record exceeds 512 KiB or cannot be represented as JSON.');
  expect(clubSchema.safeParse({...club(),revision:201}).success).toBe(false);
 });
});

describe('effective affiliation lookup',()=>{
 it('uses joined-inclusive and leaving-exclusive boundaries with gaps and return periods',()=>{
  const m=member([period('first','2026-01-01','2026-02-01'),period('return','2026-03-01')]);
  for(const [date,status] of [['2025-12-31','not-member'],['2026-01-01','member'],['2026-01-31','member'],['2026-02-01','not-member'],['2026-02-28','not-member'],['2026-03-01','member']])expect(clubMembershipAt([m],scope,date).status).toBe(status);
  const adjacent=member([period('first','2026-01-01','2026-02-01'),period('next','2026-02-01')]);expect(clubMembershipAt([adjacent],scope,'2026-02-01')).toMatchObject({status:'member',period:{id:'next'}});
 });
 it('permits simultaneous memberships in different clubs without creating permissions',()=>{
  const north=member(),south=member([period()],{clubId:'club-south',personId:'person-a'}),records=[north,south];expect(clubMembershipAt(records,scope,'2026-11-22').status).toBe('member');expect(clubMembershipAt(records,{...scope,clubId:'club-south'},'2026-11-22').status).toBe('member');expect(activeClubAuthority(north as unknown as ClubAuthority,permission,activation)).toBe(false);
 });
 it('distinguishes missing, invalid and ambiguous data from explicit nonmembership',()=>{
  expect(clubMembershipAt([],scope,'2026-11-22').status).toBe('unknown');expect(clubMembershipAt([member([])],scope,'2026-11-22').status).toBe('not-member');expect(clubMembershipAt([member()],scope,'bad').status).toBe('invalid');expect(clubMembershipAt([{...member(),revision:99}],scope,'2026-11-22').status).toBe('invalid');
  expect(clubMembershipAt([member(),{...member(),id:'other'}],scope,'2026-11-22').status).toBe('ambiguous');const reused=member([],{clubId:'club-south',personId:'person-a'});reused.id=member().id;expect(clubMembershipAt([member(),reused],scope,'2026-11-22').status).toBe('ambiguous');
 });
});

describe('current explicit club authority',()=>{
 it('requires precise scope, a valid current head, allowed action and a local activation',()=>{
  const a=authority();expect(activeClubAuthority(a,permission,activation)).toBe(true);expect(activeClubAuthority(a,permission,undefined)).toBe(false);
  for(const change of [{siteId:'other'},{generation:2},{clubId:'other'},{userId:'other'},{action:'metadata' as const},{at:'not-a-date'}])expect(activeClubAuthority(a,{...permission,...change},activation)).toBe(false);
  for(const change of [{generation:2},{authorityId:'other'},{authorityVersion:2}])expect(activeClubAuthority(a,permission,{...activation,...change})).toBe(false);
  expect(activeClubAuthority({...a,actions:['metadata']},permission,activation)).toBe(false);expect(activeClubAuthority(authority({revoked:true}),permission,activation)).toBe(false);
 });
 it('expires at the exact timestamp with no implicit timezone conversion or wall-clock default',()=>{
  const a=authority({expiresAt:at});expect(activeClubAuthority(a,{...permission,at:'2026-11-22T11:59:59.999Z'},activation)).toBe(true);expect(activeClubAuthority(a,permission,activation)).toBe(false);expect(activeClubAuthority(a,{...permission,at:'2026-11-22T12:00:00.001Z'},activation)).toBe(false);
 });
 it('preserves restored authority history without activating it; explicit reissue changes scope and activation',()=>{
  const original=authority(),definition={...original.history[0].definition,issuedSiteId:'restored-site',issuedGeneration:2},reissued:ClubAuthority={...original,...definition,revision:2,history:[...structuredClone(original.history),revision(definition,2)]};
  expect(validateClubAppend(original,reissued)).toEqual([]);expect(reissued.history[0]).toEqual(original.history[0]);const restoredScope={...permission,siteId:'restored-site',generation:2};expect(activeClubAuthority(original,restoredScope,undefined)).toBe(false);expect(activeClubAuthority(reissued,restoredScope,undefined)).toBe(false);expect(activeClubAuthority(reissued,restoredScope,{generation:2,authorityId:reissued.id,authorityVersion:2})).toBe(true);
 });
});

describe('club scope indexes',()=>{
 it('uses bounded scope indexes, prevents duplicate current identities, and preserves other generations',()=>{
  const db=new DatabaseSync(':memory:');try{
   db.exec(readFileSync(new URL('../migrations/0001_initial.sql',import.meta.url),'utf8'));db.exec(readFileSync(new URL('../migrations/0010_club_scope_indexes.sql',import.meta.url),'utf8'));
   const insert=db.prepare('INSERT INTO aggregates(generation,collection,id,version,body,deleted) VALUES(?,?,?,?,?,0)');
   insert.run(1,'clubMemberships','m1',1,JSON.stringify(member()));expect(()=>insert.run(1,'clubMemberships','m2',1,JSON.stringify(member()))).toThrow(/UNIQUE/);insert.run(2,'clubMemberships','m2',1,JSON.stringify(member()));
   insert.run(1,'clubAuthorities','a1',1,JSON.stringify(authority()));expect(()=>insert.run(1,'clubAuthorities','a2',1,JSON.stringify(authority()))).toThrow(/UNIQUE/);
   for(let i=0;i<100;i++)insert.run(1,'clubMemberships','other-'+i,1,JSON.stringify(member([],{clubId:'other-'+i,personId:'other-'+i})));
   const queries=[['aggregate_club_person',"SELECT id FROM aggregates WHERE generation=1 AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.clubId')='club-north'"],['aggregate_person_clubs',"SELECT id FROM aggregates WHERE generation=1 AND collection='clubMemberships' AND deleted=0 AND json_extract(body,'$.personId')='person-a'"],['aggregate_user_club_authority',"SELECT id FROM aggregates WHERE generation=1 AND collection='clubAuthorities' AND deleted=0 AND json_extract(body,'$.userId')='adult-a'"]];
   for(const [index,query] of queries)expect(db.prepare('EXPLAIN QUERY PLAN '+query).all().map(row=>row.detail).join(' ')).toContain(index);
   expect(db.prepare('SELECT count(*) n FROM club_authority_activations').get()!.n).toBe(0);expect(()=>db.exec("INSERT INTO club_authority_activations VALUES(1,'a1',0)")).toThrow(/CHECK/);db.exec("INSERT INTO club_authority_activations VALUES(1,'a1',1)");expect(()=>db.exec("INSERT INTO club_authority_activations VALUES(1,'a1',2)")).toThrow(/UNIQUE/);
  }finally{db.close();}
 });
});
