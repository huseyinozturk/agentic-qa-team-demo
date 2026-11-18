// The service stack: backend + payment service + web preview, started as
// detached children so `stack start` can exit while they keep running.
// State lives in $MOCK_STATE_DIR/stack.json, logs in $MOCK_STATE_DIR/logs/.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ROOT, stateDir } from './lib.ts';

export type StackJson = {
  startedAt: string;
  ports: { be: number; payment: number; web: number };
  pids: { be: number; payment: number; web: number };
};

const bePort = () => Number(process.env.BE_PORT ?? 4010);
const paymentPort = () => Number(process.env.PAYMENT_PORT ?? 4021);
const webPort = () => Number(process.env.WEB_PORT ?? 5173);
const stackFile = () => path.join(stateDir(), 'stack.json');
const logsDir = () => path.join(stateDir(), 'logs');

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

// All three services answer?
async function stackAlive(s: StackJson): Promise<boolean> {
  const ok = await Promise.all([
    up(`http://127.0.0.1:${s.ports.be}/health`),
    up(`http://127.0.0.1:${s.ports.payment}/health`),
    up(`http://127.0.0.1:${s.ports.web}/`),
  ]);
  return ok.every(Boolean);
}

// Start one detached child whose stdout/stderr append to a log file.
function startDetached(cmd: string, args: string[], logFile: string, env: NodeJS.ProcessEnv, cwd = ROOT): ChildProcess {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logFd = fs.openSync(logFile, 'a');
  const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', logFd, logFd] });
  child.unref();
  return child;
}

export async function stackStart(): Promise<number> {
  const existing = readStack();
  if (existing && (await stackAlive(existing))) {
    console.log('stack already up');
    return 0;
  }

  const be = bePort();
  const payment = paymentPort();
  const web = webPort();
  const webDir = path.join(ROOT, 'web');
  const logs = logsDir();
  const beLog = path.join(logs, 'be.log');
  const payLog = path.join(logs, 'payment.log');
  const webLog = path.join(logs, 'web.log');

  // (1) build the web app pointing at this stack's backend
  const build = spawnSync('npm', ['run', 'build', '--silent'], {
    cwd: webDir,
    encoding: 'utf8',
    env: { ...process.env, VITE_API_URL: `http://127.0.0.1:${be}` },
    timeout: 120_000,
  });
  if (build.status !== 0) {
    console.error('web build failed:', (build.stdout ?? '') + (build.stderr ?? ''));
    return 1;
  }

  // (2) start the three services, detached
  const started: { name: keyof StackJson['pids']; child: ChildProcess }[] = [];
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

    const webChild = startDetached(
      process.execPath,
      [path.join('node_modules', 'vite', 'bin', 'vite.js'), 'preview', '--port', String(web), '--strictPort', '--host', '127.0.0.1'],
      webLog,
      { ...process.env },
      webDir,
    );
    started.push({ name: 'web', child: webChild });

    // (3) wait until all three answer (at most 90 s)
    const deadline = Date.now() + 90_000;
    let ready = false;
    while (Date.now() < deadline) {
      ready =
        (await up(`http://127.0.0.1:${be}/health`)) &&
        (await up(`http://127.0.0.1:${payment}/health`)) &&
        (await up(`http://127.0.0.1:${web}/`));
      if (ready) break;
      if (started.some((s) => s.child.exitCode !== null)) break; // a child died: stop waiting
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!ready) throw new Error('one or more services did not answer within 90 s');

    // (4) record the stack
    const stack: StackJson = {
      startedAt: new Date().toISOString(),
      ports: { be, payment, web },
      pids: { be: beChild.pid!, payment: payChild.pid!, web: webChild.pid! },
    };
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(stackFile(), JSON.stringify(stack, null, 2) + '\n');
    console.log(`stack up: be=${be} payment=${payment} web=${web}`);
    return 0;
  } catch (e) {
    // stop what was started, print the last 20 lines of each log, exit 1
    for (const s of started) {
      try {
        if (s.child.pid) process.kill(s.child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    console.error(`stack start failed: ${(e as Error).message}`);
    for (const [name, log] of [['be', beLog], ['payment', payLog], ['web', webLog]] as const) {
      if (!fs.existsSync(log)) continue;
      const tail = fs.readFileSync(log, 'utf8').split('\n').slice(-20).join('\n');
      if (tail.trim()) console.error(`--- last lines of ${name} log (${log}):\n${tail}`);
    }
    return 1;
  }
}

export async function stackStatus(): Promise<number> {
  const s = readStack();
  if (!s) {
    console.log(JSON.stringify({ running: false, ports: {}, pids: {} }));
    return 0;
  }
  const running = await stackAlive(s);
  console.log(JSON.stringify({ running, ports: s.ports, pids: s.pids }));
  return 0;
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
  fs.rmSync(stackFile(), { force: true });
  console.log('stack stopped');
  return 0;
}
