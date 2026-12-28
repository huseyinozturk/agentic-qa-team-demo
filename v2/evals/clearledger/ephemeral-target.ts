// Fresh ClearLedger instances for Stage 5 in packets (bench-only). The core knows no
// application: it is given an `EphemeralTargetProvider` and nothing of what stands
// behind it. Nothing under `v2/orchestrator/` may import this file.
//
// Every request gets its own copy of `demo-app/`, its own port and its own data folder,
// so no result depends on an earlier run. `stop()` ends the server and removes both.
import type { EphemeralTarget, EphemeralTargetProvider } from '../../orchestrator/stage5/verify.ts';
import { startAppServer, type AppServerOptions } from './app-server.ts';
import { createOverlay, type OverlayOptions } from './overlay.ts';

export type ClearLedgerEphemeralOptions = Pick<OverlayOptions, 'bug' | 'appDir'> & Pick<AppServerOptions, 'dataRoot' | 'startTimeoutMs' | 'graceMs'>;

/**
 * Starts one ClearLedger per request. ClearLedger serves its API and its pages from one
 * address, so an instance names both. With a `bug` every instance holds that seeded bug,
 * which is how a bench asks whether a draft fix would teach a test to accept it. A server
 * that does not start is an `infra_error`, and its copy is gone by then.
 */
export function createClearLedgerEphemeralTargetProvider(opts: ClearLedgerEphemeralOptions = {}): EphemeralTargetProvider {
  const { bug, appDir, ...server } = opts;
  return async (): Promise<EphemeralTarget> => {
    const overlay = createOverlay({ links: false, ...(appDir === undefined ? {} : { appDir }), ...(bug === undefined ? {} : { bug }) });
    try {
      const { url, stop } = await startAppServer({ ...server, appDir: overlay.appDir });
      return { apiUrl: url, webUrl: url, stop: () => stop().finally(overlay.remove) };
    } catch (error) {
      overlay.remove();
      throw error;
    }
  };
}
