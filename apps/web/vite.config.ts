import { existsSync, closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';
import type { Connect, Plugin } from 'vite';

// Where a locally built index lives. Used to bake in the root the site starts
// from, and to serve that index during development.
const indexDir = resolve(import.meta.dirname, process.env.OPEN_STACKS_INDEX ?? '../../out');
const rootCidFile = join(indexDir, 'root.cid');
const bakedRoot = process.env.VITE_ROOT_CID ?? (existsSync(rootCidFile) ? readFileSync(rootCidFile, 'utf8').trim() : '');

/**
 * Serves the local index the way the Bulletin gateway does: /ipfs/<cid> with
 * byte ranges. Lets the site run with no network at all.
 */
function localGateway(): Plugin {
  const handler: Connect.NextHandleFunction = (req, res, next) => {
    const match = /^\/ipfs\/([a-z0-9]+)/.exec(req.url ?? '');
    if (!match) return next();
    const cid = match[1]!;
    const delay = Number(process.env.OPEN_STACKS_DELAY_MS ?? 0);
    setTimeout(() => {
      try {
        let path: string;
        if (cid === bakedRoot) path = join(indexDir, 'root.json');
        else {
          // Pack CIDs are base32 of a fixed prefix and the digest. The reader's own helper does the conversion.
          path = join(indexDir, 'packs', digestOf(cid));
        }
        const size = statSync(path).size;
        const range = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
        const first = range ? Number(range[1]) : 0;
        const last = range ? Math.min(Number(range[2]), size - 1) : size - 1;
        const buffer = Buffer.alloc(last - first + 1);
        const fd = openSync(path, 'r');
        readSync(fd, buffer, 0, buffer.length, first);
        closeSync(fd);
        res.writeHead(range ? 206 : 200, {
          'content-length': buffer.length,
          'content-range': `bytes ${first}-${last}/${size}`,
          'access-control-allow-origin': '*',
        });
        res.end(buffer);
      } catch {
        res.writeHead(404).end();
      }
    }, delay);
  };
  return {
    name: 'open-stacks-local-gateway',
    configureServer: (server) => void server.middlewares.use(handler),
    configurePreviewServer: (server) => void server.middlewares.use(handler),
  };
}

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';
/** Hex digest inside a CIDv1 raw blake2b-256 CID written in base32 ("b…"). */
function digestOf(cid: string): string {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of cid.slice(1)) {
    value = (value << 5) | BASE32.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes.slice(-32)).toString('hex');
}

export default defineConfig({
  base: './',
  plugins: [preact(), localGateway()],
  define: {
    __ROOT_CID__: JSON.stringify(bakedRoot),
  },
  build: {
    target: 'es2022',
    cssCodeSplit: false,
    assetsInlineLimit: 0,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
