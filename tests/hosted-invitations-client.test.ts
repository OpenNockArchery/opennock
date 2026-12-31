import {describe,expect,it} from 'vitest';
import {checkedInvitation,checkedInvitationAcceptance,checkedInvitationCreation,checkedInvitationList,checkedInvitationPreview,newInvitationRequest,readInvitationFragment,type HostedInvitation,type InvitationCreate,type InvitationPreview} from '../src/client/HostedInvitations';

const issuer='https://accounts.example.test',origin='https://alpha.example.test',token='a'.repeat(64),commandId='dc804ad5-1efb-45f1-b486-f1edddf95014';
const scope={workspaceId:'alpha',siteId:'site-alpha',generation:3};
const input={workspaceId:'alpha',token},workspace={id:'alpha',siteId:'site-alpha',name:'Alpha club workspace',origin};
const request:InvitationCreate={commandId,token,email:'adult@example.test',name:'Invited Adult',roles:['scorer','coach']};
const invitation:HostedInvitation={id:commandId,...scope,email:request.email,name:request.name,roles:request.roles,createdAt:'2026-11-22T12:00:00.000Z',expiresAt:'2026-11-29T12:00:00.000Z',status:'pending'};
const url=issuer+'/account/invitation#workspace=alpha&token='+token;
const preview:InvitationPreview={workspace,invitation,alreadyAccepted:false};
const receipt={version:1,invitationId:commandId,issuer,subject:'global-adult',workspaceId:'alpha',siteId:'site-alpha',generation:3,userId:'workspace-adult',acceptedAt:'2026-11-22T12:05:00.000Z',revision:14};

describe('private invitation fragment',()=>{
 it('accepts only the two explicit fragment parameters',()=>{expect(readInvitationFragment('#workspace=alpha&token='+token)).toEqual(input);expect(readInvitationFragment('#token='+token+'&workspace=alpha')).toEqual(input);});
 it.each(['','?workspace=alpha&token='+token,'#workspace=alpha','#token='+token,'#workspace=alpha&token='+token+'&token='+token,'#workspace=alpha&workspace=beta&token='+token,'#workspace=alpha&token='+token+'&redirect=https://other.test','#workspace=alpha&token='+'A'.repeat(64),'#workspace=alpha&token='+'a'.repeat(63),'#workspace=%00alpha&token='+token,'#workspace='+('a'.repeat(201))+'&token='+token])('rejects malformed or ambiguous input without echoing the token: %s',fragment=>{try{readInvitationFragment(fragment);throw Error('accepted');}catch(error){expect((error as Error).message).toMatch(/invitation link/);expect((error as Error).message).not.toContain(token);}});
 it('uses an independent 256-bit token and freezes the requested roles separately from the form',()=>{const roles:InvitationCreate['roles']=['coach'];const a=newInvitationRequest({email:' Adult@Example.Test ',name:' Invited Adult ',roles}),b=newInvitationRequest({email:request.email,name:request.name,roles});roles.push('admin');expect(a).toMatchObject({email:'adult@example.test',name:'Invited Adult',roles:['coach']});expect(a.commandId).toMatch(/^[a-f0-9-]{36}$/);expect(a.token).toMatch(/^[a-f0-9]{64}$/);expect(a.token).not.toBe(b.token);expect(a.commandId).not.toBe(b.commandId);});
});

