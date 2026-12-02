import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

const here = (path) => fileURLToPath(new URL(path, import.meta.url));
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      cn: here('./src/cn.js'),
      '@/registry/ui': here('./src/components/ui'),
    },
  },
  server: { proxy: { '/api': 'http://127.0.0.1:8000' } },
});
