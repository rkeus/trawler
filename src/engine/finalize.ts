import { statSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { UrlMapper, computeRootPath, isHtmlContentType, rewriteCss, rewriteHtml } from '../core';
import type { Settings } from '../shared/settings';
import type { BlobStore } from './blob-store';
import type { CrawlRecord, CrawlResult } from './crawl';
import { rewriteJsAbsoluteUrls } from './rewrite-js';
import { decodeBody, encodeBody } from './text';
import type { PlacedFile } from './types';

export interface FinalizeOptions {
  outputDir: string;
  crawl: CrawlResult;
  blobStore: BlobStore;
  settings: Settings;
  progress?: FinalizeProgress;
  /** overwrite only: lowercased paths of the previous mirror; such a file may block a directory the new mirror needs */
  previousPaths?: ReadonlySet<string>;
}

export interface FinalizeResult {
  /** server path that maps to the output root, e.g. "/html/" (manifest basePath) */
  rootPath: string;
  files: PlacedFile[];
}

/** Caller-owned progress, so a failure mid-finalize can still record what was placed. */
export interface FinalizeProgress {
  rootPath?: string;
  files: PlacedFile[];
}

function byStableOrder(a: CrawlRecord, b: CrawlRecord): number {
  if (a.isPage !== b.isPage) return a.isPage ? -1 : 1;
  return a.finalUrl < b.finalUrl ? -1 : a.finalUrl > b.finalUrl ? 1 : 0;
}

/** A previous-mirror file may sit where the new mirror needs a directory ("sub" vs "sub/x.png"): remove it. */
async function clearClashingPreviousFiles(outputDir: string, local: string, previous: ReadonlySet<string>): Promise<void> {
  const parts = local.split('/');
  for (let i = 1; i < parts.length; i++) {
    const ancestor = parts.slice(0, i).join('/');
    if (!previous.has(ancestor.toLowerCase())) continue;
    const p = path.join(outputDir, ...ancestor.split('/'));
    try {
      if ((await fs.stat(p)).isFile()) await fs.rm(p, { force: true });
    } catch {
      // missing: nothing to clear
    }
  }
}

/** What sits at a path of the output folder and stays there; previous-mirror files are cleared, so they do not count. */
function diskProbe(outputDir: string, previous: ReadonlySet<string> | undefined): (rel: string) => 'file' | 'dir' | undefined {
  const cache = new Map<string, 'file' | 'dir' | undefined>();
  return (rel) => {
    if (cache.has(rel)) return cache.get(rel);
    const stat = statSync(path.join(outputDir, ...rel.split('/')), { throwIfNoEntry: false });
    let kind: 'file' | 'dir' | undefined;
    if (stat?.isDirectory()) kind = 'dir';
    else if (stat && !previous?.has(rel.toLowerCase())) kind = 'file';
    cache.set(rel, kind);
    return kind;
  };
}

/** "/a/" for "/a/index.html" (no query); undefined for any other URL. */
function directoryUrl(url: string): string | undefined {
  return /^[^?]*\/index\.html?$/i.test(url) ? url.slice(0, url.lastIndexOf('/') + 1) : undefined;
}

/**
 * "/" and "/index.html" are usually one page. When both were fetched with the same content, the second becomes an
 * alias of the first instead of a duplicate file. Returns dropped URL → kept URL.
 */
function foldIndexPages(records: CrawlRecord[]): Map<string, string> {
  const byUrl = new Map(records.map((r) => [r.finalUrl, r]));
  const folded = new Map<string, string>();
  for (const r of records) {
    if (!isHtmlContentType(r.contentType)) continue;
    const dir = directoryUrl(r.finalUrl);
    if (dir !== undefined && byUrl.get(dir)?.blobId === r.blobId) folded.set(r.finalUrl, dir);
  }
  return folded;
}

/**
 * Places every successfully fetched body at its final local path, rewriting HTML and CSS refs
 * (and optionally absolute URLs in JS). Runs fully even after a cancel, so partial downloads are kept.
 */
export async function finalize(opts: FinalizeOptions): Promise<FinalizeResult> {
  const { crawl, blobStore, settings, outputDir } = opts;
  const host = crawl.scope.host;
  const isSameHost = (u: string): boolean => {
    try {
      return new URL(u).host === host;
    } catch {
      return false;
    }
  };

  const fetched = [...crawl.records.values()].filter((r) => r.fetched && !r.error && !r.duplicate && r.blobId);
  const folded = foldIndexPages(fetched);
  const ok = fetched.filter((r) => !folded.has(r.finalUrl));
  ok.sort(byStableOrder); // "first claim wins" in UrlMapper → stable names across runs

  const rootPath = computeRootPath(
    crawl.scope.basePath,
    ok.filter((r) => isSameHost(r.finalUrl)).map((r) => new URL(r.finalUrl).pathname),
  );
  if (opts.progress) opts.progress.rootPath = rootPath;
  const mapper = new UrlMapper({ origin: crawl.scope.origin, rootPath, onDisk: diskProbe(outputDir, opts.previousPaths) });
  for (const r of ok) mapper.map(r.finalUrl, r.contentType);
  const aliases = [...folded, ...[...crawl.aliases].map(([from, to]) => [from, folded.get(to) ?? to] as const)];
  for (const [from, to] of aliases) mapper.alias(from, to);

  const resolveLocal = (abs: string): string | undefined => mapper.get(abs);
  const resolveLocalDir = (u: string): string | undefined => mapper.localDir(u);
  const aliasesByTarget = new Map<string, string[]>();
  for (const [from, to] of aliases) aliasesByTarget.set(to, [...(aliasesByTarget.get(to) ?? []), from]);

  const files: PlacedFile[] = opts.progress?.files ?? [];
  for (const r of ok) {
    const local = mapper.get(r.finalUrl)!;
    const target = path.join(outputDir, ...local.split('/'));
    if (opts.previousPaths) await clearClashingPreviousFiles(outputDir, local, opts.previousPaths);
    await fs.mkdir(path.dirname(target), { recursive: true });

    if (isHtmlContentType(r.contentType) || r.kind === 'css' || (r.kind === 'js' && settings.rewriteJsAbsoluteUrls)) {
      const { text, encoding } = decodeBody(await blobStore.get(r.blobId!), r.contentType);
      let out: string;
      if (isHtmlContentType(r.contentType)) out = rewriteHtml(text, r.finalUrl, local, resolveLocal, { resolveLocalDir });
      else if (r.kind === 'css') out = rewriteCss(text, r.finalUrl, local, resolveLocal);
      else out = rewriteJsAbsoluteUrls(text, resolveLocal, isSameHost, rootPath);
      await fs.writeFile(target, encodeBody(out, encoding));
    } else {
      await fs.copyFile(blobStore.pathOf(r.blobId!), target);
    }

    files.push({
      url: r.finalUrl,
      aliases: aliasesByTarget.get(r.finalUrl) ?? [],
      path: local,
      status: r.status,
      contentType: r.contentType,
      bytes: r.bytes,
      kind: r.kind,
    });
  }
  return { rootPath, files };
}
