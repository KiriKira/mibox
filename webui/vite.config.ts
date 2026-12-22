import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, gzipSync } from 'node:zlib';
import preact from '@preact/preset-vite';
import { defineConfig, type Plugin } from 'vite';

/** The core sends `<file>.gz` as is, so the router never has to compress anything. */
function precompress(): Plugin {
  let outDir = 'dist';
  return {
    name: 'precompress',
    apply: 'build',
    configResolved: (config) => void (outDir = config.build.outDir),
    closeBundle() {
      for (const entry of readdirSync(outDir, { recursive: true, withFileTypes: true })) {
        if (!entry.isFile() || !/\.(html|js|css|svg)$/.test(entry.name)) continue;
        const file = join(entry.parentPath, entry.name);
        const raw = readFileSync(file);
        const packed = gzipSync(raw, { level: constants.Z_BEST_COMPRESSION });
        if (packed.length < raw.length * 0.9) writeFileSync(`${file}.gz`, packed);
      }
    },
  };
}

// `npm run mock` serves invented data. Set MIBOX_CORE=http://<router>:9999 for the real thing.
const core = process.env.MIBOX_CORE || 'http://127.0.0.1:9998';

export default defineConfig({
  base: './',
  plugins: [preact(), precompress()],
  build: { outDir: 'dist', target: 'es2022', modulePreload: { polyfill: false } },
  server: {
    proxy: Object.fromEntries(
      ['/api', '/proxies', '/group', '/configs', '/connections', '/traffic', '/logs'].map((path) => [
        path,
        { target: core, changeOrigin: true, ws: true },
      ])
    ),
  },
});
