import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {unstable_readConfig} from 'wrangler';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import mailer,{type MailerEnv} from '../mailer/index';
import type {Env} from '../src/server/db';
import {verificationEmail} from '../src/server/emails';
import {identityContext} from '../src/server/hosted';
import {passwordEmail,passwordMailer} from '../src/server/password-codes';

const root=fileURLToPath(new URL('../',import.meta.url)),config=join(root,'mailer/wrangler.jsonc');
const account='https://account.example.test',sender='no-reply@mail.example.test',to='mia.member@example.test',limit=16_000;
const link=(path='/api/auth/verify-email?token=synthetic.token.value&callbackURL='+encodeURIComponent(account+'/account/sign-in'),origin=account)=>origin+path;
const code=()=>passwordEmail(to,'Mia Member','012345','https://club.example.test');
const verify=(extra:object={})=>({to,url:link(),...extra});

let logs:string[]=[];
beforeEach(()=>{logs=[];for(const level of ['log','info','warn','error','debug'] as const)vi.spyOn(console,level).mockImplementation((...values)=>{logs.push(values.map(String).join(' '));});});
afterEach(()=>{vi.restoreAllMocks();});
function setup(extra:Partial<MailerEnv>={},failure?:unknown){
 const sent:Record<string,unknown>[]=[],send=vi.fn(async(message:Record<string,unknown>)=>{sent.push(message);if(failure)throw failure;return {messageId:'synthetic-message-id'};});
 const env={EMAIL:{send},SENDER_ADDRESS:sender,SENDER_NAME:'Open Nock',ACCOUNT_ORIGIN:account,...extra} as unknown as MailerEnv;
 const post=(path:string,body:unknown,init:RequestInit={},origin='https://identity-mailer.internal')=>mailer.fetch(new Request(origin+path,{method:'POST',headers:{'Content-Type':'application/json'},body:typeof body==='string'?body:JSON.stringify(body),...init}),env);
 return {sent,send,env,post};
}
const providerError=(code?:string)=>Object.assign(Error('private provider detail for '+to),code?{code}:{});

describe('what the mailer sends',()=>{
 it('sends the app’s password email unchanged, from the configured sender',async()=>{
  const m=setup(),mail=code();
  await passwordMailer({APP_ENV:'production',IDENTITY_MAILER:{fetch:(request:Request)=>mailer.fetch(request,m.env)}} as unknown as Env)!(mail);
  expect(m.sent).toEqual([{...mail,from:{email:sender,name:'Open Nock'}}]);
  expect(logs).toEqual(['{"event":"password_code_email","status":202}']);
 });
 it('writes the verification email for the account service',async()=>{
  const m=setup(),unused={prepare(){},batch(){}};
  const context=identityContext({APP_ENV:'production',IDENTITY_ORIGIN:account,IDENTITY_DB:unused,IDENTITY_SECRET:'synthetic-secret'.repeat(3),IDENTITY_MAILER:{fetch:(request:Request)=>mailer.fetch(request,m.env)}} as unknown as Env)!;
  await context.sendVerificationEmail!(verify());
  expect(m.sent).toEqual([{...verificationEmail(to,link()),from:{email:sender,name:'Open Nock'}}]);
  expect(m.sent[0]).toMatchObject({to,subject:'Confirm your email for Open Nock'});
  expect(m.sent[0].text).toContain('\n\n'+link()+'\n\n');expect(m.sent[0].text).toMatch(/^Hi,\n/);expect(m.sent[0].text).toContain('expires in 60 minutes');
  expect(m.sent[0].html).toContain(`href="${link().replace('&','&#38;')}"`);
  expect(logs).toEqual(['{"event":"verification_email","status":202}']);
 });

});

