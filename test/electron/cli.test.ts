import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startFixtureServer, type FixtureServer } from '../helpers/fixture-server';
import { makeTmpDir } from '../helpers/tmp';
import { cdnSite, staticSite } from '../fixtures/static-site';
import { spaLiveSite } from '../fixtures/spa-live-site';
import { killCliWhen, runCli } from './run-cli';

let cdn: FixtureServer;
let site: FixtureServer;
let spa: FixtureServer;
beforeAll(async () => {
  cdn = await startFixtureServer(() => cdnSite());
  site = await startFixtureServer(() => staticSite(cdn.url));
  spa = await startFixtureServer(() => spaLiveSite());
});
afterAll(async () => {
  await spa.close();
  await site.close();
  await cdn.close();
});

const fast = JSON.stringify({ retries: 0, respectRobotsTxt: false });
const exists = (dir: string, p: string) => fs.stat(path.join(dir, ...p.split('/')));

describe('trawler --trawler-cli (real Electron)', () => {
  it('mirrors a static template, detects it as static and verifies it in the browser', async () => {
    const out = await makeTmpDir('cli');
    const r = await runCli(['--url', `${site.url}/html/index.html`, '--out', out, '--settings', JSON.stringify({ retries: 0 })]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.status).toBe('done_with_errors'); // missing.png is a real 404
    expect(r.result.mode).toBe('static');
    expect(r.result.detection.verdict).toBe('static');
    expect(r.result.verify.missing).toEqual([]);
    await expect(exists(out, 'html/index.html')).resolves.toBeDefined();
    await expect(exists(out, `vendor/${new URL(cdn.url).host.replace(':', '_')}/lib/cdn.css`)).resolves.toBeDefined();
  });

  it('detects a SPA, mirrors it in JS mode, and the copy works offline', async () => {
    const out = await makeTmpDir('cli');
    const r = await runCli(['--url', `${spa.url}/app/`, '--out', out, '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.mode).toBe('js');
    expect(r.result.detection.verdict).toBe('js');
    for (const p of [
      'index.html',
      'about/index.html',
      'assets/index-AbCdEf12.js',
      'assets/chunk-1234abcd.js',
      'api/items.json',
      'img/pic.png',
    ]) {
      await expect(exists(out, p)).resolves.toBeDefined();
    }
    expect(r.result.verify.missing).toEqual([]);
  });

  it('analyzes a SPA without writing files', async () => {
    const r = await runCli(['--kind', 'analyze', '--url', `${spa.url}/app/`, '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.analysis.detection.verdict).toBe('js');
    expect(r.result.analysis.pages).toContain(`${spa.url}/app/about`);
  });

  it('continues a download after the process was killed', async () => {
    const pages = Array.from({ length: 12 }, (_, i) => `/k/p${i}.html`);
    const page = (body: string, delayMs = 0) => ({ type: 'text/html', body: `<!doctype html><html><body>${body}</body></html>`, delayMs });
    const many = await startFixtureServer(() => ({
      '/k/': page(pages.map((p) => `<a href="${p}">x</a>`).join('')),
      ...Object.fromEntries(pages.map((p) => [p, page(p, 150)])),
    }));
    try {
      const out = await makeTmpDir('cli');
      const settings = JSON.stringify({ retries: 0, respectRobotsTxt: false, mode: 'static', concurrency: 1 });
      await killCliWhen(['--url', `${many.url}/k/`, '--out', out, '--settings', settings], () => many.requests.length >= 6);
      const done = new Set(many.requests.slice(0, -1)); // the last one was in flight
      await expect(exists(out, 'index.html')).rejects.toBeDefined(); // nothing was placed yet
      const from = many.requests.length;
      const r = await runCli(['--resume', '--out', out]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.result).toMatchObject({ status: 'done', counters: { pagesDone: 13, errors: 0 } });
      // one more may have been finished but not saved when the process died
      const again = many.requests.slice(from).filter((u) => done.has(u) && u.startsWith('/k/p'));
      expect(again.length).toBeLessThanOrEqual(1);
      for (const p of pages) await expect(exists(out, path.basename(p))).resolves.toBeDefined();
    } finally {
      await many.close();
    }
  });

  it('says so when there is nothing to resume', async () => {
    const r = await runCli(['--resume', '--out', await makeTmpDir('cli')]);
    expect(r.code).toBe(1);
    expect(r.result.error).toContain('Use Repeat');
  });

  it('rejects missing arguments with exit code 64', async () => {
    const r = await runCli(['--kind', 'download']);
    expect(r.code).toBe(64);
    expect(r.stderr).toContain('--url is required');
  });
});
