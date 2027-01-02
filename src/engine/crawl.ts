import {
  ALLOW_ALL,
  Frontier,
  blockedByRobots,
  canonicalizeScheme,
  computeScope,
  extractCssRefs,
  extractHtmlRefs,
  inScope,
  isHtmlContentType,
  kindFromUrl,
  normalizeUrl,
  shouldCrawl,
  shouldFetchLinkedFile,
  parseRobots,
  type CrawlFilter,
  type Scope,
} from '../core';
import { compileExcludePatterns, type Settings } from '../shared/settings';
import type { AssetKind } from '../shared/types';
import type { BlobStore } from './blob-store';
import { backoffMs, isRetryableStatus } from './fetcher';
import { AdaptivePool } from './pool';
import { loadRobotsText } from './robots-loader';
import type { DoneEntry, ResumeStore } from './resume-store';
import { sleep } from './sleep';
import { decodeBody, declareUtf8, type DecodedText } from './text';
import {
  FetchError,
  type CaptureOptions,
  type CaptureResult,
  type CapturedResponse,
  type Capturer,
  type FetchFailureReason,
  type Fetcher,
  type FetchedResource,
  type JobEvent,
  type ProgressCounters,
} from './types';

export interface CrawlRecord {
  /** canonical requested URL (record key) */
  url: string;
  /** canonical URL after redirects */
  finalUrl: string;
  kind: AssetKind;
  isPage: boolean;
  depth: number;
  fetched: boolean;
  /** 0 when not fetched */
  status: number;
  contentType?: string;
  bytes: number;
  /** download mode */
  blobId?: string;
  /** resumed download: the body is this file of the copy (absolute path), not in the blob store */
  placedFile?: string;
  /** analyze mode: pages and CSS bodies */
  body?: Buffer;
  referrers: string[];
  error?: string;
  errorReason?: FetchFailureReason;
  /** a redirect landed on a URL that already has its own record */
  duplicate?: boolean;
  /** deliberately not downloaded (not an error), e.g. a redirect outside the scope */
  skipped?: string;
}

/** The start URL after its redirects; computed before the output folder is touched. */
export interface ResolvedSeed {
  /** normalized URL the user gave */
  requested: string;
  /** normalized final URL; defines the crawl scope */
  start: string;
  /** absent when a resumed download already has the start page */
  response?: FetchedResource;
}

export interface CrawlOptions {
  seedUrl: string;
  settings: Settings;
  fetcher: Fetcher;
  pool: AdaptivePool;
  signal: AbortSignal;
  emit: (event: JobEvent) => void;
  /** download: store every body in the blob store; analyze: fetch only pages + CSS, keep them in memory */
  kind: 'analyze' | 'download';
  blobStore?: BlobStore;
  /** product token matched against robots.txt groups, default "trawler" */
  robotsAgent?: string;
  /** from resolveSeed(); fetched here when omitted */
  seed?: ResolvedSeed;
  /** "js" renders pages with `capturer`; default "static" */
  mode?: 'static' | 'js';
  capturer?: Capturer;
  /** a render of the start page made during detection; reused instead of rendering twice */
  seedCapture?: CaptureResult;
  /** called once when the crawl halts on a fatal error, so the caller can abort requests in flight */
  onHalt?: () => void;
  /** saves every finished URL; what an earlier run saved there is not requested again */
  resume?: ResumeStore;
  /** where the body of a saved URL is; undefined when it is lost and the URL must be requested again */
  locateBody?: (entry: DoneEntry) => Promise<{ placedFile?: string } | undefined>;
}

export interface CrawlResult {
  /** canonical start URL after redirects */
  seedUrl: string;
  scope: Scope;
  records: Map<string, CrawlRecord>;
  /** requested URL → final URL, for redirects */
  aliases: Map<string, string>;
  limitReached: boolean;
  /** external host → distinct URLs referenced */
  externalHosts: Map<string, number>;
  warnings: string[];
  counters: ProgressCounters;
}

const OUT_OF_SCOPE = 'Redirects outside the crawl scope';

/** asset kinds that are broken when the server answers with an HTML page */
const NEVER_HTML: ReadonlySet<AssetKind> = new Set(['css', 'js', 'image', 'font', 'media']);

