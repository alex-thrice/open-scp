import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig(({ isSsrBuild }) => ({
  root: isSsrBuild ? process.cwd() : resolve('src/admin-ui'),
  base: isSsrBuild ? '/' : './',
  envDir: false,
  publicDir: false,
  plugins: isSsrBuild ? [] : [react()],
  build: {
    outDir: resolve('out/admin-ui'),
    emptyOutDir: true,
    rollupOptions: isSsrBuild ? { output: { entryFileNames: 'index.mjs' } } : {},
  },
}));
