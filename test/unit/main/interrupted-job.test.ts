import { describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ResumeStore } from '../../../src/engine';
import { HistoryStore } from '../../../src/main/history-store';
import { InterruptedJob } from '../../../src/main/interrupted-job';
import { resolveSettings } from '../../../src/shared/settings';
import { makeTmpDir } from '../../helpers/tmp';

const settings = resolveSettings({ maxDepth: 3 }).settings;
const job = (outputDir: string) => ({ id: 'j1', request: { kind: 'download' as const, seedUrl: 'https://example.com/', outputDir }, settings, startedAt: 'a' });

describe('InterruptedJob', () => {
  it('reports a job that never ended, once, with what it needs to continue', async () => {
    const dir = await makeTmpDir('int');
    const out = path.join(dir, 'out');
    const url = 'https://example.com/';
    const store = await ResumeStore.create(out, { seedUrl: url, requested: url, start: url, startedAt: 'a', mode: 'js', settings, policy: 'merge', previousFiles: [] });
    await store.close();
    await new InterruptedJob(InterruptedJob.fileIn(dir)).remember(job(out));
    const entry = await new InterruptedJob(InterruptedJob.fileIn(dir)).recover();
    expect(entry).toMatchObject({ id: 'j1', status: 'interrupted', mode: 'js', outputDir: out, resume: { id: store.state.id, seedUrl: url }, settings: { maxDepth: 3 } });
    expect(await new InterruptedJob(InterruptedJob.fileIn(dir)).recover()).toBeUndefined();
    // the history keeps it across a restart
    const history = new HistoryStore(HistoryStore.fileIn(dir));
    await history.add(entry!, 5);
    const reloaded = new HistoryStore(HistoryStore.fileIn(dir));
    expect(await reloaded.load()).toEqual([]);
    expect(reloaded.list()).toEqual([entry]);
  });

  it('offers no Resume without data in the folder, and ignores finished jobs, analyses and damaged files', async () => {
    const dir = await makeTmpDir('int');
    const file = InterruptedJob.fileIn(dir);
    const jobs = new InterruptedJob(file);
    await jobs.remember(job(path.join(dir, 'never-made')));
    expect((await jobs.recover())?.resume).toBeUndefined();
    await jobs.remember(job(dir));
    await jobs.forget();
    expect(await jobs.recover()).toBeUndefined();
    await jobs.remember({ ...job(dir), request: { kind: 'analyze', seedUrl: 'https://example.com/' } });
    expect(await jobs.recover()).toBeUndefined();
    await fs.writeFile(file, '{"id":1');
    expect(await jobs.recover()).toBeUndefined();
  });
});