export class SeedError extends Error {
  /** why the start URL failed (e.g. "challenge" lets the desktop runtime try its browser) */
  readonly reason?: FetchFailureReason;

  constructor(message: string, cause?: FetchError) {
    super(message, cause ? { cause } : undefined);
    this.name = 'SeedError';
    this.reason = cause?.reason;
  }
}

/** Fetches the start URL. Cancellation is rethrown as the aborted FetchError, other failures as SeedError. */
export async function resolveSeed(fetcher: Fetcher, seedUrl: string): Promise<ResolvedSeed & { response: FetchedResource }> {
  const requested = normalizeUrl(seedUrl);
  if (!requested) throw new SeedError(`Invalid start URL: ${seedUrl}`);
  try {
    const response = await fetcher.fetch(requested);
    return { requested, start: normalizeUrl(response.finalUrl) ?? requested, response };
  } catch (err) {
    if (err instanceof FetchError && err.reason !== 'aborted') {
      throw new SeedError(`Could not load the start URL: ${err.message}`, err);
    }
    throw err;
  }
}

export async function crawl(opts: CrawlOptions): Promise<CrawlResult> {
  const { settings, fetcher, pool, signal, emit } = opts;
  const mode = opts.mode ?? 'static';
  if (opts.kind === 'download' && !opts.blobStore) throw new Error('crawl: blobStore is required for downloads');
  if (mode === 'js' && !opts.capturer) throw new Error('crawl: a capturer is required in JS mode');

  const seed = opts.seed ?? (await resolveSeed(fetcher, opts.seedUrl));
  const scope = computeScope(seed.start);

  const records = new Map<string, CrawlRecord>();
  /** final URL → record, so redirect targets are not fetched again */
  const landed = new Map<string, CrawlRecord>();
  const aliases = new Map<string, string>();
  const externalHosts = new Map<string, number>();
  const externalSeen = new Set<string>();
  const warnings: string[] = [];
  const counters: ProgressCounters = { pagesDone: 0, pagesQueued: 0, assetsDone: 0, assetsQueued: 0, bytes: 0, errors: 0 };
  const tasks: Promise<void>[] = [];
  let outOfScopeRedirects = 0;
  let renderTimeouts = 0;
  let localBlocked = 0;
  const robotsBlocked = new Set<string>();
  /** files reached only through a link: when they turn out to be a web page, the link simply stays online */
  const linkedFiles = new WeakSet<CrawlRecord>();
  /** a redirect delivered the content of a record still being fetched: used if that record's own request fails */
  const spares = new Map<CrawlRecord, FetchedResource>();
  // render tasks run in their own pool, so pages waiting for a browser window do not hold fetch slots
  const renderPool = new AdaptivePool({ concurrency: settings.renderConcurrency, delayMs: settings.requestDelayMs });
  let rendersStarted = 0;
  /** links found in a stored page or stylesheet, for the journal */
  const refsOf = new WeakMap<CrawlRecord, { assets: [string, AssetKind][]; links: string[] }>();
  /** URLs the browser requested before a redirect led to the record */
  const requestedAs = new WeakMap<CrawlRecord, string>();
  /** a page link whose render showed a file: the file request that follows reports the outcome */
  const handedOver = new WeakSet<CrawlRecord>();
  const blocked = new WeakSet<CrawlRecord>();

  // `halt` stops new work on cancel or on the first fatal (non-network) error, e.g. a full disk.
  const halt = new AbortController();
  const onAbort = (): void => halt.abort();
  if (signal.aborted) halt.abort();
  else signal.addEventListener('abort', onAbort, { once: true });
  let fatal: { error: unknown } | undefined;

  const journal = opts.resume;
  const saved = journal?.journal;
  let robotsText: string | null = null;
  if (settings.respectRobotsTxt) {
    // the rules of the first run stay: a server that is down now must not turn blocked pages into allowed ones
    robotsText = saved?.robots !== undefined ? saved.robots : await loadRobotsText(fetcher, scope.origin);
    if (journal && saved?.robots === undefined && !halt.signal.aborted) await journal.append({ t: 'robots', text: robotsText });
  }
  const robots = robotsText === null ? ALLOW_ALL : parseRobots(robotsText, opts.robotsAgent ?? 'trawler');
  const filter: CrawlFilter = { scope, exclude: compileExcludePatterns(settings.excludePatterns), robots };
  const frontier = new Frontier({ maxDepth: settings.maxDepth, maxPages: settings.maxPages });

  const canon = (u: string): string => canonicalizeScheme(u, scope);
  const isSameHost = (u: string): boolean => new URL(u).host === scope.host;
  const progress = (): void => emit({ type: 'progress', counters: { ...counters } });
  const find = (url: string): CrawlRecord | undefined => records.get(url) ?? landed.get(url);
  const halted = (): boolean => halt.signal.aborted;
  const captureOptions = (): CaptureOptions => ({
    timeoutMs: settings.renderTimeoutMs,
    networkIdleMs: settings.networkIdleMs,
    autoScroll: settings.autoScroll,
    signal: halt.signal,
  });
  const newRecord = (url: string, kind: AssetKind, isPage: boolean, depth: number, referrer?: string): CrawlRecord => ({
    url,
    finalUrl: url,
    kind,
    isPage,
    depth,
    fetched: false,
    status: 0,
    bytes: 0,
    referrers: referrer ? [referrer] : [],
  });
  const addReferrer = (rec: CrawlRecord, referrer?: string): void => {
    if (referrer && !rec.referrers.includes(referrer)) rec.referrers.push(referrer);
  };

  /** Decides synchronously whether a new page is rendered (JS mode; analyze renders at most analyzeRenderPages). */
  function claimRender(): boolean {
    if (mode !== 'js') return false;
    if (opts.kind === 'analyze' && rendersStarted >= settings.analyzeRenderPages) return false;
    rendersStarted++;
    return true;
  }

  /** Counts an external URL; returns false when external downloads are off. */
  function allowExternal(url: string): boolean {
    if (!externalSeen.has(url)) {
      externalSeen.add(url);
      const host = new URL(url).host;
      externalHosts.set(host, (externalHosts.get(host) ?? 0) + 1);
    }
    return settings.downloadExternal;
  }

  function enqueuePage(
    raw: string,
    depth: number,
    referrer?: string,
    force = false,
    prefetched?: FetchedResource,
    prefetchedCapture?: CaptureResult,
  ): CrawlRecord | undefined {
    if (halted()) return undefined;
    const url = canon(raw);
    const existing = find(url);
    if (existing) {
      addReferrer(existing, referrer);
      return existing;
    }
    if (!force && !shouldCrawl(url, filter)) {
      if (blockedByRobots(url, filter)) robotsBlocked.add(url);
      return undefined;
    }
    if (!frontier.add(url, depth)) return undefined;
    const rec = newRecord(url, 'page', true, depth, referrer);
    records.set(url, rec);
    counters.pagesQueued++;
    let render: boolean;
    if (prefetchedCapture) {
      rendersStarted++; // a reused render counts toward the analyze limit too
      render = true;
    } else {
      render = claimRender();
    }
    tasks.push(
      render
        ? renderPool.run(() => fetchPage(rec, prefetched, prefetchedCapture, true), halt.signal)
        : pool.run(() => fetchPage(rec, prefetched, undefined, false), halt.signal),
    );
    return rec;
  }

  /** Follows an <a>/<iframe> link: a page is crawled, a linked file (lightbox image, PDF) is fetched like an asset. */
  function enqueueLink(raw: string, depth: number, referrer: string): void {
    const url = canon(raw);
    if (shouldFetchLinkedFile(url, filter)) enqueueAsset(url, kindFromUrl(url), referrer, true);
    else enqueuePage(url, depth, referrer);
  }

  function enqueueAsset(raw: string, kind: AssetKind, referrer: string, linked = false): void {
    if (halted()) return;
    const url = canon(raw);
    const existing = find(url);
    if (existing) {
      addReferrer(existing, referrer);
      if (!linked) linkedFiles.delete(existing);
      return;
    }
    if (!isSameHost(url) && !allowExternal(url)) return;
    const rec = newRecord(url, kind, false, 0, referrer);
    if (linked) linkedFiles.add(rec);
    records.set(url, rec);
    counters.assetsQueued++;
    if (opts.kind === 'analyze' && kind !== 'css') {
      counters.assetsDone++; // analyze only discovers non-CSS assets
      return;
    }
    tasks.push(pool.run(() => fetchAsset(rec), halt.signal));
  }

  /** Applies a response; returns false when the redirect target already has its own record. */
  function accept(rec: CrawlRecord, res: FetchedResource, final: string): boolean {
    rec.fetched = true;
    rec.status = res.status;
    rec.contentType = res.contentType;
    rec.bytes = res.size;
    counters.bytes += res.size;
    rec.finalUrl = final;
    if (final !== rec.url) {
      aliases.set(rec.url, final);
      const other = find(final);
      if (other && other !== rec) {
        if (!other.error || other.errorReason === 'aborted') {
          if (!other.fetched && !res.spilledBlobId) spares.set(other, res);
          rec.duplicate = true;
          return false;
        }
        // the direct request failed, but this redirect delivered the same URL: use it and forget the failure
        delete other.error;
        delete other.errorReason;
        other.duplicate = true;
        counters.errors--;
      }
      landed.set(final, rec);
    }
    return true;
  }

  async function store(rec: CrawlRecord, res: FetchedResource, keepForAnalyze: boolean): Promise<void> {
    if (res.spilledBlobId) {
      rec.blobId = res.spilledBlobId;
      return;
    }
    if (opts.kind === 'download') rec.blobId = await opts.blobStore!.put(res.body);
    else if (keepForAnalyze) rec.body = res.body;
  }

  async function textOf(res: FetchedResource): Promise<DecodedText> {
    const body = res.spilledBlobId ? await opts.blobStore!.get(res.spilledBlobId) : res.body;
    return decodeBody(body, res.contentType);
  }

  /** Records a per-URL failure. Anything that is not a FetchError is fatal: it halts the whole crawl. */
  function fail(rec: CrawlRecord, err: unknown): void {
    if (!(err instanceof FetchError)) {
      if (!fatal) {
        fatal = { error: err };
        opts.onHalt?.();
      }
      halt.abort();
      return;
    }
    if (err.reason === 'blocked') {
      rec.skipped = err.message;
      blocked.add(rec);
      localBlocked++;
      emit({ type: 'log', level: 'warn', message: err.message, url: rec.url });
      return;
    }
    rec.error = err.message;
    rec.errorReason = err.reason;
    rec.status = err.status ?? 0;
    if (err.reason === 'aborted') return;
    counters.errors++;
    emit({ type: 'log', level: 'error', message: err.message, url: rec.url });
  }

  /** Saves the outcome of a URL. Cancelled and locally blocked ones are left out: nothing is known about them. */
  async function remember(rec: CrawlRecord, queuedAsPage: boolean): Promise<void> {
    if (!journal || fatal || rec.errorReason === 'aborted') return;
    try {
      if (rec.error) {
        const { url, kind, depth, referrers } = rec;
        await journal.append({ t: 'failed', url, queuedAsPage, linked: linkedFiles.has(rec), kind, depth, referrers });
        return;
      }
      if (blocked.has(rec) || (!rec.skipped && !rec.fetched)) return;
      const refs = refsOf.get(rec);
      const alias = requestedAs.get(rec);
      await journal.append({
        t: 'done',
        url: rec.url,
        finalUrl: rec.finalUrl,
        aliases: alias ? [alias] : [],
        queuedAsPage,
        isPage: rec.isPage,
        kind: rec.kind,
        depth: rec.depth,
        status: rec.status,
        ...(rec.contentType ? { contentType: rec.contentType } : {}),
        bytes: rec.bytes,
        ...(rec.blobId ? { blobId: rec.blobId } : {}),
        ...(rec.duplicate ? { duplicate: true } : {}),
        ...(rec.skipped ? { skipped: rec.skipped } : {}),
        referrers: rec.referrers,
        assets: refs?.assets ?? [],
        links: refs?.links ?? [],
      });
    } catch (err) {
      fail(rec, err); // e.g. a full disk
    }
  }

  const cancelled = (url: string): FetchError => new FetchError('Cancelled', url, 'aborted');

  async function captureOnce(rec: CrawlRecord): Promise<CaptureResult> {
    try {
      const cap = await opts.capturer!.capture(rec.url, captureOptions());
      if (isRetryableStatus(cap.status)) throw new FetchError(`HTTP ${cap.status}`, rec.url, 'http', cap.status);
      return cap;
    } catch (err) {
      if (err instanceof FetchError) throw err;
      if (halted()) throw cancelled(rec.url);
      throw new FetchError(`Rendering failed: ${err instanceof Error ? err.message : String(err)}`, rec.url, 'network');
    }
  }

  /** Renders a page; temporary failures are retried like plain requests (settings.retries, same backoff). */
  async function capture(rec: CrawlRecord): Promise<CaptureResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await captureOnce(rec);
      } catch (err) {
        const e = err as FetchError;
        if (e.status === 429 || e.status === 503) renderPool.reduce();
        const temporary = e.reason === 'network' || e.reason === 'timeout' || (e.reason === 'http' && isRetryableStatus(e.status ?? 0));
        if (!temporary || attempt >= settings.retries) throw e;
      }
      try {
        await sleep(backoffMs(attempt + 1), halt.signal);
      } catch {
        throw cancelled(rec.url);
      }
    }
  }

  /** Takes the content a redirect delivered for a record whose own request failed. */
  function takeSpare(rec: CrawlRecord, err: unknown): FetchedResource | undefined {
    const spare = spares.get(rec);
    spares.delete(rec);
    return err instanceof FetchError && !rec.fetched && !halted() ? spare : undefined;
  }

  /** The start page was also fetched raw: prefer those exact bytes (keeps legacy charsets intact). */
  function withServedBody(cap: CaptureResult, prefetched?: FetchedResource): CaptureResult {
    if (cap.body || !prefetched || prefetched.spilledBlobId) return cap;
    if (normalizeUrl(prefetched.finalUrl) !== normalizeUrl(cap.finalUrl)) return cap;
    return { ...cap, body: prefetched.body, ...(prefetched.contentType ? { contentType: prefetched.contentType } : {}) };
  }

  /** Adopts a response the browser already loaded, so it is not fetched again. */
  async function adopt(r: CapturedResponse, referrer: string): Promise<CrawlRecord | undefined> {
    if (halted() || r.status < 200 || r.status >= 300) return undefined;
    const body = r.body;
    // omitted or large bodies are not adopted: fetched with streaming if referenced
    if (body === undefined || body.length > settings.memoryBodyLimitBytes) return undefined;
    const n = normalizeUrl(r.url);
    if (!n) return undefined;
    const url = canon(n);
    const existing = find(url);
    if (existing) return existing;
    if (!isSameHost(url) && !allowExternal(url)) return undefined;
    const kind = kindFromUrl(url, r.contentType);
    if (kind === 'page') return undefined; // documents (iframes) are crawled as pages
    const rec = newRecord(url, kind, false, 0, referrer);
    records.set(url, rec);
    counters.assetsQueued++;
    const requested = r.requestUrl ? normalizeUrl(r.requestUrl) : null;
    if (requested && canon(requested) !== url && !find(canon(requested))) {
      aliases.set(canon(requested), url);
      landed.set(canon(requested), rec); // a later ref to the pre-redirect URL is not fetched again
      requestedAs.set(rec, canon(requested));
    }
    const res: FetchedResource = {
      url,
      finalUrl: url,
      status: r.status,
      contentType: r.contentType,
      headers: {},
      body,
      size: body.length,
    };
    accept(rec, res, url);
    await store(rec, res, kind === 'css');
    if (kind === 'css') {
      const refs = extractCssRefs(decodeBody(body, r.contentType).text, url);
      refsOf.set(rec, { assets: refs.map((ref) => [ref.url, ref.kind]), links: [] });
      for (const ref of refs) enqueueAsset(ref.url, ref.kind, url);
    }
    await remember(rec, false);
    counters.assetsDone++;
    progress();
  }

  async function handleCapture(rec: CrawlRecord, cap: CaptureResult): Promise<void> {
    const final = canon(normalizeUrl(cap.finalUrl) ?? rec.url);
    if (final !== rec.url && !inScope(final, scope)) {
      rec.skipped = `${OUT_OF_SCOPE} to ${final}`;
      outOfScopeRedirects++;
      return;
    }
    if (cap.timedOut) renderTimeouts++;
    if (cap.status >= 400) throw new FetchError(`HTTP ${cap.status}`, rec.url, 'http', cap.status);
    if (cap.contentType && !isHtmlContentType(cap.contentType)) {
      // the link serves a file (PDF, image…), not a page: fetch it through the fetch pool (not a render slot),
      // and give the render back to the analyze budget
      if (opts.kind === 'analyze') rendersStarted--;
      handedOver.add(rec);
      tasks.push(pool.run(() => fetchFileFallback(rec), halt.signal));
      return;
    }
    if (!cap.body && cap.html === '') {
      // the browser could not hand over the document (e.g. the page redirected itself with JavaScript):
      // fetch the bytes the server sent, so the copy keeps the page as served
      const served = await fetcher.fetch(rec.url);
      if (!served.spilledBlobId && isHtmlContentType(served.contentType)) {
        cap = { ...cap, body: served.body, ...(served.contentType ? { contentType: served.contentType } : {}), html: (await textOf(served)).text };
      }
    }
    // raw served bytes when available; otherwise the decoded text, stored as UTF-8 and declared as such
    const body = cap.body ?? Buffer.from(declareUtf8(cap.html), 'utf8');
    const contentType = cap.body ? (cap.contentType ?? 'text/html') : 'text/html; charset=utf-8';
    const res: FetchedResource = {
      url: rec.url,
      finalUrl: cap.finalUrl,
      status: cap.status,
      contentType,
      headers: {},
      body,
      size: body.length,
    };
    if (!accept(rec, res, final)) return;
    await store(rec, res, true);
    const adopted: [string, AssetKind][] = [];
    for (const r of cap.resources) {
      const a = await adopt(r, rec.finalUrl);
      if (a && !a.isPage) adopted.push([a.url, a.kind]);
    }
    // refs from the served document plus the rendered DOM (JS-inserted images, SPA links)
    const served = extractHtmlRefs(cap.html, rec.finalUrl);
    const live = extractHtmlRefs(cap.renderedHtml, rec.finalUrl);
    follow(rec, [...adopted, ...[...served.assets, ...live.assets].map((a): [string, AssetKind] => [a.url, a.kind])], [...served.pages, ...live.pages].map((p) => p.url));
  }

  /** Queues everything a page refers to. */
  function follow(rec: CrawlRecord, assets: [string, AssetKind][], links: string[]): void {
    if (journal) refsOf.set(rec, { assets: [...new Map(assets)], links: [...new Set(links)] });
    for (const [url, kind] of assets) enqueueAsset(url, kind, rec.finalUrl);
    for (const url of links) enqueueLink(url, rec.depth + 1, rec.finalUrl);
  }

  async function fetchFileFallback(rec: CrawlRecord): Promise<void> {
    try {
      if (halted()) throw cancelled(rec.url);
      await fetchPageStatic(rec);
    } catch (err) {
      fail(rec, err);
    }
    await remember(rec, true);
  }

  async function fetchPageStatic(rec: CrawlRecord, prefetched?: FetchedResource): Promise<void> {
    const res = prefetched ?? (await fetcher.fetch(rec.url));
    const final = canon(normalizeUrl(res.finalUrl) ?? rec.url);
    if (final !== rec.url && !inScope(final, scope)) {
      rec.skipped = `${OUT_OF_SCOPE} to ${final}`;
      outOfScopeRedirects++;
      return;
    }
    if (!accept(rec, res, final)) return;
    if (!isHtmlContentType(res.contentType)) {
      // a page link that serves something else (PDF, image…): keep it as an asset
      rec.isPage = false;
      rec.kind = kindFromUrl(rec.finalUrl, res.contentType);
      await store(rec, res, false);
      return;
    }
    await store(rec, res, true);
    const { text } = await textOf(res);
    const parsed = extractHtmlRefs(text, rec.finalUrl);
    follow(rec, parsed.assets.map((a) => [a.url, a.kind]), parsed.pages.map((p) => p.url));
  }

  async function fetchPage(
    rec: CrawlRecord,
    prefetched: FetchedResource | undefined,
    prefetchedCapture: CaptureResult | undefined,
    render: boolean,
  ): Promise<void> {
    try {
      if (render) {
        if (!prefetchedCapture && halted()) throw cancelled(rec.url);
        const cap = prefetchedCapture ?? (await capture(rec));
        await handleCapture(rec, withServedBody(cap, prefetched));
        return;
      }
      if (!prefetched && halted()) throw cancelled(rec.url);
      await fetchPageStatic(rec, prefetched);
    } catch (err) {
      const spare = takeSpare(rec, err);
      if (spare) await fetchPageStatic(rec, spare).catch((e: unknown) => fail(rec, e));
      else fail(rec, err);
    } finally {
      spares.delete(rec);
      if (!handedOver.has(rec)) await remember(rec, true);
      counters.pagesDone++;
      progress();
    }
  }

  async function handleAsset(rec: CrawlRecord, res: FetchedResource): Promise<void> {
    const final = canon(normalizeUrl(res.finalUrl) ?? rec.url);
    if (!settings.downloadExternal && !isSameHost(final)) {
      rec.skipped = `Redirects to an external host (${new URL(final).host})`;
      return;
    }
    if (isHtmlContentType(res.contentType)) {
      if (linkedFiles.has(rec)) {
        rec.skipped = 'The linked file is a web page';
        return;
      }
      // a "not found" page sent with status 200 is not the image, script or font the page needs
      if (NEVER_HTML.has(rec.kind)) throw new FetchError(`Expected ${rec.kind}, got a web page`, rec.url, 'http', res.status);
    }
    if (!accept(rec, res, final)) return;
    const kind = kindFromUrl(rec.finalUrl, res.contentType);
    // keep a "css" hint when the server labels the stylesheet as plain text/data
    if (kind !== 'other' && !(rec.kind === 'css' && kind === 'data')) rec.kind = kind;
    const isCss = rec.kind === 'css';
    await store(rec, res, isCss);
    if (isCss) {
      const { text } = await textOf(res);
      const refs = extractCssRefs(text, rec.finalUrl);
      follow(rec, refs.map((ref) => [ref.url, ref.kind]), []);
    }
  }

  async function fetchAsset(rec: CrawlRecord): Promise<void> {
    try {
      if (halted()) throw cancelled(rec.url);
      await handleAsset(rec, await fetcher.fetch(rec.url));
    } catch (err) {
      const spare = takeSpare(rec, err);
      if (spare) await handleAsset(rec, spare).catch((e: unknown) => fail(rec, e));
      else fail(rec, err);
    } finally {
      spares.delete(rec);
      await remember(rec, false);
      counters.assetsDone++;
      progress();
    }
  }

  /**
   * A resumed download: takes over every saved URL first, so links to them find a record and nothing is requested
   * twice. Then the failed URLs get their places back, and the saved links lead to what was never reached.
   */
  async function restore(from: NonNullable<typeof saved>): Promise<() => void> {
    const entries = [...from.done.values()].filter((e) => !e.duplicate);
    const bodies = new Map<DoneEntry, { placedFile?: string } | undefined>();
    const readers = new AdaptivePool({ concurrency: 8 });
    await Promise.all(
      entries.filter((e) => e.blobId).map((e) => readers.run(async () => void bodies.set(e, await opts.locateBody?.(e)))),
    );
    const kept: [CrawlRecord, DoneEntry][] = [];
    const take = (e: DoneEntry, body: { placedFile?: string } | undefined): void => {
      if (find(e.url)) return;
      const rec: CrawlRecord = {
        ...newRecord(e.url, e.kind, e.isPage, e.depth),
        finalUrl: e.finalUrl,
        fetched: !e.skipped,
        status: e.status,
        bytes: e.bytes,
        referrers: [...e.referrers],
        ...(e.contentType ? { contentType: e.contentType } : {}),
        ...(e.blobId ? { blobId: e.blobId } : {}),
        ...(body?.placedFile ? { placedFile: body.placedFile } : {}),
        ...(e.duplicate ? { duplicate: true } : {}),
        ...(e.skipped ? { skipped: e.skipped } : {}),
      };
      records.set(rec.url, rec);
      if (e.queuedAsPage) {
        frontier.add(rec.url, rec.depth);
        counters.pagesQueued++;
        counters.pagesDone++;
      } else {
        counters.assetsQueued++;
        counters.assetsDone++;
      }
      if (e.skipped?.startsWith(OUT_OF_SCOPE)) outOfScopeRedirects++;
      if (e.skipped) return;
      counters.bytes += e.bytes;
      if (e.finalUrl !== e.url) {
        aliases.set(e.url, e.finalUrl);
        if (!e.duplicate) landed.set(e.finalUrl, rec);
      }
      for (const alias of e.aliases) {
        aliases.set(alias, e.finalUrl);
        landed.set(alias, rec);
      }
      if (!e.duplicate) kept.push([rec, e]);
    };
    for (const e of entries) {
      const body = bodies.get(e);
      if (e.skipped || body) take(e, body);
    }
    // a second URL of a page or file counts only while the first one is there
    for (const e of from.done.values()) if (e.duplicate && find(e.finalUrl)) take(e, undefined);
    if (kept.length > 0) emit({ type: 'log', level: 'info', message: `Continuing: ${kept.length} file(s) are already here.` });
    progress();
    return () => {
      for (const f of from.failed.values()) {
        const [first = '', ...others] = f.referrers;
        if (f.queuedAsPage) enqueuePage(f.url, f.depth, first);
        else enqueueAsset(f.url, f.kind, first, f.linked);
        const rec = find(f.url);
        for (const r of others) if (rec) addReferrer(rec, r);
      }
      for (const [rec, e] of kept) {
        for (const [url, kind] of e.assets) enqueueAsset(url, kind, rec.finalUrl);
        for (const url of e.links) enqueueLink(url, rec.depth + 1, rec.finalUrl);
      }
    };
  }

  const queueMissing = saved && saved.done.size + saved.failed.size > 0 ? await restore(saved) : undefined;
  const start = canon(seed.start);
  const requested = canon(seed.requested);
  const startUrl = new URL(start);
  if (!robots.isAllowed(startUrl.pathname + startUrl.search)) {
    warnings.push('robots.txt disallows the start URL; it was fetched anyway because you asked for it.');
  }
  const startRec = enqueuePage(start, 0, undefined, true, seed.response, opts.seedCapture);
  if (startRec && requested !== start) {
    aliases.set(requested, start);
    landed.set(requested, startRec); // a later link to the pre-redirect URL is not fetched again
  }
  // extra seeds follow the normal rules (scope, robots, excludes), only their depth is 0
  for (const extra of settings.extraSeeds) {
    const n = normalizeUrl(extra);
    if (n) enqueuePage(n, 0);
  }
  queueMissing?.();

  try {
    while (tasks.length > 0) await Promise.allSettled(tasks.splice(0));
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  if (fatal) throw fatal.error;

  if (outOfScopeRedirects > 0) {
    warnings.push(`${outOfScopeRedirects} link(s) redirect outside the crawl scope; they stay online links.`);
  }
  if (localBlocked > 0) {
    warnings.push(`${localBlocked} address(es) on your local network were not requested (setting "Block the local network").`);
  }
  if (robotsBlocked.size > 0) {
    warnings.push(`robots.txt disallows ${robotsBlocked.size} linked page(s); they were skipped and stay online links.`);
  }
  if (renderTimeouts > 0) {
    warnings.push(`${renderTimeouts} page(s) reached the render timeout (${settings.renderTimeoutMs} ms); what had loaded by then was kept.`);
  }
  if (frontier.limitReached) {
    warnings.push(`Page limit reached (${settings.maxPages}); some pages were not downloaded.`);
  }
  return {
    seedUrl: start,
    scope,
    records,
    aliases,
    limitReached: frontier.limitReached,
    externalHosts,
    warnings,
    counters,
  };
}
