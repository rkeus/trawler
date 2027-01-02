import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeUrl } from '../core';
import type { Settings } from '../shared/settings';
import type { Detection } from '../shared/types';
import { buildAnalysisReport, type AnalysisReport } from './analysis';
import { BlobStore } from './blob-store';
import { crawl, resolveSeed, type CrawlResult, type ResolvedSeed } from './crawl';
import { detectArchitecture } from './detect-architecture';
import { createFetcher } from './fetcher';
import { finalize, isRewritten, type FinalizeProgress } from './finalize';
import { collectErrors, readManifest, writeManifest, writeReport, type Manifest } from './manifest';
import {
  filesToProtect,
  inspectOutputDir,
  mergeFileLists,
  prepareOutputDir,
  removeStaleFiles,
  type ConcreteFolderPolicy,
  type StaleCheck,
} from './output-dir';
import { AdaptivePool } from './pool';
import { startPreviewServer } from './preview-server';
import { hashFile, readResumeState, ResumeError, ResumeStore, type DoneEntry } from './resume-store';
import type {
  CaptureResult,
  Capturer,
  FetchImpl,
  Fetcher,
  JobEvent,
  JobKind,
  JobPhase,
  JobStatus,
  ProgressCounters,
  Verifier,
  VerifyReport,
} from './types';
import { TRAWLER_VERSION } from './version';

export interface JobRequest {
  kind: JobKind;
  seedUrl: string;
  /** required for downloads */
  outputDir?: string;
  settings: Settings;
  /** resolves settings.nonEmptyFolder === 'ask' (the UI asks the user) */
  folderPolicy?: ConcreteFolderPolicy;
  /** continue the unfinished download with this id in `outputDir`; build the request with resumeRequest() */
  resumeId?: string;
}

export interface JobPorts {
  fetchImpl: FetchImpl;
  /** hidden-browser renderer (desktop app); enables detection and JS mode */
  capturer?: Capturer;
  verifier?: Verifier;
  /** wraps the job's fetcher, e.g. with withChallengeSolver (desktop app) */
  decorateFetcher?: (fetcher: Fetcher, signal: AbortSignal) => Fetcher;
}

export interface JobControl {
  signal: AbortSignal;
  emit: (event: JobEvent) => void;
}

export interface JobResult {
  kind: JobKind;
  status: JobStatus;
  mode: 'static' | 'js';
  detection?: Detection;
  analysis?: AnalysisReport;
  outputDir?: string;
  /** preview base path of the copy */
  basePath?: string;
  manifestPath?: string;
  counters: ProgressCounters;
  verify?: VerifyReport;
  warnings: string[];
  /** set when status is "failed" */
  error?: string;
  /** present when the download can be continued, or its failed files retried */
  resume?: ResumeOffer;
}

export interface ResumeOffer {
  id: string;
  seedUrl: string;
}

class JobError extends Error {}

/** What continuing an unfinished download must be started with. Throws ResumeError when it cannot be continued. */
export async function resumeRequest(
  outputDir: string,
  /** refuses another download that has taken over the folder since */
  id?: string,
): Promise<Pick<JobRequest, 'seedUrl' | 'settings'> & { resumeId: string }> {
  const state = await readResumeState(path.resolve(outputDir));
  if (!state || (id !== undefined && state.id !== id)) throw new ResumeError();
  return { seedUrl: state.seedUrl, settings: state.settings, resumeId: state.id };
}

/** Finds the bodies an earlier run stored: in the blob store, or as unchanged files of the copy. */
function bodyLocator(outputDir: string, blobs: BlobStore, store: ResumeStore, settings: Settings) {
  const placed = new Map([...store.journal.placed.values()].map((p) => [p.url, p]));
  const checked = new Map<string, Promise<boolean>>();
  const isWhole = (id: string): Promise<boolean> => {
    let check = checked.get(id);
    if (!check) {
      check = (async () => {
        if ((await hashFile(blobs.pathOf(id))) === id) return true;
        await fs.rm(blobs.pathOf(id), { force: true }); // cut off by a crash: make room for a new one
        return false;
      })();
      checked.set(id, check);
    }
    return check;
  };
  return async (e: DoneEntry): Promise<{ placedFile?: string } | undefined> => {
    const at = placed.get(e.finalUrl);
    if (at && !isRewritten(e, settings)) {
      const file = path.join(outputDir, ...at.path.split('/'));
      if (await fs.stat(file).then((s) => s.isFile(), () => false)) return { placedFile: file };
    }
    return e.blobId && (await isWhole(e.blobId)) ? {} : undefined;
  };
}

