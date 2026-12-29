// The capture the atlas uses in a real run: the signed-in `aria_snapshot` of the
// broker, with its sandbox, egress check and scrubbing. Apart from atlas.ts, so
// that planning and comparing pages start no browser code.
import path from 'node:path';
import { ROOT } from '../../../control/lib.ts';
import { runAriaWorker } from '../../broker/aria.ts';
import type { TargetProfile } from '../../profile.ts';
import type { AtlasCapture } from './atlas.ts';
import { isPlainObject } from './shared.ts';

export type AriaCaptureOptions = {
  workspaceDir: string;
  controlDir?: string;
  webUrl?: string;
  apiUrl?: string;
  allowRemoteTarget?: boolean;
  jobTmpRoot?: string;
};

/** Opens a route as an actor of the profile, or as a visitor, and throws the reason when that fails. */
export function ariaSnapshotCapture(profile: TargetProfile, opts: AriaCaptureOptions): AtlasCapture {
  const { jobTmpRoot, ...job } = opts;
  const worker = path.join(ROOT, 'v2', 'broker', 'aria-worker.ts');
  return async ({ actor, route }, { closer }) => {
    const answer = await runAriaWorker(
      { jobId: 'stage5-atlas', role: 'automation-web', allowedTools: ['aria_snapshot'], ...job, profile },
      worker,
      JSON.stringify(actor === null ? { as: 'guest', route } : { actor, route }),
      { closerLook: closer, ...(jobTmpRoot === undefined ? {} : { jobTmpRoot }) },
    );
    if (!isPlainObject(answer) || answer.__toolError !== undefined || typeof answer.snapshot !== 'string') {
      throw new Error(isPlainObject(answer) && answer.__toolError !== undefined ? String(answer.__toolError) : 'aria_snapshot returned no page');
    }
    return {
      snapshot: answer.snapshot,
      ...(typeof answer.final_url === 'string' ? { final_url: answer.final_url } : {}),
      // Test ids with their roles, fields, the page on a phone and overlays. The atlas checks every entry itself.
      ...(isPlainObject(answer.look) ? { look: answer.look } : {}),
    };
  };
}
