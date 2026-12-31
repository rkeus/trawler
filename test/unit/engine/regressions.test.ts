import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runJob, type JobPorts, type JobRequest } from '../../../src/engine/job';
import { createStaticVerifier } from '../../../src/engine/static-verifier';
import { FetchError, type Capturer, type CaptureResult, type JobEvent } from '../../../src/engine/types';
import { PreviewManager } from '../../../src/main/preview-manager';
import { resolveSettings } from '../../../src/shared/settings';
import { PNG_1X1, startFixtureServer, type FixtureServer, type Routes } from '../../helpers/fixture-server';
import { makeTmpDir } from '../../helpers/tmp';

const HTML = 'text/html';
const png = { type: 'image/png', body: PNG_1X1 };
const page = (body: string) => ({ type: HTML, body });

const servers: FixtureServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});
async function serve(routes: Routes): Promise<FixtureServer> {
  const s = await startFixtureServer(() => routes);
  servers.push(s);
  return s;
}

async function download(seedUrl: string, outputDir: string, settings: object = {}, req: Partial<JobRequest> = {}, ports: Partial<JobPorts> = {}) {
  const events: JobEvent[] = [];
  const result = await runJob(
    { kind: 'download', seedUrl, outputDir, settings: resolveSettings({ retries: 0, respectRobotsTxt: false, ...settings }).settings, ...req },
    { fetchImpl: fetch, verifier: createStaticVerifier(fetch), ...ports },
    { signal: new AbortController().signal, emit: (e) => events.push(e) },
  );
  return { result, events };
}

async function files(dir: string): Promise<string[]> {
  const all = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  return all
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .filter((p) => !p.startsWith('_trawler/'))
    .sort();
}
const read = (dir: string, file: string) => fs.readFile(path.join(dir, file), 'utf8');

describe('overwrite when the server fails', () => {
  const site = (): Routes => ({
    '/s/index.html': page('<a href="a.html">a</a><img src="i.png"><img src="old.png">'),
    '/s/a.html': page('<img src="only-on-a.png">'),
    '/s/i.png': png,
    '/s/old.png': png,
    '/s/only-on-a.png': png,
  });

  it('keeps every previous file when a page failed, because its assets are unknown', async () => {
    const routes = site();
    const s = await serve(routes);
    const out = await makeTmpDir('reg');
    await download(`${s.url}/s/index.html`, out);
    const before = await files(out);
    routes['/s/a.html'] = { status: 503, body: 'busy' };
    const { result } = await download(`${s.url}/s/index.html`, out, {}, { folderPolicy: 'overwrite' });
    expect(result.status).toBe('done_with_errors');
    expect(await files(out)).toEqual(before);
    expect(result.warnings.join(' ')).toContain('Kept 2 file(s)');
    const manifest = JSON.parse(await read(out, '_trawler/manifest.json'));
    expect(manifest.files.map((f: { path: string }) => f.path).sort()).toEqual(before);
  });

  it('keeps an image that failed, still removes files that are gone', async () => {
    const routes = site();
    const s = await serve(routes);
    const out = await makeTmpDir('reg');
    await download(`${s.url}/s/index.html`, out);
    routes['/s/i.png'] = { status: 500, body: 'x' };
    delete routes['/s/old.png']; // 404: really gone
    await download(`${s.url}/s/index.html`, out, {}, { folderPolicy: 'overwrite' });
    expect(await files(out)).toEqual(['a.html', 'i.png', 'index.html', 'only-on-a.png']);
  });
});

describe('linked files', () => {
  const site = (): Routes => ({
    '/s/index.html': page('<a href="/img/big.jpg">zoom</a><a href="doc.pdf">d</a><a href="skip/x.jpg">x</a><a href="viewer.png">v</a><a href="all.zip">z</a>'),
    '/img/big.jpg': png,
    '/s/doc.pdf': { type: 'application/pdf', body: 'pdf' },
    '/s/skip/x.jpg': png,
    '/s/viewer.png': page('a viewer page'),
    '/s/all.zip': { type: 'application/zip', body: 'zip' },
  });

  it('downloads lightbox images and PDFs, honors excludes, leaves archives and viewer pages online', async () => {
    const s = await serve(site());
    const out = await makeTmpDir('reg');
    const { result } = await download(`${s.url}/s/index.html`, out, { excludePatterns: ['/skip/'] });
    expect(result.status).toBe('done');
    expect(await files(out)).toEqual(['img/big.jpg', 's/doc.pdf', 's/index.html']);
    const html = await read(out, 's/index.html');
    expect(html).toContain('href="../img/big.jpg"');
    expect(html).toContain('href="doc.pdf"');
    expect(html).toContain(`href="${s.url}/s/viewer.png"`);
    expect(html).toContain(`href="${s.url}/s/all.zip"`);
  });

  it('respects robots.txt for links and reports skipped pages', async () => {
    const s = await serve({
      '/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /s/no' },
      '/s/index.html': page('<a href="no.jpg">i</a><a href="no.html">p</a>'),
      '/s/no.jpg': png,
      '/s/no.html': page('no'),
    });
    const out = await makeTmpDir('reg');
    const { result } = await download(`${s.url}/s/index.html`, out, { respectRobotsTxt: true });
    expect(await files(out)).toEqual(['index.html']);
    expect(result.warnings.join(' ')).toContain('robots.txt disallows 1 linked page');
  });
});

