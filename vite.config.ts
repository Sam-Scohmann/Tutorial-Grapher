import { defineConfig, type Plugin } from 'vite';
import fs from 'node:fs';
import path from 'node:path';

// pdf.js loads decoders (JPEG 2000, JBIG2), CMaps, standard fonts and ICC profiles at runtime from
// these folders; serve them at /pdfjs/ in dev and copy them into the build.
const PDFJS_DIRS = ['wasm', 'cmaps', 'standard_fonts', 'iccs'];
const pdfjsRoot = path.resolve('node_modules/pdfjs-dist');

function pdfjsAssets(): Plugin {
  return {
    name: 'pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const rel = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/+/, '');
        const file = path.join(pdfjsRoot, rel);
        if (!PDFJS_DIRS.includes(rel.split('/')[0]) || !file.startsWith(pdfjsRoot) || !fs.existsSync(file)) return next();
        if (file.endsWith('.wasm')) res.setHeader('Content-Type', 'application/wasm');
        fs.createReadStream(file).pipe(res);
      });
    },
    writeBundle(opts) {
      for (const d of PDFJS_DIRS) fs.cpSync(path.join(pdfjsRoot, d), path.join(opts.dir!, 'pdfjs', d), { recursive: true });
    },
  };
}

export default defineConfig({
  clearScreen: false,
  plugins: [pdfjsAssets()],
  server: { port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
  build: { target: 'chrome120', chunkSizeWarningLimit: 2000 },
});
