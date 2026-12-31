import type { Session } from 'electron';
import { withChallengeSolver, type JobPorts } from '../engine';
import type { Settings } from '../shared/settings';
import { createBrowserVerifier } from './browser-verifier';
import { createCapturer } from './capturer';
import { createChallengeSolver } from './challenge-solver';
import { createJobSession } from './job-session';
import { guardLocalNetwork } from './network-guard';
import { createSessionFetch } from './session-fetch';

export interface ElectronPorts {
  ports: JobPorts;
  /** clears the job sessions' cookies and cache */
  dispose(): Promise<void>;
}

/**
 * Wires the engine to Electron for one job: session requests, renderer, challenge solver and browser verifier.
 * `sessions`: reusable sessions (desktop app, already reset); without them each call creates fresh ones (CLI).
 */
export function createElectronPorts(settings: Settings, seedUrl: string, sessions?: { job: Session; verify: Session }): ElectronPorts {
  const jobSession = sessions?.job ?? createJobSession(settings.userAgent || undefined);
  const verifySession = sessions?.verify ?? createJobSession(); // the local copy is checked in a clean session
  const guardSeed = settings.blockLocalNetwork ? seedUrl : undefined;
  guardLocalNetwork(jobSession, guardSeed);
  // the copy's scripts run during the verification too; only its own preview server is local
  let previewOrigin: string | undefined;
  guardLocalNetwork(verifySession, guardSeed, (url) => previewOrigin !== undefined && url.startsWith(`${previewOrigin}/`));
  const verifier = createBrowserVerifier(createCapturer(verifySession, { maxBodyBytes: 0, collectBodies: false }), {
    timeoutMs: settings.renderTimeoutMs,
    networkIdleMs: settings.networkIdleMs,
    concurrency: settings.renderConcurrency,
  });
  const solver = createChallengeSolver(jobSession, settings.challengeTimeoutMs);
  return {
    ports: {
      fetchImpl: createSessionFetch(jobSession),
      capturer: createCapturer(jobSession, { maxBodyBytes: settings.memoryBodyLimitBytes }),
      verifier: {
        verify: (baseUrl, pages, signal) => {
          previewOrigin = new URL(baseUrl).origin;
          return verifier.verify(baseUrl, pages, signal);
        },
      },
      decorateFetcher: (fetcher, signal) => withChallengeSolver(fetcher, solver, signal),
    },
    dispose: async () => {
      await Promise.allSettled([jobSession.clearStorageData(), verifySession.clearStorageData()]);
    },
  };
}
