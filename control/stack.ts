// The service stack: backend + payment + sellers + web preview, started as
// detached children so `stack start` can exit while they keep running.
// After all services are healthy it applies the active scenario's integration
// modes (payment, sellers, shipping) and then runs the catalog sync, in that
// order: the modes shape the feed the sync imports.
// State lives in $MOCK_STATE_DIR/stack.json, logs in $MOCK_STATE_DIR/logs/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ROOT, portInUse, stateDir } from './lib.ts';
import { readState } from './lib.ts';
import { loadScenario } from './scenario.ts';
import { checkBundleApi, fetchServedBundle, normalizeOrigin, readDistBundle } from './web-bundle.ts';

export type StackJson = {
  startedAt: string;
  ports: { be: number; payment: number; sellers: number; shipping: number; web: number };
  pids: { be: number; payment: number; sellers: number; shipping: number; web: number };
  /** This stack's own web build. A record without it predates per-stack builds. */
  web?: { distDir: string; apiUrl: string; bundleHash: string };
};

export type IntegrationModesBlock =
  | { payment?: { mode?: string }; sellers?: { mode?: string }; shipping?: { mode?: string }; [key: string]: unknown }
  | undefined;

type IntegrationPorts = Pick<StackJson['ports'], 'payment' | 'sellers' | 'shipping'>;

const bePort = () => Number(process.env.BE_PORT ?? 4010);
const paymentPort = () => Number(process.env.PAYMENT_PORT ?? 4021);
const sellersPort = () => Number(process.env.SELLERS_PORT ?? 4022);
const shippingPort = () => Number(process.env.SHIPPING_PORT ?? 4023);
const webPort = () => Number(process.env.WEB_PORT ?? 5173);
const stackFile = () => path.join(stateDir(), 'stack.json');
const logsDir = () => path.join(stateDir(), 'logs');
// Each stack builds into its own state folder: a shared web/dist would let a
// second stack repoint the first stack's served bundle at its own backend.
const webDistPath = () => path.join(stateDir(), 'web-dist');

const up = async (url: string): Promise<boolean> => {
  try {
    return (await fetch(url)).ok;
  } catch {
    return false;
  }
};

function readStack(): StackJson | null {
  try {
    return JSON.parse(fs.readFileSync(stackFile(), 'utf8')) as StackJson;
  } catch {
    return null;
  }
}

// All five services answer?
async function stackAlive(s: StackJson): Promise<boolean> {
  const ok = await Promise.all([
    up(`http://127.0.0.1:${s.ports.be}/health`),
    up(`http://127.0.0.1:${s.ports.payment}/health`),
    up(`http://127.0.0.1:${s.ports.sellers}/health`),
    up(`http://127.0.0.1:${s.ports.shipping}/health`),
    up(`http://127.0.0.1:${s.ports.web}/`),
  ]);
  return ok.every(Boolean);
}

// Set one integration's mode on the running service. A service that cannot be
// reached keeps its current mode: this is not fatal.
async function setIntegrationMode(name: 'payment' | 'sellers' | 'shipping', url: string, mode: string): Promise<void> {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
    if (res.ok) console.log(`${name} mode: ${mode}`);
  } catch {
    // a mode that cannot be set is not fatal: the service keeps its current mode
  }
}

// The scenario's integration modes on the three services, one printed line per
// mode set. `stack start` and `scenario apply` on a running stack share this.
export async function applyIntegrationModes(ports: IntegrationPorts, integrations: IntegrationModesBlock): Promise<void> {
  await setIntegrationMode('payment', `http://127.0.0.1:${ports.payment}/admin/mode`, integrations?.payment?.mode ?? 'none');
  await setIntegrationMode('sellers', `http://127.0.0.1:${ports.sellers}/admin/mode`, integrations?.sellers?.mode ?? 'none');
  await setIntegrationMode('shipping', `http://127.0.0.1:${ports.shipping}/admin/mode`, integrations?.shipping?.mode ?? 'none');
}

// The catalog sync waits for its answer; a refused or failed sync is not fatal.
export async function syncCatalog(be: number): Promise<void> {
  try {
    const res = await fetch(`http://127.0.0.1:${be}/admin/sync`, { method: 'POST' });
    const body = (await res.json()) as { error?: string; imported?: number; updated?: number; skipped?: number };
    if (res.status === 200) console.log(`catalog sync: imported ${body.imported ?? 0}, updated ${body.updated ?? 0}, skipped ${body.skipped ?? 0}`);
    else console.log(`catalog sync: ${body.error ?? res.status}`);
  } catch {
    console.log('catalog sync: sellers_unavailable');
  }
}

