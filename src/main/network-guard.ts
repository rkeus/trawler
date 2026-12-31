import type { Session } from 'electron';
import { createLocalNetworkGuard } from '../engine';

/** Chromium's error for a request the guard cancelled (nothing else in Trawler cancels requests this way). */
export const BLOCKED_ERROR = 'ERR_BLOCKED_BY_CLIENT';
export const BLOCKED_MESSAGE = 'Blocked: the address is on the local network';

async function resolveWith(ses: Session, url: string, hostname: string): Promise<string[]> {
  try {
    // behind a proxy the proxy resolves the name; asking here could be slow and says nothing
    if (!/^\s*DIRECT/i.test(await ses.resolveProxy(url))) return [];
    return (await ses.resolveHost(hostname)).endpoints.map((e) => e.address);
  } catch {
    return []; // unknown host: the request fails by itself
  }
}

/**
 * Cancels requests of a session (pages, scripts, redirects, WebSockets and Trawler's own requests) that would let a
 * public site reach the local network. Replaces the guard of the previous job; without `seedUrl` it is removed.
 * `isAllowed` exempts URLs, such as the preview server of the verification.
 */
export function guardLocalNetwork(ses: Session, seedUrl: string | undefined, isAllowed: (url: string) => boolean = () => false): void {
  if (seedUrl === undefined) {
    ses.webRequest.onBeforeRequest(null);
    return;
  }
  const isBlocked = createLocalNetworkGuard({ seedUrl, resolve: (url, hostname) => resolveWith(ses, url, hostname) });
  ses.webRequest.onBeforeRequest((details, callback) => {
    if (isAllowed(details.url)) {
      callback({});
      return;
    }
    isBlocked(details.url).then(
      (cancel) => callback({ cancel }),
      () => callback({ cancel: true }),
    );
  });
}
