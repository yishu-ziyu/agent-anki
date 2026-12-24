import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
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

/** The offline text recogniser: its worker, its engine and the Chinese and English models. */
function ocrAssets(): Plugin {
  const own = createRequire(import.meta.url);
  const core = dirname(own.resolve('tesseract.js-core/package.json'));
  const model = (lang: string) =>
    join(dirname(own.resolve(`@tesseract.js-data/${lang}/package.json`)), '4.0.0_best_int', `${lang}.traineddata.gz`);
  const files = [
    join(dirname(own.resolve('tesseract.js/package.json')), 'dist', 'worker.min.js'),
    ...['', '-simd'].map((kind) => join(core, `tesseract-core${kind}-lstm.wasm.js`)),
    model('chi_sim'),
    model('eng'),
  ];
  return {
    name: 'ocr-assets',
    configureServer(server) {
      server.middlewares.use('/tesseract', (req, res, next) => {
        const file = files.find((f) => basename(f) === (req.url ?? '').split('?')[0].slice(1));
        if (!file) return next();
        if (file.endsWith('.js')) res.setHeader('Content-Type', 'text/javascript');
        createReadStream(file).pipe(res);
      });
    },
    generateBundle() {
      for (const file of files)
        this.emitFile({ type: 'asset', fileName: `tesseract/${basename(file)}`, source: readFileSync(file) });
    },
  };
}

export default defineConfig({
  plugins: [react(), pdfAssets(), ocrAssets()],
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
