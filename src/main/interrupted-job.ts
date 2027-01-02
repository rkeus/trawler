import fs from 'node:fs/promises';
import path from 'node:path';
import { readResumeState } from '../engine';
import type { HistoryEntry } from '../shared/ipc';
import { resolveSettings } from '../shared/settings';
import type { StartedJob } from './job-manager';
import { isRecord, readJsonFile, writeJsonFile } from './json-file';

/**
 * Remembers the running download (userData/running-job.json). The file is there at startup only when Trawler ended
 * without finishing the job: a crash, a power cut, or a shutdown that took too long.
 */
export class InterruptedJob {
  constructor(private readonly file: string) {}

  static fileIn(dir: string): string {
    return path.join(dir, 'running-job.json');
  }

  async remember(job: StartedJob): Promise<void> {
    if (job.request.kind === 'download') await writeJsonFile(this.file, job);
  }

  async forget(): Promise<void> {
    await fs.rm(this.file, { force: true });
  }

  /** The job an earlier run left, as a Recent entry; it is reported once. */
  async recover(): Promise<HistoryEntry | undefined> {
    const { value: v } = await readJsonFile(this.file);
    await this.forget();
    if (!isRecord(v) || typeof v.id !== 'string' || typeof v.startedAt !== 'string' || !isRecord(v.request)) return undefined;
    const { seedUrl, outputDir } = v.request;
    if (typeof seedUrl !== 'string' || typeof outputDir !== 'string') return undefined;
    const state = await readResumeState(outputDir);
    // without matching data the job ended before it touched the folder, or the setting was off
    const resumable = state?.seedUrl === seedUrl ? state : undefined;
    return {
      id: v.id,
      kind: 'download',
      seedUrl,
      outputDir,
      startedAt: v.startedAt,
      finishedAt: new Date().toISOString(),
      mode: resumable?.mode ?? 'static',
      ...(resumable?.detection ? { verdict: resumable.detection.verdict, frameworks: [...resumable.detection.frameworks] } : {}),
      status: 'interrupted',
      counters: { pagesDone: 0, pagesQueued: 0, assetsDone: 0, assetsQueued: 0, bytes: 0, errors: 0 },
      ...(resumable ? { resume: { id: resumable.id, seedUrl } } : {}),
      settings: resolveSettings(v.settings).settings,
    };
  }
}