describe('what the mailer refuses',()=>{
 it('answers only its two internal addresses, by POST and as JSON',async()=>{
  const m=setup();
  for(const origin of ['https://opennock-identity-mailer.example.workers.dev','https://club.example.test','http://identity-mailer.internal'])expect((await m.post('/password-code',code(),{},origin)).status,origin).toBe(404);
  for(const path of ['/','/password-code/','/messages','/constructor','/password-code?to=x'])expect((await m.post(path,code())).status,path).toBe(404);
  for(const method of ['PUT','DELETE'])expect((await m.post('/password-code',code(),{method})).status).toBe(405);
  expect((await m.post('/password-code',undefined as never,{method:'GET',body:undefined})).status).toBe(405);
  for(const type of ['text/plain','application/x-www-form-urlencoded','application/json-patch'])expect((await m.post('/password-code',code(),{headers:{'Content-Type':type}})).status,type).toBe(415);
  expect(m.send).not.toHaveBeenCalled();
 });
 it('takes only the expected fields, so a caller can’t choose a sender, header or extra recipient',async()=>{
  const m=setup(),mail=code();
  for(const extra of [{from:'other@example.test'},{replyTo:'other@example.test'},{cc:'other@example.test'},{bcc:['other@example.test']},{headers:{'X-Any':'1'}},{attachments:[]},{name:'Mia'}])expect((await m.post('/password-code',{...mail,...extra})).status,JSON.stringify(extra)).toBe(400);
  for(const address of [[to],[to,'other@example.test'],{email:to,name:'Mia'},to+',other@example.test',to+';other@example.test','Mia <'+to+'>',to+'\r\nBcc: other@example.test',' '+to,'',null])for(const [path,body] of [['/password-code',mail],['/verification',verify()]] as const)expect((await m.post(path,{...body,to:address})).status,path+JSON.stringify(address)).toBe(400);
  for(const subject of ['Hello\r\nBcc: other@example.test','Hello\u2028there','','x'.repeat(201),7])expect((await m.post('/password-code',{...mail,subject})).status,String(subject)).toBe(400);
  for(const key of ['to','subject','text','html'])expect((await m.post('/password-code',{...mail,[key]:undefined})).status,key).toBe(400);
  for(const extra of [{subject:'Mine'},{html:'<b>x</b>'},{name:'Your payment failed, call 555 010 1234'},{url:undefined}])expect((await m.post('/verification',verify(extra))).status,JSON.stringify(extra)).toBe(400);
  for(const body of ['','{','[]','null','"text"'])expect((await m.post('/password-code',body)).status,body).toBe(400);
  expect(m.send).not.toHaveBeenCalled();
  // Request headers are never passed on.
  expect((await m.post('/password-code',mail,{headers:{'Content-Type':'application/json; charset=utf-8',From:'other@example.test','X-Any':'1'}})).status).toBe(202);
  expect(Object.keys(m.sent[0]).sort()).toEqual(['from','html','subject','text','to']);
 });
 it('stops reading a body that is too large, whatever length it claims',async()=>{
  const m=setup(),filler=(size:number)=>{const mail=code();return JSON.stringify({...mail,text:mail.text+'x'.repeat(size-JSON.stringify(mail).length)});};
  const bytes=(value:string)=>new TextEncoder().encode(value).length,over=bytes(filler(limit))-limit;
  expect((await m.post('/password-code',filler(limit-over))).status).toBe(202);
  expect((await m.post('/password-code',filler(limit-over+1))).status).toBe(413);
  let pulled=0;const endless=new ReadableStream({pull(controller){pulled++;controller.enqueue(new Uint8Array(1_000));}});
  expect((await m.post('/verification','',{body:endless,duplex:'half',headers:{'Content-Type':'application/json','Content-Length':'10'}} as RequestInit)).status).toBe(413);
  expect(pulled).toBeLessThan(25);expect(m.send).toHaveBeenCalledTimes(1);
 });
 it('sends only the confirmation link of the configured account address',async()=>{
  const m=setup(),query='?token=t&callbackURL=%2F';
  for(const url of [
   link(undefined,'https://evil.example'),link(undefined,'http://account.example.test'),link(undefined,account+':8443'),link(undefined,account+'.evil.example'),
   'https://account.example.test@evil.example/api/auth/verify-email'+query,'https://user:pass@account.example.test/api/auth/verify-email'+query,
   link('/api/auth/verify-email'+query+'#x'),link('/api/auth/sign-out'+query),link('/api/auth/verify-email/../sign-out'+query),link('/api/auth/verify-email'),link('/api/auth/verify-email?token='),
   link('/api/auth/verify-email?token=t&callbackURL=https%3A%2F%2Fevil.example'),link('/api/auth/verify-email?token=t&callbackURL=%2F%2Fevil.example'),link('/api/auth/verify-email?token=t&callbackURL=%2F%5Cevil.example'),
   link('/api/auth/verify-email?token=t&callbackURL=%2F&callbackURL=https%3A%2F%2Fevil.example'),link('/api/auth/verify-email?token=t&next=x'),'javascript:alert(1)','/api/auth/verify-email'+query,'',
  ])expect((await m.post('/verification',verify({url}))).status,url).toBe(400);
  expect(m.send).not.toHaveBeenCalled();
  expect((await m.post('/verification',verify({url:link('/api/auth/verify-email'+query)}))).status).toBe(202);
 });
 it('sends nothing until its own settings are filled in',async()=>{
  for(const extra of [{SENDER_ADDRESS:undefined},{SENDER_ADDRESS:''},{SENDER_ADDRESS:'no-reply@mail.example.invalid'},{SENDER_ADDRESS:'a@example.test,b@example.test'},{SENDER_NAME:''}] as unknown as Partial<MailerEnv>[]){
   const m=setup(extra);for(const [path,body] of [['/password-code',code()],['/verification',verify()]] as const)expect((await m.post(path,body)).status,JSON.stringify(extra)).toBe(503);
   expect(m.send).not.toHaveBeenCalled();
  }
  for(const ACCOUNT_ORIGIN of [undefined,'','https://account.example.invalid','http://account.example.test',account+'/'] as string[]){
   const m=setup({ACCOUNT_ORIGIN});expect((await m.post('/verification',verify())).status,ACCOUNT_ORIGIN).toBe(503);expect(m.send).not.toHaveBeenCalled();
   // Password codes don't use the account address.
   expect((await m.post('/password-code',code())).status).toBe(202);
  }
 });
});

