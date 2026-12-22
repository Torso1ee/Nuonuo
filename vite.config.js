import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const target = `http://127.0.0.1:${process.env.KB_PORT || 5170}`;

export default defineConfig({
  root: 'web',
  plugins: [react(), {
    name: 'nuonuo-cloud-entry',
    apply: (_, env) => env.mode === 'cloud',
    transformIndexHtml: {
      order: 'pre',
      handler: html => html.replace('/src/main.jsx', '/src/cloud/main.jsx').replace('知识记忆', '糯糯 · 在线复习'),
    },
  }],
  build: { outDir: '../dist', emptyOutDir: true, chunkSizeWarningLimit: 2000 },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: { '/api': target, '/uploads': target },
  },
});
