import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { cpSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PNG_1X1, startFixtureServer, type FixtureServer, type Routes } from '../../helpers/fixture-server';
import { fakeCapturer } from '../../helpers/fake-capturer';
import { makeTmpDir } from '../../helpers/tmp';
import { resumeRequest, runJob, type JobPorts, type JobRequest, type JobResult } from '../../../src/engine/job';
import type { Capturer, JobEvent } from '../../../src/engine/types';
import { resolveSettings } from '../../../src/shared/settings';

const HTML = 'text/html; charset=utf-8';
const html = (body: string) => ({ type: HTML, body: `<!doctype html><html><body>${body}</body></html>` });
const png = { type: 'image/png', body: PNG_1X1 };
const broken = { status: 500, type: 'text/plain', body: 'down' };

let routes: Routes;
let site: FixtureServer;
beforeEach(async () => {
  routes = {
    '/s/index.html': html('<link rel="stylesheet" href="a.css"><a href="b.html">b</a><a href="c.html">c</a><img src="i.png">'),
    '/s/b.html': html('<a href="index.html">i</a><img src="i.png"><img src="late.png">'),
    '/s/c.html': html('<a href="old.html">old</a>'),
    '/s/old.html': { location: '/s/b.html' },
    '/s/a.css': { type: 'text/css', body: '@import "sub/t.css";.x{background:url(bg.png)}' },
    '/s/sub/t.css': { type: 'text/css', body: '.t{color:red}' },
    '/s/i.png': png,
    '/s/bg.png': { type: 'image/png', body: Buffer.concat([PNG_1X1, Buffer.from('bg')]) },
    '/s/late.png': { type: 'image/png', body: Buffer.concat([PNG_1X1, Buffer.from('late')]) },
  };
  site = await startFixtureServer(() => routes);
});
afterEach(() => site.close());

interface Options {
  ports?: Partial<JobPorts>;
  settings?: Record<string, unknown>;
  onEvent?: (e: JobEvent, abort: () => void) => void;
}

async function start(req: Partial<JobRequest>, o: Options = {}): Promise<JobResult> {
  const ac = new AbortController();
  return runJob(
    {
      kind: 'download',
      seedUrl: `${site.url}/s/index.html`,
      settings: resolveSettings({ retries: 0, respectRobotsTxt: false, verifyAfterDownload: false, concurrency: 1, ...o.settings }).settings,
      ...req,
    },
    { fetchImpl: fetch, ...o.ports },
    { signal: ac.signal, emit: (e) => o.onEvent?.(e, () => ac.abort()) },
  );
}

const resume = async (out: string, o: Options = {}): Promise<JobResult> => start({ outputDir: out, ...(await resumeRequest(out)) }, o);

/** every file of the copy except Trawler's own folder */
async function copyOf(out: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const e of await fs.readdir(out, { recursive: true, withFileTypes: true })) {
    if (!e.isFile()) continue;
    const rel = path.relative(out, path.join(e.parentPath, e.name)).split(path.sep).join('/');
    if (!rel.startsWith('_trawler/')) files[rel] = (await fs.readFile(path.join(out, rel))).toString('latin1');
  }
  return files;
}

/** requests made while `task` ran */
async function requestsOf<T>(task: () => Promise<T>): Promise<[T, string[]]> {
  const from = site.requests.length;
  const r = await task();
  return [r, site.requests.slice(from).sort()];
}

const journal = (out: string): string => path.join(out, '_trawler', 'resume', 'journal.jsonl');
const exists = (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false);

async function complete(): Promise<Record<string, string>> {
  const out = await makeTmpDir('full');
  expect((await start({ outputDir: out })).status).toBe('done');
  return copyOf(out);
}

