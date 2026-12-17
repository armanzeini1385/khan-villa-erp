import { defineConfig, mergeConfig } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import baseConfig from './vite.config';

const here = path.dirname(fileURLToPath(import.meta.url));
const shim = (file: string) => path.resolve(here, 'src/static', file);

// Static build for GitHub Pages: runs the API server in the browser via sql.js shims.
export default defineConfig(
  mergeConfig(baseConfig, {
    base: '/khan-villa-erp/',
    define: { __STATIC_API__: 'true' },
    resolve: {
      alias: {
        'node:sqlite': shim('sqlite-shim.ts'),
        'node:http': shim('http-shim.ts'),
        'node:fs': shim('fs-shim.ts'),
        'node:path': shim('path-shim.ts'),
        'node:url': shim('url-shim.ts'),
        'node:crypto': shim('crypto-shim.ts'),
      },
    },
    build: {
      outDir: 'pages-dist',
      emptyOutDir: true,
      sourcemap: false,
    },
  }),
);
