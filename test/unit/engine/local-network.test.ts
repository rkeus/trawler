import { describe, it, expect } from 'vitest';
import { createLocalNetworkGuard, isLocalAddress } from '../../../src/engine';

describe('isLocalAddress', () => {
  it('knows loopback, private and link-local ranges', () => {
    const local = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:192.168.1.1', '::ffff:7f00:1'];
    const open = ['93.184.216.34', '172.15.0.1', '172.32.0.1', '192.169.0.1', '100.128.0.1', '198.18.0.1', '2606:4700::1111', '::ffff:8.8.8.8', 'example.com', ''];
    expect(local.filter((a) => !isLocalAddress(a))).toEqual([]);
    expect(open.filter((a) => isLocalAddress(a))).toEqual([]);
  });
});

describe('createLocalNetworkGuard', () => {
  const dns: Record<string, string[]> = { 'site.com': ['93.184.216.34'], 'evil.com': ['93.184.216.34', '192.168.1.1'], 'dev.test': ['127.0.0.1'] };
  const guard = (seedUrl: string) => createLocalNetworkGuard({ seedUrl, resolve: async (_url, host) => dns[host] ?? [] });

  it('blocks local targets of a public site, however they are written', async () => {
    const blocked = guard('https://site.com/');
    for (const u of ['http://127.0.0.1/', 'http://2130706433/', 'http://[::1]:80/', 'http://[::ffff:10.0.0.1]/', 'http://localhost:3000/', 'http://a.localhost./', 'https://evil.com/x', 'ws://192.168.1.1/']) {
      expect(await blocked(u), u).toBe(true);
    }
    for (const u of ['https://site.com/a', 'https://unknown.com/', 'data:image/png;base64,AA', 'about:blank', 'blob:http://127.0.0.1/x', 'nonsense']) {
      expect(await blocked(u), u).toBe(false);
    }
  });

  it('blocks nothing when the start URL itself is local', async () => {
    for (const seed of ['http://localhost:8080/', 'http://192.168.1.5/', 'http://dev.test/']) {
      expect(await guard(seed)('http://127.0.0.1:9000/x')).toBe(false);
    }
  });
});