// Apply the active scenario's integration modes and sync the catalog on a
// running stack, exactly as `stack start` does after its services are healthy.
// Returns false when no stack is running (the caller only resets a bare backend).
export async function applyScenarioToRunningStack(): Promise<boolean> {
  const s = readStack();
  if (!s || !(await stackAlive(s))) return false;
  try {
    const r = await fetch(`http://127.0.0.1:${s.ports.be}/admin/reset`, { method: 'POST', signal: AbortSignal.timeout(1500) });
    if (r.ok) console.log('running backend reloaded the scenario');
  } catch {
    /* no backend running (or it did not answer): nothing to reload */
  }
  const state = readState();
  const integrations = state.scenario ? loadScenario(state.scenario).sc.integrations : undefined;
  await applyIntegrationModes(s.ports, integrations);
  await syncCatalog(s.ports.be);
  return true;
}

// Start one detached child whose stdout/stderr append to a log file.
function startDetached(cmd: string, args: string[], logFile: string, env: NodeJS.ProcessEnv, cwd = ROOT): ChildProcess {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logFd = fs.openSync(logFile, 'a');
  const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', logFd, logFd] });
  child.unref();
  return child;
}

type StartedService = { name: keyof StackJson['pids']; child: ChildProcess };

/** The services whose process has ended: whatever answers on their port is not this stack. */
export function endedServices(started: readonly StartedService[]): string[] {
  return started.filter(({ child }) => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return true;
    try {
      process.kill(child.pid, 0);
      return false;
    } catch {
      return true;
    }
  }).map(({ name }) => name);
}

const PORT_ENV: Array<[string, keyof StackJson['ports']]> = [
  ['BE_PORT', 'be'],
  ['PAYMENT_PORT', 'payment'],
  ['SELLERS_PORT', 'sellers'],
  ['SHIPPING_PORT', 'shipping'],
  ['WEB_PORT', 'web'],
];

type WebState = {
  status: 'ok' | 'legacy' | 'unreadable' | 'drifted' | 'wrong_api';
  apiUrl: string;
  expectedHash: string | null;
  servedHash: string | null;
  found: string[];
  detail?: string;
};

// In a split deployment the web app naming its own origin is not an API address.
const apiCandidates = (origins: string[], webUrl: string): string[] =>
  origins.filter((origin) => origin !== normalizeOrigin(webUrl));

// What the running stack's web server serves now, against what it was built as.
async function webBundleState(s: StackJson): Promise<WebState> {
  const apiUrl = `http://127.0.0.1:${s.ports.be}`;
  const webUrl = `http://127.0.0.1:${s.ports.web}`;
  const served = await fetchServedBundle(webUrl);
  const base = { apiUrl, expectedHash: s.web?.bundleHash ?? null, servedHash: served.bundleHash, found: served.origins };
  if (!s.web) return { ...base, status: 'legacy', detail: 'stack.json records no web build (started by an older version)' };
  if (!served.ok) return { ...base, status: 'unreadable', detail: served.error };
  if (checkBundleApi(apiCandidates(served.origins, webUrl), apiUrl, 'embedded-origin').status !== 'ok') {
    return { ...base, status: 'wrong_api' };
  }
  if (served.bundleHash !== s.web.bundleHash) return { ...base, status: 'drifted' };
  return { ...base, status: 'ok' };
}

const bundleDiagnostics = (state: {
  apiUrl: string;
  expectedHash: string | null;
  servedHash: string | null;
  found: string[];
  detail?: string;
}): string =>
  [
    ...(state.detail ? [`  ${state.detail}`] : []),
    `  expected API URL: ${state.apiUrl}`,
    `  found API URL(s): ${state.found.join(', ') || 'none'}`,
    `  expected bundle hash: ${state.expectedHash ?? 'none recorded'}`,
    `  served bundle hash:   ${state.servedHash ?? 'unavailable'}`,
  ].join('\n');

// A running stack is only "already up" when it is the stack that was asked for
// and it still serves its own build, pointed at its own backend.
async function verifyRunningStack(s: StackJson): Promise<number> {
  const conflicts = PORT_ENV.filter(([name, key]) => process.env[name] && Number(process.env[name]) !== s.ports[key]).map(
    ([name, key]) => `  ${name}: requested ${process.env[name]}, running stack uses ${s.ports[key]}`,
  );
  if (conflicts.length > 0) {
    console.error(`stack already running on other ports:\n${conflicts.join('\n')}\nRun \`stack stop\` then \`stack start\`.`);
    return 1;
  }
  const state = await webBundleState(s);
  if (state.status !== 'ok') {
    console.error(`running stack failed the web bundle check (${state.status}):\n${bundleDiagnostics(state)}\nRun \`stack stop\` then \`stack start\`.`);
    return 1;
  }
  console.log('stack already up');
  return 0;
}