describe('retry failed', () => {
  it('requests only what failed, links it locally and then forgets the resume data', async () => {
    const full = await complete();
    const good = routes['/s/late.png']!;
    routes['/s/late.png'] = broken;
    const out = await makeTmpDir('retry');
    const first = await start({ outputDir: out });
    expect(first.status).toBe('done_with_errors');
    expect(first.resume).toMatchObject({ seedUrl: `${site.url}/s/index.html` });
    expect(await fs.readFile(path.join(out, 'b.html'), 'utf8')).toContain(`${site.url}/s/late.png`);

    routes['/s/late.png'] = good;
    const [second, requests] = await requestsOf(() => resume(out));
    expect(requests).toEqual(['/s/late.png']);
    expect(second.status).toBe('done');
    expect(second.resume).toBeUndefined();
    expect(second.counters).toMatchObject({ errors: 0, pagesDone: 4 });
    expect(await copyOf(out)).toEqual(full);
    expect(await exists(path.join(out, '_trawler', 'resume'))).toBe(false);
    expect(await exists(path.join(out, '_trawler', 'blobs'))).toBe(false);
  });

  it('follows what a recovered page and stylesheet lead to', async () => {
    const full = await complete();
    const [page, css] = [routes['/s/b.html']!, routes['/s/a.css']!];
    routes['/s/b.html'] = broken;
    routes['/s/a.css'] = broken;
    const out = await makeTmpDir('retry');
    await start({ outputDir: out });
    routes['/s/b.html'] = page;
    routes['/s/a.css'] = css;
    const [, requests] = await requestsOf(() => resume(out));
    expect(requests.filter((r) => ['/s/index.html', '/s/c.html', '/s/i.png'].includes(r))).toEqual([]);
    expect(await copyOf(out)).toEqual(full);
  });

  it('can be repeated, and leaves the copy as it is while the server is down', async () => {
    routes['/s/late.png'] = broken;
    const out = await makeTmpDir('retry');
    await start({ outputDir: out });
    const before = await copyOf(out);
    const down: JobPorts['fetchImpl'] = () => Promise.reject(new TypeError('fetch failed'));
    for (let i = 0; i < 2; i++) {
      const r = await resume(out, { ports: { fetchImpl: down } });
      expect(r.status).toBe('done_with_errors');
      expect(r.counters.errors).toBe(1);
      expect(await copyOf(out)).toEqual(before);
    }
    routes['/s/late.png'] = png;
    expect((await resume(out)).status).toBe('done');
  });

  it('keeps files the user changed', async () => {
    routes['/s/late.png'] = broken;
    const out = await makeTmpDir('retry');
    await start({ outputDir: out });
    await fs.writeFile(path.join(out, 'index.html'), 'my page');
    await fs.writeFile(path.join(out, 'i.png'), 'my image');
    routes['/s/late.png'] = png;
    const [r, requests] = await requestsOf(() => resume(out));
    expect(requests).toEqual(['/s/late.png']);
    expect(await copyOf(out)).toMatchObject({ 'index.html': 'my page', 'i.png': 'my image' });
    expect(r.warnings.join(' ')).toContain('Kept 2 file(s) you changed');
  });

  it('does not fetch pages the page limit had refused', async () => {
    routes['/s/index.html'] = html('<a href="p1.html">1</a><a href="p2.html">2</a><a href="p3.html">3</a>');
    Object.assign(routes, { '/s/p1.html': broken, '/s/p2.html': html('2'), '/s/p3.html': html('3') });
    const out = await makeTmpDir('retry');
    await start({ outputDir: out }, { settings: { maxPages: 3 } });
    routes['/s/p1.html'] = html('1');
    const [, requests] = await requestsOf(() => resume(out));
    expect(requests).toEqual(['/s/p1.html']);
  });

  it('moves the files when a recovered one lies above the root of the copy', async () => {
    routes['/s/index.html'] = html('<img src="/top/logo.png"><img src="i.png"><a href="b.html">b</a>');
    routes['/top/logo.png'] = png;
    const full = await complete();
    routes['/top/logo.png'] = broken;
    const out = await makeTmpDir('retry');
    await start({ outputDir: out });
    expect(Object.keys(await copyOf(out))).toContain('index.html');
    routes['/top/logo.png'] = png;
    const [r, requests] = await requestsOf(() => resume(out));
    expect(requests).toEqual(['/top/logo.png']);
    expect(r.status).toBe('done');
    expect(await copyOf(out)).toEqual(full);
    const manifest = JSON.parse(await fs.readFile(path.join(out, '_trawler', 'manifest.json'), 'utf8'));
    expect(manifest.files.map((f: { path: string }) => f.path).sort()).toEqual(Object.keys(full).sort());
  });

  it('never deletes pages whose original is lost while the server is down', async () => {
    routes['/s/late.png'] = broken;
    for (const policy of ['merge', 'overwrite'] as const) {
      const out = await makeTmpDir('retry');
      await start({ outputDir: out, folderPolicy: policy });
      const before = Object.keys(await copyOf(out)).sort();
      await fs.rm(path.join(out, '_trawler', 'blobs'), { recursive: true });
      await resume(out, { ports: { fetchImpl: () => Promise.reject(new TypeError('fetch failed')) } });
      expect(Object.keys(await copyOf(out)).sort()).toEqual(before);
    }
  });

  it('keeps the robots.txt rules of the first run', async () => {
    routes['/robots.txt'] = { type: 'text/plain', body: 'User-agent: *\nDisallow: /s/c.html\n' };
    routes['/s/late.png'] = broken;
    const out = await makeTmpDir('retry');
    await start({ outputDir: out }, { settings: { respectRobotsTxt: true } });
    delete routes['/robots.txt'];
    const [, requests] = await requestsOf(() => resume(out));
    expect(requests).toEqual(['/s/late.png']);
  });
});