/** Lowercased paths of files that differ from what Trawler wrote. */
async function findEdited(outputDir: string, store: ResumeStore): Promise<Set<string>> {
  const edited = new Set<string>();
  const readers = new AdaptivePool({ concurrency: 8 });
  await Promise.all(
    [...store.journal.placed.values()].map((p) =>
      readers.run(async () => {
        const now = await hashFile(path.join(outputDir, ...p.path.split('/')));
        if (now !== undefined && now !== p.sha1) edited.add(p.path.toLowerCase());
      }),
    ),
  );
  return edited;
}

const listed = (paths: string[]): string => `${paths.slice(0, 5).join(', ')}${paths.length > 5 ? ', ...' : ''}`;

/** Which failures leave open whether a file of the previous mirror still exists on the server. */
function staleCheck(result: CrawlResult): StaleCheck {
  const unsure = [...result.records.values()].filter((r) => r.error && r.errorReason !== 'aborted' && r.status !== 404 && r.status !== 410);
  return { failedUrls: new Set(unsure.map((r) => r.url)), incomplete: unsure.some((r) => r.isPage || r.kind === 'css') };
}

const EMPTY_COUNTERS: ProgressCounters = { pagesDone: 0, pagesQueued: 0, assetsDone: 0, assetsQueued: 0, bytes: 0, errors: 0 };

async function resolveFolderPolicy(req: JobRequest, outputDir: string): Promise<ConcreteFolderPolicy> {
  if (req.folderPolicy) return req.folderPolicy;
  if (req.settings.nonEmptyFolder !== 'ask') return req.settings.nonEmptyFolder;
  if ((await inspectOutputDir(outputDir)) === 'non-empty') {
    throw new JobError('The output folder is not empty. Choose overwrite, merge or cancel.');
  }
  return 'merge';
}

/**
 * Runs an analyze or download job. Never throws: failures come back as status "failed", cancellation as
 * "cancelled". With a capturer, the start page is rendered first to detect the architecture (spec §4.2).
 * The output folder is only touched after the start URL has loaded, and nothing from an earlier mirror is
 * deleted unless the new download succeeds.
 */
