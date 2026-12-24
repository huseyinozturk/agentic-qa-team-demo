// Records the network of an unmodified Playwright spec, jail side (real, Phase 4a
// of docs/adr/startup-onboarding-roadmap.md).
//
// `node --import <this file> cli.js test <spec>` loads it into the Playwright
// process and, because a forked worker inherits the option, into the worker that
// runs the spec. Neither the spec nor its config is changed. In the worker, and
// only there, every Chromium context gets a recorder (recorder.ts). The recorder
// listens; it intercepts nothing, so the spec sees the application as always.
//
// Nothing is written to a file. When a context closes, its session values are
// read, replaced in what was recorded, and one line per context goes to the
// reporter (spec-reporter.ts) through the worker's own message channel. A context
// whose session values cannot be read hands over nothing but that fact.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Browser, BrowserContext, BrowserType, Page } from 'playwright';
import { readBrowserStorage, SessionValues, succeededWithin } from '../broker/capture-auth.ts';
import { NetworkRecorder } from './recorder.ts';
import { LINE_PREFIX_ENV, type RawRequest } from './types.ts';

/** What the worker tells the reporter. */
export type WorkerLine =
  | { context: 'opened' }
  | { context: 'recorded'; requests: RawRequest[]; omitted: number; session_values: string[] }
  | { context: 'unreadable' };

const SETTLE_TIMEOUT_MS = 5_000;
const STORAGE_TIMEOUT_MS = 10_000;

const prefix = process.env[LINE_PREFIX_ENV] ?? '';
/** Playwright forks its workers; the process with the command line has no parent to talk to. */
const forked = process.send !== undefined;
// The spec, the browser and what they print have no use for it.
if (forked) delete process.env[LINE_PREFIX_ENV];

const values = new SessionValues();
const resources = new Map<string, number>();

/** A line of its own, also after a spec that printed something without a line break. */
function tell(line: WorkerLine): void {
  process.stdout.write(`\n${prefix}${JSON.stringify(line)}\n`);
}

function webOrigin(address: string): string | null {
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The pages of one context whose session storage must be read. It is gone with
 * its page, and a page can close itself (`window.close()`) before anybody read it.
 */
class WatchedPages {
  /** Whether every page that is gone was read before. */
  allReadable = true;
  private readonly context: BrowserContext;
  /** Pages that showed a document of a web origin, and those that were read since their last one. */
  private readonly visited = new WeakSet<Page>();
  private readonly read = new WeakSet<Page>();

  constructor(context: BrowserContext) {
    this.context = context;
    context.on('page', (page) => this.watch(page));
  }

  private watch(page: Page): void {
    this.shows(page, page.url()); // The first document of a popup can be there already.
    page.on('framenavigated', (frame) => this.shows(page, frame.url()));
    page.on('close', () => {
      if (this.visited.has(page) && !this.read.has(page)) this.allReadable = false;
    });
    const close = page.close.bind(page);
    page.close = async (options) => {
      // Of a page that is gone already, the event above has decided.
      if (!page.isClosed() && !(await succeededWithin(this.readPage(page), STORAGE_TIMEOUT_MS))) this.allReadable = false;
      await close(options);
    };
  }

  private shows(page: Page, address: string): void {
    if (webOrigin(address) === null) return;
    values.addUrl(address);
    this.visited.add(page);
    this.read.delete(page);
  }

  /** Collect the session storage of one page, together with the cookies and the local storage of its context. */
  private async readPage(page: Page): Promise<void> {
    const origin = webOrigin(page.url());
    if (origin === null) {
      // On a blank or an error page the storage of the document before it is out of reach.
      if (this.visited.has(page)) throw new Error('the page left its origin');
      return;
    }
    values.addUrl(page.url());
    const devtools = await this.context.newCDPSession(page);
    await readBrowserStorage(this.context, devtools, origin, values);
    this.read.add(page);
    await devtools.detach().catch(() => {});
  }

  /** Read what is still open. */
  async readOpen(): Promise<void> {
    const { cookies, origins } = await this.context.storageState();
    for (const cookie of cookies) values.addCookie(cookie);
    for (const { localStorage: items } of origins) for (const { name, value } of items) values.addNamed(name, value);
    for (const page of this.context.pages()) await this.readPage(page);
  }
}

/** Record one context, and hand over what was recorded just before it closes. */
function watchContext(context: BrowserContext, webUrl: string): () => Promise<void> {
  tell({ context: 'opened' });
  const recorder = new NetworkRecorder({ values, webUrl, resources, readBodies: true });
  recorder.attach(context);
  const pages = new WatchedPages(context);
  let handedOver: Promise<void> | null = null;
  const handOver = async (): Promise<void> => {
    await recorder.settle(SETTLE_TIMEOUT_MS);
    const readable = await succeededWithin(pages.readOpen(), STORAGE_TIMEOUT_MS);
    tell(pages.allReadable && readable
      ? { context: 'recorded', requests: values.scrubDeep(recorder.take()), omitted: recorder.omitted, session_values: values.list() }
      : { context: 'unreadable' });
  };
  const flush = (): Promise<void> => (handedOver ??= handOver());
  const close = context.close.bind(context);
  context.close = async (options) => {
    await flush();
    await close(options);
  };
  return flush;
}

function watchBrowser(browser: Browser, webUrl: string): void {
  const flushes: Array<() => Promise<void>> = [];
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (options = {}) => {
    // An archive, a video or a download would put headers, bodies and page content into a file.
    const { recordHar: _har, recordVideo: _video, ...rest } = options;
    const context = await newContext({ ...rest, acceptDownloads: false });
    flushes.push(watchContext(context, webUrl));
    return context;
  };
  const close = browser.close.bind(browser);
  browser.close = async (options) => {
    await Promise.all(flushes.map((flush) => flush()));
    await close(options);
  };
}

/**
 * The jail lets a profile run write nothing but the browser's private temporary
 * folder: a trace, an archive, a video or a storage state holds headers and
 * bodies. Playwright still creates its output folder before it starts a worker,
 * and stops when it cannot, so that one request is answered without a folder.
 */
function withoutOutputFolder(output: string): void {
  const mkdir = fs.promises.mkdir;
  const inOutput = (target: unknown): boolean => typeof target === 'string' && !path.relative(output, target).startsWith('..');
  fs.promises.mkdir = (async (target: string, options: fs.MakeDirectoryOptions) =>
    (inOutput(target) ? undefined : await mkdir(target, options))) as typeof fs.promises.mkdir;
}

if (!forked && prefix !== '' && process.env.PW_OUTPUT_DIR) withoutOutputFolder(process.env.PW_OUTPUT_DIR);

if (forked && prefix !== '') {
  const webUrl = process.env.WEB_URL ?? '';
  for (const [name, value] of Object.entries(process.env)) if (name.startsWith('QA_ACTOR_') && value) values.add(value);
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY']) {
    try {
      values.add(new URL(process.env[name] ?? '').password); // It also adds the decoded form.
    } catch {
      // No proxy, or no address that Node would accept as one.
    }
  }
  // The same Playwright the worker itself uses, whatever this repository has installed.
  const { chromium } = createRequire(process.argv[1]!)('playwright-core') as { chromium: BrowserType };
  const launch = chromium.launch.bind(chromium);
  chromium.launch = async (options) => {
    const browser = await launch(options);
    // Only a test worker has an index; Playwright forks other helpers too.
    if (process.env.TEST_WORKER_INDEX !== undefined) watchBrowser(browser, webUrl);
    return browser;
  };
}
