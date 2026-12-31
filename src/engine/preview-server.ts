import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { contentTypeForPath } from './content-type';
import { isInside } from './output-dir';
import type { PlacedFile } from './types';

export interface PreviewOptions {
  /** output folder */
  root: string;
  /** server path the copy is served under, e.g. "/html/" (manifest basePath, URL-encoded) */
  basePath: string;
  /** with `files`: the original site, so requests for its URLs find the files they were saved as */
  seedUrl?: string;
  /** the files of the copy (manifest) */
  files?: readonly Pick<PlacedFile, 'url' | 'aliases' | 'path'>[];
  /** default 0 = any free port */
  port?: number;
}

export interface PreviewServer {
  /** e.g. "http://127.0.0.1:5123" */
  origin: string;
  /** origin + basePath */
  url: string;
  close(): Promise<void>;
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Original "path?query" → local path, for the site's own host. Values come from a file on disk, so nothing is assumed. */
function originalUrls(opts: PreviewOptions): Map<string, string> {
  const out = new Map<string, string>();
  let host: string;
  try {
    host = new URL(opts.seedUrl ?? '').host;
  } catch {
    return out;
  }
  const add = (url: unknown, local: string): void => {
    try {
      const u = new URL(String(url));
      if (u.host !== host) return;
      for (const key of [u.pathname + u.search, u.pathname]) if (!out.has(key)) out.set(key, local);
    } catch {
      // not a URL: skip
    }
  };
  for (const f of opts.files ?? []) {
    if (typeof f.path !== 'string') continue;
    add(f.url, f.path);
    if (Array.isArray(f.aliases)) for (const a of f.aliases) add(a, f.path);
  }
  return out;
}

/** "bytes=2-4", "bytes=2-" or "bytes=-3" for a file of `size` bytes; undefined = send everything. */
function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | undefined {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return undefined;
  if (m[1] === '') {
    const last = Number(m[2]);
    return last === 0 || size === 0 ? 'unsatisfiable' : { start: Math.max(0, size - last), end: size - 1 };
  }
  const start = Number(m[1]);
  if (m[2] !== '' && Number(m[2]) < start) return undefined;
  if (start >= size) return 'unsatisfiable';
  return { start, end: m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1) };
}

/** Only a navigation may get the SPA fallback; a script's fetch() must see that the file is missing. */
function isNavigation(req: http.IncomingMessage): boolean {
  const dest = req.headers['sec-fetch-dest'];
  return dest === undefined || dest === 'document' || dest === 'iframe' || dest === 'frame';
}

/** Resolves a request path (relative to the root) to a file or the index.html of a directory. */
async function resolveFile(root: string, rel: string): Promise<string | undefined> {
  const target = path.resolve(root, rel);
  if (target !== root && !isInside(root, target)) return undefined;
  if (await isFile(target)) return target;
  if (await isDir(target)) {
    const index = path.join(target, 'index.html');
    if (await isFile(index)) return index;
  }
  return undefined;
}

/** SPA fallback for a path without extension: the nearest index.html walking up from it. */
async function resolveFallback(root: string, rel: string): Promise<string | undefined> {
  if (path.extname(rel) !== '') return undefined;
  const target = path.resolve(root, rel);
  if (target !== root && !isInside(root, target)) return undefined;
  let dir = (await isDir(target)) ? target : path.dirname(target);
  for (;;) {
    const index = path.join(dir, 'index.html');
    if (await isFile(index)) return index;
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent !== root && !isInside(root, parent)) break;
    dir = parent;
  }
  return undefined;
}

/** Serves a downloaded copy on 127.0.0.1 under its original base path. */
export async function startPreviewServer(opts: PreviewOptions): Promise<PreviewServer> {
  const root = path.resolve(opts.root);
  const base = opts.basePath.endsWith('/') ? opts.basePath : `${opts.basePath}/`;
  const decodedBase = safeDecode(base); // request paths are compared after decoding

  const originals = originalUrls(opts);
  /** a file the site knew under this URL but that was saved under another name (api/items → api/items.json) */
  const resolveOriginal = async (key: string): Promise<string | undefined> => {
    const local = originals.get(key);
    if (local === undefined || /^_trawler(\/|$)/i.test(local)) return undefined;
    const target = path.resolve(root, ...local.split('/'));
    return isInside(root, target) && (await isFile(target)) ? target : undefined;
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405).end();
          return;
        }
        let pathname: string;
        let requested: URL;
        try {
          requested = new URL(req.url ?? '/', 'http://localhost');
          pathname = decodeURIComponent(requested.pathname);
        } catch {
          res.writeHead(400).end();
          return;
        }
        if (!pathname.startsWith(decodedBase)) {
          res.writeHead(302, { location: base }).end();
          return;
        }
        const rel = pathname.slice(decodedBase.length);
        const lower = rel.toLowerCase(); // Windows file names are case-insensitive
        if (lower === '_trawler' || lower.startsWith('_trawler/')) {
          res.writeHead(404).end('Not found');
          return;
        }
        const file =
          (requested.search ? await resolveOriginal(requested.pathname + requested.search) : undefined) ??
          (await resolveFile(root, rel)) ??
          (await resolveOriginal(requested.pathname)) ??
          (isNavigation(req) ? await resolveFallback(root, rel) : undefined);
        if (!file) {
          res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
          return;
        }
        const { size } = await fs.stat(file);
        const range = parseRange(req.headers.range, size);
        if (range === 'unsatisfiable') {
          res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
          return;
        }
        res.writeHead(range ? 206 : 200, {
          'content-type': contentTypeForPath(file),
          'content-length': range ? range.end - range.start + 1 : size,
          'cache-control': 'no-store',
          'accept-ranges': 'bytes', // video and audio seek with range requests
          ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${size}` } : {}),
        });
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        // pipeline() handles read errors (file deleted or locked meanwhile) without crashing the process
        pipeline(createReadStream(file, range), res, () => undefined);
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    url: `${origin}${base}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
