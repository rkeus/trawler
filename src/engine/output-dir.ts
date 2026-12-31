import fs from 'node:fs/promises';
import path from 'node:path';
import { readManifest, type Manifest } from './manifest';
import type { PlacedFile } from './types';

export type FolderState = 'missing' | 'empty' | 'non-empty';
/** `ask` is resolved by the UI before a job starts. */
export type ConcreteFolderPolicy = 'overwrite' | 'merge' | 'fail';

export class OutputDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutputDirError';
  }
}

/** True when `target` is strictly inside `root`. */
export function isInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export async function inspectOutputDir(dir: string): Promise<FolderState> {
  try {
    const entries = await fs.readdir(dir);
    return entries.length === 0 ? 'empty' : 'non-empty';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
}

/**
 * Prepares the output folder and returns the previous Trawler manifest found there, if any.
 * Nothing is deleted here — a failed or cancelled job must never cost the user an earlier mirror.
 * - fail: refuses a non-empty folder
 * - overwrite: after a successful download, call removeStaleFiles()
 * - merge: keeps everything (new files replace same-named ones)
 */
export async function prepareOutputDir(dir: string, policy: ConcreteFolderPolicy): Promise<Manifest | undefined> {
  const state = await inspectOutputDir(dir);
  if (state === 'missing') {
    await fs.mkdir(dir, { recursive: true });
    return undefined;
  }
  if (state === 'empty') return undefined;
  if (policy === 'fail') throw new OutputDirError(`The output folder is not empty: ${dir}`);
  return readManifest(dir);
}

export interface StaleRemoval {
  removed: string[];
  /** paths that could not be removed (locked, or now a directory); they stay tracked */
  failed: string[];
}

/**
 * overwrite policy, after a successful download: deletes files of the previous Trawler mirror that the
 * new mirror did not reuse. Never touches unknown files or anything outside `dir`, and never throws:
 * files that cannot be removed are reported in `failed`.
 */
export async function removeStaleFiles(dir: string, previous: Manifest, keep: Iterable<string>): Promise<StaleRemoval> {
  const kept = new Set([...keep].map((p) => p.toLowerCase()));
  const removed: string[] = [];
  const failed: string[] = [];
  for (const file of previous.files) {
    if (typeof file.path !== 'string' || kept.has(file.path.toLowerCase())) continue;
    const target = path.resolve(dir, ...file.path.split('/'));
    if (!isInside(dir, target)) continue;
    try {
      await fs.rm(target, { force: true });
      removed.push(file.path);
    } catch {
      failed.push(file.path);
    }
  }
  return { removed, failed };
}

export interface StaleCheck {
  /** URLs whose request failed without the server saying the file is gone (anything but 404/410) */
  failedUrls: ReadonlySet<string>;
  /** one of those was a page or stylesheet, so the files it refers to are unknown this time */
  incomplete: boolean;
}

/**
 * Files of the previous mirror that must survive an "overwrite" although this run did not produce them, because
 * the server failed rather than because they are gone.
 */
export function filesToProtect(previous: Manifest, check: StaleCheck): PlacedFile[] {
  if (check.incomplete) return previous.files;
  return previous.files.filter(
    (f) => check.failedUrls.has(f.url) || (Array.isArray(f.aliases) && f.aliases.some((a) => check.failedUrls.has(a))),
  );
}

/** Files of a previous mirror that stay in the folder (merge, or a cancelled/failed run) remain tracked. */
export function mergeFileLists(previous: Manifest | undefined, current: PlacedFile[]): PlacedFile[] {
  if (!previous) return current;
  const seen = new Set(current.map((f) => f.path.toLowerCase()));
  return [...current, ...previous.files.filter((f) => typeof f.path === 'string' && !seen.has(f.path.toLowerCase()))];
}
