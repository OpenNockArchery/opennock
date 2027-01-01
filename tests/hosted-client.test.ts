import {describe,expect,it} from 'vitest';
import {checkedDestinations,checkedHostedBootstrap,checkedSession} from '../src/client/auth-context';
import {createSampleData} from '../src/domain/seed';
import type {Bootstrap} from '../src/domain/types';
import type {WorkspaceAuthContext} from '../src/domain/auth-context';

const auth:Extract<WorkspaceAuthContext,{mode:'hosted'}>={version:1,mode:'hosted',workspace:{id:'alpha',siteId:'site-alpha',name:'Alpha club workspace'},signInPath:'/api/hosted/sign-in',accountSecurityPath:'/api/hosted/account',directoryPath:'/api/hosted/workspaces',deviceIdentity:{userId:'adult',loginIdentifier:'original@example.test'}};
const user={id:'adult',email:'changed@example.test',name:'Synthetic Adult',roles:['admin' as const]};
const data:Bootstrap={...createSampleData(user.id),user,siteId:'site-alpha',generation:1,revision:0,auth};
const destination={id:'beta',siteId:'site-beta',name:'Another workspace',origin:'https://beta.opennock.test'};

describe('verified workspace authentication discovery',()=>{
 it('requires an explicit descriptor rather than inferring local password sign-in',()=>{
  for(const input of [null,{},'<html>upstream</html>',{initialized:true,user:null},{initialized:true,user:null,auth:{version:1,mode:'unknown'}},{initialized:true,user:null,auth:{version:1,mode:'local',signInPath:'https://attacker.test'}}])expect(()=>checkedSession(input)).toThrow(/isn’t working right now/);
  expect(checkedSession({initialized:false,user:null,auth:{version:1,mode:'local'}})).toEqual({initialized:false,user:null,auth:{version:1,mode:'local'}});
 });
 it('keeps the stable device identifier separate from the current account email',()=>{
  expect(checkedSession({initialized:true,user,auth})).toEqual({initialized:true,user,auth});
  expect(auth.deviceIdentity!.loginIdentifier).not.toBe(user.email);
 });
 it('requires a matching hosted user identity and fixed same-origin sign-in paths',()=>{
  for(const changed of [{...auth,deviceIdentity:undefined},{...auth,deviceIdentity:{...auth.deviceIdentity!,userId:'other'}},{...auth,signInPath:'https://attacker.test/login'},{...auth,accountSecurityPath:'//attacker.test'}])expect(()=>checkedSession({initialized:true,user,auth:changed})).toThrow();
  expect(checkedSession({initialized:true,user:null,auth:{...auth,deviceIdentity:undefined}}).auth.mode).toBe('hosted');
 });
 it('rejects account, workspace, site and device-identifier changes between session discovery and bootstrap',()=>{
  expect(checkedHostedBootstrap(data,auth)).toBe(data);
  for(const changed of [{...data,user:{...user,id:'other'}},{...data,siteId:'site-beta'},{...data,auth:undefined},{...data,auth:{version:1,mode:'local'}},{...data,auth:{...auth,workspace:{...auth.workspace,id:'beta'}}},{...data,auth:{...auth,deviceIdentity:{...auth.deviceIdentity!,loginIdentifier:'new@example.test'}}}])expect(()=>checkedHostedBootstrap(changed as Bootstrap,auth)).toThrow(/changed/);
 });
});

describe('workspace navigation destinations',()=>{
 it('returns only navigation metadata from an authenticated same-origin list',()=>{
  expect(checkedDestinations({workspaces:[{...destination,token:'must-not-propagate',roles:['admin']}]},'https://alpha.opennock.test')).toEqual([destination]);
  expect(checkedDestinations({workspaces:[]},'https://alpha.opennock.test')).toEqual([]);
 });
 it.each(['https://beta.opennock.test/','https://beta.opennock.test/path','https://beta.opennock.test?token=secret','https://beta.opennock.test#token','https://user:secret@beta.opennock.test','https://beta.opennock.test:443','https://BETA.opennock.test','http://beta.opennock.test','//attacker.test','javascript:alert(1)'])('rejects noncanonical or insecure destination %s',origin=>{
  expect(()=>checkedDestinations({workspaces:[{...destination,origin}]},'https://alpha.opennock.test')).toThrow(/Couldn’t load your workspaces/);
 });
 it('supports exact local HTTP origins without enabling an HTTPS downgrade',()=>{
  const local={...destination,origin:'http://beta.localhost:4179'};
  expect(checkedDestinations({workspaces:[local]},'http://alpha.localhost:4179')).toEqual([local]);
  expect(()=>checkedDestinations({workspaces:[local]},'https://alpha.opennock.test')).toThrow();
 });
 it('fails closed on duplicate workspace, origin or site identities and oversized or malformed lists',()=>{
  for(const other of [{...destination,origin:'https://other.test',siteId:'other'},{...destination,id:'other',siteId:'other'},{...destination,id:'other',origin:'https://other.test'}])expect(()=>checkedDestinations({workspaces:[destination,other]},'https://alpha.test')).toThrow();
  for(const input of [null,{},[],{workspaces:[null]},{workspaces:[{...destination,name:''}]},{workspaces:Array.from({length:1001},()=>destination)}])expect(()=>checkedDestinations(input,'https://alpha.test')).toThrow();
 });
});
