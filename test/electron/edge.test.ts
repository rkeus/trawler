import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { startFixtureServer, type FixtureServer } from '../helpers/fixture-server';
import { makeTmpDir } from '../helpers/tmp';
import { edgeSites } from '../fixtures/edge-sites';
import { runCli } from './run-cli';

let edge: FixtureServer;
beforeAll(async () => {
  edge = await startFixtureServer((origin) => edgeSites(origin));
});
afterAll(() => edge.close());

const fast = JSON.stringify({ retries: 0, respectRobotsTxt: false });
const read = (dir: string, p: string) => fs.readFile(path.join(dir, ...p.split('/')), 'utf8');

describe('Electron runtime edge cases', () => {
  it('follows a redirect to another host and crawls in the final scope', async () => {
    const out = await makeTmpDir('edge');
    const seed = `${edge.url.replace('127.0.0.1', 'localhost')}/e/start`;
    const r = await runCli(['--url', seed, '--out', out, '--mode', 'static', '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    for (const p of ['index.html', 'about.html', 'contact.html']) {
      await expect(fs.stat(path.join(out, p))).resolves.toBeDefined();
    }
    const manifest = JSON.parse(await read(out, '_trawler/manifest.json'));
    expect(manifest.seedUrl).toBe(`${edge.url}/e/index.html`);
  });

  it('keeps the main page when an iframe finishes first (JS mode)', async () => {
    const out = await makeTmpDir('edge');
    const r = await runCli(['--url', `${edge.url}/f/`, '--out', out, '--mode', 'js', '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    const html = await read(out, 'index.html');
    expect(html).toContain('Main page text');
    expect(html).not.toContain('FRAME');
  });

  it('captures pages that open alert() and confirm() dialogs without waiting for the timeout', async () => {
    const out = await makeTmpDir('edge');
    const t0 = Date.now();
    const r = await runCli([
      '--url', `${edge.url}/a/`, '--out', out, '--mode', 'js',
      '--settings', JSON.stringify({ retries: 0, respectRobotsTxt: false, renderTimeoutMs: 20000 }),
    ]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.status).toBe('done');
    expect(Date.now() - t0).toBeLessThan(18000);
    expect(await read(out, 'index.html')).toContain('Alert page');
  });

  it('keeps a download-type link as a file in JS mode', async () => {
    const out = await makeTmpDir('edge');
    const r = await runCli(['--url', `${edge.url}/z/`, '--out', out, '--mode', 'js', '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.status).toBe('done');
    expect((await fs.stat(path.join(out, 'download'))).isFile()).toBe(true);
  });

  it('does not report beacons and POST requests as missing files', async () => {
    const out = await makeTmpDir('edge');
    const r = await runCli(['--url', `${edge.url}/b/`, '--out', out, '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.verify.missing).toEqual([]);
  });

  it('survives response headers with UTF-8 bytes', async () => {
    const out = await makeTmpDir('edge');
    const r = await runCli(['--url', `${edge.url}/u/`, '--out', out, '--mode', 'static', '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.status).toBe('done');
    await expect(fs.stat(path.join(out, 'clanica.png'))).resolves.toBeDefined();
  });

  it('verifies a copy whose scripts read extensionless API URLs, and notices when that data is missing', async () => {
    const out = await makeTmpDir('edge');
    const r = await runCli(['--url', `${edge.url}/q/`, '--out', out, '--mode', 'js', '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.verify).toMatchObject({ pagesOk: 1, missing: [] });
    await expect(fs.stat(path.join(out, 'api', 'items.json'))).resolves.toBeDefined();

    // static mode does not run the script, so the API response is not saved: the verification must say so
    const out2 = await makeTmpDir('edge');
    const s = await runCli(['--url', `${edge.url}/q/`, '--out', out2, '--mode', 'static', '--settings', fast]);
    expect(s.code, s.stderr).toBe(0);
    expect(s.result.verify.missing).toHaveLength(1);
    expect(s.result.verify.missing[0]).toMatchObject({ status: 404 });
  });

  it('follows a meta refresh start page in JS mode', async () => {
    const out = await makeTmpDir('edge');
    const r = await runCli(['--url', `${edge.url}/r/`, '--out', out, '--mode', 'js', '--settings', fast]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.result.status).toBe('done');
    expect(await read(out, 'index.html')).toContain('url=home.html');
    expect(await read(out, 'home.html')).toContain('Real home');
  });

  // the fixture server also acts as an HTTP proxy, so it can serve a "public" host; local addresses bypass the proxy
  describe('a public site that points to the local network', () => {
    const secrets = ['/lan/img.png', '/lan/data.json', '/lan/redirected.png', '/lan/named.png', '/lan/frame.html'];
    const publicSite = async (mode: string, settings: object = {}) => {
      const out = await makeTmpDir('edge');
      const from = edge.requests.length;
      const r = await runCli(
        ['--url', 'http://public.test/p/', '--out', out, '--mode', mode, '--settings', JSON.stringify({ retries: 0, respectRobotsTxt: false, ...settings })],
        undefined,
        [`--proxy-server=${edge.url}`, '--proxy-bypass-list=intranet.test', '--host-resolver-rules=MAP intranet.test 127.0.0.1'],
      );
      return { r, reached: secrets.filter((p) => edge.requests.slice(from).includes(p)) };
    };

    it('is not let through by requests, redirects, host names or scripts', async () => {
      for (const mode of ['static', 'js']) {
        const { r, reached } = await publicSite(mode);
        expect(r.code, r.stderr).toBe(0);
        expect(r.result.status, r.stderr).toBe('done');
        expect(reached).toEqual([]);
        expect(r.result.warnings.join(' ')).toContain('on your local network');
        expect(r.result.verify).toMatchObject({ pagesOk: 1, missing: [] });
      }
    });

    it('reaches it when the block is switched off', async () => {
      const { r, reached } = await publicSite('js', { blockLocalNetwork: false });
      expect(r.code, r.stderr).toBe(0);
      expect(reached.sort()).toEqual([...secrets].sort());
    });
  });
});
