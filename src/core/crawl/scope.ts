import path from 'node:path';
import { isPageExt, kindFromUrl } from '../url/mime';
import type { RobotsRules } from './robots';

export interface Scope {
  origin: string;
  /** host[:port] — scope and mapping are scheme-insensitive */
  host: string;
  /** directory of the seed URL, always ends with "/" */
  basePath: string;
}

export interface CrawlFilter {
  scope: Scope;
  exclude: RegExp[];
  robots?: RobotsRules;
}

export function computeScope(seedUrl: string): Scope {
  const u = new URL(seedUrl);
  const p = u.pathname;
  const basePath = p.endsWith('/') ? p : p.slice(0, p.lastIndexOf('/') + 1);
  return { origin: u.origin, host: u.host, basePath };
}

export function inScope(url: string, scope: Scope): boolean {
  const u = new URL(url);
  return u.host === scope.host && u.pathname.startsWith(scope.basePath);
}

export function isPageLike(url: string): boolean {
  const pathname = new URL(url).pathname;
  if (pathname.endsWith('/')) return true;
  return isPageExt(path.posix.extname(pathname).toLowerCase());
}

function isExcluded(url: string, filter: CrawlFilter): boolean {
  return filter.exclude.some((re) => re.test(url));
}

function robotsAllow(url: string, filter: CrawlFilter): boolean {
  if (!filter.robots) return true;
  const u = new URL(url);
  return filter.robots.isAllowed(u.pathname + u.search);
}

export function shouldCrawl(url: string, filter: CrawlFilter): boolean {
  return inScope(url, filter.scope) && isPageLike(url) && !isExcluded(url, filter) && robotsAllow(url, filter);
}

/** True for a page that would be crawled if robots.txt did not disallow it (for a warning). */
export function blockedByRobots(url: string, filter: CrawlFilter): boolean {
  return inScope(url, filter.scope) && isPageLike(url) && !isExcluded(url, filter) && !robotsAllow(url, filter);
}

/**
 * True for a link (<a href>) to a file the copy needs, e.g. the full-size image of a lightbox gallery or a PDF.
 * Like other assets it may lie outside the base path, but it must be on the same host. Archives and installers
 * are left online: they are not part of a template.
 */
export function shouldFetchLinkedFile(url: string, filter: CrawlFilter): boolean {
  const u = new URL(url);
  if (u.host !== filter.scope.host || isPageLike(url)) return false;
  const known = kindFromUrl(url) !== 'other' || path.posix.extname(u.pathname).toLowerCase() === '.pdf';
  return known && !isExcluded(url, filter) && robotsAllow(url, filter);
}

/**
 * Folds a same-host URL onto the scope's scheme so http/https variants dedupe to one page.
 * The crawler applies this to every discovered URL before frontier dedupe. Other hosts are returned unchanged.
 */
export function canonicalizeScheme(url: string, scope: Scope): string {
  const u = new URL(url);
  if (u.host !== scope.host) return url;
  const protocol = new URL(scope.origin).protocol;
  if (u.protocol === protocol) return url;
  u.protocol = protocol;
  return u.href;
}
