import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants,cpSync,existsSync,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,renameSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const wrangler=fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js',import.meta.url));
const port=Number(process.env.OPENNOCK_TEST_PORT??4173);
if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Invalid local test port.');
mkdirSync(new URL('../.local/e2e/',import.meta.url),{recursive:true});
// A run deletes its own folder when it stops. One that was killed outright can't, so
// each folder names the process that made it, and its server is started with the
// folder's path. The next run clears folders neither is still using, and only in
// this checkout's own folder. If processes can't be listed, nothing is cleared.
const running=pid=>{try{process.kill(pid,0);return true;}catch(error){return error.code!=='ESRCH';}};
const runs=fileURLToPath(new URL('../.local/e2e/',import.meta.url));
const own=realpathSync(runs)===join(realpathSync(root),'.local','e2e');
const names=own?readdirSync(runs):[];
const list=spawnSync('ps',['-axww','-o','command='],{encoding:'utf8',maxBuffer:64*1024*1024});
const commands=list.status===0&&!list.error?list.stdout:'';
for(const name of commands?names:[]){
  const pid=Number(/^run-(\d+)-[A-Za-z0-9]{6}$/.exec(name)?.[1]);
  if(pid&&!running(pid)&&!commands.includes(name))try{rmSync(runs+name,{recursive:true,force:true});}catch{/* another run is clearing it */}
}
const persist=mkdtempSync(`${runs}run-${process.pid}-`);
// The local request trace is several times larger than the test data, and no test reads it.
mkdirSync(persist+'/tmp');
const env={...process.env,TMPDIR:persist+'/tmp',CI:'true',WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:persist+'/logs/',X_LOCAL_OBSERVABILITY:'false'};
// Building the database takes most of a short run's time, so build an empty one per set of
// migrations and give each run its own copy. Servers starting together may each build it.
// Only a finished one is renamed into place, and nothing runs against it.
const hash=createHash('sha256'),migrations=join(root,'migrations');
for(const path of [join(root,'wrangler.jsonc'),join(root,'node_modules/wrangler/package.json'),...readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort().map(name=>join(migrations,name))])hash.update(path.slice(root.length)+'\0').update(readFileSync(path)).update('\0');
const ready=join(root,'.local','e2e-database',hash.digest('hex').slice(0,20));
if(!existsSync(ready)){
  mkdirSync(join(root,'.local','e2e-database'),{recursive:true});
  const building=mkdtempSync(ready+'-');
  const migrated=spawnSync(process.execPath,[wrangler,'d1','migrations','apply','opennock-local','--local','--persist-to',building],{cwd:root,stdio:'inherit',env});
  if(migrated.status!==0){rmSync(building,{recursive:true,force:true});process.exit(migrated.status??1);}
  try{renameSync(building,ready);}catch(error){rmSync(building,{recursive:true,force:true});if(!existsSync(ready))throw error;}
}
cpSync(ready,persist,{recursive:true,mode:constants.COPYFILE_FICLONE});
// Migrating gives a site its random ID, so a copy needs its own. Moving a club between two test sites depends on it.
const store=join(persist,'v3/d1/miniflare-D1DatabaseObject'),files=readdirSync(store).filter(name=>/^[0-9a-f]{64}\.sqlite$/.test(name));
if(files.length!==1)throw new Error('Expected one local test database.');
const database=new DatabaseSync(join(store,files[0]));
if(database.prepare('UPDATE site SET site_id=lower(hex(randomblob(16))) WHERE id=1').run().changes!==1)throw new Error('The local test database has no site.');
database.close();
// Wrangler writes each server's 16 MB build beside its config, and temporary files to TMPDIR.
// Both are in the run's folder so they're deleted with it.
const config=JSON.parse(readFileSync(join(root,'wrangler.jsonc'),'utf8'));
delete config.$schema;
config.main=join(root,config.main);
for(const item of config.d1_databases)item.migrations_dir=join(root,item.migrations_dir);
writeFileSync(join(persist,'wrangler.json'),JSON.stringify(config));
// Servers starting together would otherwise race for the same debugging port.
const child=spawn(process.execPath,[wrangler,'dev','--config',join(persist,'wrangler.json'),'--assets',join(root,'dist/client'),'--local','--ip','127.0.0.1','--port',String(port),'--inspector-port','0','--persist-to',persist,'--log-level','warn','--var',`APP_ORIGIN:http://localhost:${port}`,'--var','BETTER_AUTH_SECRET:local-e2e-only-not-a-production-secret-1234567890',...(process.env.OPENNOCK_MAILBOX_URL?['--var','LOCAL_MAILBOX_URL:'+process.env.OPENNOCK_MAILBOX_URL]:[])],{cwd:root,stdio:'inherit',env});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal));
child.on('exit',code=>{
  try{rmSync(persist,{recursive:true,force:true,maxRetries:5,retryDelay:100});}catch{/* the next run clears it */}
  process.exit(code??1);
});