describe('resume', () => {
  it('continues after Cancel without requesting anything twice, whenever it is cancelled', async () => {
    const full = await complete();
    for (const stopAt of [1, 2, 3, 5, 7]) {
      const out = await makeTmpDir('resume');
      let seen = 0;
      const [, requests] = await requestsOf(async () => {
        const r = await start({ outputDir: out }, { onEvent: (e, abort) => void (e.type === 'progress' && ++seen === stopAt && abort()) });
        expect(r.status).toBe('cancelled');
        expect(r.resume).toBeDefined();
        expect((await resume(out)).status).toBe('done');
      });
      expect(new Set(requests).size, `stopped at ${stopAt}: ${requests.join(' ')}`).toBeGreaterThanOrEqual(requests.length - 1); // the request in flight
      expect(await copyOf(out), `stopped at ${stopAt}`).toEqual(full);
    }
  });

  it('keeps everything when the resumed run is cancelled too', async () => {
    const full = await complete();
    const out = await makeTmpDir('resume');
    let seen = 0;
    await start({ outputDir: out }, { onEvent: (e, abort) => void (e.type === 'progress' && ++seen === 5 && abort()) });
    const before = await copyOf(out);
    const r = await resume(out, { onEvent: (e, abort) => void (e.type === 'phase' && e.phase === 'crawling' && abort()) });
    expect(r.status).toBe('cancelled');
    expect(await copyOf(out)).toEqual(before);
    expect((await resume(out)).status).toBe('done');
    expect(await copyOf(out)).toEqual(full);
  });

  it('continues from what a crash left, at any moment and with a cut-off journal line', async () => {
    const full = await complete();
    const out = await makeTmpDir('crash');
    const shots: string[] = [];
    const base = await makeTmpDir('shots');
    const shoot = (): void => {
      const dir = path.join(base, String(shots.length));
      cpSync(out, dir, { recursive: true });
      shots.push(dir);
    };
    await start({ outputDir: out }, { onEvent: (e) => void ((e.type === 'progress' || (e.type === 'phase' && e.phase !== 'detecting')) && shoot()) });
    let resumed = 0;
    for (const dir of shots) {
      if (!(await exists(journal(dir)))) continue;
      await fs.appendFile(journal(dir), '{"t":"done","url":"http');
      const r = await resume(dir);
      expect(r.status).toBe('done');
      expect(await copyOf(dir)).toEqual(full);
      resumed++;
    }
    expect(resumed).toBeGreaterThan(5);
  });

  it('can continue after a crash during the verification', async () => {
    const full = await complete();
    const out = await makeTmpDir('crash');
    const shot = path.join(await makeTmpDir('shots'), 'shot');
    const verifier = { verify: async () => (cpSync(out, shot, { recursive: true }), { pagesChecked: 0, pagesOk: 0, missing: [] }) };
    await start({ outputDir: out }, { settings: { verifyAfterDownload: true }, ports: { verifier } });
    expect(await exists(path.join(shot, '_trawler', 'manifest.json'))).toBe(false);
    const [r, requests] = await requestsOf(() => resume(shot));
    expect(requests).toEqual([]);
    expect(r.status).toBe('done');
    expect(await copyOf(shot)).toEqual(full);
    expect(await exists(path.join(shot, '_trawler', 'manifest.json'))).toBe(true);
  });

  it('writes a file again when the crash came while it was written', async () => {
    const full = await complete();
    routes['/s/late.png'] = broken;
    const out = await makeTmpDir('crash');
    await start({ outputDir: out });
    await fs.rm(path.join(out, '_trawler', 'manifest.json')); // written last, so it is not there yet
    await fs.writeFile(path.join(out, 'index.html'), full['index.html']!.slice(0, 20));
    await fs.appendFile(journal(out), `${JSON.stringify({ t: 'placing', path: 'index.html' })}\n`);
    routes['/s/late.png'] = { type: 'image/png', body: Buffer.concat([PNG_1X1, Buffer.from('late')]) };
    const r = await resume(out);
    expect(r.warnings.join(' ')).not.toContain('you changed');
    expect(await copyOf(out)).toEqual(full);
  });

  it('requests a file again when its stored body is damaged', async () => {
    const full = await complete();
    const out = await makeTmpDir('crash');
    let seen = 0;
    await start({ outputDir: out }, { onEvent: (e, abort) => void (e.type === 'progress' && ++seen === 4 && abort()) });
    const blobs = path.join(out, '_trawler', 'blobs');
    for (const name of await fs.readdir(blobs)) await fs.writeFile(path.join(blobs, name), 'cut');
    expect((await resume(out)).status).toBe('done');
    expect(await copyOf(out)).toEqual(full);
  });

  it('finishes an overwrite: old files go only after success, unknown files stay', async () => {
    const out = await makeTmpDir('over');
    routes['/s/index.html'] = html('<a href="gone.html">g</a>');
    routes['/s/gone.html'] = html('old');
    await start({ outputDir: out });
    await fs.writeFile(path.join(out, 'mine.txt'), 'x');
    routes['/s/index.html'] = html('<a href="b.html">b</a>');
    let seen = 0;
    await start({ outputDir: out, folderPolicy: 'overwrite' }, { onEvent: (e, abort) => void (e.type === 'progress' && ++seen === 1 && abort()) });
    expect(await exists(path.join(out, 'gone.html'))).toBe(true);
    expect((await resume(out)).status).toBe('done');
    expect(Object.keys(await copyOf(out)).sort()).toEqual(['b.html', 'i.png', 'index.html', 'late.png', 'mine.txt']);
  });

  it('refuses damaged data, or data of another download, and changes nothing', async () => {
    routes['/s/late.png'] = broken;
    const out = await makeTmpDir('bad');
    await start({ outputDir: out });
    const before = await copyOf(out);
    await expect(resumeRequest(out, 'another-id')).rejects.toThrow('Use Repeat');
    const good = await resumeRequest(out);
    await fs.writeFile(path.join(out, '_trawler', 'resume', 'state.json'), '{"version":1}');
    await expect(resumeRequest(out)).rejects.toThrow('Use Repeat');
    const r = await start({ outputDir: out, ...good });
    expect(r).toMatchObject({ status: 'failed', error: expect.stringContaining('Use Repeat') });
    expect(await copyOf(out)).toEqual(before);
  });

  it('ignores journal lines that point outside the folder', async () => {
    routes['/s/late.png'] = broken;
    const base = await makeTmpDir('evil');
    const out = path.join(base, 'out');
    await start({ outputDir: out });
    await fs.writeFile(path.join(base, 'secret.txt'), 'secret');
    const sha1 = 'a'.repeat(40);
    for (const p of ['../secret.txt', path.join(base, 'secret.txt'), '_trawler/manifest.json']) {
      await fs.appendFile(journal(out), `${JSON.stringify({ t: 'placed', path: p, url: `${site.url}/s/i.png`, sha1 })}\n`);
    }
    await resume(out);
    expect(await fs.readFile(path.join(base, 'secret.txt'), 'utf8')).toBe('secret');
    expect((await copyOf(out))['i.png']).toBe(PNG_1X1.toString('latin1'));
  });

  it('writes nothing for it when the setting is off', async () => {
    routes['/s/late.png'] = broken;
    const out = await makeTmpDir('off');
    const r = await start({ outputDir: out }, { settings: { keepResumeData: false } });
    expect(r.status).toBe('done_with_errors');
    expect(r.resume).toBeUndefined();
    expect((await fs.readdir(path.join(out, '_trawler'))).sort()).toEqual(['manifest.json', 'report.json']);
  });
});

