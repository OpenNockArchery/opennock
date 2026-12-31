import {createServer} from 'node:http';

const escaped=value=>String(value).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
/** Shows emails from a local run instead of sending them. Loopback only, and
 * nothing is written to disk: closing it forgets every message. */
export async function startMailbox(port=0){
 let messages=[];
 const server=createServer(async(request,response)=>{
  const reply=(status,type,body)=>{response.writeHead(status,{'content-type':type+'; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff','x-frame-options':'DENY'});response.end(body);};
  const host=(request.headers.host??'').replace(/:\d+$/,'');
  // Another site's page may resolve its own name to this machine.
  if(!['localhost','127.0.0.1'].includes(host))return reply(403,'text/plain','Local use only.');
  if(request.method==='POST'&&request.url==='/messages'){
   if(request.headers['content-type']!=='application/json')return reply(415,'text/plain','JSON only.');
   let body='';for await(const chunk of request){body+=chunk;if(body.length>100_000)return reply(413,'text/plain','Too large.');}
   let message;try{message=JSON.parse(body);}catch{return reply(400,'text/plain','Invalid message.');}
   if(!['to','subject','text','html'].every(key=>typeof message?.[key]==='string'))return reply(400,'text/plain','Invalid message.');
   messages=[{...message,at:new Date().toISOString()},...messages].slice(0,20);
   return reply(202,'application/json','{"ok":true}');
  }
  if(request.method!=='GET')return reply(405,'text/plain','Not available.');
  if(request.url==='/messages')return reply(200,'application/json',JSON.stringify(messages));
  if(request.url!=='/')return reply(404,'text/plain','Not found.');
  const list=messages.map(m=>`<article><p><strong>${escaped(m.subject)}</strong><br>To ${escaped(m.to)}<br><time datetime="${m.at}">${escaped(new Date(m.at).toLocaleString())}</time></p><iframe sandbox title="${escaped(m.subject)}" srcdoc="${escaped(m.html)}"></iframe></article>`).join('');
  reply(200,'text/html',`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="5"><title>Local mailbox</title><style>body{margin:0 auto;padding:24px 16px;max-width:640px;color:#14243b;font:16px/1.5 system-ui}article{margin:24px 0;border-top:1px solid #dfe6ef}iframe{width:100%;height:460px;border:0;border-radius:12px}time{color:#52627a}</style><h1>Local mailbox</h1><p>Emails from the app on this computer show up here. Nothing is sent.</p>${list||'<p>No emails yet.</p>'}</html>`);
 });
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
 return {url:'http://127.0.0.1:'+server.address().port,messages:()=>messages,close:()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();})};
}
