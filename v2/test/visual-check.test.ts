// Standalone, design-driven visual testing, Step 1 (capture and three
// zero-token sanity checks; docs/adr/visual-human-eye-testing.md). Every test
// is deterministic: the capture is injected, so no browser starts and no
// model is called, and every PNG is generated at runtime (none is committed).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../../control/lib.ts';
import { main, type CliDeps } from '../cli.ts';
import { EXIT_CODES } from '../exit-codes.ts';
import { controlDirFor } from '../orchestrator/workspace.ts';
import { archivableFileBytes, snapshotPreAudit } from '../orchestrator/archive.ts';
import type { AdapterRegistry } from '../adapters/index.ts';
import type { EngineOptions, EngineOutcome } from '../orchestrator/engine.ts';
import type { DecisionItem } from '../schemas.ts';
import {
  DEFAULT_OVERFLOW_TOLERANCE_PX,
  MAX_PNG_BYTES,
  MAX_SCREENS,
  MAX_SCREENS_JSON_BYTES,
  MAX_TELEMETRY_ELEMENTS,
  VISUAL_EVIDENCE_DIR,
  VISUAL_REPORT_JSON,
  VISUAL_REPORT_MD,
  VisualCheckError,
  combineVisualExitCode,
  escapeMarkdownText,
  evaluateSanityChecks,
  inspectPng,
  loadVisualRefs,
  markdownCode,
  parseSanityTelemetry,
  renderVisualReportMarkdown,
  resolveScreenUrl,
  resolveVisualReportOutPath,
  resolveVisualWebUrl,
  runVisualCheck,
  sanitizeImageSource,
  validateScreensConfig,
  visualPostStepDecision,
  type CaptureRequest,
  type CaptureScreenFn,
  type RunVisualCheckOptions,
  type VisualCheckReport,
} from '../visual-check.ts';

// ---------------------------------------------------------------- fixtures

const WEB = 'http://127.0.0.1:5173';
const FIXED_NOW = () => new Date('2026-12-17T10:00:00.000Z');

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** A minimal valid RGB PNG, built at runtime. */
function makePng(width: number, height: number, opts: { text?: string; seed?: number } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height, opts.seed ?? 0);
  for (let row = 0; row < height; row += 1) raw[row * (width * 3 + 1)] = 0; // filter byte
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    ...(opts.text !== undefined ? [pngChunk('tEXt', Buffer.from(`Comment\0${opts.text}`, 'latin1'))] : []),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function cleanTelemetry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    images: [{ width: 120, height: 80, hidden: false, current_src: `${WEB}/img/logo.png`, complete: true, natural_width: 120 }],
    media: [{ tag: 'img', width: 120, height: 80, hidden: false, empty: false }],
    scroll_width: 1280,
    client_width: 1280,
    visible_text_length: 240,
    root_element_count: 4,
    ...overrides,
  };
}

const image = (overrides: Record<string, unknown> = {}) => ({
  width: 50,
  height: 50,
  hidden: false,
  current_src: `${WEB}/img/missing.png`,
  complete: true,
  natural_width: 0,
  ...overrides,
});

const media = (overrides: Record<string, unknown> = {}) => ({ tag: 'canvas', width: 300, height: 150, hidden: false, empty: false, ...overrides });

type Screen = Record<string, unknown>;

const SMALL = { width: 320, height: 240 };