describe('when sending fails',()=>{
 it('tries once, and tells a refusal from an uncertain send',async()=>{
  const outcomes:[unknown,number][]=[
   [providerError('E_RATE_LIMIT_EXCEEDED'),429],[providerError('E_DAILY_LIMIT_EXCEEDED'),429],[providerError('E_RECIPIENT_SUPPRESSED'),422],[providerError('E_SENDER_DOMAIN_NOT_AVAILABLE'),503],[providerError('E_RECIPIENT_PLAN_RESTRICTED'),503],
   [providerError('E_INTERNAL_SERVER_ERROR'),502],[providerError('E_DELIVERY_FAILED'),502],[providerError('E_NEW_CODE'),502],[providerError('constructor'),502],[providerError(),502],[new TypeError('private'),502],['private',502],
  ];
  for(const [failure,status] of outcomes)for(const [path,body] of [['/password-code',code()],['/verification',verify()]] as const){
   const m=setup({},failure),response=await m.post(path,body);
   expect(response.status,String((failure as {code?:string}).code)).toBe(status);expect(await response.text()).toBe('');expect(m.send).toHaveBeenCalledTimes(1);
  }
 });
 it('logs an event name and a status, and nothing about the person or the message',async()=>{
  const m=setup({},providerError('E_INTERNAL_SERVER_ERROR'));
  await m.post('/password-code',code());await m.post('/verification',verify());await m.post('/verification',verify({url:'https://evil.example/'+to}));await m.post('/'+to,code());await m.post('/password-code','{"to":"'+to);
  expect(logs.map(line=>JSON.parse(line))).toEqual([{event:'password_code_email',status:502},{event:'verification_email',status:502},{event:'verification_email',status:400},{event:'unknown_email',status:404},{event:'password_code_email',status:400}]);
 });
});

