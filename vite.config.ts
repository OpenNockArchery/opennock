import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { cloudflare } from '@cloudflare/vite-plugin';

export default defineConfig(({command,isPreview})=>({
  plugins: [react(), cloudflare({config:config=>{
    // Vite's development-only React preamble needs its own HTML pipeline.
    // Built previews and releases keep Worker-first static security headers.
    if(command==='serve'&&!isPreview)return {assets:{...config.assets,run_worker_first:['/api','/api/*']}};
  }})],
  server: { port: 5173, strictPort: true },
}));