describe('finalize', () => {
  it('drops integrity from local files and keeps it on files that stay online', async () => {
    const s = await serve({
      '/s/index.html': page(
        '<link rel="stylesheet" href="x.css" integrity="sha384-a"><script src="x.js" integrity="sha384-b"></script><script src="gone.js" integrity="sha384-c"></script>',
      ),
      '/s/x.css': { type: 'text/css', body: '@font-face{src:url("x.woff2?v=4.7.0")}' },
      '/s/x.woff2': { type: 'font/woff2', body: 'f' },
      '/s/x.js': { type: 'text/javascript', body: '1' },
    });
    const out = await makeTmpDir('reg');
    await download(`${s.url}/s/index.html`, out);
    const html = await read(out, 'index.html');
    expect(html).not.toContain('sha384-a');
    expect(html).not.toContain('sha384-b');
    expect(html).toContain('integrity="sha384-c"');
  });

  it('saves "/" and "/index.html" once when they are the same page', async () => {
    const body = '<a href="index.html">1</a><a href="./">2</a>';
    const s = await serve({ '/s/': page(body), '/s/index.html': page(body) });
    const out = await makeTmpDir('reg');
    await download(`${s.url}/s/`, out);
    expect(await files(out)).toEqual(['index.html']);
    expect(await read(out, 'index.html')).toBe('<a href="index.html">1</a><a href="index.html">2</a>');
  });

  it('keeps both when "/" and "/index.html" differ', async () => {
    const s = await serve({ '/s/': page('<a href="index.html">1</a>'), '/s/index.html': page('other') });
    const out = await makeTmpDir('reg');
    await download(`${s.url}/s/`, out);
    expect(await files(out)).toHaveLength(2);
  });

  it('merge places files elsewhere when a user file sits where a directory is needed', async () => {
    const s = await serve({ '/s/index.html': page('<img src="img/a.png"><img src="z.png">'), '/s/img/a.png': png, '/s/z.png': png });
    const out = await makeTmpDir('reg');
    await fs.writeFile(path.join(out, 'img'), 'user file');
    await fs.mkdir(path.join(out, 'z.png'));
    const { result } = await download(`${s.url}/s/index.html`, out, {}, { folderPolicy: 'merge' });
    expect(result.status).toBe('done');
    expect(result.verify?.missing).toEqual([]);
    expect(await read(out, 'img')).toBe('user file');
  });
});

describe('crawl failures', () => {
  it('logs failed requests as errors', async () => {
    const s = await serve({ '/s/index.html': page('<img src="none.png">') });
    const { events } = await download(`${s.url}/s/index.html`, await makeTmpDir('reg'));
    expect(events).toContainEqual({ type: 'log', level: 'error', message: 'HTTP 404', url: `${s.url}/s/none.png` });
  });

  it('reports an HTML page sent instead of an image', async () => {
    const s = await serve({ '/s/index.html': page('<img src="soft.png">'), '/s/soft.png': page('<h1>Not found</h1>') });
    const out = await makeTmpDir('reg');
    const { result } = await download(`${s.url}/s/index.html`, out);
    expect(result.status).toBe('done_with_errors');
    expect(await read(out, 'index.html')).toContain(`src="${s.url}/s/soft.png"`);
  });

  for (const slow of ['old', 'new'] as const) {
    it(`uses the content a redirect delivered when the direct request fails (${slow} answers last)`, async () => {
      const s = await serve({
        '/s/index.html': page('<a href="new.html">n</a><a href="old.html">o</a>'),
        '/s/old.html': { location: '/s/new.html', delayMs: slow === 'old' ? 150 : 0 },
        '/s/new.html': page('NEW'),
      });
      const fetchImpl: JobPorts['fetchImpl'] = async (url, init) => {
        if (!url.endsWith('/new.html')) return fetch(url, init);
        if (slow === 'new') await new Promise((r) => setTimeout(r, 150));
        return new Response('x', { status: 500 });
      };
      const out = await makeTmpDir('reg');
      const { result } = await download(`${s.url}/s/index.html`, out, {}, {}, { fetchImpl });
      expect(result.status).toBe('done');
      expect(result.counters.errors).toBe(0);
      expect(await files(out)).toEqual(['index.html', 'new.html']);
      expect(await read(out, 'index.html')).toBe('<a href="new.html">n</a><a href="new.html">o</a>');
    });
  }
});

