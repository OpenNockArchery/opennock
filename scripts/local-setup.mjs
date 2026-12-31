import {randomBytes} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const vars=new URL('../.dev.vars',import.meta.url);
if(!existsSync(vars)){
  writeFileSync(vars,`BETTER_AUTH_SECRET=${randomBytes(48).toString('base64url')}\n`,{mode:0o600,flag:'wx'});
  process.stdout.write('Created a private local authentication secret.\n');
}else if(!/^BETTER_AUTH_SECRET=.{32,}$/m.test(readFileSync(vars,'utf8'))){
  throw new Error('.dev.vars exists but needs a BETTER_AUTH_SECRET of at least 32 characters. Existing values were preserved.');
}
mkdirSync(new URL('../.local/',import.meta.url),{recursive:true});
const result=spawnSync(process.execPath,[fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js',import.meta.url)),'d1','migrations','apply','opennock-local','--local'],{cwd:root,stdio:'inherit',env:{...process.env,WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:fileURLToPath(new URL('../.local/wrangler-logs/',import.meta.url)),CI:'true'}});
if(result.status!==0)process.exit(result.status??1);
process.stdout.write('Local D1 is ready. Run npm run dev and open http://localhost:5173.\n');
