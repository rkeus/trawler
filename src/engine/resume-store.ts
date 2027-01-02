import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveSettings, type Settings } from '../shared/settings';
import type { AssetKind, Detection } from '../shared/types';
import { isInside, type ConcreteFolderPolicy } from './output-dir';
import type { PlacedFile } from './types';

const VERSION = 1;
const SHA1 = /^[0-9a-f]{40}$/;
const KINDS: ReadonlySet<string> = new Set<AssetKind>(['page', 'css', 'js', 'image', 'font', 'media', 'data', 'other']);

/** What a download needs to continue later (`_trawler/resume/state.json`). */
export interface ResumeState {
  version: typeof VERSION;
  id: string;
  /** the URL the user asked for */
  seedUrl: string;
  /** normalized start URL before and after redirects */
  requested: string;
  start: string;
  startedAt: string;
  mode: 'static' | 'js';
  detection?: Detection;
  settings: Settings;
  policy: ConcreteFolderPolicy;
  /** files of the mirror that was in the folder before the first run */
  previousFiles: PlacedFile[];
}

/** A URL that needs no further request. */
export interface DoneEntry {
  t: 'done';
  url: string;
  finalUrl: string;
  /** other URLs that lead here (redirects the browser followed) */
  aliases: string[];
  /** found through a page link: it takes one of the `maxPages` places, even when it turned out to be a file */
  queuedAsPage: boolean;
  isPage: boolean;
  kind: AssetKind;
  depth: number;
  status: number;
  contentType?: string;
  bytes: number;
  /** SHA-1 of the original body */
  blobId?: string;
  duplicate?: true;
  skipped?: string;
  referrers: string[];
  assets: [url: string, kind: AssetKind][];
  links: string[];
}

export interface FailedEntry {
  t: 'failed';
  url: string;
  queuedAsPage: boolean;
  /** reached only through a page link */
  linked: boolean;
  kind: AssetKind;
  depth: number;
  referrers: string[];
}

export type JournalLine =
  | DoneEntry
  | FailedEntry
  /** content of robots.txt; null when the site has none */
  | { t: 'robots'; text: string | null }
  /** written before a file of the copy is written ... */
  | { t: 'placing'; path: string }
  /** ... and after it: SHA-1 of the file as Trawler wrote it */
  | { t: 'placed'; path: string; url: string; sha1: string };

export interface PlacedEntry {
  path: string;
  url: string;
  sha1: string;
}

export interface Journal {
  done: Map<string, DoneEntry>;
  failed: Map<string, FailedEntry>;
  /** undefined when the earlier run ended before it asked for robots.txt */
  robots?: string | null;
  /** completely written files of the copy, by path */
  placed: Map<string, PlacedEntry>;
}

export class ResumeError extends Error {
  constructor(message = 'This download can no longer be continued. Use Repeat to download it again.') {
    super(message);
    this.name = 'ResumeError';
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string => typeof v === 'string';
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.every(isText);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isKind = (v: unknown): v is AssetKind => isText(v) && KINDS.has(v);

function isHttpUrl(v: unknown): v is string {
  if (!isText(v)) return false;
  try {
    return /^https?:$/.test(new URL(v).protocol);
  } catch {
    return false;
  }
}

/** A relative path that stays inside the folder and outside Trawler's own one. */
function isSafePath(dir: string, v: unknown): v is string {
  return isText(v) && v !== '' && !path.isAbsolute(v) && isInside(dir, path.resolve(dir, v)) && !/^_trawler(\/|$)/i.test(v);
}

function isPlacedFile(dir: string, v: unknown): v is PlacedFile {
  return isRecord(v) && isText(v.url) && isSafePath(dir, v.path);
}

function readState(dir: string, v: unknown): ResumeState | undefined {
  if (!isRecord(v) || v.version !== VERSION || !isText(v.id) || !isText(v.startedAt)) return undefined;
  if (!isHttpUrl(v.seedUrl) || !isHttpUrl(v.requested) || !isHttpUrl(v.start)) return undefined;
  if (v.mode !== 'static' && v.mode !== 'js') return undefined;
  if (v.policy !== 'overwrite' && v.policy !== 'merge' && v.policy !== 'fail') return undefined;
  if (!isRecord(v.settings) || !Array.isArray(v.previousFiles)) return undefined;
  return {
    ...(v as unknown as ResumeState),
    settings: resolveSettings(v.settings).settings,
    previousFiles: v.previousFiles.filter((f): f is PlacedFile => isPlacedFile(dir, f)),
  };
}

/** One journal line, or undefined when it is damaged: its URL is then simply requested again. */
function readLine(dir: string, raw: string): JournalLine | undefined {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(v)) return undefined;
  const line = v as unknown as JournalLine;
  switch (v.t) {
    case 'robots':
      return v.text === null || isText(v.text) ? line : undefined;
    case 'placing':
      return isSafePath(dir, v.path) ? line : undefined;
    case 'placed':
      return isSafePath(dir, v.path) && isText(v.url) && isText(v.sha1) && SHA1.test(v.sha1) ? line : undefined;
    case 'failed':
      return isHttpUrl(v.url) && isKind(v.kind) && isCount(v.depth) && isTexts(v.referrers) ? line : undefined;
    case 'done': {
      if (!isHttpUrl(v.url) || !isHttpUrl(v.finalUrl) || !isKind(v.kind) || !isCount(v.depth)) return undefined;
      if (!isCount(v.status) || !isCount(v.bytes) || !isTexts(v.referrers)) return undefined;
      if (v.contentType !== undefined && !isText(v.contentType)) return undefined;
      if (v.blobId !== undefined && !(isText(v.blobId) && SHA1.test(v.blobId))) return undefined;
      if (v.skipped !== undefined && !isText(v.skipped)) return undefined;
      if (!Array.isArray(v.aliases) || !v.aliases.every(isHttpUrl) || !Array.isArray(v.links) || !v.links.every(isHttpUrl)) return undefined;
      if (!Array.isArray(v.assets) || !v.assets.every((a) => Array.isArray(a) && isHttpUrl(a[0]) && isKind(a[1]))) return undefined;
      return line;
    }
    default:
      return undefined;
  }
}

/** SHA-1 of a file; undefined when it cannot be read. */
export async function hashFile(file: string): Promise<string | undefined> {
  const hash = createHash('sha1');
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest('hex');
  } catch {
    return undefined;
  }
}