describe('how the mailer deploys',()=>{
 it('has no public address and one allowed sender',()=>{
  const settings=unstable_readConfig({config}),raw=readFileSync(config,'utf8');
  expect(settings).toMatchObject({workers_dev:false,preview_urls:false});
  expect(settings.routes??[]).toEqual([]);expect(settings.route).toBeUndefined();expect(settings.triggers.crons??[]).toEqual([]);expect(raw).not.toMatch(/"(routes?|env|remote)"/);
  expect(settings.send_email).toEqual([{name:'EMAIL',allowed_sender_addresses:[settings.vars.SENDER_ADDRESS]}]);
  expect(settings.observability).toMatchObject({logs:{invocation_logs:false}});
 });
 it('is not part of any release workflow',()=>{
  for(const file of readdirSync(join(root,'.github/workflows')))expect(readFileSync(join(root,'.github/workflows',file),'utf8')).not.toMatch(/mailer/i);
 });
 it('builds without a login and runs behind a service binding',async()=>{
  const work=mkdtempSync(join(tmpdir(),'opennock-mailer-')),out=join(work,'out');let mf:Miniflare|undefined;
  try{
   const env:NodeJS.ProcessEnv={PATH:process.env.PATH,HOME:work,XDG_CONFIG_HOME:work,WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:join(work,'logs'),CI:'1'};
   const printed=execFileSync(process.execPath,[join(root,'node_modules/wrangler/bin/wrangler.js'),'deploy','--dry-run','--config',config,'--outdir',out],{cwd:root,env,encoding:'utf8',stdio:['ignore','pipe','pipe']});
   expect(printed).toContain('--dry-run: exiting now.');expect(printed).toContain('env.EMAIL');
   // The built file in the real Workers runtime. Miniflare simulates the
   // email binding, including its sender list, and sends nothing.
   mf=new Miniflare(convertV4MiniflareOptions({workers:[
    {name:'app',modules:true,compatibilityDate:'2026-11-19',serviceBindings:{IDENTITY_MAILER:'mailer',WRONG_SENDER:'wrong'},
     script:`export default {async fetch(request,env){const {binding,path,body}=await request.json();const result=await env[binding].fetch(new Request('https://identity-mailer.internal'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}));return new Response(null,{status:result.status});}}`},
    ...(['mailer','wrong'] as const).map(name=>({name,modules:true as const,script:readFileSync(join(out,'index.js'),'utf8'),compatibilityDate:'2026-11-19',
     bindings:{SENDER_ADDRESS:name==='wrong'?'other@mail.example.test':sender,SENDER_NAME:'Open Nock',ACCOUNT_ORIGIN:account},email:{send_email:[{name:'EMAIL',allowed_sender_addresses:[sender]}]}})),
   ]}));
   const ask=async(binding:string,path:string,body:unknown)=>(await mf!.dispatchFetch('https://club.example.test/',{method:'POST',body:JSON.stringify({binding,path,body})})).status;
   expect(await ask('IDENTITY_MAILER','/password-code',code())).toBe(202);
   expect(await ask('IDENTITY_MAILER','/verification',verify())).toBe(202);
   expect(await ask('IDENTITY_MAILER','/verification',verify({url:link(undefined,'https://evil.example')}))).toBe(400);
   expect(await ask('WRONG_SENDER','/password-code',code())).toBeGreaterThanOrEqual(500);
  }finally{await mf?.dispose();rmSync(work,{recursive:true,force:true});}
 },60_000);
});
