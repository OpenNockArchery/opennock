import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const script=fileURLToPath(new URL('../node_modules/vite/bin/vite.js',import.meta.url));
const env={...process.env,WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:fileURLToPath(new URL('../.local/wrangler-logs/',import.meta.url))};
const child=spawn(process.execPath,[script,...process.argv.slice(2)],{cwd:root,stdio:'inherit',env});
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>child.kill(signal));
child.on('error',error=>{console.error('Unable to start the local Vite process:',error.message);process.exitCode=1;});
child.on('exit',code=>process.exit(code??1));
