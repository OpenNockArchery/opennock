import {z} from 'zod';
import {site,type Env} from './db';
import {staticResponse} from './static-response';

const bindingName=z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const manifestSchema=z.object({version:z.literal(1),workspaces:z.array(z.object({
  origin:z.string().max(300),siteId:z.string().min(1).max(200),
  dbBinding:bindingName,evidenceBinding:bindingName,authSecretBinding:bindingName,
  hosted:z.object({id:z.string().min(1).max(200),name:z.string().min(1).max(100),issuer:z.string().max(300),clientId:z.string().min(1).max(200),clientSecretBinding:bindingName}).strict().optional(),
}).strict()).min(1).max(1000)}).strict();
export type WorkspaceManifest=z.infer<typeof manifestSchema>;
class WorkspaceError extends Error {
  constructor(readonly status:404|409|503,readonly reason:'configuration'|'unknown-origin'|'site-mismatch',message:string){super(message);}
}
const unavailable=()=>new WorkspaceError(503,'configuration','This club isn’t available right now. Nothing was received, so your unsent work is still on your device. Try again shortly.');
const unknown=()=>new WorkspaceError(404,'unknown-origin','This workspace is not available.');
const mismatch=()=>new WorkspaceError(409,'site-mismatch','Your saved work belongs to a different club. Open that club to send it.');
const isLocal=(env:Env)=>(env.APP_ENV??env.ENVIRONMENT)==='local';
const isApi=(request:Request)=>{const path=new URL(request.url).pathname;return path==='/api'||path.startsWith('/api/');};
function validOrigin(value:string,local:boolean):boolean {
  try{
    const url=new URL(value);
    return url.origin===value&&!url.username&&!url.password&&(url.protocol==='https:'||local&&url.protocol==='http:');
  }catch{return false;}
}
function database(value:unknown):value is D1Database {
  return !!value&&typeof value==='object'&&'prepare'in value&&typeof value.prepare==='function'&&'batch'in value&&typeof value.batch==='function';
}
function bucket(value:unknown):value is R2Bucket {
  return !!value&&typeof value==='object'&&['get','put','delete'].every(key=>key in value&&typeof (value as Record<string,unknown>)[key]==='function');
}
function secret(value:unknown):value is string {return typeof value==='string'&&value.length>=32;}

/** The operator's exact-origin manifest selects storage. Client headers never select a workspace. */
export async function resolveWorkspaceEnv(request:Request,env:Env):Promise<Env> {
  const origin=new URL(request.url).origin,local=isLocal(env),api=isApi(request);
  let resolved:Env;
  if(env.WORKSPACE_MANIFEST!==undefined){
    let manifest:WorkspaceManifest;
    try{manifest=manifestSchema.parse(JSON.parse(env.WORKSPACE_MANIFEST));}catch{throw unavailable();}
    const bindings=env as unknown as Record<string,unknown>,origins=new Set<string>(),sites=new Set<string>(),databases=new Set<D1Database>(),buckets=new Set<R2Bucket>(),secrets=new Set<string>(),hostedIds=new Set<string>(),clients=new Set<string>();
    let selected:Env|undefined;
    for(const workspace of manifest.workspaces){
      const db=bindings[workspace.dbBinding],evidence=bindings[workspace.evidenceBinding],authSecret=bindings[workspace.authSecretBinding];
      if(!validOrigin(workspace.origin,local)||origins.has(workspace.origin)||sites.has(workspace.siteId)||!database(db)||!bucket(evidence)||!secret(authSecret)||databases.has(db)||buckets.has(evidence)||secrets.has(authSecret))throw unavailable();
      const hosted=workspace.hosted,clientSecret=hosted?bindings[hosted.clientSecretBinding]:undefined;
      if(hosted&&(!validOrigin(hosted.issuer,local)||hosted.issuer===workspace.origin||!secret(clientSecret)||hostedIds.has(hosted.id)||clients.has(hosted.clientId)))throw unavailable();
      if(hosted){hostedIds.add(hosted.id);clients.add(hosted.clientId);}
      origins.add(workspace.origin);sites.add(workspace.siteId);databases.add(db);buckets.add(evidence);secrets.add(authSecret);
      if(workspace.origin===origin)selected={...env,DB:db,EVIDENCE:evidence,BETTER_AUTH_SECRET:authSecret,APP_ORIGIN:workspace.origin,WORKSPACE_SITE_ID:workspace.siteId,
        HOSTED_ISSUER:hosted?.issuer,HOSTED_CLIENT_ID:hosted?.clientId,HOSTED_CLIENT_SECRET:clientSecret as string|undefined,HOSTED_WORKSPACE_ID:hosted?.id,HOSTED_WORKSPACE_NAME:hosted?.name};
    }
    if(!selected)throw unknown();
    resolved=selected;
  }else{
    const configuredOrigin=env.APP_ORIGIN??(local?origin:undefined);
    if(!configuredOrigin||!validOrigin(configuredOrigin,local)||!database(env.DB)||!bucket(env.EVIDENCE)||!secret(env.BETTER_AUTH_SECRET))throw unavailable();
    if(origin!==configuredOrigin)throw unknown();
    resolved={...env,APP_ORIGIN:configuredOrigin};
  }
  // Static files contain no workspace records and never need a database query.
  if(!api)return resolved;
  // Public audience reads already fetch and verify the current site identity in
  // their authoritative gate. Avoid a second D1 round trip for every viewer.
  // This exception must not be broadened to routes without that fresh check.
  const expected=request.headers.get('X-OpenNock-Site');
  if(request.method==='GET'&&/^\/api\/public\/[^/]+$/.test(new URL(request.url).pathname)){
    if(resolved.WORKSPACE_SITE_ID&&expected!==null&&expected!==resolved.WORKSPACE_SITE_ID)throw mismatch();
    if(resolved.WORKSPACE_SITE_ID||expected===null)return resolved;
  }
  let current:Awaited<ReturnType<typeof site>>;
  try{current=await site(resolved.DB);}catch{throw unavailable();}
  if(resolved.WORKSPACE_SITE_ID&&current.site_id!==resolved.WORKSPACE_SITE_ID)throw unavailable();
  if(expected!==null&&expected!==current.site_id)throw mismatch();
  return {...resolved,WORKSPACE_SITE_ID:current.site_id};
}

type ApplicationFetch=(request:Request,env:Env,context?:ExecutionContext)=>Response|Promise<Response>;
/** Keep the app independently testable; the deployed entry point must use this boundary. */
export function workspaceFetch(application:ApplicationFetch):ApplicationFetch {
  return async(request,env,context)=>{
    let selected:Env;
    try{selected=await resolveWorkspaceEnv(request,env);}catch(error){
      const failure=error instanceof WorkspaceError?error:unavailable(),requestId=crypto.randomUUID();
      console.info(JSON.stringify({event:'workspace_request_denied',status:failure.status,requestId,reason:failure.reason}));
      return Response.json({error:failure.message,requestId},{status:failure.status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Request-ID':requestId}});
    }
    if(!isApi(request)&&selected.ASSETS)return staticResponse(await selected.ASSETS.fetch(request));
    return application(request,selected,context);
  };
}
