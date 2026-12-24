import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const PDF_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm'];

/** pdf.js loads its Chinese character maps and spare fonts by URL while it runs. */
function pdfAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  return {
    name: 'pdf-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (req, res, next) => {
        const [dir, name] = (req.url ?? '').split('?')[0].split('/').filter(Boolean);
        const file = join(root, dir ?? '', name ?? '');
        if (!PDF_ASSET_DIRS.includes(dir) || !name || !existsSync(file)) return next();
        createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const dir of PDF_ASSET_DIRS)
        for (const name of readdirSync(join(root, dir)).filter((n) => !/quickjs/i.test(n)))
          this.emitFile({ type: 'asset', fileName: `pdfjs/${dir}/${name}`, source: readFileSync(join(root, dir, name)) });
    },
  };
}

export default defineConfig({
  plugins: [react(), pdfAssets()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: ['es2022', 'safari15'],
  },
});
