import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Frontend lives in ./web; built assets go to ./web/dist, which the Fastify
// server serves in production. In dev, Vite serves on 5173 and proxies the
// API + media to the server on 8000.
export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8000',
      '/media': 'http://localhost:8000',
    },
  },
});
