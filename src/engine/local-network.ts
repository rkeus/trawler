import { BlockList, isIP } from 'node:net';

const LOCAL = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier NAT and VPN overlays
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4], // multicast
  ['255.255.255.255', 32],
] as const) {
  LOCAL.addSubnet(address, prefix, 'ipv4'); // also matches the IPv4-mapped IPv6 form
}
for (const [address, prefix] of [
  ['::', 127], // "::" and "::1"
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  LOCAL.addSubnet(address, prefix, 'ipv6');
}

/** True for an IP address of this computer or its local network (loopback, private, link-local). */
export function isLocalAddress(ip: string): boolean {
  const version = isIP(ip);
  return version !== 0 && LOCAL.check(ip, version === 4 ? 'ipv4' : 'ipv6');
}

export interface LocalNetworkGuardOptions {
  /** the URL the user asked for */
  seedUrl: string;
  /** IP addresses the browser would connect to for a URL with a host name; empty when unknown */
  resolve: (url: string, hostname: string) => Promise<string[]>;
}

/**
 * Tells whether a request would let a public site reach this computer or the local network (a router page, a
 * development server). Nothing is blocked when the user's own start URL is local. Every request is resolved again:
 * a host name may change its address during the job.
 */
export function createLocalNetworkGuard(opts: LocalNetworkGuardOptions): (url: string) => Promise<boolean> {
  const isLocal = async (url: string): Promise<boolean> => {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    if (!/^(https?|wss?):$/.test(u.protocol)) return false; // data:, blob:, about: stay inside the page
    const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (isIP(host)) return isLocalAddress(host);
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    return (await opts.resolve(url, host)).some(isLocalAddress);
  };
  let seedIsLocal: Promise<boolean> | undefined;
  return async (url) => {
    if (!(await isLocal(url))) return false;
    seedIsLocal ??= isLocal(opts.seedUrl);
    return !(await seedIsLocal);
  };
}
