import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

export default defineConfig({
  base: './',
  plugins: [preact()],
  build: {
    outDir: 'dist',
    assetsInlineLimit: 8192,
    minify: 'esbuild',
    sourcemap: false,
    target: 'es2020',
  },
});