const dirOf = (outputDir: string): string => path.join(outputDir, '_trawler', 'resume');

/** The state saved in an output folder; undefined when there is none or it is damaged. */
export async function readResumeState(outputDir: string): Promise<ResumeState | undefined> {
  try {
    return readState(outputDir, JSON.parse(await fs.readFile(path.join(dirOf(outputDir), 'state.json'), 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * Saves what a download has finished, so it can continue after an error, Cancel or a crash. The journal is only
 * appended to; the last line about a URL or a path wins. Everything read back is checked: the folder may come from
 * someone else.
 */
export class ResumeStore {
  private handle: fs.FileHandle | undefined;
  private tail: Promise<void> = Promise.resolve();

  private constructor(
    private readonly dir: string,
    readonly state: ResumeState,
    /** what the earlier runs saved; empty for a new download */
    readonly journal: Journal,
  ) {}

  /** Starts a new download: replaces whatever an earlier one left. */
  static async create(outputDir: string, state: Omit<ResumeState, 'version' | 'id'>): Promise<ResumeStore> {
    const dir = dirOf(outputDir);
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const full: ResumeState = { version: VERSION, id: randomUUID(), ...state };
    const store = new ResumeStore(dir, full, { done: new Map(), failed: new Map(), placed: new Map() });
    await fs.writeFile(path.join(dir, 'state.json'), `${JSON.stringify(full)}\n`);
    store.handle = await fs.open(path.join(dir, 'journal.jsonl'), 'a');
    return store;
  }

  /** Opens the data of an unfinished download; throws ResumeError when it is missing, damaged or of another download. */
  static async open(outputDir: string, id: string): Promise<ResumeStore> {
    const state = await readResumeState(outputDir);
    if (!state || state.id !== id) throw new ResumeError();
    const dir = dirOf(outputDir);
    const file = path.join(dir, 'journal.jsonl');
    const text = await fs.readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return '';
      throw err;
    });
    const journal: Journal = { done: new Map(), failed: new Map(), placed: new Map() };
    for (const raw of text.split('\n')) {
      const line = raw === '' ? undefined : readLine(outputDir, raw);
      if (!line) continue;
      if (line.t === 'robots') journal.robots = line.text;
      else if (line.t === 'placing') journal.placed.delete(line.path);
      else if (line.t === 'placed') journal.placed.set(line.path, { path: line.path, url: line.url, sha1: line.sha1 });
      else if (line.t === 'failed') {
        journal.done.delete(line.url);
        journal.failed.set(line.url, line);
      } else {
        journal.failed.delete(line.url);
        journal.done.set(line.url, line);
      }
    }
    const store = new ResumeStore(dir, state, journal);
    store.handle = await fs.open(file, 'a');
    // a crash can cut the last line off: new lines must not continue it
    if (text !== '' && !text.endsWith('\n')) await store.handle.write('\n');
    return store;
  }

  append(line: JournalLine): Promise<void> {
    const next = this.tail.then(async () => {
      await this.handle?.appendFile(`${JSON.stringify(line)}\n`);
    });
    this.tail = next.catch(() => undefined);
    return next;
  }

  async close(): Promise<void> {
    await this.tail;
    const handle = this.handle;
    this.handle = undefined;
    await handle?.close();
  }

  /** The download is complete: nothing is left to continue. */
  async remove(): Promise<void> {
    await this.close();
    await fs.rm(this.dir, { recursive: true, force: true });
  }
}