export async function stackStart(): Promise<number> {
  const existing = readStack();
  if (existing && (await stackAlive(existing))) return verifyRunningStack(existing);

  const be = bePort();
  const payment = paymentPort();
  const sellers = sellersPort();
  const shipping = shippingPort();
  const web = webPort();
  const webDir = path.join(ROOT, 'web');
  const logs = logsDir();
  const beLog = path.join(logs, 'be.log');
  const payLog = path.join(logs, 'payment.log');
  const sellersLog = path.join(logs, 'sellers.log');
  const shippingLog = path.join(logs, 'shipping.log');
  const webLog = path.join(logs, 'web.log');

  // A server that already holds one of the ports would answer the health checks
  // below in the place of a service that could not start. Asked before the build,
  // so a refused start changes nothing.
  const ports = { be, payment, sellers, shipping, web };
  const taken: string[] = [];
  for (const [name, key] of PORT_ENV) if (await portInUse(ports[key])) taken.push(`${name}=${ports[key]}`);
  if (taken.length > 0) {
    console.error(`stack start refused: port(s) already in use: ${taken.join(', ')}\nStop what runs there (\`stack stop\` for a stack of this state folder) or choose other ports.`);
    return 1;
  }

  // (1) build the web app pointing at this stack's backend, into this stack's own folder
  const webDistDir = webDistPath();
  const apiUrl = `http://127.0.0.1:${be}`;
  const vite = path.join('node_modules', 'vite', 'bin', 'vite.js');
  const build = spawnSync(process.execPath, [vite, 'build', '--outDir', webDistDir, '--emptyOutDir', '--logLevel', 'warn'], {
    cwd: webDir,
    encoding: 'utf8',
    env: { ...process.env, VITE_API_URL: apiUrl },
    timeout: 120_000,
  });
  if (build.status !== 0) {
    console.error('web build failed:', (build.stdout ?? '') + (build.stderr ?? ''));
    return 1;
  }

  // (2) start the five services, detached
  const started: StartedService[] = [];
  const killStarted = (): void => {
    for (const s of started) {
      try {
        if (s.child.pid) process.kill(s.child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  };
  const assertOwnServices = (): void => {
    const ended = endedServices(started);
    if (ended.length > 0) throw new Error(`service(s) ended during the start: ${ended.join(', ')}; what answers on their ports is another process`);
  };
  // The services outlive this process, and until stack.json is written only this
  // process knows them: an interrupted start has to take them down itself.
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const onSignal = (signal: NodeJS.Signals): void => {
    killStarted();
    process.exit(128 + os.constants.signals[signal]);
  };
  for (const signal of signals) process.on(signal, onSignal);
  try {
    const beChild = startDetached(
      process.execPath,
      ['be/server.ts'],
      beLog,
      {
        ...process.env,
        PORT: String(be),
        BE_DB: path.join(stateDir(), 'be.sqlite'),
        PAYMENT_URL: `http://127.0.0.1:${payment}`,
        SELLERS_URL: `http://127.0.0.1:${sellers}`,
        SHIPPING_URL: `http://127.0.0.1:${shipping}`,
      },
    );
    started.push({ name: 'be', child: beChild });

    const payChild = startDetached(
      process.execPath,
      ['integrations/payment/server.ts'],
      payLog,
      {
        ...process.env,
        PORT: String(payment),
        PAYMENT_WEBHOOK_URL: `http://127.0.0.1:${be}/webhooks/payment`,
      },
    );
    started.push({ name: 'payment', child: payChild });

    const sellersChild = startDetached(
      process.execPath,
      ['integrations/sellers/server.ts'],
      sellersLog,
      { ...process.env, PORT: String(sellers) },
    );
    started.push({ name: 'sellers', child: sellersChild });

    const shippingChild = startDetached(
      process.execPath,
      ['integrations/shipping/server.ts'],
      shippingLog,
      { ...process.env, PORT: String(shipping) },
    );
    started.push({ name: 'shipping', child: shippingChild });

    const webChild = startDetached(
      process.execPath,
      [vite, 'preview', '--outDir', webDistDir, '--port', String(web), '--strictPort', '--host', '127.0.0.1'],
      webLog,
      { ...process.env },
      webDir,
    );
    started.push({ name: 'web', child: webChild });

    // (3) wait until all five answer (at most 90 s)
    const deadline = Date.now() + 90_000;
    let ready = false;
    while (Date.now() < deadline) {
      ready =
        (await up(`http://127.0.0.1:${be}/health`)) &&
        (await up(`http://127.0.0.1:${payment}/health`)) &&
        (await up(`http://127.0.0.1:${sellers}/health`)) &&
        (await up(`http://127.0.0.1:${shipping}/health`)) &&
        (await up(`http://127.0.0.1:${web}/`));
      if (ready) break;
      if (endedServices(started).length > 0) break; // a child died: stop waiting
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) throw new Error('one or more services did not answer within 90 s');
    assertOwnServices();

    // The web port must serve exactly the build made above, pointed at this backend.
    const disk = readDistBundle(webDistDir);
    const webUrl = `http://127.0.0.1:${web}`;
    const served = await fetchServedBundle(webUrl);
    if (
      !disk.ok ||
      !served.ok ||
      served.bundleHash !== disk.bundleHash ||
      checkBundleApi(apiCandidates(served.origins, webUrl), apiUrl, 'embedded-origin').status !== 'ok'
    ) {
      const detail = disk.error ?? served.error;
      throw new Error(
        `web bundle check failed:\n${bundleDiagnostics({
          apiUrl,
          expectedHash: disk.bundleHash,
          servedHash: served.bundleHash,
          found: served.origins,
          ...(detail ? { detail } : {}),
        })}`,
      );
    }

    // (4) apply the active scenario's integration modes, then run the catalog sync
    const state = readState();
    const integrations = state.scenario ? loadScenario(state.scenario).sc.integrations : undefined;
    await applyIntegrationModes({ payment, sellers, shipping }, integrations);
    await syncCatalog(be);

    // (5) record the stack
    assertOwnServices(); // asked again: a service that lost its port may need a moment to end
    const stack: StackJson = {
      startedAt: new Date().toISOString(),
      ports,
      pids: { be: beChild.pid!, payment: payChild.pid!, sellers: sellersChild.pid!, shipping: shippingChild.pid!, web: webChild.pid! },
      web: { distDir: webDistDir, apiUrl, bundleHash: served.bundleHash! },
    };
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(stackFile(), JSON.stringify(stack, null, 2) + '\n');
    console.log(`stack up: be=${be} payment=${payment} sellers=${sellers} shipping=${shipping} web=${web}`);
    return 0;
  } catch (e) {
    // stop what was started, print the last 20 lines of each log, exit 1
    killStarted();
    console.error(`stack start failed: ${(e as Error).message}`);
    for (const [name, log] of [['be', beLog], ['payment', payLog], ['sellers', sellersLog], ['shipping', shippingLog], ['web', webLog]] as const) {
      if (!fs.existsSync(log)) continue;
      const tail = fs.readFileSync(log, 'utf8').split('\n').slice(-20).join('\n');
      if (tail.trim()) console.error(`--- last lines of ${name} log (${log}):\n${tail}`);
    }
    return 1;
  } finally {
    for (const signal of signals) process.removeListener(signal, onSignal);
  }
}

export async function stackStatus(): Promise<number> {
  const s = readStack();
  if (!s) {
    console.log(JSON.stringify({ running: false, ports: {}, pids: {} }));
    return 0;
  }
  const running = await stackAlive(s);
  if (!running) {
    console.log(JSON.stringify({ running, ports: s.ports, pids: s.pids }));
    return 0;
  }
  const state = await webBundleState(s);
  const web = {
    status: state.status,
    apiUrl: state.apiUrl,
    foundApiUrls: state.found,
    expectedBundleHash: state.expectedHash,
    servedBundleHash: state.servedHash,
  };
  console.log(JSON.stringify({ running, ports: s.ports, pids: s.pids, web }));
  return 0;
}

// Delete a stack's web build only when it really lives inside the state folder:
// the path comes from stack.json, which anything may have edited.
function removeWebDist(distDir: unknown): void {
  if (typeof distDir !== 'string' || !fs.existsSync(distDir)) return;
  if (fs.lstatSync(distDir).isSymbolicLink()) {
    console.error(`not removing web build that is a symbolic link: ${distDir}`);
    return;
  }
  const relative = path.relative(fs.realpathSync(stateDir()), fs.realpathSync(distDir));
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    console.error(`not removing web build outside the state folder: ${distDir}`);
    return;
  }
  fs.rmSync(distDir, { recursive: true, force: true });
}

export async function stackStop(): Promise<number> {
  const s = readStack();
  if (!s) {
    console.log('stack not running');
    return 0; // stopping a stopped stack must not fail
  }
  for (const pid of Object.values(s.pids)) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
  // SIGKILL after 3 s for whatever is still alive
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const alive = Object.values(s.pids).filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (!alive.length) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  for (const pid of Object.values(s.pids)) {
    try {
      process.kill(pid, 0) && process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  removeWebDist(s.web?.distDir);
  fs.rmSync(stackFile(), { force: true });
  console.log('stack stopped');
  return 0;
}