describe('pages reached without a link', () => {
  it('follows a meta refresh and rewrites it', async () => {
    const s = await serve({
      '/s/': page('<meta http-equiv="refresh" content="0; url=/s/en/home.html">'),
      '/s/en/home.html': page('<div data-setbg="../hero.png"></div>'),
      '/s/hero.png': png,
    });
    const out = await makeTmpDir('reg');
    await download(`${s.url}/s/`, out);
    expect(await files(out)).toEqual(['en/home.html', 'hero.png', 'index.html']);
    expect(await read(out, 'index.html')).toBe('<meta http-equiv="refresh" content="0; url=en/home.html">');
  });
});

describe('blocked requests', () => {
  it('are skipped with a warning, not retried and not counted as errors', async () => {
    const s = await serve({ '/s/': page('<img src="http://10.0.0.1/x.png">') });
    let tries = 0;
    const fetchImpl: JobPorts['fetchImpl'] = async (url, init) => {
      if (!url.startsWith('http://10.')) return fetch(url, init);
      tries++;
      throw new FetchError('Blocked', url, 'blocked');
    };
    const out = await makeTmpDir('reg');
    const { result } = await download(`${s.url}/s/`, out, { retries: 2 }, {}, { fetchImpl });
    expect(tries).toBe(1);
    expect(result.status).toBe('done');
    expect(result.warnings.join(' ')).toContain('1 address(es) on your local network');
    expect(await read(out, 'index.html')).toContain('src="http://10.0.0.1/x.png"');
  });
});

describe('JS mode', () => {
  const rendered = (url: string, over: Partial<CaptureResult> = {}): CaptureResult => ({
    url, finalUrl: url, status: 200, contentType: HTML, html: '<div id="app"></div>', renderedHtml: '', resources: [], dataRequests: 0, failed: [], ...over,
  });

  it('retries a page whose rendering failed temporarily, but not a 404', async () => {
    const s = await serve({ '/s/': page('<div id="app"></div>') });
    const calls: string[] = [];
    const capturer: Capturer = {
      capture: async (url) => {
        const name = url.slice(url.lastIndexOf('/') + 1);
        calls.push(name);
        if (name === '') return rendered(url, { timedOut: true, renderedHtml: '<a href="busy.html">b</a><a href="slow.html">s</a><a href="gone.html">g</a>' });
        const nth = calls.filter((c) => c === name).length;
        if (name === 'busy.html' && nth === 1) return rendered(url, { status: 503 });
        if (name === 'slow.html' && nth === 1) throw new FetchError('Timed out', url, 'timeout');
        return name === 'gone.html' ? rendered(url, { status: 404 }) : rendered(url);
      },
    };
    const out = await makeTmpDir('reg');
    const { result } = await download(`${s.url}/s/`, out, { mode: 'js', retries: 1, verifyAfterDownload: false }, {}, { capturer });
    expect(calls.sort()).toEqual(['', 'busy.html', 'busy.html', 'gone.html', 'slow.html', 'slow.html']);
    expect(await files(out)).toEqual(['busy.html', 'index.html', 'slow.html']);
    expect(result.warnings.join(' ')).toContain('1 page(s) reached the render timeout');
  });

  it('the preview serves data under the URL the scripts use', async () => {
    const s = await serve({ '/s/': page('<div id="app"></div>') });
    const json = (n: number) => ({ url: `${s.url}/s/api/items?page=${n}`, status: 200, contentType: 'application/json', body: Buffer.from(`[${n}]`), type: 'Fetch' });
    const capturer: Capturer = { capture: async (url) => rendered(url, { resources: [json(1), json(2)] }) };
    const out = await makeTmpDir('reg');
    await download(`${s.url}/s/`, out, { mode: 'js', verifyAfterDownload: false }, {}, { capturer });
    const pm = new PreviewManager();
    const { url } = await pm.start(out);
    try {
      for (const n of [1, 2]) {
        const r = await fetch(`${url}api/items?page=${n}`);
        expect(r.headers.get('content-type')).toBe('application/json');
        expect(await r.text()).toBe(`[${n}]`);
      }
      // a script asking for data that was not saved sees a 404, a navigation gets the app
      expect((await fetch(`${url}api/none`, { headers: { 'sec-fetch-dest': 'empty' } })).status).toBe(404);
      expect((await fetch(`${url}some/route`, { headers: { 'sec-fetch-dest': 'document' } })).status).toBe(200);
    } finally {
      await pm.stop();
    }
  });
});