export async function runJob(req: JobRequest, ports: JobPorts, control: JobControl): Promise<JobResult> {
  const { signal } = control;
  const emit = (event: JobEvent): void => {
    try {
      control.emit(event);
    } catch {
      // a broken listener (e.g. a closed window) must not break the job
    }
  };
  const { settings } = req;
  const warnings: string[] = [];
  const startedAt = new Date().toISOString();
  const phase = (p: JobPhase): void => emit({ type: 'phase', phase: p });

  // aborted on cancel, or when the crawl halts on a fatal error: stops requests already in flight
  const fetchAbort = new AbortController();
  const onUserAbort = (): void => fetchAbort.abort();
  if (signal.aborted) fetchAbort.abort();
  else signal.addEventListener('abort', onUserAbort, { once: true });

  let mode: 'static' | 'js' = 'static';
  let detection: Detection | undefined;
  let outputDir: string | undefined;
  let blobStore: BlobStore | undefined;
  /** the mirror that was in the folder before this download */
  let previous: Manifest | undefined;
  /** everything Trawler knows to be in the folder */
  let tracked: Manifest | undefined;
  let store: ResumeStore | undefined;
  let result: CrawlResult | undefined;
  const placed: FinalizeProgress = { files: [] };

  /** the fields of a manifest that only carries a file list */
  const manifestHead = (): Omit<Manifest, 'files'> => ({
    trawlerVersion: TRAWLER_VERSION,
    seedUrl: req.seedUrl,
    basePath: '/',
    startedAt,
    finishedAt: startedAt,
    mode,
    settings,
    status: 'done',
    warnings: [],
    errors: [],
  });
  const offer = async (): Promise<ResumeOffer | undefined> => {
    if (!store) return undefined;
    await store.close().catch(() => undefined);
    return { id: store.state.id, seedUrl: store.state.seedUrl };
  };

  const manifestBase = (status: JobStatus) => ({
    trawlerVersion: TRAWLER_VERSION,
    seedUrl: result!.seedUrl,
    startedAt,
    finishedAt: new Date().toISOString(),
    mode,
    ...(detection ? { detection } : {}),
    settings,
    status,
    errors: collectErrors(result!),
  });

  try {
    if (!normalizeUrl(req.seedUrl)) throw new JobError(`Invalid start URL: ${req.seedUrl}`);
    if (settings.mode === 'js' && !ports.capturer) {
      throw new JobError('JS mode needs the built-in browser, which is only available in the desktop app.');
    }
    if (settings.mode === 'auto' && !ports.capturer) {
      warnings.push('Architecture detection needs the built-in browser; using static mode.');
    }
    mode = settings.mode === 'js' ? 'js' : 'static';
    const resuming = req.kind === 'download' && req.resumeId !== undefined;
    if (req.kind === 'download' && !req.outputDir) throw new JobError('Choose an output folder first.');
    const wantDetection = !resuming && Boolean(ports.capturer) && (settings.mode === 'auto' || req.kind === 'analyze');

    const pool = new AdaptivePool({ concurrency: settings.concurrency, delayMs: settings.requestDelayMs });
    const baseFetcher = createFetcher({
      fetchImpl: ports.fetchImpl,
      timeoutMs: settings.requestTimeoutMs,
      idleTimeoutMs: settings.idleTimeoutMs,
      retries: settings.retries,
      signal: fetchAbort.signal,
      memoryLimitBytes: settings.memoryBodyLimitBytes,
      spillTo: () => blobStore,
      ...(settings.userAgent ? { userAgent: settings.userAgent } : {}),
      onThrottle: () => {
        if (pool.reduce()) {
          emit({ type: 'log', level: 'warn', message: `Server is throttling; concurrency lowered to ${pool.concurrency}.` });
        }
      },
    });
    const fetcher = ports.decorateFetcher ? ports.decorateFetcher(baseFetcher, fetchAbort.signal) : baseFetcher;

    phase(wantDetection ? 'detecting' : 'crawling');
    if (resuming) {
      outputDir = path.resolve(req.outputDir!);
      store = await ResumeStore.open(outputDir, req.resumeId!);
      mode = store.state.mode;
      if (mode === 'js' && !ports.capturer) {
        throw new JobError('JS mode needs the built-in browser, which is only available in the desktop app.');
      }
      detection = store.state.detection;
      if (detection) emit({ type: 'detection', detection, mode });
    }
    // the start URL must load before the output folder is touched
    const hasStart = store?.journal.done.has(store.state.start) ?? false;
    const loaded = hasStart ? undefined : await resolveSeed(fetcher, req.seedUrl);
    const seed: ResolvedSeed = loaded ?? { requested: store!.state.requested, start: store!.state.start };

    let seedCapture: CaptureResult | undefined;
    if (wantDetection) {
      try {
        const found = await detectArchitecture(loaded!, ports.capturer!, settings, fetchAbort.signal);
        detection = found.detection;
        seedCapture = found.capture;
        if (settings.mode === 'auto') mode = detection.verdict === 'static' ? 'static' : 'js';
        emit({ type: 'detection', detection, mode });
      } catch (err) {
        if (signal.aborted) throw err;
        warnings.push(
          `Architecture detection failed (${err instanceof Error ? err.message : String(err)}); using ${mode === 'js' ? 'JS' : 'static'} mode.`,
        );
      }
      phase('crawling');
    }

    let policy: ConcreteFolderPolicy | undefined;
    if (req.kind === 'download') {
      outputDir = path.resolve(req.outputDir!);
      if (store) {
        policy = store.state.policy;
        tracked = await readManifest(outputDir);
        previous = { ...manifestHead(), files: store.state.previousFiles };
      } else {
        policy = await resolveFolderPolicy(req, outputDir);
        previous = tracked = await prepareOutputDir(outputDir, policy);
      }
      blobStore = new BlobStore(path.join(outputDir, '_trawler', 'blobs'));
      if (!store) await blobStore.clear(); // bodies of another download
      await blobStore.init();
      if (!store && settings.keepResumeData) {
        store = await ResumeStore.create(outputDir, {
          seedUrl: req.seedUrl,
          requested: seed.requested,
          start: seed.start,
          startedAt,
          mode,
          ...(detection ? { detection } : {}),
          settings,
          policy,
          previousFiles: previous?.files ?? [],
        });
      } else if (!store) {
        await fs.rm(path.join(outputDir, '_trawler', 'resume'), { recursive: true, force: true });
      }
    }

    result = await crawl({
      seedUrl: req.seedUrl,
      seed,
      settings,
      fetcher,
      pool,
      signal,
      emit,
      kind: req.kind,
      mode,
      ...(ports.capturer ? { capturer: ports.capturer } : {}),
      ...(mode === 'js' && seedCapture ? { seedCapture } : {}),
      onHalt: () => fetchAbort.abort(),
      ...(blobStore ? { blobStore } : {}),
      ...(store ? { resume: store, locateBody: bodyLocator(outputDir!, blobStore!, store, settings) } : {}),
    });
    warnings.push(...result.warnings);

    if (req.kind === 'analyze') {
      const analysis = buildAnalysisReport(result, settings, mode, detection);
      phase('done');
      return {
        kind: 'analyze',
        status: signal.aborted ? 'cancelled' : 'done',
        mode,
        ...(detection ? { detection } : {}),
        analysis,
        counters: result.counters,
        warnings,
      };
    }

    phase('rewriting');
    const edited = resuming ? await findEdited(outputDir!, store!) : new Set<string>();
    const ownBefore = [...(store?.journal.placed.values() ?? [])].filter((p) => !edited.has(p.path.toLowerCase()));
    const replaceable = [
      ...(policy === 'overwrite' && previous && !signal.aborted ? previous.files.map((f) => f.path) : []),
      ...ownBefore.map((p) => p.path),
    ];
    const fin = await finalize({
      outputDir: outputDir!,
      crawl: result,
      blobStore: blobStore!,
      settings,
      progress: placed,
      ...(replaceable.length > 0 || policy === 'overwrite'
        ? { previousPaths: new Set(replaceable.map((p) => p.toLowerCase()).filter((p) => !edited.has(p))) }
        : {}),
      ...(store ? { resume: store, edited } : {}),
    });
    if (fin.keptEdited.length > 0) {
      warnings.push(`Kept ${fin.keptEdited.length} file(s) you changed: ${listed(fin.keptEdited)}`);
    }
    const errors = collectErrors(result);
    const status: JobStatus = signal.aborted ? 'cancelled' : errors.length > 0 ? 'done_with_errors' : 'done';

    // files of an earlier run that have a new place now (the copy's root folder can move)
    const placedNow = new Set(fin.files.map((f) => f.path.toLowerCase()));
    const urlsNow = new Set(fin.files.map((f) => f.url));
    const moved = ownBefore.filter((p) => urlsNow.has(p.url) && !placedNow.has(p.path.toLowerCase()));
    if (moved.length > 0) {
      const gone = new Set(moved.map((p) => p.path.toLowerCase()));
      const isGone = (f: { path: string }): boolean => gone.has(f.path.toLowerCase());
      await removeStaleFiles(outputDir!, { ...manifestHead(), files: moved.map((p) => ({ ...p, aliases: [], status: 0, bytes: 0, kind: 'other' })) }, []);
      if (tracked) tracked = { ...tracked, files: tracked.files.filter((f) => !isGone(f)) };
      if (previous) previous = { ...previous, files: previous.files.filter((f) => !isGone(f)) };
    }

    let files = fin.files;
    if (status !== 'cancelled' && policy === 'overwrite' && previous) {
      const placedPaths = new Set(fin.files.map((f) => f.path.toLowerCase()));
      const kept = filesToProtect(previous, staleCheck(result)).filter((f) => !placedPaths.has(f.path.toLowerCase()));
      if (kept.length > 0) {
        warnings.push(`Kept ${kept.length} file(s) of the previous mirror, because the server failed for some requests.`);
      }
      const { failed } = await removeStaleFiles(outputDir!, previous, [
        ...[...fin.files, ...kept].map((f) => f.path),
        ...edited,
        ...ownBefore.map((p) => p.path),
      ]);
      files = mergeFileLists({ ...previous, files: kept }, fin.files);
      if (failed.length > 0) {
        warnings.push(`Could not remove ${failed.length} file(s) of the previous mirror: ${listed(failed)}`);
        // what is still on disk stays tracked
        files = mergeFileLists({ ...previous, files: previous.files.filter((f) => failed.includes(f.path)) }, files);
      }
      if (resuming && tracked) {
        // files of this download that could not be fetched again this time
        const own = new Set([...store!.journal.placed.keys()].map((p) => p.toLowerCase()));
        files = mergeFileLists({ ...tracked, files: tracked.files.filter((f) => own.has(f.path.toLowerCase())) }, files);
      }
    } else {
      files = mergeFileLists(resuming ? { ...manifestHead(), files: mergeFileLists(previous, tracked?.files ?? []) } : previous, fin.files);
    }

    let verify: VerifyReport | undefined;
    if (status !== 'cancelled' && settings.verifyAfterDownload && ports.verifier) {
      phase('verifying');
      try {
        const preview = await startPreviewServer({ root: outputDir!, basePath: fin.rootPath, seedUrl: result.seedUrl, files: fin.files });
        try {
          const pages = fin.files.filter((f) => f.kind === 'page').map((f) => f.path);
          verify = await ports.verifier.verify(preview.url, pages, signal);
        } finally {
          await preview.close();
        }
      } catch (err) {
        warnings.push(`Verification could not run: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (signal.aborted && verify) {
        verify = undefined;
        warnings.push('Verification was cancelled.');
      }
    }

    const manifestPath = await writeManifest(outputDir!, { ...manifestBase(status), basePath: fin.rootPath, warnings, files });
    await writeReport(outputDir!, { status, warnings, ...(verify ? { verify } : {}) });
    // last, so a crash during the verification can still be resumed; what cannot be deleted now does no harm
    if (store && status !== 'done') {
      // what is left to fetch may need the originals again; files copied as they are can be reused from the copy
      const originals = [...result.records.values()].filter((r) => r.blobId && isRewritten(r, settings));
      await blobStore!.prune(new Set(originals.map((r) => r.blobId!))).catch(() => undefined);
    } else {
      await store?.remove().catch(() => undefined);
      await blobStore!.clear().catch(() => undefined);
    }
    const resume = status === 'done' ? undefined : await offer();
    phase('done');
    return {
      kind: 'download',
      status,
      mode,
      ...(detection ? { detection } : {}),
      outputDir: outputDir!,
      basePath: fin.rootPath,
      manifestPath,
      counters: result.counters,
      ...(verify ? { verify } : {}),
      warnings,
      ...(resume ? { resume } : {}),
    };
  } catch (err) {
    const cancelled = signal.aborted;
    const message = err instanceof Error ? err.message : String(err);
    if (!cancelled) emit({ type: 'log', level: 'error', message });
    if (!store) await blobStore?.clear().catch(() => undefined); // do not leave temporary bodies behind
    const resume = await offer();

    // keep track of files that were already placed (spec §7: partial manifest)
    let manifestPath: string | undefined;
    if (outputDir && result) {
      const status: JobStatus = cancelled ? 'cancelled' : 'failed';
      manifestPath = await writeManifest(outputDir, {
        ...manifestBase(status),
        basePath: placed.rootPath ?? result.scope.basePath,
        warnings: [...warnings, message],
        files: mergeFileLists(tracked, placed.files),
      }).catch(() => undefined);
      await writeReport(outputDir, { status, warnings: [...warnings, message] }).catch(() => undefined);
    }
    return {
      kind: req.kind,
      status: cancelled ? 'cancelled' : 'failed',
      mode,
      ...(detection ? { detection } : {}),
      counters: result?.counters ?? EMPTY_COUNTERS,
      warnings,
      ...(cancelled ? {} : { error: message }),
      ...(outputDir ? { outputDir } : {}),
      ...(manifestPath ? { manifestPath } : {}),
      ...(resume ? { resume } : {}),
    };
  } finally {
    await store?.close().catch(() => undefined);
    signal.removeEventListener('abort', onUserAbort);
  }
}
