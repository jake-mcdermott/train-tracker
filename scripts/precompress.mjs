#!/usr/bin/env node
// After `vite build`: write .br and .gz copies of the built text files
// (JS, CSS, HTML, SVG, JSON) next to them in web/dist. The server sends these
// to browsers that accept them (@fastify/static preCompressed), so nothing is
// compressed per request. Fonts and photos are already compressed formats.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const DIST = new URL('../web/dist/', import.meta.url);
const TEXT = /\.(js|mjs|css|html|svg|json|webmanifest|txt)$/;
let before = 0, after = 0, n = 0;
for (const entry of await readdir(DIST, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !TEXT.test(entry.name)) continue;
  const path = `${entry.parentPath ?? entry.path}/${entry.name}`;
  const data = await readFile(path);
  if (data.length < 1024) continue;
  const br = brotliCompressSync(data, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_SIZE_HINT]: data.length } });
  await writeFile(`${path}.br`, br);
  await writeFile(`${path}.gz`, gzipSync(data, { level: 9 }));
  before += data.length; after += br.length; n++;
}
console.log(`precompress: ${n} files, ${(before / 1024).toFixed(0)} KB → ${(after / 1024).toFixed(0)} KB (brotli)`);