describe('hosted invitation response validation',()=>{
 it('exposes only the declared fields and bounds role, scope and date values',()=>{expect(checkedInvitation({...invitation,token:'never return',privateField:'not portable'})).toEqual(invitation);for(const change of [{roles:[]},{roles:['owner']},{roles:['coach','coach']},{generation:0},{generation:1.5},{workspaceId:''},{siteId:''},{createdAt:'invalid'},{expiresAt:'2020-01-01T00:00:00.000Z'},{email:'not-an-email'},{status:'sent'}])expect(()=>checkedInvitation({...invitation,...change})).toThrow(/could not be verified/);});
 it('accepts a matching created receipt and returned issuer with exact fixed link',()=>{expect(checkedInvitationCreation({invitation:{...invitation,roles:['coach','scorer']},issuer,url},request,scope,origin)).toEqual({invitation:{...invitation,roles:['coach','scorer']},url});});
 it('rejects another command, workspace generation, addressee or role set',()=>{for(const change of [{id:'other'},{workspaceId:'beta'},{siteId:'site-beta'},{generation:4},{email:'other@example.test'},{name:'Changed name'},{roles:['admin']}])expect(()=>checkedInvitationCreation({invitation:{...invitation,...change},issuer,url},request,scope,origin)).toThrow(/could not be verified/);});
 it.each([
  'https://other.test/account/invitation#workspace=alpha&token='+token,
  issuer+'/account/invitation?token='+token+'#workspace=alpha&token='+token,
  issuer+'/account/sign-in#workspace=alpha&token='+token,
  issuer+'/account/invitation#workspace=beta&token='+token,
  issuer+'/account/invitation#workspace=alpha&token='+'b'.repeat(64),
  'https://user:password@accounts.example.test/account/invitation#workspace=alpha&token='+token,
 ])('rejects an altered creation destination or token',url=>{expect(()=>checkedInvitationCreation({invitation,issuer,url},request,scope,origin)).toThrow();});
 it('does not accept an HTTPS downgrade or a noncanonical issuer',()=>{for(const changed of ['http://accounts.example.test','https://accounts.example.test/','https://accounts.example.test/path','https://ACCOUNTS.example.test'])expect(()=>checkedInvitationCreation({invitation,issuer:changed,url:changed+'/account/invitation#workspace=alpha&token='+token},request,scope,origin)).toThrow();});
 it('allows exact local origins while preserving the token in the fragment',()=>{const issuer='http://localhost:4191',url=issuer+'/account/invitation#workspace=alpha&token='+token;expect(checkedInvitationCreation({invitation,issuer,url},request,scope,'http://alpha.localhost:4191').url).toBe(url);});
 it('retains bounded pagination and rejects duplicate or malformed rows',()=>{expect(checkedInvitationList({invitations:[invitation],nextCursor:commandId})).toEqual({invitations:[invitation],nextCursor:commandId});for(const value of [{invitations:[invitation,invitation]},{invitations:Array.from({length:101},()=>invitation)},{invitations:[],nextCursor:'secret-or-path'},{invitations:[null]},{}])expect(()=>checkedInvitationList(value)).toThrow();});
 it('binds preview to the fragment workspace and returned site',()=>{expect(checkedInvitationPreview(preview,input,issuer)).toEqual(preview);for(const value of [{...preview,workspace:{...workspace,id:'beta'}},{...preview,workspace:{...workspace,siteId:'other'}},{...preview,workspace:{...workspace,origin:origin+'/path'}},{...preview,invitation:{...invitation,workspaceId:'other'}},{...preview,alreadyAccepted:true}])expect(()=>checkedInvitationPreview(value,input,issuer)).toThrow();expect(checkedInvitationPreview({...preview,invitation:{...invitation,status:'accepted'},alreadyAccepted:true},input,issuer).alreadyAccepted).toBe(true);});
});

describe('acceptance receipt binding',()=>{
 it('accepts only the original verified identity and exact preview destination',()=>{expect(checkedInvitationAcceptance({workspace,receipt},preview,issuer,'global-adult')).toEqual(workspace);});
 it('does not navigate after a mismatched or incomplete receipt',()=>{for(const change of [{version:2},{invitationId:'other'},{issuer:'https://other.test'},{subject:'other-adult'},{workspaceId:'beta'},{siteId:'site-beta'},{generation:4},{userId:''},{acceptedAt:'invalid'},{revision:0},{revision:1.2}])expect(()=>checkedInvitationAcceptance({workspace,receipt:{...receipt,...change}},preview,issuer,'global-adult')).toThrow();for(const change of [{id:'beta'},{siteId:'other'},{name:'Changed workspace'},{origin:'https://other.test'}])expect(()=>checkedInvitationAcceptance({workspace:{...workspace,...change},receipt},preview,issuer,'global-adult')).toThrow();});
});