function screen(id: string, overrides: Screen = {}): Screen {
  return { screen_id: id, route: `/#/${id}`, design_ref: `${id}.png`, viewport: SMALL, ...overrides };
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

/** A workspace outside the repository; with screens, also inputs/visual-refs/ and design PNGs. */
function makeWorkspace(screens: Screen[] | null = null, prefix = 'v2-visual-'): { root: string; ws: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const ws = path.join(root, 'ws');
  fs.mkdirSync(path.join(ws, 'work', 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'work', 'evidence', 'cart-001.json'), '{"functional":true}\n');
  if (screens) {
    const refs = path.join(ws, 'inputs', 'visual-refs');
    fs.mkdirSync(refs, { recursive: true });
    for (const entry of screens) {
      const ref = String(entry.design_ref);
      if (ref.includes('..') || path.isAbsolute(ref)) continue;
      fs.mkdirSync(path.dirname(path.join(refs, ref)), { recursive: true });
      if (!fs.existsSync(path.join(refs, ref))) fs.writeFileSync(path.join(refs, ref), makePng(64, 48, { seed: 7 }));
    }
    writeJson(path.join(refs, 'screens.json'), { schema_version: 1, screens });
  }
  return { root, ws };
}

function cleanup(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
}

type FakeCaptureOptions = {
  calls?: CaptureRequest[];
  telemetry?: (request: CaptureRequest) => unknown;
  finalUrl?: (request: CaptureRequest) => string;
  write?: (request: CaptureRequest) => void;
  masks?: (request: CaptureRequest) => unknown;
  throwFor?: string;
};

function fakeCapture(opts: FakeCaptureOptions = {}): CaptureScreenFn {
  return async (request) => {
    opts.calls?.push(request);
    if (opts.throwFor === request.screen.screen_id) throw new Error('browser crashed');
    if (opts.write) opts.write(request);
    else fs.writeFileSync(request.screenshotPath, makePng(request.screen.viewport.width, request.screen.viewport.height, { seed: 3 }));
    return {
      final_url: opts.finalUrl ? opts.finalUrl(request) : request.targetUrl,
      telemetry: opts.telemetry ? opts.telemetry(request) : cleanTelemetry({ scroll_width: request.screen.viewport.width, client_width: request.screen.viewport.width }),
      masks_applied: opts.masks ? opts.masks(request) : request.screen.mask_selectors.map((selector) => ({ selector, matched: 1 })),
    };
  };
}

function check(ws: string, opts: Partial<RunVisualCheckOptions> & FakeCaptureOptions = {}) {
  const { calls, telemetry, finalUrl, write, masks, throwFor, ...rest } = opts;
  return runVisualCheck({
    workspaceDir: ws,
    webUrl: WEB,
    now: FIXED_NOW,
    captureScreen: fakeCapture({ calls, telemetry, finalUrl, write, masks, throwFor }),
    ...rest,
  });
}

function evidenceFiles(ws: string): string[] {
  const dir = path.join(ws, VISUAL_EVIDENCE_DIR);
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

function readReport(ws: string): VisualCheckReport {
  return JSON.parse(fs.readFileSync(path.join(ws, VISUAL_REPORT_JSON), 'utf8')) as VisualCheckReport;
}

const sha = (bytes: Buffer): string => crypto.createHash('sha256').update(bytes).digest('hex');

async function captureMain(argv: string[], deps: CliDeps = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args: unknown[]) => { out.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { err.push(args.map(String).join(' ')); };
  try {
    const code = await main(argv, deps);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

/** CLI deps whose visual check is the real flow with an injected capture. */
function visualDeps(capture: FakeCaptureOptions = {}, calls: RunVisualCheckOptions[] = []): CliDeps {
  return {
    runVisualCheck: (opts) => {
      calls.push(opts);
      return runVisualCheck({ webUrl: WEB, now: FIXED_NOW, ...opts, captureScreen: fakeCapture(capture) });
    },
  };
}

// ---------------------------------------------------------------- PNG

test('inspectPng accepts a complete PNG and refuses malformed or oversize bytes', () => {
  const png = makePng(40, 30);
  const info = inspectPng(png, 'probe');
  assert.deepEqual({ width: info.width, height: info.height, bytes: info.bytes }, { width: 40, height: 30, bytes: png.length });
  assert.equal(info.sha256, sha(png));

  const mutate = (fn: (copy: Buffer) => Buffer | void): Buffer => {
    const copy = Buffer.from(png);
    return (fn(copy) as Buffer | undefined) ?? copy;
  };
  const refused: Array<[string, Buffer, RegExp]> = [
    ['empty', Buffer.alloc(0), /too small/],
    ['jpeg magic', mutate((c) => { c[0] = 0xff; c[1] = 0xd8; }), /bad signature/],
    ['text file', Buffer.from('not a png at all, just some text padding padding padding'), /bad signature/],
    ['IHDR not first', mutate((c) => { c.write('IDAT', 12, 'latin1'); }), /13-byte IHDR/],
    ['IHDR wrong length', mutate((c) => { c.writeUInt32BE(12, 8); }), /13-byte IHDR/],
    ['zero width', makePngWithIhdr(0, 30), /dimensions/],
    ['too tall', makePngWithIhdr(10, 10_001), /dimensions/],
    ['bad color type', mutate((c) => { c[25] = 5; }), /color type/],
    ['bad bit depth', mutate((c) => { c[24] = 3; }), /bit depth/],
    ['bad interlace', makePngWithIhdr(10, 10, { interlace: 2 }), /interlace/],
    ['CRC mismatch', mutate((c) => { c[29] ^= 0xff; }), /CRC mismatch/],
    ['truncated', png.subarray(0, png.length - 4), /IEND/],
    ['trailing data', Buffer.concat([png, Buffer.from('trailer')]), /IEND/],
  ];
  for (const [label, bytes, pattern] of refused) {
    assert.throws(() => inspectPng(bytes, label), (error: Error) => error instanceof VisualCheckError && pattern.test(error.message), label);
  }
  assert.throws(() => inspectPng(png, 'capped', { maxBytes: png.length - 1 }), /byte limit/);
});

function makePngWithIhdr(width: number, height: number, opts: { interlace?: number } = {}): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  ihdr[12] = opts.interlace ?? 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.alloc(1))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------- screens.json schema

test('validateScreensConfig applies defaults and accepts a full entry', () => {
  const [minimal, full] = validateScreensConfig({
    schema_version: 1,
    screens: [
      { screen_id: 'home', route: '/', design_ref: 'home.png' },
      {
        screen_id: 'cart-2',
        route: '/#/cart?step=2',
        design_ref: 'flows/Cart.PNG',
        viewport: { width: 390, height: 844 },
        mask_selectors: ['[data-testid="order-id"]', ' .clock '],
        title: 'Cart, step 2',
      },
    ],
  });
  assert.deepEqual(minimal, {
    screen_id: 'home',
    route: '/',
    design_ref: 'home.png',
    viewport: { width: 1280, height: 800 },
    mask_selectors: [],
    title: null,
  });
  assert.deepEqual(full.viewport, { width: 390, height: 844 });
  assert.deepEqual(full.mask_selectors, ['[data-testid="order-id"]', '.clock']);
  assert.equal(full.title, 'Cart, step 2');
  assert.equal(full.design_ref, 'flows/Cart.PNG');
});

test('validateScreensConfig rejects unknown keys, prototype keys and a wrong schema', () => {
  const ok = { screen_id: 'home', route: '/', design_ref: 'home.png' };
  const cases: Array<[string, unknown, RegExp]> = [
    ['array root', [ok], /must be a JSON object/],
    ['unknown top-level key', { schema_version: 1, screens: [ok], extra: true }, /unknown field "extra"/],
    ['schema_version 2', { schema_version: 2, screens: [ok] }, /schema_version must be 1/],
    ['schema_version string', { schema_version: '1', screens: [ok] }, /schema_version must be 1/],
    ['no screens', { schema_version: 1 }, /non-empty array/],
    ['empty screens', { schema_version: 1, screens: [] }, /non-empty array/],
    ['screen not an object', { schema_version: 1, screens: ['home'] }, /must be an object/],
    ['unknown screen key', { schema_version: 1, screens: [{ ...ok, threshold: 0.1 }] }, /unknown field "threshold"/],
    ['unknown viewport key', { schema_version: 1, screens: [{ ...ok, viewport: { width: 400, height: 400, dpr: 2 } }] }, /unknown field "dpr"/],
    ['too many screens', { schema_version: 1, screens: Array.from({ length: MAX_SCREENS + 1 }, (_, i) => ({ ...ok, screen_id: `s-${i}` })) }, /at most/],
    ['duplicate screen id', { schema_version: 1, screens: [ok, { ...ok }] }, /declared twice/],
  ];
  for (const [label, raw, pattern] of cases) {
    assert.throws(() => validateScreensConfig(raw), pattern, label);
  }
  // Prototype keys anywhere (JSON.parse creates them as own properties).
  for (const text of [
    '{"schema_version":1,"screens":[{"screen_id":"home","route":"/","design_ref":"home.png"}],"__proto__":{"x":1}}',
    '{"schema_version":1,"screens":[{"screen_id":"home","route":"/","design_ref":"home.png","constructor":1}]}',
    '{"schema_version":1,"screens":[{"screen_id":"home","route":"/","design_ref":"home.png","viewport":{"width":400,"height":400,"prototype":1}}]}',
  ]) {
    assert.throws(() => validateScreensConfig(JSON.parse(text)), /forbidden prototype key/, text);
  }
});

test('screen ids, routes and design refs fail closed on unsafe values', () => {
  const entry = (overrides: Screen) => ({ schema_version: 1, screens: [{ screen_id: 'home', route: '/', design_ref: 'home.png', ...overrides }] });
  const refused: Array<[Screen, RegExp]> = [
    [{ screen_id: 'Home' }, /kebab-case/],
    [{ screen_id: 'home_page' }, /kebab-case/],
    [{ screen_id: '-home' }, /kebab-case/],
    [{ screen_id: '' }, /kebab-case/],
    [{ screen_id: 'a'.repeat(65) }, /kebab-case/],
    [{ screen_id: 7 }, /kebab-case/],
    [{ route: 'cart' }, /single "\/"/],
    [{ route: '//evil.example.test/x' }, /single "\/"/],
    [{ route: '/redirect?to=http' + '://evil.example.test' }, /protocol or host/],
    [{ route: '/a/../admin' }, /"\.\."/],
    [{ route: '/a/%2e%2e/admin' }, /encoded/],
    [{ route: '/a%2Fb' }, /encoded/],
    [{ route: '/a\\b' }, /backslash/],
    [{ route: '/cart\nX-Injected: 1' }, /single line/],
    [{ route: '/cart\u0007' }, /single line/],
    [{ route: '/ca​rt' }, /single line/],
    [{ route: '/my cart' }, /spaces/],
    [{ route: '' }, /must not be empty/],
    [{ route: `/${'a'.repeat(2048)}` }, /at most/],
    [{ route: 42 }, /must be a string/],
    [{ design_ref: '../secret.png' }, /\[A-Za-z0-9\._-\] segments/],
    [{ design_ref: '/etc/home.png' }, /segments/],
    [{ design_ref: 'a/./home.png' }, /segments/],
    [{ design_ref: '.hidden.png' }, /segments/],
    [{ design_ref: 'a\\home.png' }, /segments/],
    [{ design_ref: 'home.jpg' }, /\.png file/],
    [{ design_ref: 'screens.json' }, /\.png file/],
    [{ design_ref: '' }, /non-empty relative path/],
    [{ design_ref: 'a/b/c/d/e/f/g/h/i.png' }, /segments/],
  ];
  for (const [overrides, pattern] of refused) {
    assert.throws(() => validateScreensConfig(entry(overrides)), pattern, JSON.stringify(overrides));
  }
  assert.equal(validateScreensConfig(entry({ screen_id: 'a'.repeat(64) }))[0].screen_id.length, 64);
  assert.equal(validateScreensConfig(entry({ route: '/#/product/p-1003' }))[0].route, '/#/product/p-1003');
});

test('viewport, mask selectors and title are bounded', () => {
  const entry = (overrides: Screen) => ({ schema_version: 1, screens: [{ screen_id: 'home', route: '/', design_ref: 'home.png', ...overrides }] });
  const refused: Array<[Screen, RegExp]> = [
    [{ viewport: { width: 239, height: 800 } }, /240\.\.4096/],
    [{ viewport: { width: 1280, height: 4097 } }, /240\.\.4096/],
    [{ viewport: { width: 1280.5, height: 800 } }, /integer/],
    [{ viewport: { width: '1280', height: 800 } }, /integer/],
    [{ viewport: { width: 1280 } }, /height must be an integer/],
    [{ viewport: [1280, 800] }, /must be an object/],
    [{ mask_selectors: '.clock' }, /array/],
    [{ mask_selectors: [''] }, /must not be empty/],
    [{ mask_selectors: ['   '] }, /must not be empty/],
    [{ mask_selectors: [3] }, /must be a string/],
    [{ mask_selectors: ['.a >> xpath=//b'] }, /engine chains/],
    [{ mask_selectors: ['.a\n.b'] }, /single line/],
    [{ mask_selectors: ['x'.repeat(513)] }, /at most 512/],
    [{ mask_selectors: Array.from({ length: 33 }, (_, i) => `.m${i}`) }, /at most 32/],
    [{ title: '' }, /must not be empty/],
    [{ title: 'x'.repeat(121) }, /at most 120/],
    [{ title: 'Cart\r\nSecond line' }, /single line/],
    [{ title: 'Cart‮' }, /single line/],
  ];
  for (const [overrides, pattern] of refused) {
    assert.throws(() => validateScreensConfig(entry(overrides)), pattern, JSON.stringify(overrides));
  }
  const bounds = validateScreensConfig(entry({ viewport: { width: 240, height: 4096 }, mask_selectors: Array.from({ length: 32 }, (_, i) => `.m${i}`) }))[0];
  assert.deepEqual(bounds.viewport, { width: 240, height: 4096 });
  assert.equal(bounds.mask_selectors.length, 32);
});

// ---------------------------------------------------------------- loading from a workspace

test('loadVisualRefs skips cleanly when visual references are absent', () => {
  const { root, ws } = makeWorkspace();
  try {
    assert.deepEqual(loadVisualRefs(ws), { status: 'skipped', reason: 'no_visual_refs' }, 'no inputs/');
    fs.mkdirSync(path.join(ws, 'inputs'));
    assert.equal(loadVisualRefs(ws).status, 'skipped', 'inputs/ without visual-refs/');
    fs.mkdirSync(path.join(ws, 'inputs', 'visual-refs'));
    fs.writeFileSync(path.join(ws, 'inputs', 'visual-refs', 'home.png'), makePng(10, 10));
    assert.equal(loadVisualRefs(ws).status, 'skipped', 'visual-refs/ without screens.json');
  } finally {
    cleanup(root);
  }
});

test('loadVisualRefs loads design PNGs with host-computed SHA-256', () => {
  const { root, ws } = makeWorkspace([screen('home'), screen('cart', { design_ref: 'flows/cart.png' })]);
  try {
    const loaded = loadVisualRefs(ws);
    assert.equal(loaded.status, 'loaded');
    if (loaded.status !== 'loaded') return;
    assert.deepEqual(loaded.screens.map((entry) => entry.screen_id), ['home', 'cart']);
    const bytes = fs.readFileSync(path.join(ws, 'inputs', 'visual-refs', 'flows', 'cart.png'));
    assert.equal(loaded.screens[1].design.sha256, sha(bytes));
    assert.deepEqual([loaded.screens[1].design.width, loaded.screens[1].design.height], [64, 48]);
  } finally {
    cleanup(root);
  }
});

test('loadVisualRefs fails closed on symlinks, special files, corrupt JSON and oversize input', () => {
  const { root, ws } = makeWorkspace([screen('home')]);
  try {
    const refs = path.join(ws, 'inputs', 'visual-refs');
    const screensFile = path.join(refs, 'screens.json');
    const good = fs.readFileSync(screensFile);
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'screens.json'), good);
    fs.writeFileSync(path.join(outside, 'home.png'), makePng(10, 10));

    const expectRefusal = (label: string, pattern: RegExp): void => {
      assert.throws(() => loadVisualRefs(ws), (error: Error) => error instanceof VisualCheckError && pattern.test(error.message), label);
    };

    // screens.json is a symlink (even to a valid file).
    fs.rmSync(screensFile);
    fs.symlinkSync(path.join(outside, 'screens.json'), screensFile);
    expectRefusal('symlinked screens.json', /symlink/);
    fs.rmSync(screensFile);
    // screens.json is a directory.
    fs.mkdirSync(screensFile);
    expectRefusal('directory screens.json', /not a regular file/);
    fs.rmSync(screensFile, { recursive: true });
    // Corrupt JSON, invalid UTF-8, a BOM, an oversize file.
    for (const [label, bytes, pattern] of [
      ['corrupt JSON', Buffer.from('{"schema_version":1,'), /not valid JSON/],
      ['invalid UTF-8', Buffer.concat([Buffer.from('{"schema_version":1,"screens":[{"title":"'), Buffer.from([0xc3, 0x28]), Buffer.from('"}]}')]), /UTF-8/],
      ['BOM', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), good]), /byte order mark/],
      ['oversize', Buffer.alloc(MAX_SCREENS_JSON_BYTES + 1, 0x20), /byte limit/],
    ] as Array<[string, Buffer, RegExp]>) {
      fs.writeFileSync(screensFile, bytes);
      expectRefusal(label, pattern);
    }
    fs.writeFileSync(screensFile, good);
    assert.equal(loadVisualRefs(ws).status, 'loaded');

    // inputs/visual-refs is itself a symlink, or a regular file.
    fs.renameSync(refs, path.join(root, 'moved-refs'));
    fs.symlinkSync(path.join(root, 'moved-refs'), refs);
    expectRefusal('symlinked visual-refs', /symlink/);
    fs.unlinkSync(refs);
    fs.writeFileSync(refs, 'not a directory');
    expectRefusal('visual-refs is a file', /not a directory/);
    fs.rmSync(refs);
    // inputs itself is a symlink.
    fs.renameSync(path.join(root, 'moved-refs'), refs);
    fs.renameSync(path.join(ws, 'inputs'), path.join(root, 'moved-inputs'));
    fs.symlinkSync(path.join(root, 'moved-inputs'), path.join(ws, 'inputs'));
    expectRefusal('symlinked inputs', /symlink/);
  } finally {
    cleanup(root);
  }
});