describe('resume in JS mode', () => {
  it('renders only the pages that failed and keeps what scripts had loaded', async () => {
    let down = true;
    const shell = '<!doctype html><html><body><div id="app"></div></body></html>';
    const capturer = (): Capturer & { calls: string[] } =>
      fakeCapturer((url) => {
        if (down && url.endsWith('/two')) return { html: '', status: 404 };
        const links = url.endsWith('/index.html') ? '<a href="/s/one">1</a><a href="/s/two">2</a>' : '<img src="/s/i.png">';
        return {
          html: shell,
          renderedHtml: shell.replace('</div>', `${links}</div>`),
          resources: [{ url: `${site.url}/s/data.json`, requestUrl: `${site.url}/s/data`, status: 200, contentType: 'application/json', body: Buffer.from('[1]'), type: 'Fetch' }],
        };
      });
    const out = await makeTmpDir('js');
    const first = capturer();
    const r1 = await start({ outputDir: out }, { settings: { mode: 'js' }, ports: { capturer: first } });
    expect(r1.status).toBe('done_with_errors');
    expect(first.calls).toHaveLength(3);
    down = false;
    const second = capturer();
    const [r2, requests] = await requestsOf(() => resume(out, { ports: { capturer: second } }));
    expect(second.calls).toEqual([`${site.url}/s/two`]);
    expect(requests).toEqual([]);
    expect(r2).toMatchObject({ status: 'done', mode: 'js' });
    expect(Object.keys(await copyOf(out))).toEqual(expect.arrayContaining(['data.json', 'i.png', 'index.html', 'one/index.html', 'two/index.html']));
  });
});
