import { resumeRequest, runJob, type JobEvent, type JobResult } from '../engine';
import { resolveSettings } from '../shared/settings';
import type { CliArgs } from './cli';
import { createElectronPorts } from './ports';

export const RESULT_PREFIX = 'TRAWLER_RESULT ';

const writeLine = (stream: NodeJS.WriteStream, line: string): Promise<void> =>
  new Promise((resolve) => stream.write(`${line}\n`, () => resolve()));

/**
 * Runs one job headlessly. Progress events go to stderr as JSON lines; the final JobResult goes to stdout on one
 * line prefixed with "TRAWLER_RESULT ". Exit code: 0 done / done_with_errors, 1 failed, 2 cancelled.
 */
export async function runCli(args: CliArgs): Promise<number> {
  const finish = async (result: JobResult): Promise<number> => {
    await writeLine(process.stdout, `${RESULT_PREFIX}${JSON.stringify(result)}`);
    return result.status === 'failed' ? 1 : result.status === 'cancelled' ? 2 : 0;
  };
  let resumed: Awaited<ReturnType<typeof resumeRequest>> | undefined;
  if (args.resume) {
    try {
      resumed = await resumeRequest(args.out!);
    } catch (err) {
      const counters = { pagesDone: 0, pagesQueued: 0, assetsDone: 0, assetsQueued: 0, bytes: 0, errors: 0 };
      return finish({ kind: 'download', status: 'failed', mode: 'static', counters, warnings: [], error: (err as Error).message });
    }
  }
  const seedUrl = resumed?.seedUrl ?? args.url;
  const { settings, warnings } = resumed ? { settings: resumed.settings, warnings: [] } : resolveSettings({ ...(args.settings ?? {}), ...(args.mode ? { mode: args.mode } : {}) });
  for (const w of warnings) await writeLine(process.stderr, `warning: ${w}`);

  const abort = new AbortController();
  process.once('SIGINT', () => abort.abort());
  const electron = await createElectronPorts(settings, seedUrl);
  try {
    const result = await runJob(
      {
        kind: args.kind,
        seedUrl,
        ...(args.out ? { outputDir: args.out } : {}),
        settings,
        ...(args.policy ? { folderPolicy: args.policy } : {}),
        ...(resumed ? { resumeId: resumed.resumeId } : {}),
      },
      electron.ports,
      { signal: abort.signal, emit: (event: JobEvent) => void process.stderr.write(`${JSON.stringify(event)}\n`) },
    );
    return await finish(result);
  } finally {
    await electron.dispose();
  }
}