test('loadVisualRefs validates every design PNG: missing, linked, not a PNG or oversize', () => {
  const { root, ws } = makeWorkspace([screen('home'), screen('cart', { design_ref: 'flows/cart.png' })]);
  try {
    const refs = path.join(ws, 'inputs', 'visual-refs');
    const outside = path.join(root, 'outside.png');
    fs.writeFileSync(outside, makePng(10, 10));
    const expectRefusal = (label: string, pattern: RegExp): void => {
      assert.throws(() => loadVisualRefs(ws), (error: Error) => error instanceof VisualCheckError && pattern.test(error.message), label);
    };
    const home = path.join(refs, 'home.png');
    const original = fs.readFileSync(home);

    fs.rmSync(home);
    expectRefusal('missing design', /does not exist/);
    fs.symlinkSync(outside, home);
    expectRefusal('symlinked design', /symlink/);
    fs.rmSync(home);
    fs.writeFileSync(home, Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(100)]));
    expectRefusal('not a PNG', /bad signature/);
    fs.writeFileSync(home, Buffer.alloc(MAX_PNG_BYTES + 1));
    expectRefusal('oversize design', /byte limit/);
    fs.writeFileSync(home, original);
    assert.equal(loadVisualRefs(ws).status, 'loaded');

    // A linked folder inside visual-refs is refused too.
    const flows = path.join(refs, 'flows');
    fs.renameSync(flows, path.join(root, 'flows'));
    fs.symlinkSync(path.join(root, 'flows'), flows);
    expectRefusal('symlinked design folder', /symlink/);
  } finally {
    cleanup(root);
  }
});

