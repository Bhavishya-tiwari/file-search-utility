import fs from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dashboard is served by server/index.js in normal use. "npm run dev" serves it from
// Vite instead (hot reload) and forwards API calls to the running server.
const { port = 47821 } = JSON.parse(fs.readFileSync(new URL('./config.json', import.meta.url), 'utf8'));

export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    port: 47822,
    strictPort: true,
    proxy: { '/api': { target: `http://127.0.0.1:${port}`, changeOrigin: true } },
  },
});
