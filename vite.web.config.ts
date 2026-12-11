import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig(({ isSsrBuild }) => ({
  root: isSsrBuild ? process.cwd() : resolve('src/web'),
  base: isSsrBuild ? '/' : './',
  envDir: false,
  publicDir: isSsrBuild ? false : 'public',
  plugins: isSsrBuild ? [] : [react()],
  resolve: {
    alias: {
      '@renderer': resolve('src/renderer/src'),
      '@shared': resolve('src/shared'),
    },
  },
  build: {
    outDir: resolve(isSsrBuild ? 'out/web-server' : 'out/web'),
    emptyOutDir: true,
    rollupOptions: isSsrBuild ? { output: { entryFileNames: 'index.mjs' } } : {},
  },
}));