test('the workspace must be a real directory outside the repository', () => {
  const { root, ws } = makeWorkspace();
  try {
    assert.throws(() => loadVisualRefs(path.join(root, 'missing')), /does not exist/);
    fs.symlinkSync(ws, path.join(root, 'link'));
    assert.throws(() => loadVisualRefs(path.join(root, 'link')), /not a symlink/);
    assert.throws(() => loadVisualRefs(ROOT), /outside the repository/);
    assert.throws(() => loadVisualRefs(path.join(ROOT, 'v2')), /outside the repository/);
    assert.throws(() => loadVisualRefs(''), /non-empty path/);
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- pure evaluator

test('broken_images flags only visible, loaded, sourced images with naturalWidth 0', () => {
  const run = (images: unknown[]) => evaluateSanityChecks(cleanTelemetry({ images }));
  const positive = run([image(), image({ current_src: `${WEB}/img/also-missing.png` }), image({ width: 0 })]);
  assert.equal(positive.checks.broken_images.status, 'advisory');
  assert.equal(positive.checks.broken_images.broken_count, 2);
  assert.equal(positive.checks.broken_images.visible_images, 2);
  const finding = positive.findings.find((item) => item.check === 'broken_images');
  assert.ok(finding);
  assert.equal(finding.severity, 'advisory');
  assert.deepEqual(finding.evidence, [`${WEB}/img/missing.png`, `${WEB}/img/also-missing.png`]);

  for (const [label, item] of [
    ['loaded image', image({ natural_width: 64 })],
    ['zero-width box', image({ width: 0 })],
    ['zero-height box', image({ height: 0 })],
    ['hidden by CSS', image({ hidden: true })],
    ['still loading', image({ complete: false })],
    ['no source at all', image({ current_src: '' })],
    ['blank source', image({ current_src: '   ' })],
  ] as Array<[string, unknown]>) {
    const result = run([item]);
    assert.equal(result.checks.broken_images.status, 'pass', label);
    assert.equal(result.findings.some((entry) => entry.check === 'broken_images'), false, label);
  }
});

test('horizontal_overflow compares scrollWidth with clientWidth plus a tolerance', () => {
  const run = (scroll: number, client: number, tolerance?: number) =>
    evaluateSanityChecks(cleanTelemetry({ scroll_width: scroll, client_width: client }), tolerance === undefined ? {} : { overflowTolerancePx: tolerance });
  assert.equal(DEFAULT_OVERFLOW_TOLERANCE_PX, 2);
  const over = run(1300, 1280);
  assert.equal(over.checks.horizontal_overflow.status, 'advisory');
  assert.equal(over.checks.horizontal_overflow.overflow_px, 20);
  assert.match(over.findings[0].message, /scrollWidth 1300px > clientWidth 1280px \(\+2px tolerance\)/);
  assert.equal(run(1283, 1280).checks.horizontal_overflow.status, 'advisory', 'just past the tolerance');
  // Negatives: equal, narrower, and within the default tolerance (sub-pixel layout, scrollbar rounding).
  for (const [scroll, client] of [[1280, 1280], [1000, 1280], [1282, 1280], [1281.5, 1280]]) {
    const result = run(scroll, client);
    assert.equal(result.checks.horizontal_overflow.status, 'pass', `${scroll} vs ${client}`);
    assert.equal(result.findings.length, 0);
  }
  assert.equal(run(1281, 1280, 0).checks.horizontal_overflow.status, 'advisory', 'a zero tolerance');
  assert.equal(run(1300, 1280, 50).checks.horizontal_overflow.status, 'pass', 'a wide tolerance');
  assert.throws(() => run(1280, 1280, -1), /tolerance/);
  assert.throws(() => run(1280, 1280, Number.NaN), /tolerance/);
});

test('blank_page flags no visible text and no visible non-empty media', () => {
  const run = (overrides: Record<string, unknown>) => evaluateSanityChecks(cleanTelemetry({ images: [], media: [], ...overrides }));
  const emptyRoot = run({ visible_text_length: 0, root_element_count: 0 });
  assert.equal(emptyRoot.checks.blank_page.status, 'advisory');
  assert.match(emptyRoot.findings[0].message, /body has no content/);
  const unmounted = run({ visible_text_length: 0, root_element_count: 1 });
  assert.equal(unmounted.checks.blank_page.status, 'advisory', 'a root div that never rendered');
  assert.match(unmounted.findings[0].message, /no visible text/);
  for (const [label, items] of [
    ['hidden canvas', [media({ hidden: true })]],
    ['zero-size svg', [media({ tag: 'svg', width: 0 })]],
    ['empty svg', [media({ tag: 'svg', empty: true })]],
    ['broken image', [media({ tag: 'img', empty: true })]],
    ['hidden input', [media({ tag: 'input', empty: true })]],
  ] as Array<[string, unknown[]]>) {
    assert.equal(run({ visible_text_length: 0, media: items }).checks.blank_page.status, 'advisory', label);
  }
  // Negatives: any visible text, or one visible non-empty media/canvas/svg/form element.
  assert.equal(run({ visible_text_length: 1 }).checks.blank_page.status, 'pass', 'text');
  for (const tag of ['canvas', 'svg', 'img', 'video', 'button', 'input', 'select', 'textarea', 'iframe']) {
    const result = run({ visible_text_length: 0, media: [media({ tag })] });
    assert.equal(result.checks.blank_page.status, 'pass', tag);
    assert.equal(result.checks.blank_page.visible_media_count, 1, tag);
  }
});

test('parseSanityTelemetry rejects malformed or oversized telemetry', () => {
  assert.equal(parseSanityTelemetry(cleanTelemetry()).visible_text_length, 240);
  const cases: Array<[string, unknown, RegExp]> = [
    ['not an object', [], /must be an object/],
    ['unknown key', cleanTelemetry({ inner_width: 1300 }), /unknown field "inner_width"/],
    ['prototype key', JSON.parse('{"__proto__":{"polluted":true}}'), /prototype key/],
    ['missing images', { ...cleanTelemetry(), images: undefined }, /images must be an array/],
    ['too many images', cleanTelemetry({ images: Array.from({ length: MAX_TELEMETRY_ELEMENTS + 1 }, () => image()) }), /more than/],
    ['NaN width', cleanTelemetry({ images: [image({ width: Number.NaN })] }), /finite non-negative/],
    ['negative scroll width', cleanTelemetry({ scroll_width: -1 }), /finite non-negative/],
    ['infinite client width', cleanTelemetry({ client_width: Number.POSITIVE_INFINITY }), /finite non-negative/],
    ['string natural width', cleanTelemetry({ images: [image({ natural_width: '0' })] }), /non-negative integer/],
    ['long src', cleanTelemetry({ images: [image({ current_src: 'x'.repeat(2049) })] }), /current_src/],
    ['unknown image key', cleanTelemetry({ images: [{ ...image(), alt: 'x' }] }), /unknown field "alt"/],
    ['bad tag', cleanTelemetry({ media: [media({ tag: 'IMG<script>' })] }), /lowercase element name/],
    ['non-boolean hidden', cleanTelemetry({ media: [media({ hidden: 'no' })] }), /boolean/],
    ['fractional text length', cleanTelemetry({ visible_text_length: 1.5 }), /non-negative integer/],
  ];
  for (const [label, raw, pattern] of cases) {
    assert.throws(() => parseSanityTelemetry(raw), pattern, label);
  }
});

test('sanitizeImageSource drops query, fragment and credentials, summarizes inline data and redacts', () => {
  assert.equal(sanitizeImageSource('https://cdn.example.test/img/a.png?token=abc#frag'), 'https://cdn.example.test/img/a.png');
  assert.equal(sanitizeImageSource('http' + '://user:pw@localhost:5173/img/a.png'), 'http://localhost:5173/img/a.png');
  assert.equal(sanitizeImageSource('data:image/png;base64,AAAA'), 'data:(inline image)');
  assert.equal(sanitizeImageSource('not a url'), '(unparsable source)');
  const fakeKey = ['AKIA', 'FAKEVISUAL', 'ZZZZZZZZ'].join('');
  assert.equal(sanitizeImageSource(`https://cdn.example.test/${fakeKey}/a.png`).includes(fakeKey), false);
  assert.ok(sanitizeImageSource(`https://cdn.example.test/${'a'.repeat(400)}.png`).length <= 200);
});

// ---------------------------------------------------------------- URLs

test('web URL and route resolution stay on a loopback app origin', () => {
  assert.equal(resolveVisualWebUrl(undefined, {}), 'http://127.0.0.1:5173');
  assert.equal(resolveVisualWebUrl(undefined, { WEB_URL: '', WEB_PORT: '' }), 'http://127.0.0.1:5173');
  assert.equal(resolveVisualWebUrl(undefined, { WEB_URL: '   ', WEB_PORT: '4200' }), 'http://127.0.0.1:4200');
  assert.equal(resolveVisualWebUrl(undefined, { WEB_PORT: '4100' }), 'http://127.0.0.1:4100');
  assert.equal(resolveVisualWebUrl(undefined, { WEB_URL: 'http://localhost:9000/' }), 'http://localhost:9000');
  assert.equal(resolveVisualWebUrl('http://[::1]:5173/app/', {}), 'http://[::1]:5173/app');
  for (const [raw, pattern] of [
    ['https://shop.example.test', /loopback host/],
    ['ftp://127.0.0.1/', /http or https/],
    ['http' + '://user:pw@127.0.0.1:5173', /credentials/],
    ['http://127.0.0.1:5173/?x=1', /query or fragment/],
    ['http://127.0.0.1:5173/#/cart', /query or fragment/],
    ['not a url', /not a valid URL/],
    ['', /must not be empty/],
    ['http://127.0.0.1:5173\n', /single line/],
  ] as Array<[string, RegExp]>) {
    assert.throws(() => resolveVisualWebUrl(raw, {}), pattern, raw);
  }
  assert.equal(resolveScreenUrl('http://127.0.0.1:5173', '/#/cart'), 'http://127.0.0.1:5173/#/cart');
  assert.equal(resolveScreenUrl('http://127.0.0.1:5173/app', '/settings?tab=2'), 'http://127.0.0.1:5173/app/settings?tab=2');
  assert.equal(resolveScreenUrl('http://127.0.0.1:5173', '/@evil.example.test'), 'http://127.0.0.1:5173/@evil.example.test');
  assert.throws(() => resolveScreenUrl('http://127.0.0.1:5173', '//evil.example.test'), /single "\/"/);
});

// ---------------------------------------------------------------- runVisualCheck

test('runVisualCheck writes live PNGs and reports, clears stale evidence and leaves work/evidence alone', async () => {
  const { root, ws } = makeWorkspace([
    screen('home', { route: '/', title: 'Home page', mask_selectors: ['[data-testid="clock"]'] }),
    screen('cart', { viewport: { width: 390, height: 844 } }),
  ]);
  try {
    const evidenceDir = path.join(ws, VISUAL_EVIDENCE_DIR);
    fs.mkdirSync(path.join(evidenceDir, 'old-dir'), { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'stale.png'), makePng(10, 10));
    fs.writeFileSync(path.join(evidenceDir, 'old-dir', 'x.txt'), 'stale');
    const outsideTarget = path.join(root, 'host-file.txt');
    fs.writeFileSync(outsideTarget, 'host data');
    fs.symlinkSync(outsideTarget, path.join(evidenceDir, 'home.png'));
    const functionalBefore = fs.readFileSync(path.join(ws, 'work', 'evidence', 'cart-001.json'));

    const calls: CaptureRequest[] = [];
    const result = await check(ws, { calls });
    assert.equal(result.status, 'ok');
    assert.deepEqual(evidenceFiles(ws), ['cart.png', 'home.png', 'report.json', 'report.md']);
    assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'host data', 'a planted link is removed, never written through');
    assert.equal(fs.lstatSync(path.join(evidenceDir, 'home.png')).isSymbolicLink(), false);
    assert.deepEqual(fs.readFileSync(path.join(ws, 'work', 'evidence', 'cart-001.json')), functionalBefore);
    assert.deepEqual(fs.readdirSync(path.join(ws, 'work', 'evidence')), ['cart-001.json'], 'nothing is written into work/evidence');

    // The capture got the resolved URL, the declared viewport and masks, and a private folder outside the workspace.
    assert.equal(calls.length, 2);
    assert.equal(calls[0].targetUrl, `${WEB}/`);
    assert.equal(calls[1].targetUrl, `${WEB}/#/cart`);
    assert.deepEqual(calls[1].screen.viewport, { width: 390, height: 844 });
    assert.deepEqual(calls[0].screen.mask_selectors, ['[data-testid="clock"]']);
    for (const call of calls) {
      assert.equal(path.relative(ws, call.outDir).startsWith('..'), true, 'capture folder is outside the workspace');
      assert.equal(path.dirname(call.screenshotPath), call.outDir);
      assert.equal(fs.existsSync(call.outDir), false, 'the capture folder is removed afterwards');
    }

    const report = readReport(ws);
    assert.deepEqual(report, result.report);
    assert.equal(report.schema_version, 1);
    assert.equal(report.status, 'ok');
    assert.equal(report.advisory_only, true);
    assert.equal(report.web_url, WEB);
    assert.equal(report.generated_at, '2026-12-17T10:00:00.000Z');
    assert.deepEqual(report.summary, {
      screens_declared: 2,
      screens_checked: 2,
      screens_with_findings: 0,
      findings_total: 0,
      findings_by_check: { broken_images: 0, horizontal_overflow: 0, blank_page: 0 },
    });
    const home = report.screens[0];
    assert.equal(home.screen_id, 'home');
    assert.equal(home.title, 'Home page');
    assert.equal(home.route, '/');
    assert.equal(home.design_ref, 'inputs/visual-refs/home.png');
    assert.equal(home.design_sha256, sha(fs.readFileSync(path.join(ws, 'inputs', 'visual-refs', 'home.png'))));
    assert.equal(home.live_screenshot_ref, 'work/visual-evidence/home.png');
    assert.equal(home.live_sha256, sha(fs.readFileSync(path.join(evidenceDir, 'home.png'))));
    assert.deepEqual(home.live_size, SMALL);
    assert.deepEqual(home.masks_applied, [{ selector: '[data-testid="clock"]', matched: 1 }]);
    assert.deepEqual(Object.keys(home.checks).sort(), ['blank_page', 'broken_images', 'horizontal_overflow']);
    assert.deepEqual(report.screens[1].live_size, { width: 390, height: 844 });

    const markdown = fs.readFileSync(path.join(ws, VISUAL_REPORT_MD), 'utf8');
    assert.equal(markdown, result.markdown);
    assert.match(markdown, /!\[design home\]\(\.\.\/\.\.\/inputs\/visual-refs\/home\.png\) \| !\[live home\]\(home\.png\)/);
    assert.ok(markdown.includes(home.design_sha256.slice(0, 12)));
    assert.ok(markdown.includes(home.live_sha256.slice(0, 12)));
    assert.match(markdown, /Advisory only/);
    assert.equal(markdown.includes(root), false, 'no absolute host path in the report');
    assert.equal(JSON.stringify(report).includes(root), false, 'no absolute host path in the JSON report');
  } finally {
    cleanup(root);
  }
});

test('runVisualCheck reports advisory findings without failing', async () => {
  const { root, ws } = makeWorkspace([screen('home'), screen('promo'), screen('empty')]);
  try {
    const result = await check(ws, {
      telemetry: (request) => {
        if (request.screen.screen_id === 'promo') {
          return cleanTelemetry({ images: [image()], scroll_width: 400, client_width: 320 });
        }
        if (request.screen.screen_id === 'empty') {
          return cleanTelemetry({ images: [], media: [], visible_text_length: 0, root_element_count: 1, scroll_width: 320, client_width: 320 });
        }
        return cleanTelemetry({ scroll_width: 320, client_width: 320 });
      },
    });
    assert.equal(result.status, 'advisory_findings');
    assert.deepEqual(result.report.summary.findings_by_check, { broken_images: 1, horizontal_overflow: 1, blank_page: 1 });
    assert.equal(result.report.summary.screens_with_findings, 2);
    assert.deepEqual(result.report.screens.map((entry) => entry.findings.map((finding) => finding.check)), [
      [],
      ['broken_images', 'horizontal_overflow'],
      ['blank_page'],
    ]);
    assert.ok(result.report.screens[1].findings.every((finding) => finding.severity === 'advisory'));
    assert.match(result.markdown, /Status: advisory findings/);
    assert.match(result.markdown, /broken images: 1 visible image\\\(s\\\) failed to load/);
    assert.ok(result.markdown.includes(`\`${WEB}/img/missing.png\``));
  } finally {
    cleanup(root);
  }
});

test('runVisualCheck skips cleanly ($0) and replaces stale evidence with a skipped report', async () => {
  const { root, ws } = makeWorkspace();
  try {
    fs.mkdirSync(path.join(ws, VISUAL_EVIDENCE_DIR), { recursive: true });
    fs.writeFileSync(path.join(ws, VISUAL_EVIDENCE_DIR, 'old.png'), makePng(10, 10));
    const calls: CaptureRequest[] = [];
    const result = await check(ws, { calls, webUrl: undefined, env: { WEB_URL: 'not a url' } });
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'no_visual_refs');
    assert.equal(calls.length, 0, 'nothing is captured');
    assert.deepEqual(evidenceFiles(ws), ['report.json', 'report.md']);
    const report = readReport(ws);
    assert.equal(report.status, 'skipped');
    assert.equal(report.reason, 'no_visual_refs');
    assert.equal(report.web_url, null, 'an unused default URL is not resolved on a skip');
    assert.deepEqual(report.screens, []);
    assert.match(result.markdown, /skipped \(no visual references/);
    // An explicit --web-url is still validated input.
    await assert.rejects(check(ws, { webUrl: 'https://shop.example.test' }), /loopback/);
    // A requested screen without any declared screens is an error, not a skip.
    await assert.rejects(check(ws, { screens: ['home'] }), /unknown screen id\(s\): home/);
  } finally {
    cleanup(root);
  }
});

test('runVisualCheck --screen filter selects declared screens and refuses unknown ids', async () => {
  const { root, ws } = makeWorkspace([screen('home'), screen('cart'), screen('checkout')]);
  try {
    const calls: CaptureRequest[] = [];
    const result = await check(ws, { calls, screens: ['checkout', 'home', 'home'] });
    assert.deepEqual(calls.map((call) => call.screen.screen_id), ['home', 'checkout'], 'declared order, duplicates once');
    assert.equal(result.report.summary.screens_declared, 3);
    assert.equal(result.report.summary.screens_checked, 2);
    assert.deepEqual(evidenceFiles(ws), ['checkout.png', 'home.png', 'report.json', 'report.md']);

    const before = evidenceFiles(ws);
    await assert.rejects(check(ws, { screens: ['home', 'nope'] }), /unknown screen id\(s\): nope/);
    await assert.rejects(check(ws, { screens: ['Bad_Id'] }), /--screen must be lowercase kebab-case/);
    assert.deepEqual(evidenceFiles(ws), before, 'invalid input touches no evidence');
  } finally {
    cleanup(root);
  }
});

test('capture failures and security refusals throw and leave no partial evidence', async () => {
  const screens = [screen('home'), screen('cart', { mask_selectors: ['.clock'] })];
  const cases: Array<[string, FakeCaptureOptions, RegExp]> = [
    ['capture throws', { throwFor: 'cart' }, /capture of cart failed: browser crashed/],
    ['off-origin final URL', { finalUrl: (r) => (r.screen.screen_id === 'cart' ? 'http://localhost:5173/#/cart' : r.targetUrl) }, /security refusal: cart ended on another origin/],
    ['invalid final URL', { finalUrl: () => 'not a url' }, /invalid final URL/],
    ['no screenshot', { write: () => undefined }, /produced no screenshot/],
    ['symlinked screenshot', {
      write: (r) => {
        const target = path.join(r.outDir, 'real.png');
        fs.writeFileSync(target, makePng(r.screen.viewport.width, r.screen.viewport.height));
        fs.symlinkSync(target, r.screenshotPath);
      },
    }, /symlink/],
    ['hard-linked screenshot', {
      write: (r) => {
        const target = path.join(r.outDir, 'real.png');
        fs.writeFileSync(target, makePng(r.screen.viewport.width, r.screen.viewport.height));
        fs.linkSync(target, r.screenshotPath);
      },
    }, /hard-linked/],
    ['not a PNG', { write: (r) => fs.writeFileSync(r.screenshotPath, 'GIF89a') }, /bad signature|too small/],
    ['oversize PNG', { write: (r) => fs.writeFileSync(r.screenshotPath, Buffer.alloc(MAX_PNG_BYTES + 1)) }, /byte limit/],
    ['wrong size', { write: (r) => fs.writeFileSync(r.screenshotPath, makePng(100, 100)) }, /expected the declared viewport/],
    ['mask mismatch', { masks: (r) => (r.screen.screen_id === 'cart' ? [{ selector: '.other', matched: 1 }] : []) }, /does not match the declared selector/],
    ['missing masks', { masks: () => [] }, /one masks_applied entry/],
    ['negative mask count', { masks: (r) => r.screen.mask_selectors.map((selector) => ({ selector, matched: -1 })) }, /non-negative integer/],
    ['malformed telemetry', { telemetry: () => ({ images: 'none' }) }, /telemetry/],
  ];
  for (const [label, opts, pattern] of cases) {
    const { root, ws } = makeWorkspace(screens);
    try {
      fs.mkdirSync(path.join(ws, VISUAL_EVIDENCE_DIR), { recursive: true });
      fs.writeFileSync(path.join(ws, VISUAL_REPORT_JSON), '{"status":"ok","stale":true}\n');
      await assert.rejects(check(ws, opts), (error: Error) => error instanceof VisualCheckError && pattern.test(error.message), label);
      assert.deepEqual(evidenceFiles(ws), [], `${label}: no stale report and no partial PNG survive a failed capture`);
    } finally {
      cleanup(root);
    }
  }
  // A capture result with extra or prototype keys is refused too.
  const { root, ws } = makeWorkspace([screen('home')]);
  try {
    const bad = async (value: unknown) => runVisualCheck({
      workspaceDir: ws,
      webUrl: WEB,
      captureScreen: async (request) => {
        fs.writeFileSync(request.screenshotPath, makePng(SMALL.width, SMALL.height));
        return value;
      },
    });
    await assert.rejects(bad(null), /no result object/);
    await assert.rejects(bad({ final_url: `${WEB}/`, telemetry: cleanTelemetry(), masks_applied: [], extra: 1 }), /unknown field "extra"/);
    await assert.rejects(bad(JSON.parse(`{"final_url":"${WEB}/","telemetry":{},"masks_applied":[],"__proto__":{}}`)), /prototype key/);
  } finally {
    cleanup(root);
  }
});

test('a linked work or evidence folder is refused without touching its target', async () => {
  const { root, ws } = makeWorkspace([screen('home')]);
  try {
    const hostDir = path.join(root, 'host');
    fs.mkdirSync(hostDir);
    fs.writeFileSync(path.join(hostDir, 'keep.txt'), 'host');
    fs.symlinkSync(hostDir, path.join(ws, VISUAL_EVIDENCE_DIR));
    await assert.rejects(check(ws), /work\/visual-evidence must be a real directory/);
    assert.deepEqual(fs.readdirSync(hostDir), ['keep.txt']);
    fs.unlinkSync(path.join(ws, VISUAL_EVIDENCE_DIR));
    fs.writeFileSync(path.join(ws, VISUAL_EVIDENCE_DIR), 'a file');
    await assert.rejects(check(ws), /must be a real directory/);
    fs.rmSync(path.join(ws, VISUAL_EVIDENCE_DIR));

    fs.renameSync(path.join(ws, 'work'), path.join(root, 'work-real'));
    fs.symlinkSync(hostDir, path.join(ws, 'work'));
    await assert.rejects(check(ws), /work must be a real directory/);
    assert.deepEqual(fs.readdirSync(hostDir), ['keep.txt']);

    // The same refusal holds on a skip.
    const empty = makeWorkspace();
    try {
      fs.rmSync(path.join(empty.ws, 'work'), { recursive: true });
      fs.symlinkSync(hostDir, path.join(empty.ws, 'work'));
      await assert.rejects(check(empty.ws), /work must be a real directory/);
      assert.deepEqual(fs.readdirSync(hostDir), ['keep.txt']);
    } finally {
      cleanup(empty.root);
    }
  } finally {
    cleanup(root);
  }
});

test('report Markdown escapes untrusted text and links only to safe paths', async () => {
  const { root, ws } = makeWorkspace([
    screen('home', {
      title: '<img src=x onerror=alert(1)> **bold** [link](javascript:alert(1)) | pipe',
      route: '/#/search?q=`a|b`',
      mask_selectors: ['a[title="`|`"]'],
    }),
  ]);
  try {
    const result = await check(ws, {
      telemetry: () => cleanTelemetry({ images: [image({ current_src: `${WEB}/img/<b>x</b>.png?sig=1` })], scroll_width: 320, client_width: 320 }),
    });
    const md = result.markdown;
    assert.doesNotMatch(md, /(?<!\\)<img/, 'raw HTML from a title never reaches the report unescaped');
    assert.doesNotMatch(md, /(?<!\\)<b>/, 'raw HTML from an image source never reaches the report unescaped');
    assert.equal(md.includes('**bold**'), false);
    assert.equal(md.includes('[link](javascript'), false);
    assert.ok(md.includes('\\<img src=x onerror=alert\\(1\\)\\>'));
    assert.equal(md.includes('sig=1'), false, 'query strings never reach the report');
    // The route sits in a code span that its backticks cannot close; in the table its pipe is escaped.
    assert.ok(md.includes('`` /#/search?q=`a|b` ``'), 'list item code span');
    assert.ok(md.includes('`` /#/search?q=`a\\|b` ``'), 'table cell code span');
    const tableRow = md.split('\n').find((line) => line.startsWith('| `home`'));
    assert.ok(tableRow);
    assert.equal(tableRow.replaceAll('\\|', '').split('|').length - 1, 9, 'the summary row keeps exactly eight cells');
  } finally {
    cleanup(root);
  }
  assert.equal(escapeMarkdownText('a_b*c#d'), 'a\\_b\\*c\\#d');
  assert.equal(escapeMarkdownText('ok\x1b[31m\u202e\0\u2028next'), 'ok\\[31m next');
  assert.equal(markdownCode('x`y'), '`` x`y ``');
  assert.equal(markdownCode('a|b', { cell: true }), '`a\\|b`');
  assert.equal(markdownCode('two\nlines'), '`two lines`');
  assert.equal(markdownCode('hi\u202e\x07\u200b\u2029there'), '`hi there`');
});

test('renderVisualReportMarkdown renders a skipped report without a table', () => {
  const md = renderVisualReportMarkdown({
    schema_version: 1,
    status: 'skipped',
    reason: 'no_visual_refs',
    advisory_only: true,
    web_url: null,
    generated_at: '2026-12-17T10:00:00.000Z',
    summary: { screens_declared: 0, screens_checked: 0, screens_with_findings: 0, findings_total: 0, findings_by_check: { broken_images: 0, horizontal_overflow: 0, blank_page: 0 } },
    screens: [],
  });
  assert.match(md, /Status: skipped/);
  assert.equal(md.includes('| Screen |'), false);
});

// ---------------------------------------------------------------- advisory exit-code helpers

function outcome(status: EngineOutcome['status'], stage: EngineOutcome['stage'], extra: Partial<EngineOutcome> = {}): EngineOutcome {
  return { status, stage, message: 'fixture', state: { version: 2, stage, jobs: {}, updatedAt: '2026-12-17T00:00:00.000Z' }, ...extra };
}

test('visualPostStepDecision runs only after completed execution and combineVisualExitCode stays advisory', () => {
  assert.equal(visualPostStepDecision(outcome('completed', 'completed'), 0).run, true);
  assert.equal(visualPostStepDecision(outcome('completed', 'completed'), 1).run, true, 'failing tests still completed execution');
  assert.equal(visualPostStepDecision(outcome('awaiting_decision', 'awaiting_findings_decision'), 2).run, true);
  assert.equal(
    visualPostStepDecision(outcome('completed', 'awaiting_findings_decision', { stageRange: { from: 'watcher', to: 'triage', stoppedEarly: true } }), 0).run,
    true,
  );
  for (const [label, value, code] of [
    ['paused budget', outcome('paused_budget', 'automation'), 3],
    ['rate limit', outcome('paused_rate_limit', 'automation'), 3],
    ['pending external', outcome('pending_external', 'watch_and_strategy'), 3],
    ['pipeline failed', outcome('failed', 'automation'), 1],
    ['strategy wait', outcome('awaiting_decision', 'awaiting_strategy_decision'), 2],
    ['stopped before execution', outcome('completed', 'automation', { stageRange: { from: 'watcher', to: 'automation', stoppedEarly: true } }), 0],
    ['post-execution only audit', outcome('completed', 'audit', { stageRange: { from: 'audit', to: 'audit', stoppedEarly: true } }), 0],
    ['post-execution from triage to verify', outcome('completed', 'completed', { stageRange: { from: 'triage', to: 'verify', stoppedEarly: false } }), 0],
    ['no outcome', undefined, 2],
    ['infra code with a completed outcome', outcome('completed', 'completed'), 3],
  ] as Array<[string, EngineOutcome | undefined, number]>) {
    const decision = visualPostStepDecision(value, code);
    assert.equal(decision.run, false, label);
  }
  // Findings never change the code; only an error on a green run becomes 3.
  for (const functional of [0, 1, 2, 3]) {
    for (const visual of ['ok', 'advisory_findings', 'skipped'] as const) {
      assert.equal(combineVisualExitCode(functional, visual), functional, `${functional}/${visual}`);
    }
  }
  assert.equal(combineVisualExitCode(0, 'error'), 3);
  assert.equal(combineVisualExitCode(1, 'error'), 1, 'a real failure is never masked');
  assert.equal(combineVisualExitCode(2, 'error'), 2, 'a waiting decision is never masked');
  assert.equal(combineVisualExitCode(3, 'error'), 3);
});

// ---------------------------------------------------------------- CLI visual-check

test('CLI visual-check: skip, json, screen filter and fail-closed exit codes', async () => {
  const skipped = makeWorkspace();
  try {
    const plain = await captureMain(['visual-check', '--workspace', skipped.ws], visualDeps());
    assert.equal(plain.code, EXIT_CODES.GREEN, plain.stderr);
    assert.match(plain.stdout, /visual check: skipped \(no visual references in inputs\/visual-refs\/screens\.json\)/);
    const json = await captureMain(['visual-check', '--workspace', skipped.ws, '--json'], visualDeps());
    assert.equal(json.code, EXIT_CODES.GREEN, json.stderr);
    assert.equal((JSON.parse(json.stdout) as VisualCheckReport).status, 'skipped');
    // The real default runner too (no injection): a skip needs no browser.
    const real = await captureMain(['visual-check', '--workspace', skipped.ws]);
    assert.equal(real.code, EXIT_CODES.GREEN, real.stderr);
  } finally {
    cleanup(skipped.root);
  }

  const { root, ws } = makeWorkspace([screen('home'), screen('cart'), screen('promo')]);
  try {
    const calls: RunVisualCheckOptions[] = [];
    const deps = visualDeps({ telemetry: (r) => (r.screen.screen_id === 'promo' ? cleanTelemetry({ scroll_width: 900, client_width: 320 }) : cleanTelemetry({ scroll_width: 320, client_width: 320 })) }, calls);
    const findings = await captureMain(['visual-check', '--workspace', ws, '--web-url', WEB], deps);
    assert.equal(findings.code, EXIT_CODES.GREEN, 'advisory findings exit 0');
    assert.match(findings.stdout, /visual check: advisory_findings \(3 screen\(s\), 1 advisory finding\(s\)\)/);
    assert.match(findings.stdout, /advisory: promo: horizontal_overflow/);
    assert.match(findings.stdout, /visual report: work\/visual-evidence\/report\.md/);
    assert.equal(calls[0].webUrl, WEB);

    const filtered = await captureMain(['visual-check', '--workspace', ws, '--screen', 'home', '--screen', 'cart', '--json'], deps);
    assert.equal(filtered.code, EXIT_CODES.GREEN, filtered.stderr);
    const report = JSON.parse(filtered.stdout) as VisualCheckReport;
    assert.equal(report.status, 'ok');
    assert.deepEqual(report.screens.map((entry) => entry.screen_id), ['home', 'cart']);
    assert.deepEqual(calls.at(-1)?.screens, ['home', 'cart']);

    for (const [label, argv, pattern] of [
      ['unknown screen', ['--workspace', ws, '--screen', 'nope'], /unknown screen id\(s\): nope/],
      ['invalid screen', ['--workspace', ws, '--screen', '../x'], /kebab-case/],
      ['non-loopback URL', ['--workspace', ws, '--web-url', 'https://shop.example.test'], /loopback/],
      ['missing workspace flag', [], /--workspace is required/],
      ['unknown flag', ['--workspace', ws, '--threshold', '0.1'], /v2 error/],
      ['workspace in the repository', ['--workspace', path.join(ROOT, 'v2')], /outside the repository/],
    ] as Array<[string, string[], RegExp]>) {
      const res = await captureMain(['visual-check', ...argv], deps);
      assert.equal(res.code, EXIT_CODES.INFRA_OR_PAUSED, label);
      assert.match(res.stderr, pattern, label);
    }

    // A corrupt screens.json and a capture error both exit 3.
    const screensFile = path.join(ws, 'inputs', 'visual-refs', 'screens.json');
    const good = fs.readFileSync(screensFile);
    fs.writeFileSync(screensFile, '{"schema_version":1,"screens":[');
    const corrupt = await captureMain(['visual-check', '--workspace', ws], deps);
    assert.equal(corrupt.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(corrupt.stderr, /not valid JSON/);
    fs.writeFileSync(screensFile, good);
    const crashed = await captureMain(['visual-check', '--workspace', ws], visualDeps({ throwFor: 'cart' }));
    assert.equal(crashed.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(crashed.stderr, /capture of cart failed/);
    // A runner that returns an unknown status is never treated as green.
    const weird = await captureMain(['visual-check', '--workspace', ws], { runVisualCheck: async () => ({ status: 'passed' }) as never });
    assert.equal(weird.code, EXIT_CODES.INFRA_OR_PAUSED);
  } finally {
    cleanup(root);
  }
});

test('CLI visual-check --out writes an atomic copy outside the repository and the workspace', async () => {
  const { root, ws } = makeWorkspace([screen('home')]);
  try {
    const outDir = path.join(root, 'artifacts');
    fs.mkdirSync(outDir);
    const out = path.join(outDir, 'visual.md');
    fs.writeFileSync(out, 'previous copy');
    const res = await captureMain(['visual-check', '--workspace', ws, '--out', out], visualDeps());
    assert.equal(res.code, EXIT_CODES.GREEN, res.stderr);
    assert.equal(fs.readFileSync(out, 'utf8'), fs.readFileSync(path.join(ws, VISUAL_REPORT_MD), 'utf8'));
    assert.deepEqual(fs.readdirSync(outDir), ['visual.md'], 'no temporary file is left behind');
    assert.match(res.stdout, /written: /);

    const json = await captureMain(['visual-check', '--workspace', ws, '--out', out, '--json'], visualDeps());
    assert.equal(json.code, EXIT_CODES.GREEN);
    assert.equal((JSON.parse(json.stdout) as VisualCheckReport).status, 'ok', '--json keeps stdout parseable');

    const hostFile = path.join(root, 'host.md');
    fs.writeFileSync(hostFile, 'host');
    const link = path.join(outDir, 'link.md');
    fs.symlinkSync(hostFile, link);
    const inRepo = path.join(ROOT, 'v2', 'visual-out.md');
    const calls: RunVisualCheckOptions[] = [];
    for (const [label, target, pattern] of [
      ['inside the repository', inRepo, /outside the repository/],
      ['inside the workspace', path.join(ws, 'visual.md'), /outside the workspace/],
      ['not markdown', path.join(outDir, 'visual.html'), /\.md file/],
      ['missing directory', path.join(outDir, 'missing', 'visual.md'), /does not exist/],
      ['existing symlink', link, /symlink/],
      ['a directory', `${path.join(outDir, 'dir')}.md`, /special file/],
    ] as Array<[string, string, RegExp]>) {
      if (label === 'a directory') fs.mkdirSync(target);
      const refused = await captureMain(['visual-check', '--workspace', ws, '--out', target], visualDeps({}, calls));
      assert.equal(refused.code, EXIT_CODES.INFRA_OR_PAUSED, label);
      assert.match(refused.stderr, pattern, label);
    }
    assert.equal(calls.length, 0, 'an invalid --out is refused before any capture runs');
    assert.equal(fs.existsSync(inRepo), false);
    assert.equal(fs.readFileSync(hostFile, 'utf8'), 'host', 'a linked --out target is never written through');
    assert.throws(() => resolveVisualReportOutPath('', ws), /non-empty/);
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- --with-visual

function pipelineDeps(result: EngineOutcome, visual: CliDeps['runVisualCheck'], calls: EngineOptions[] = []): CliDeps {
  return {
    createDefaultAdapters: () => ({}) as AdapterRegistry,
    runPipeline: async (opts) => {
      calls.push(opts);
      return result;
    },
    runVisualCheck: visual,
  };
}

function writeDecisions(ws: string, items: DecisionItem[]): void {
  writeJson(path.join(controlDirFor(ws), 'decisions.json'), { version: 2, items });
}

function pendingFinding(id: string): DecisionItem {
  return {
    id,
    stage: 'findings',
    kind: 'bug',
    title: id,
    status: 'pending',
    decided_by: null,
    decided_at: null,
    rationale: null,
    payload: {
      id: `bug-${id}`,
      kind: 'bug',
      title: id,
      failing_cases: ['cart-001'],
      violated_sources: [],
      expected_behavior: 'works',
      observed_symptom: 'broken',
      evidence_refs: ['work/evidence/cart-001.json'],
      body: 'draft',
    },
  };
}

const failingSummary = {
  total: 1,
  passed: 0,
  failed: 1,
  failingCases: ['cart-001'],
  executionId: 'exec-1',
  specHash: 's',
  flagsHash: 'f',
  ranAt: '2026-12-17T00:00:00.000Z',
};

test('CLI run/resume --with-visual never overrides a functional exit code', async () => {
  const { root, ws } = makeWorkspace([screen('home')]);
  try {
    const completed = outcome('completed', 'completed');
    const failing: EngineOutcome = { ...completed, state: { ...completed.state, executionSummary: failingSummary } };
    const awaitingFindings = outcome('awaiting_decision', 'awaiting_findings_decision');
    const visualCalls: RunVisualCheckOptions[] = [];
    const advisory = visualDeps({ telemetry: () => cleanTelemetry({ scroll_width: 999, client_width: 320 }) }, visualCalls).runVisualCheck;
    const ok = visualDeps({}, visualCalls).runVisualCheck;
    const broken: CliDeps['runVisualCheck'] = async (opts) => {
      visualCalls.push(opts);
      throw new VisualCheckError('capture of home failed: browser crashed');
    };

    // Default off: no visual step at all, and no evidence folder appears.
    const plain = await captureMain(['run', '--workspace', ws], pipelineDeps(completed, ok));
    assert.equal(plain.code, EXIT_CODES.GREEN);
    assert.equal(visualCalls.length, 0);
    assert.doesNotMatch(plain.stdout, /visual check/);
    assert.equal(fs.existsSync(path.join(ws, VISUAL_EVIDENCE_DIR)), false);

    // Green + advisory findings stays 0; green + ok stays 0.
    for (const cmd of ['run', 'resume']) {
      const res = await captureMain([cmd, '--workspace', ws, '--with-visual'], pipelineDeps(completed, advisory));
      assert.equal(res.code, EXIT_CODES.GREEN, `${cmd}: ${res.stderr}`);
      assert.match(res.stdout, /visual check \(advisory\): advisory_findings \(1 screen\(s\), 1 advisory finding\(s\)\)/);
      assert.match(res.stdout, /exit code: 0 \(completed\)$/);
    }
    assert.equal(visualCalls.at(-1)?.workspaceDir, ws);
    assert.equal(readReport(ws).status, 'advisory_findings');

    // A visual infrastructure error turns only a green run into 3.
    const greenBroken = await captureMain(['run', '--workspace', ws, '--with-visual'], pipelineDeps(completed, broken));
    assert.equal(greenBroken.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(greenBroken.stderr, /visual check failed: capture of home failed/);
    assert.match(greenBroken.stdout, /exit code: 3 \(visual_check_error\)$/);

    // A real failure (1) is kept with clean, advisory or broken visuals.
    for (const visual of [ok, advisory, broken]) {
      const res = await captureMain(['run', '--workspace', ws, '--with-visual'], pipelineDeps(failing, visual));
      assert.equal(res.code, EXIT_CODES.FAILURE, res.stdout);
      assert.match(res.stdout, /exit code: 1 \(failing_tests\)$/);
    }

    // Waiting for a findings decision (2) runs the visual step and stays 2, even on a visual error.
    writeDecisions(ws, [pendingFinding('dec-a')]);
    for (const visual of [ok, broken]) {
      const before = visualCalls.length;
      const res = await captureMain(['resume', '--workspace', ws, '--with-visual'], pipelineDeps(awaitingFindings, visual));
      assert.equal(res.code, EXIT_CODES.AWAITING_DECISION, res.stdout);
      assert.equal(visualCalls.length, before + 1);
      assert.match(res.stdout, /exit code: 2 \(awaiting_decision\)$/);
    }

    // Paused, strategy wait and a stage range that stops before execution: not run.
    const notRun: Array<[EngineOutcome, number]> = [
      [outcome('paused_budget', 'automation'), EXIT_CODES.INFRA_OR_PAUSED],
      [outcome('awaiting_decision', 'awaiting_strategy_decision'), EXIT_CODES.AWAITING_DECISION],
      [outcome('completed', 'automation', { stageRange: { from: 'watcher', to: 'automation', stoppedEarly: true } }), EXIT_CODES.GREEN],
      [outcome('failed', 'automation'), EXIT_CODES.FAILURE],
    ];
    for (const [value, code] of notRun) {
      const before = visualCalls.length;
      const res = await captureMain(['run', '--workspace', ws, '--with-visual'], pipelineDeps(value, broken));
      assert.equal(res.code, code, `${value.status}/${value.stage}`);
      assert.equal(visualCalls.length, before, `${value.status}/${value.stage}: visual not run`);
      assert.match(res.stdout, /visual check: not run \(/);
    }

    // --with-visual takes no value.
    const valued = await captureMain(['run', '--workspace', ws, '--with-visual=yes'], pipelineDeps(completed, ok));
    assert.equal(valued.code, EXIT_CODES.INFRA_OR_PAUSED);
  } finally {
    cleanup(root);
  }
});

function writeDecisionWorkspace(ws: string): void {
  writeJson(path.join(controlDirFor(ws), 'meta.json'), {
    version: 2,
    scenario: 'demo',
    clock: '2026-12-17T00:00:00.000Z',
    date: '2026-12-17',
    workspaceDir: ws,
    controlDir: controlDirFor(ws),
    trackerHashes: {},
    protectedFileHashes: {},
    inputsFingerprint: 'fixture',
    createdAt: '2026-12-17T00:00:00.000Z',
  });
  writeJson(path.join(controlDirFor(ws), 'state.json'), {
    version: 2,
    stage: 'awaiting_findings_decision',
    jobs: {},
    updatedAt: '2026-12-17T00:00:00.000Z',
    executionSummary: { ...failingSummary, appBuild: 'build-1', suiteMode: 'merge', hardGate: false },
  });
}

test('CLI decide --resume and ingest-decision --resume take --with-visual; it is refused without --resume', async () => {
  const { root, ws } = makeWorkspace([screen('home')]);
  try {
    writeDecisionWorkspace(ws);
    const completed = outcome('completed', 'completed');
    const failing: EngineOutcome = { ...completed, state: { ...completed.state, executionSummary: failingSummary } };
    const visualCalls: RunVisualCheckOptions[] = [];
    const ok = visualDeps({}, visualCalls).runVisualCheck;
    const broken: CliDeps['runVisualCheck'] = async (opts) => {
      visualCalls.push(opts);
      throw new Error('capture infrastructure down');
    };

    writeDecisions(ws, [pendingFinding('dec-a')]);
    const decided = await captureMain(['decide', '--workspace', ws, '--id', 'dec-a', '--status', 'approved', '--resume', '--with-visual'], pipelineDeps(completed, ok));
    assert.equal(decided.code, EXIT_CODES.GREEN, decided.stderr);
    assert.match(decided.stdout, /decided dec-a: approved/);
    assert.match(decided.stdout, /visual check \(advisory\): ok/);
    assert.equal(decided.stdout.match(/exit code:/g)?.length, 1, 'exactly one exit line');
    assert.match(decided.stdout, /exit code: 0 \(completed\)$/);
    assert.equal(visualCalls.length, 1);

    writeDecisions(ws, [pendingFinding('dec-b')]);
    const decidedBroken = await captureMain(['decide', '--workspace', ws, '--id', 'dec-b', '--status', 'approved', '--resume', '--with-visual'], pipelineDeps(completed, broken));
    assert.equal(decidedBroken.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(decidedBroken.stdout, /exit code: 3 \(visual_check_error\)$/);

    writeDecisions(ws, [pendingFinding('dec-c')]);
    const decidedFailing = await captureMain(['decide', '--workspace', ws, '--id', 'dec-c', '--status', 'approved', '--resume', '--with-visual'], pipelineDeps(failing, broken));
    assert.equal(decidedFailing.code, EXIT_CODES.FAILURE, 'a visual error never masks a real failure');

    // A decision that leaves another blocker does not resume: visual is not run, the 2 stays.
    writeDecisions(ws, [pendingFinding('dec-d'), pendingFinding('dec-e')]);
    const before = visualCalls.length;
    const blocked = await captureMain(['decide', '--workspace', ws, '--id', 'dec-d', '--status', 'approved', '--resume', '--with-visual'], pipelineDeps(completed, broken));
    assert.equal(blocked.code, EXIT_CODES.AWAITING_DECISION);
    assert.equal(visualCalls.length, before);
    assert.match(blocked.stdout, /visual check: not run \(the run did not resume\)/);
    assert.match(blocked.stdout, /exit code: 2 \(blocking_decisions_remain\)$/);

    writeDecisions(ws, [pendingFinding('dec-f')]);
    const ingested = await captureMain([
      'ingest-decision', '--workspace', ws, '--source', 'chat', '--by', 'alice', '--comment', '/qa decide dec-f approved fine',
      '--resume', '--with-visual',
    ], pipelineDeps(completed, ok));
    assert.equal(ingested.code, EXIT_CODES.GREEN, ingested.stderr);
    assert.match(ingested.stdout, /visual check \(advisory\): ok/);
    assert.match(ingested.stdout, /exit code: 0 \(completed\)$/);

    // Without --resume, --with-visual is a resume-only flag (like --reset-policy).
    writeDecisions(ws, [pendingFinding('dec-g')]);
    const calls = visualCalls.length;
    const ingestNoResume = await captureMain([
      'ingest-decision', '--workspace', ws, '--source', 'chat', '--by', 'alice', '--comment', '/qa decide dec-g approved fine', '--with-visual',
    ], pipelineDeps(completed, ok));
    assert.equal(ingestNoResume.code, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(ingestNoResume.stderr, /resume-only flag\(s\) require --resume: --with-visual/);
    await assert.rejects(
      main(['decide', '--workspace', ws, '--id', 'dec-g', '--status', 'approved', '--with-visual'], pipelineDeps(completed, ok)),
      /resume-only flag\(s\) require --resume: --with-visual/,
    );
    assert.equal(visualCalls.length, calls);
    const inbox = JSON.parse(fs.readFileSync(path.join(controlDirFor(ws), 'decisions.json'), 'utf8')) as { items: DecisionItem[] };
    assert.equal(inbox.items[0].status, 'pending', 'a refused invocation decides nothing');
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- archive binary safety

test('archive keeps visual-evidence PNGs byte-exact and never archives a corrupt redacted PNG', async () => {
  const { root, ws } = makeWorkspace([screen('home')]);
  try {
    await check(ws);
    const fakeKey = ['AKIA', 'FAKEVISUAL', 'ZZZZZZZZ'].join('');
    const secretPng = makePng(12, 12, { text: `aws ${fakeKey}` });
    fs.writeFileSync(path.join(ws, VISUAL_EVIDENCE_DIR, 'secret.png'), secretPng);
    const textWithSecret = Buffer.from(`note ${fakeKey}\n`);
    fs.writeFileSync(path.join(ws, VISUAL_EVIDENCE_DIR, 'notes.txt'), textWithSecret);

    const controlDir = path.join(root, 'control');
    const snapDir = snapshotPreAudit(ws, controlDir);
    const snap = (rel: string): string => path.join(snapDir, 'work', 'visual-evidence', rel);
    for (const name of ['home.png', 'report.json', 'report.md']) {
      assert.deepEqual(fs.readFileSync(snap(name)), fs.readFileSync(path.join(ws, VISUAL_EVIDENCE_DIR, name)), `${name} is copied byte for byte`);
    }
    assert.equal(inspectPng(fs.readFileSync(snap('home.png')), 'archived').sha256, readReport(ws).screens[0].live_sha256);
    assert.equal(fs.existsSync(snap('secret.png')), false, 'a PNG that needs redaction is skipped, not corrupted');
    assert.equal(fs.readFileSync(snap('notes.txt'), 'utf8').includes(fakeKey), false, 'text is still redacted');
    assert.deepEqual(
      fs.readdirSync(path.join(snapDir, 'work', 'evidence')),
      ['cart-001.json'],
      'functional evidence stays separate from visual evidence',
    );

    // The rule itself: exact bytes when clean, null for a PNG needing redaction, redacted bytes otherwise.
    const clean = makePng(8, 8);
    assert.equal(archivableFileBytes(clean), clean);
    assert.equal(archivableFileBytes(secretPng), null);
    const blob = Buffer.concat([Buffer.from([0x00, 0xff]), Buffer.from(` ${fakeKey} `)]);
    const redacted = archivableFileBytes(blob);
    assert.ok(redacted && !redacted.toString('latin1').includes(fakeKey));
  } finally {
    cleanup(root);
  }
});

// ---------------------------------------------------------------- subprocess CLI exit contract

test('CLI subprocess visual-check exits 0 on skipped workspace and 3 on invalid input', () => {
  const { root, ws } = makeWorkspace();
  try {
    const skipped = spawnSync(
      process.execPath,
      [path.join(ROOT, 'v2', 'cli.ts'), 'visual-check', '--workspace', ws, '--json'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(skipped.status, EXIT_CODES.GREEN, skipped.stderr);
    const parsed = JSON.parse(skipped.stdout) as { status: string; reason?: string };
    assert.equal(parsed.status, 'skipped');
    assert.equal(parsed.reason, 'no_visual_refs');

    const badScreen = spawnSync(
      process.execPath,
      [path.join(ROOT, 'v2', 'cli.ts'), 'visual-check', '--workspace', ws, '--screen', 'missing'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30_000 },
    );
    assert.equal(badScreen.status, EXIT_CODES.INFRA_OR_PAUSED);
    assert.match(badScreen.stderr, /unknown screen id\(s\): missing/);
  } finally {
    cleanup(root);
  }
});
