import fs from 'node:fs/promises';
import path from 'node:path';
import { inspectOutputDir, resumeRequest } from '../engine';
import type { AppInfo, InvokeContract, InvokeName, IpcErrorCode, IpcReply, StartJobRequest } from '../shared/ipc';
import type { AppStateStore } from './app-state-store';
import type { HistoryStore } from './history-store';
import { JobBusyError, type JobManager } from './job-manager';
import { isRecord } from './json-file';
import type { PreviewManager } from './preview-manager';
import type { SettingsStore } from './settings-store';

export interface AppServices {
  settings: Pick<SettingsStore, 'snapshot' | 'update' | 'reset'>;
  history: Pick<HistoryStore, 'list' | 'remove' | 'clear' | 'trim'>;
  appState: Pick<AppStateStore, 'get' | 'update'>;
  jobs: Pick<JobManager, 'start' | 'cancel' | 'current' | 'lastFinished'>;
  preview: Pick<PreviewManager, 'start' | 'stop' | 'current'>;
  info: AppInfo;
  /** native folder picker; null when cancelled */
  chooseFolder(defaultPath?: string): Promise<string | null>;
  /** opens a folder or file with the OS; rejects with the OS error */
  openPath(target: string): Promise<void>;
  /** opens a URL in the default browser */
  openExternal(url: string): Promise<void>;
}

export type Handlers = { [K in InvokeName]: (...args: unknown[]) => Promise<InvokeContract[K]['result']> };

const POLICIES: readonly unknown[] = ['overwrite', 'merge', 'fail'];

/** Bad input from the UI; the reply carries the code "invalid". */
export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidInputError';
  }
}

function text(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw new InvalidInputError(`${name}: expected a non-empty string`);
  return v;
}

/** UNC (`\\server\share`) and device (`\\.\`) paths: the OS would contact other machines on a stat. */
export function isNetworkPath(p: string): boolean {
  return /^[\\/]{2}/.test(p);
}

function absolutePath(v: unknown, name: string): string {
  const s = text(v, name);
  // UNC and device paths would make the OS contact other machines (and send credentials) on a stat
  if (isNetworkPath(s)) throw new InvalidInputError(`${name}: network and device paths are not supported`);
  if (!path.isAbsolute(s)) throw new InvalidInputError(`${name}: expected an absolute path`);
  return path.resolve(s);
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isFile();
  } catch {
    return false;
  }
}

function startRequest(v: unknown): StartJobRequest {
  if (!isRecord(v)) throw new InvalidInputError('startJob: expected a job request');
  if (v.kind !== 'analyze' && v.kind !== 'download') throw new InvalidInputError('kind: expected "analyze" or "download"');
  const req: StartJobRequest = { kind: v.kind, seedUrl: text(v.seedUrl, 'seedUrl') };
  if (v.outputDir !== undefined) req.outputDir = absolutePath(v.outputDir, 'outputDir');
  if (v.folderPolicy !== undefined) {
    if (!POLICIES.includes(v.folderPolicy)) throw new InvalidInputError('folderPolicy: expected "overwrite", "merge" or "fail"');
    req.folderPolicy = v.folderPolicy as StartJobRequest['folderPolicy'];
  }
  if (v.settings !== undefined) {
    if (!isRecord(v.settings)) throw new InvalidInputError('settings: expected an object');
    req.settings = v.settings; // every value is validated by resolveSettings
  }
  if (v.resumeId !== undefined) {
    if (v.kind !== 'download' || !req.outputDir) throw new InvalidInputError('resumeId: needs a download and its outputDir');
    req.resumeId = text(v.resumeId, 'resumeId');
  }
  return req;
}

/** The main-process side of every command (spec section 3). The renderer is not trusted: all input is checked. */
/** The settings are already saved; a history that cannot be shortened becomes a warning, not a failed reply. */
async function trimmed<T extends { settings: { historySize: number }; warnings: string[] }>(s: AppServices, snap: T): Promise<T> {
  try {
    await s.history.trim(snap.settings.historySize);
    return snap;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ...snap, warnings: [...snap.warnings, `The history could not be shortened: ${message}`] };
  }
}

export function createHandlers(s: AppServices): Handlers {
  return {
    getSettings: async () => s.settings.snapshot(),
    updateSettings: async (patch) => trimmed(s, await s.settings.update(patch)),
    resetSettings: async () => trimmed(s, await s.settings.reset()),
    listHistory: async () => s.history.list(),
    removeHistory: async (id) => s.history.remove(text(id, 'id')),
    clearHistory: async () => s.history.clear(),
    getAppState: async () => s.appState.get(),
    updateAppState: async (patch) => s.appState.update(patch),
    chooseFolder: async (defaultPath) => {
      const picked = await s.chooseFolder(
        defaultPath === undefined || defaultPath === null ? undefined : absolutePath(defaultPath, 'defaultPath'),
      );
      if (picked && isNetworkPath(picked)) {
        throw new InvalidInputError('Network folders are not supported. Choose a folder on a local drive.');
      }
      return picked;
    },
    inspectFolder: async (dir) => inspectOutputDir(absolutePath(dir, 'dir')),
    startJob: async (request) => {
      let req = startRequest(request);
      if (req.resumeId) {
        const { seedUrl, settings } = await resumeRequest(req.outputDir!, req.resumeId);
        // the folder may come from someone else: it cannot lift the local network block
        const blockLocalNetwork = settings.blockLocalNetwork || s.settings.snapshot().settings.blockLocalNetwork;
        req = { ...req, seedUrl, settings: { ...settings, blockLocalNetwork } };
      }
      const started = s.jobs.start(req);
      if (req.outputDir) await s.appState.update({ lastOutputDir: req.outputDir }).catch(() => undefined);
      return started;
    },
    cancelJob: async (jobId) => s.jobs.cancel(text(jobId, 'jobId')),
    currentJob: async () => s.jobs.current() ?? null,
    lastFinishedJob: async () => s.jobs.lastFinished() ?? null,
    startPreview: async (dir) => s.preview.start(absolutePath(dir, 'outputDir')),
    stopPreview: async () => {
      await s.preview.stop();
      return null;
    },
    currentPreview: async () => s.preview.current() ?? null,
    openPreview: async () => {
      const running = s.preview.current();
      if (!running) throw new Error('No preview is running.');
      await s.openExternal(running.url);
      return null;
    },
    openFolder: async (dir) => {
      const target = absolutePath(dir, 'dir');
      if (!(await isDirectory(target))) throw new Error(`Folder not found: ${target}`);
      await s.openPath(target);
      return null;
    },
    openReport: async (dir) => {
      const report = path.join(absolutePath(dir, 'outputDir'), '_trawler', 'report.json');
      if (!(await isFile(report))) throw new Error('This folder has no Trawler report.');
      await s.openPath(report);
      return null;
    },
    appInfo: async () => ({ ...s.info }),
  };
}

function errorCode(err: unknown): IpcErrorCode {
  if (err instanceof InvalidInputError) return 'invalid';
  if (err instanceof JobBusyError) return 'busy';
  return 'failed';
}

/** Runs one command and wraps the outcome for the renderer. */
export async function invokeHandler(handlers: Handlers, name: string, args: unknown[]): Promise<IpcReply<unknown>> {
  if (!Object.hasOwn(handlers, name)) return { ok: false, error: `Unknown command: ${name}`, code: 'unknown-command' };
  try {
    const handler = handlers[name as InvokeName] as (...a: unknown[]) => Promise<unknown>;
    return { ok: true, value: await handler(...args) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), code: errorCode(err) };
  }
}
