// Ticket #225: requirements intake from free-text documents and tickets
// (docs/real-world-adoption.md sections 2 and 3).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initWorkspace, controlDirFor, extractStatementInventory, loadWorkspaceMeta } from '../orchestrator/workspace.ts';
import { runVerifyGate, checkStrategyGate, checkAreaCasesGate } from '../orchestrator/gates.ts';
import { checkCaseSuggestionsGate } from '../case-suggestions.ts';
import { buildPrdAnalysis, renderPrdAnalysisMarkdown } from '../prd-analysis.ts';
import { runConnectorTool } from '../broker/connectors.ts';
import { lintSpecFile } from '../broker/tools.ts';
import { planSpecPublication } from '../spec-publish.ts';
import { decideItem, loadInbox } from '../inbox.ts';
import { loadRunState, saveRunState } from '../orchestrator/state.ts';
import {
  EMPTY_USAGE,
  FakeAdapter,
  type AdapterRegistry,
  type AdapterResult,
  type JobRequest,
} from '../adapters/index.ts';
import { runPipeline, type EngineOptions } from '../orchestrator/engine.ts';
import type { RunRecord } from '../orchestrator/runner.ts';
import type { AreaCasesOutput, AtomicRule, StatementPart, StrategyGroup, TestCase } from '../schemas.ts';
import { main, type CliDeps } from '../cli.ts';
import {
  INTAKE_MODES,
  MAX_INTAKE_FILE_BYTES,
  extractFreeTextDocumentStatements,
  extractTicketStatements,
  intakeRequirements,
  validateIntakeMode,
  type IntakeTicket,
} from '../requirements-intake.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tmpDirs: string[] = [];
const tmpDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
};
process.on('exit', () => {
  for (const dir of tmpDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function makeWorkspace(prefix: string): { root: string; ws: string } {
  const root = tmpDir(prefix);
  const ws = path.join(root, 'ws');
  return { root, ws };
}

function initializeWorkspace(prefix: string): { root: string; ws: string; meta: ReturnType<typeof initWorkspace> } {
  const { root, ws } = makeWorkspace(prefix);
  const meta = initWorkspace('baseline-clean', ws);
  return { root, ws, meta };
}

function countIntakeFiles(ws: string): number {
  let count = 0;
  for (const dir of ['inputs/docs', 'inputs/designs']) {
    const abs = path.join(ws, dir);
    if (!fs.existsSync(abs)) continue;
    const visit = (current: string): void => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const p = path.join(current, entry.name);
        if (entry.isDirectory()) visit(p);
        else if (entry.isFile() && (entry.name.endsWith('.md') || entry.name.endsWith('.txt'))) count += 1;
      }
    };
    visit(abs);
  }
  return count;
}

async function captureMain(
  argv: string[],
  deps: CliDeps = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const originalStdoutWrite = process.stdout.write;
  console.log = (...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  };
  process.stdout.write = ((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await main(argv, deps);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.stdout.write = originalStdoutWrite;
  }
}

// ---------------------------------------------------------------- free-text parser

test('extractFreeTextDocumentStatements parses headings, lists, paragraphs, tables, blockquotes and ignores noise', () => {
  const markdown = [
    '---',
    'title: Checkout requirements',
    'owner: product',
    '---',
    '# Checkout',
    '',
    'Intro paragraph line one',
    'continues on line two.',
    '',
    '## Coupons',
    '',
    '- Users can apply one coupon per order.',
    '  Applies to the cart total.',
    '* A second bullet requirement.',
    '+ A plus bullet requirement.',
    '1. Numbered requirement one.',
    '2) Numbered requirement two',
    '   with a continuation.',
    '',
    '- ok',
    '- **',
    '<!-- hidden single-line comment requirement -->',
    '',
    '```ts',
    'const fake = "§1.1 fenced code is not a statement";',
    '```',
    '~~~',
    'tilde fenced block ignored',
    '~~~',
    '',
    '> Blockquote requirement is case-insensitive.',
    '',
    '<!-- multi',
    'line hidden',
    '-->',
    '',
    '| Code | Behaviour |',
    '| --- | --- |',
    '| SAVE10 | Reduces the total by 10% |',
    '| FREE | Applies no discount |',
    '',
    '---',
    '',
    'Inline token=abc123 should be redacted.',
    'Also sk-fake-0123456789 must be redacted.',
    '| alpha | beta |',
  ].join('\n');

  const entries = extractFreeTextDocumentStatements(markdown, {
    file: 'docs/checkout.md',
    prefix: 'DOC CHECKOUT',
    skipTaggedLines: false,
  });

  assert.deepEqual(
    entries.map((entry) => entry.id),
    [
      'DOC CHECKOUT P1',
      'DOC CHECKOUT P2',
      'DOC CHECKOUT P3',
      'DOC CHECKOUT P4',
      'DOC CHECKOUT P5',
      'DOC CHECKOUT P6',
      'DOC CHECKOUT P7',
      'DOC CHECKOUT P8',
      'DOC CHECKOUT P9',
      'DOC CHECKOUT P10',
      'DOC CHECKOUT P11',
    ],
  );
  assert.deepEqual(entries.map((entry) => entry.text), [
    'Intro paragraph line one continues on line two.',
    'Users can apply one coupon per order. Applies to the cart total.',
    'A second bullet requirement.',
    'A plus bullet requirement.',
    'Numbered requirement one.',
    'Numbered requirement two with a continuation.',
    'Blockquote requirement is case-insensitive.',
    'Code: SAVE10; Behaviour: Reduces the total by 10%',
    'Code: FREE; Behaviour: Applies no discount',
    'Inline token=[REDACTED:key-value] should be redacted. Also [REDACTED:vendor-prefix] must be redacted.',
    'alpha; beta',
  ]);
  const joined = entries.map((entry) => entry.text).join('\n');
  assert.doesNotMatch(joined, /fenced code/);
  assert.doesNotMatch(joined, /tilde fenced/);
  assert.doesNotMatch(joined, /hidden single-line|multi|line hidden/);
  assert.doesNotMatch(joined, /abc123/);
  assert.doesNotMatch(joined, /sk-fake-0123456789/);

  const lines = markdown.split('\n');
  const lineOf = (needle: string): number => lines.findIndex((line) => line.includes(needle)) + 1;
  assert.equal(entries[0].section, 'Checkout');
  assert.equal(entries[0].line, lineOf('Intro paragraph line one'));
  assert.equal(entries[1].section, 'Checkout > Coupons');
  assert.equal(entries[1].line, lineOf('Users can apply one coupon'));
  assert.equal(entries[2].section, 'Checkout > Coupons');
  assert.equal(entries[5].line, lineOf('2) Numbered requirement two'));
  assert.equal(entries[6].section, 'Checkout > Coupons');
  assert.equal(entries[7].line, lineOf('| SAVE10 |'));
  for (const entry of entries) {
    assert.equal(entry.file, 'docs/checkout.md');
    assert.equal(entry.kind, 'free-text');
    assert.equal(entry.sha256, sha256Hex(entry.text));
  }
  // Redaction paragraph and standalone table row are the last two entries.
  assert.match(entries[entries.length - 2].text, /\[REDACTED:key-value\]/);
  assert.match(entries[entries.length - 2].text, /\[REDACTED:vendor-prefix\]/);

  // Redaction happens inside table/blockquote/bullet text too.
  const secretDoc = '# Secrets\n\n- token=abc123 stays redacted.\n\n| Key | Value |\n| --- | --- |\n| api_key=supersecret | token=abc123 |\n';
  const redacted = extractFreeTextDocumentStatements(secretDoc, { file: 'docs/secrets.md', prefix: 'DOC SECRETS', skipTaggedLines: false });
  assert.equal(redacted.length, 2);
  assert.match(redacted[0].text, /\[REDACTED:key-value\]/);
  assert.doesNotMatch(redacted[0].text, /abc123/);
  assert.match(redacted[1].text, /\[REDACTED:key-value\]/);
  assert.doesNotMatch(redacted[1].text, /supersecret/);
  assert.doesNotMatch(redacted[1].text, /abc123/);
});

test('extractFreeTextDocumentStatements skips tagged lines when requested and handles comments inside prose', () => {
  const doc = [
    '# Mixed',
    '',
    '§1.1: Tagged requirement text here.',
    '',
    '- Free item remains visible.',
    'D1: Design tag line should also be skipped.',
    '',
    'First line of prose',
    '<!-- comment between lines -->',
    'continues after the comment.',
    '',
    '~~~',
    '§2.2: tag inside code is ignored',
    '~~~',
    '',
    'Final prose statement.',
  ].join('\n');
  const skipped = extractFreeTextDocumentStatements(doc, {
    file: 'docs/mixed.md',
    prefix: 'DOC MIXED',
    skipTaggedLines: true,
  });
  assert.deepEqual(skipped.map((entry) => entry.text), [
    'Free item remains visible.',
    'First line of prose continues after the comment.',
    'Final prose statement.',
  ]);
  assert.equal(skipped.every((entry) => entry.kind === 'free-text'), true);

  const notSkipped = extractFreeTextDocumentStatements(doc, {
    file: 'docs/mixed.md',
    prefix: 'DOC MIXED',
    skipTaggedLines: false,
  });
  assert.ok(notSkipped.some((entry) => entry.text.includes('§1.1: Tagged requirement text here.')));
  assert.ok(notSkipped.some((entry) => entry.text.includes('D1: Design tag line should also be skipped.')));
  assert.equal(notSkipped.some((entry) => entry.text.includes('tag inside code')), false);
});

// ---------------------------------------------------------------- ticket extraction

test('extractTicketStatements supports tagged and untagged criteria, descriptions, bodies and title/summary fallbacks', () => {
  const tickets: IntakeTicket[] = [
    {
      key: 'SHOP-12',
      title: 'Coupon checkout',
      summary: 'Summary should not replace the description',
      description: '# Coupon rules\n\n- Shoppers can apply one valid coupon.\n- Invalid codes are refused at checkout.',
      acceptance_criteria: ['AC1: A valid coupon reduces the total.', 'Expired coupons return a clear error.', '   '],
    },
    {
      key: 'SHOP-13',
      title: 'Concise title only',
      summary: 'Summary should not be chosen when title exists',
    },
    {
      key: 'SHOP-14',
      summary: 'Summary fallback ticket text',
    },
    {
      key: 'SHOP-15',
      body: '- Body fallback bullet stays citable.',
      acceptance_criteria: ['token=abc123 is redacted here.'],
    },
    {
      key: 'SHOP-16',
      title: 'Secret title token=abc123',
    },
  ];

  const taggedOnly = extractTicketStatements(tickets, 'tagged-only');
  assert.deepEqual(taggedOnly, [
    { id: 'SHOP-12 AC1', file: 'tracker/all-tickets.json', text: 'A valid coupon reduces the total.' },
  ]);

  const auto = extractTicketStatements(tickets, 'auto');
  const byId = new Map(auto.map((entry) => [entry.id, entry]));
  assert.equal(byId.get('SHOP-12 AC1')?.kind, 'tagged');
  assert.equal(byId.get('SHOP-12 AC1')?.text, 'A valid coupon reduces the total.');
  assert.equal(byId.get('SHOP-12 AC-F1')?.kind, 'free-text');
  assert.equal(byId.get('SHOP-12 AC-F1')?.text, 'Expired coupons return a clear error.');
  assert.equal(byId.get('SHOP-12 AC-F2'), undefined, 'empty untagged criterion is skipped');
  assert.equal(byId.get('SHOP-12 P1')?.kind, 'free-text');
  assert.equal(byId.get('SHOP-12 P1')?.text, 'Shoppers can apply one valid coupon.');
  assert.equal(byId.get('SHOP-12 P1')?.section, 'Coupon rules');
  assert.equal(byId.get('SHOP-12 P1')?.line, 3);
  assert.equal(byId.get('SHOP-12 P2')?.text, 'Invalid codes are refused at checkout.');
  assert.equal(byId.get('SHOP-13 P1')?.text, 'Concise title only');
  assert.equal(byId.get('SHOP-14 P1')?.text, 'Summary fallback ticket text');
  assert.equal(byId.get('SHOP-15 AC-F1')?.text, 'token=[REDACTED:key-value] is redacted here.');
  assert.equal(byId.get('SHOP-15 P1')?.text, 'Body fallback bullet stays citable.');
  assert.equal(byId.get('SHOP-16 P1')?.text, 'Secret title token=[REDACTED:key-value]');
  for (const entry of auto) {
    if (entry.text !== '') assert.equal(entry.sha256, sha256Hex(entry.text));
  }
  assert.equal(new Set(auto.map((entry) => entry.id)).size, auto.length);
});

// ---------------------------------------------------------------- modes & prefixes

function referenceTaggedOnly(
  inputsDir: string,
  tickets: Array<{ key: string; acceptance_criteria?: string[] }>,
): Array<{ id: string; file: string; text: string }> {
  const entries: Array<{ id: string; file: string; text: string }> = [];
  const docSpecs = [
    { file: 'docs/prd.md', prefix: 'PRD' },
    { file: 'docs/api-spec.md', prefix: 'API' },
    { file: 'docs/design-notes.md', prefix: 'DESIGN-NOTES' },
  ];
  for (const { file, prefix } of docSpecs) {
    const abs = path.join(inputsDir, file);
    if (!fs.existsSync(abs)) continue;
    for (const line of fs.readFileSync(abs, 'utf8').split('\n')) {
      const m = /^\s*(?:[-*]\s+)?(?:\*\*)?(§\d+\.\d+)(?:\*\*)?[:\s-]+(.+)$/.exec(line);
      if (m) entries.push({ id: `${prefix} ${m[1]}`, file, text: m[2].trim() });
    }
  }
  const designsDir = path.join(inputsDir, 'designs');
  if (fs.existsSync(designsDir)) {
    for (const name of fs.readdirSync(designsDir).filter((n) => n.endsWith('.md')).sort()) {
      const screen = name.replace(/\.md$/, '');
      const rel = `designs/${name}`;
      for (const line of fs.readFileSync(path.join(designsDir, name), 'utf8').split('\n')) {
        const m = /^\s*(?:[-*]\s+)?(?:\*\*)?(D\d+)(?:\*\*)?[:\s-]+(.+)$/.exec(line);
        if (m) entries.push({ id: `DESIGN ${screen} ${m[1]}`, file: rel, text: m[2].trim() });
      }
    }
  }
  for (const t of tickets) {
    for (const ac of t.acceptance_criteria ?? []) {
      const m = /^\s*(AC\d+)[:\s-]+(.+)$/.exec(ac);
      if (m) entries.push({ id: `${t.key} ${m[1]}`, file: 'tracker/all-tickets.json', text: m[2].trim() });
    }
  }
  return entries;
}

test('intake modes keep bench extraction byte-compatible and parse free-text documents, designs and tickets deterministically', () => {
  const dir = tmpDir('v2-intake-modes-');
  const inputs = path.join(dir, 'inputs');
  fs.mkdirSync(path.join(inputs, 'docs', 'rfcs'), { recursive: true });
  fs.mkdirSync(path.join(inputs, 'designs', 'nested'), { recursive: true });

  fs.writeFileSync(
    path.join(inputs, 'docs', 'prd.md'),
    ['# Product', '', 'Users can always sign out.', '§1.1: Users sign in with a one-time code.', '§1.2: Users sign out cleanly.'].join('\n'),
  );
  fs.writeFileSync(path.join(inputs, 'docs', 'api-spec.md'), ['§2.1: GET /cart returns the total.', '- Untagged API prose line.'].join('\n'));
  fs.writeFileSync(path.join(inputs, 'docs', 'design-notes.md'), '§1.1: Cart badge updates.');
  fs.writeFileSync(path.join(inputs, 'docs', 'checkout-flow.md'), '# Checkout\n\n- Coupons reduce total.\n');
  fs.writeFileSync(path.join(inputs, 'docs', 'rfcs', 'returns.txt'), 'Return requests require an order number.');
  fs.writeFileSync(path.join(inputs, 'docs', 'mixed.md'), '# Mixed\n\n§3.1: Tagged mixed requirement.\n- Untagged mixed bullet requirement.\n');
  fs.writeFileSync(path.join(inputs, 'designs', 'cart.md'), '# Cart\n\nD1: Badge shows count.\nD2: Badge updates.\n');
  fs.writeFileSync(path.join(inputs, 'designs', 'nested', 'checkout.txt'), '# Checkout\n\n- Checkout design free requirement.\n');

  const tickets: IntakeTicket[] = [
    {
      key: 'TM-101',
      title: 'Sign in title',
      description: 'Users sign in from the description.',
      acceptance_criteria: ['AC1: Customer signs in with a code.', 'Untagged ticket criterion text.'],
    },
    { key: 'TM-102', summary: 'Fallback ticket summary' },
  ];

  const defaultEntries = extractStatementInventory(inputs, tickets);
  const explicitTagged = extractStatementInventory(inputs, tickets, { mode: 'tagged-only' });
  const reference = referenceTaggedOnly(inputs, tickets);
  assert.deepEqual(defaultEntries, reference);
  assert.deepEqual(explicitTagged, reference);
  assert.equal(JSON.stringify(defaultEntries), JSON.stringify(reference), 'default inventory must be byte-for-byte bench-compatible');
  assert.deepEqual(defaultEntries.map((entry) => entry.id), [
    'PRD §1.1',
    'PRD §1.2',
    'API §2.1',
    'DESIGN-NOTES §1.1',
    'DESIGN cart D1',
    'DESIGN cart D2',
    'TM-101 AC1',
  ]);

  assert.deepEqual([...INTAKE_MODES], ['auto', 'free-text', 'tagged-only']);
  assert.equal(validateIntakeMode(undefined), 'auto');
  for (const mode of INTAKE_MODES) assert.equal(validateIntakeMode(mode), mode);
  for (const bad of ['bogus', 'AUTO', '__proto__', 'constructor', 'prototype', 1, null, {}]) {
    assert.throws(() => validateIntakeMode(bad as never), /invalid intake mode/);
  }

  const autoEntries = extractStatementInventory(inputs, tickets, { mode: 'auto' });
  const autoById = new Map(autoEntries.map((entry) => [entry.id, entry]));
  assert.equal(autoById.get('PRD §1.1')?.kind, 'tagged');
  assert.equal(autoById.get('PRD §1.1')?.text, 'Users sign in with a one-time code.');
  assert.equal(autoById.get('PRD P1'), undefined, 'tagged document is not free-text parsed in auto mode');
  assert.equal(autoById.get('API P1'), undefined, 'API document has tagged lines, so auto mode skips free text');
  assert.equal(autoById.get('API §2.1')?.text, 'GET /cart returns the total.');
  assert.equal(autoById.get('DESIGN-NOTES §1.1')?.text, 'Cart badge updates.');
  assert.equal(autoById.get('DESIGN cart D1')?.text, 'Badge shows count.');
  assert.equal(autoById.get('DESIGN nested/checkout P1')?.text, 'Checkout design free requirement.');
  assert.equal(autoById.get('DOC CHECKOUT-FLOW P1')?.text, 'Coupons reduce total.');
  assert.equal(autoById.get('DOC CHECKOUT-FLOW P1')?.file, 'docs/checkout-flow.md');
  assert.equal(autoById.get('DOC RFCS/RETURNS P1')?.text, 'Return requests require an order number.');
  assert.equal(autoById.get('DOC MIXED §3.1')?.text, 'Tagged mixed requirement.');
  assert.equal(autoById.get('DOC MIXED P1'), undefined, 'mixed document has tagged lines, so auto mode skips its free text');
  assert.equal(autoById.get('TM-101 AC1')?.kind, 'tagged');
  assert.equal(autoById.get('TM-101 AC-F1')?.kind, 'free-text');
  assert.equal(autoById.get('TM-101 AC-F1')?.text, 'Untagged ticket criterion text.');
  assert.equal(autoById.get('TM-101 P1')?.kind, 'free-text');
  assert.equal(autoById.get('TM-101 P1')?.text, 'Users sign in from the description.');
  assert.equal(autoById.get('TM-102 P1')?.kind, 'free-text');
  assert.equal(autoById.get('TM-102 P1')?.text, 'Fallback ticket summary');

  const freeEntries = extractStatementInventory(inputs, tickets, { mode: 'free-text' });
  const freeById = new Map(freeEntries.map((entry) => [entry.id, entry]));
  assert.equal(freeById.get('PRD P1')?.text, 'Users can always sign out.');
  assert.equal(freeById.get('PRD §1.1')?.kind, 'tagged');
  assert.equal(freeById.get('API P1')?.text, 'Untagged API prose line.');
  assert.equal(freeById.get('DOC MIXED §3.1')?.text, 'Tagged mixed requirement.');
  assert.equal(freeById.get('DOC MIXED P1')?.text, 'Untagged mixed bullet requirement.');
  assert.equal(freeById.get('DOC MIXED P1')?.kind, 'free-text');
  assert.equal(freeById.get('DOC MIXED P1')?.line, 4);
  assert.equal(freeById.get('DESIGN nested/checkout P1')?.text, 'Checkout design free requirement.');
  assert.equal(freeById.get('DESIGN cart P1'), undefined, 'tagged design lines are skipped by the free-text parser');
  assert.equal(freeById.get('DESIGN cart D1')?.kind, 'tagged');
  assert.equal(freeById.get('TM-101 AC1')?.kind, 'tagged');
  assert.equal(new Set(freeEntries.map((entry) => entry.id)).size, freeEntries.length, 'no duplicate statement IDs');
  for (const entry of freeEntries) {
    if (entry.sha256 !== undefined) assert.equal(entry.sha256, sha256Hex(entry.text));
  }
});

test('gates accept free-text API and ticket statements', () => {
  const inventory = [
    { id: 'API P1', file: 'docs/api-spec.md', text: 'POST /coupons applies a coupon and returns 200.' },
    { id: 'DOC CHECKOUT-FLOW P1', file: 'docs/checkout-flow.md', text: 'Applying a coupon reduces the total.' },
    { id: 'SHOP-12 P1', file: 'tracker/all-tickets.json', text: 'Shoppers apply a coupon at checkout.' },
  ];
  const tickets = [{ key: 'SHOP-12', type: 'story', status: 'ready for test', sprint: 'S12' }];

  const missingApiType = checkStrategyGate(
    {
      groups: [
        { id: 'checkout', area: 'checkout', title: 'Checkout', inputs: ['API P1', 'SHOP-12 P1'], test_types: ['smoke', 'regression'], why: 'coupon' },
      ],
      excluded: [],
    },
    inventory,
    tickets,
    ['S12'],
  );
  assert.equal(missingApiType.ok, false);
  assert.ok(missingApiType.errors.some((error) => error.includes('API § => api')));

  const okStrategy = checkStrategyGate(
    {
      groups: [
        { id: 'checkout', area: 'checkout', title: 'Checkout', inputs: ['API P1', 'SHOP-12 P1'], test_types: ['smoke', 'regression', 'api'], why: 'coupon' },
      ],
      excluded: [],
    },
    inventory,
    tickets,
    ['S12'],
  );
  assert.equal(okStrategy.ok, true, okStrategy.errors.join('; '));

  const v1 = checkAreaCasesGate(
    {
      area: 'checkout',
      rules: [
        { rule_id: 'R1', source: 'API P1', condition: 'coupon applied', expected: '200' },
        { rule_id: 'R2', source: 'DOC CHECKOUT-FLOW P1', condition: 'coupon applied', expected: 'reduced total' },
      ],
      cases: [
        {
          id: 'checkout-001',
          title: 'Coupon flow',
          type: 'api',
          suite: 'regression',
          group: 'checkout',
          tickets: ['SHOP-12'],
          status: 'ready',
          covers_rules: ['R1', 'R2'],
          can_fail_rationale: 'Fails if the coupon total is wrong.',
          steps: [
            {
              kind: 'check',
              action: 'apply coupon',
              expected: 'total reduced',
              sources: ['API P1', 'DOC CHECKOUT-FLOW P1'],
              items: [
                { id: 'checkout-001.1.a', kind: 'expectation', text: 'total reduced', source: 'API P1' },
                { id: 'checkout-001.1.b', kind: 'expectation', text: 'response ok', source: 'DOC CHECKOUT-FLOW P1' },
              ],
            },
          ],
        },
      ],
      clarifications: [],
    },
    [{ id: 'checkout', area: 'checkout', title: 'Checkout', inputs: ['API P1', 'DOC CHECKOUT-FLOW P1'], test_types: ['regression', 'api'], why: 'coupon' }],
    inventory,
    new Set(['SHOP-12']),
  );
  assert.equal(v1.ok, true, v1.errors.join('; '));
});

// ---------------------------------------------------------------- workspace intake

test('intakeRequirements ingests external docs, designs and tickets, updates meta hashes and removes the stale verify stamp', () => {
  const { root, ws, meta } = initializeWorkspace('v2-intake-ws-');
  assert.equal(runVerifyGate(meta).ok, true);
  const stamp = path.join(controlDirFor(ws), 'verify-stamp.json');
  assert.equal(fs.existsSync(stamp), true);

  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });
  const docA = path.join(ext, 'requirements.md');
  fs.writeFileSync(
    docA,
    ['# Requirements', '', '## Checkout', '', '- Shoppers can apply one coupon.', '', 'api_key=supersecret must not leak.'].join('\n'),
  );
  const docB = path.join(ext, 'notes.txt');
  fs.writeFileSync(docB, 'Plain text requirement sentence.');
  const design = path.join(ext, 'checkout-flow.txt');
  fs.writeFileSync(design, '# Checkout design\n\n- Coupon field is visible.\n');
  const ticketsFile = path.join(ext, 'tickets.json');
  writeJson(ticketsFile, [
    {
      key: 'SHOP-12',
      title: 'Coupon checkout',
      summary: 'Apply a coupon at checkout',
      status: 'ready for test',
      type: 'story',
      description: '- Shoppers see the discounted total.\n- Invalid coupon codes are refused.',
      acceptance_criteria: ['AC1: A valid coupon reduces the total.', 'Expired coupons show an error.', 'token=abc123 must stay secret.'],
    },
  ]);

  const beforeFiles = countIntakeFiles(ws);
  const result = intakeRequirements(ws, {
    mode: 'auto',
    docs: [docA, docB],
    designs: [design],
    ticketsFile,
  });

  assert.equal(result.workspaceDir, path.resolve(ws));
  assert.equal(result.mode, 'auto');
  assert.equal(result.inventoryPath, path.join(path.resolve(ws), 'inputs', 'statement-inventory.json'));
  assert.equal(result.filesIndexed, beforeFiles + 3);
  assert.deepEqual(result.ingestedDocs, ['docs/requirements.md', 'docs/notes.txt']);
  assert.deepEqual(result.ingestedDesigns, ['designs/checkout-flow.txt']);
  assert.equal(result.ingestedTicketCount, 1);
  assert.equal(result.totalStatements, result.taggedCount + result.freeTextCount);
  assert.equal(result.taggedCount, result.statements.filter((statement) => statement.kind === 'tagged').length);
  assert.equal(result.freeTextCount, result.statements.filter((statement) => statement.kind === 'free-text').length);

  const redactedDoc = fs.readFileSync(path.join(ws, 'inputs', 'docs', 'requirements.md'), 'utf8');
  assert.match(redactedDoc, /\[REDACTED:key-value\]/);
  assert.doesNotMatch(redactedDoc, /supersecret/);
  assert.equal(fs.readFileSync(path.join(ws, 'inputs', 'docs', 'notes.txt'), 'utf8'), 'Plain text requirement sentence.');
  assert.match(fs.readFileSync(path.join(ws, 'inputs', 'designs', 'checkout-flow.txt'), 'utf8'), /Coupon field is visible/);

  const tracker = readJson<{ tickets: Array<Record<string, unknown>> }>(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'));
  const keys = tracker.tickets.map((ticket) => ticket.key as string);
  assert.ok(keys.includes('TM-101'), 'merged tracker keeps existing tickets');
  assert.ok(keys.includes('SHOP-12'));
  assert.equal(keys.filter((key) => key === 'SHOP-12').length, 1);

  const inventory = readJson<{ statements: Array<Record<string, unknown>> }>(result.inventoryPath).statements;
  const statementById = new Map(inventory.map((statement) => [statement.id as string, statement]));
  assert.equal(statementById.get('DOC REQUIREMENTS P1')?.text, 'Shoppers can apply one coupon.');
  assert.equal(statementById.get('DOC REQUIREMENTS P1')?.section, 'Requirements > Checkout');
  assert.equal(statementById.get('DOC REQUIREMENTS P1')?.kind, 'free-text');
  assert.equal(statementById.get('DOC NOTES P1')?.text, 'Plain text requirement sentence.');
  assert.equal(statementById.get('DESIGN checkout-flow P1')?.text, 'Coupon field is visible.');
  assert.equal(statementById.get('SHOP-12 AC1')?.kind, 'tagged');
  assert.equal(statementById.get('SHOP-12 AC-F1')?.kind, 'free-text');
  assert.equal(statementById.get('SHOP-12 P1')?.text, 'Shoppers see the discounted total.');
  assert.equal(statementById.get('SHOP-12 P2')?.text, 'Invalid coupon codes are refused.');
  assert.match(String(statementById.get('SHOP-12 AC-F2')?.text), /\[REDACTED:key-value\]/);
  assert.doesNotMatch(JSON.stringify(inventory), /supersecret|abc123/);
  assert.doesNotMatch(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'), 'utf8'), /abc123/);

  assert.equal(fs.existsSync(stamp), false, 'stale verify stamp must be removed');
  const updatedMeta = loadWorkspaceMeta(ws);
  assert.notEqual(updatedMeta.inputsFingerprint, meta.inputsFingerprint);
  const trackerPath = path.join(ws, 'inputs', 'tracker', 'all-tickets.json');
  assert.equal(updatedMeta.trackerHashes['inputs/tracker/all-tickets.json'], sha256Hex(fs.readFileSync(trackerPath)));
  assert.equal(runVerifyGate(updatedMeta).ok, true);

  // Re-running with no changes is idempotent and keeps the updated verify gate green.
  const second = intakeRequirements(ws, { mode: 'tagged-only' });
  assert.equal(second.mode, 'tagged-only');
  assert.equal(second.freeTextCount, 0);
  assert.equal(second.taggedCount, second.totalStatements);
  assert.equal(loadWorkspaceMeta(ws).trackerHashes['inputs/tracker/all-tickets.json'], sha256Hex(fs.readFileSync(trackerPath)));
  assert.equal(runVerifyGate(loadWorkspaceMeta(ws)).ok, true);
});

test('intakeRequirements merges tickets by key and --replace replaces the ticket list; default mode is auto', () => {
  const { root, ws } = initializeWorkspace('v2-intake-replace-');
  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });

  const first = path.join(ext, 'first.json');
  writeJson(first, { tickets: [{ key: 'SHOP-20', title: 'First external ticket' }] });
  const merged = intakeRequirements(ws, { ticketsFile: first });
  assert.equal(merged.mode, 'auto');
  let tracker = readJson<{ tickets: Array<{ key: string; title?: string; description?: string }> }>(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'));
  let keys = tracker.tickets.map((ticket) => ticket.key);
  assert.ok(keys.includes('TM-101'));
  assert.ok(keys.includes('SHOP-20'));

  const update = path.join(ext, 'update.json');
  writeJson(update, [{ key: 'SHOP-20', title: 'Updated external ticket', description: 'Updated free description.' }]);
  intakeRequirements(ws, { mode: 'free-text', ticketsFile: update });
  tracker = readJson(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'));
  const updated = tracker.tickets.find((ticket) => ticket.key === 'SHOP-20');
  assert.equal(updated?.title, 'Updated external ticket');
  assert.equal(updated?.description, 'Updated free description.');
  assert.equal(tracker.tickets.filter((ticket) => ticket.key === 'SHOP-20').length, 1);
  const updatedInventory = readJson<{ statements: Array<{ id: string; text: string }> }>(path.join(ws, 'inputs', 'statement-inventory.json')).statements;
  assert.ok(updatedInventory.some((statement) => statement.id === 'SHOP-20 P1' && statement.text === 'Updated free description.'));

  const replacement = path.join(ext, 'replace.json');
  writeJson(replacement, [{ key: 'SHOP-30', title: 'Replacement ticket only' }]);
  const replaced = intakeRequirements(ws, { ticketsFile: replacement, replace: true });
  assert.equal(replaced.ingestedTicketCount, 1);
  tracker = readJson(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'));
  assert.deepEqual(tracker.tickets.map((ticket) => ticket.key), ['SHOP-30']);
  assert.equal(loadWorkspaceMeta(ws).trackerHashes['inputs/tracker/all-tickets.json'], sha256Hex(fs.readFileSync(path.join(ws, 'inputs', 'tracker', 'all-tickets.json'))));
  assert.equal(runVerifyGate(loadWorkspaceMeta(ws)).ok, true);

  assert.throws(() => intakeRequirements(ws, { replace: true }), /--replace is only accepted with --tickets/);
});

test('intakeRequirements fails closed on symlinks, FIFOs, oversized files, invalid UTF-8/BOM, prototype keys, bad extensions and unsafe paths', () => {
  const { root, ws } = initializeWorkspace('v2-intake-secure-');
  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });
  const goodDoc = path.join(ext, 'good.md');
  fs.writeFileSync(goodDoc, '# Good\n\nA valid requirement sentence.\n');
  const inventoryBefore = fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8');

  const symlinkDoc = path.join(ext, 'link.md');
  fs.symlinkSync(goodDoc, symlinkDoc);
  assert.throws(() => intakeRequirements(ws, { docs: [symlinkDoc] }), /symlink/);

  const fifoDoc = path.join(ext, 'fifo.md');
  const madeFifo = spawnSync('mkfifo', [fifoDoc], { encoding: 'utf8' });
  if (madeFifo.status === 0) {
    assert.throws(() => intakeRequirements(ws, { docs: [fifoDoc] }), /not a regular file/);
  }

  const hugeDoc = path.join(ext, 'huge.md');
  fs.writeFileSync(hugeDoc, Buffer.alloc(MAX_INTAKE_FILE_BYTES + 1, 0x61));
  assert.throws(() => intakeRequirements(ws, { docs: [hugeDoc] }), /exceeds/);

  const badUtf8 = path.join(ext, 'bad-utf8.md');
  fs.writeFileSync(badUtf8, Buffer.from([0x23, 0x20, 0xff, 0xfe]));
  assert.throws(() => intakeRequirements(ws, { docs: [badUtf8] }), /not valid UTF-8/);

  const bomDoc = path.join(ext, 'bom.md');
  fs.writeFileSync(bomDoc, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# BOM document\n')]));
  assert.throws(() => intakeRequirements(ws, { docs: [bomDoc] }), /BOM/);

  const badExt = path.join(ext, 'bad.json');
  fs.writeFileSync(badExt, '{}');
  assert.throws(() => intakeRequirements(ws, { docs: [badExt] }), /must end in \.md or \.txt/);
  assert.throws(() => intakeRequirements(ws, { designs: [badExt] }), /must end in \.md or \.txt/);

  const dotfile = path.join(ext, '.md');
  fs.writeFileSync(dotfile, '# Hidden dotfile\n');
  assert.throws(() => intakeRequirements(ws, { docs: [dotfile] }), /unsafe filename/);
  const controlName = path.join(ext, 'bad\nname.md');
  assert.throws(() => intakeRequirements(ws, { docs: [controlName] }), /unsafe filename/);
  const nulDoc = path.join(ext, 'nul.md');
  fs.writeFileSync(nulDoc, Buffer.from('Hello \0 world\n'));
  assert.throws(() => intakeRequirements(ws, { docs: [nulDoc] }), /NUL bytes/);

  const badTicketExt = path.join(ext, 'tickets.txt');
  fs.writeFileSync(badTicketExt, '[{"key":"SHOP-1","title":"Bad extension"}]');
  assert.throws(() => intakeRequirements(ws, { ticketsFile: badTicketExt }), /must end in \.json/);

  const symlinkTickets = path.join(ext, 'tickets-link.json');
  const realTickets = path.join(ext, 'tickets-real.json');
  fs.writeFileSync(realTickets, '[{"key":"SHOP-2","title":"Real ticket"}]');
  fs.symlinkSync(realTickets, symlinkTickets);
  assert.throws(() => intakeRequirements(ws, { ticketsFile: symlinkTickets }), /symlink/);

  const badUtf8Tickets = path.join(ext, 'tickets-utf8.json');
  fs.writeFileSync(badUtf8Tickets, Buffer.from([0x5b, 0xff, 0x5d]));
  assert.throws(() => intakeRequirements(ws, { ticketsFile: badUtf8Tickets }), /not valid UTF-8/);

  const bomTickets = path.join(ext, 'tickets-bom.json');
  fs.writeFileSync(bomTickets, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('[{"key":"SHOP-3","title":"BOM ticket"}]')]));
  assert.throws(() => intakeRequirements(ws, { ticketsFile: bomTickets }), /BOM.*not valid JSON|not valid JSON/);

  const protoTickets = path.join(ext, 'tickets-proto.json');
  fs.writeFileSync(protoTickets, '{"tickets":[{"key":"SHOP-4","title":"Proto","__proto__":{"polluted":true}}]}');
  assert.throws(() => intakeRequirements(ws, { ticketsFile: protoTickets }), /prototype key/);

  const badShape = path.join(ext, 'tickets-shape.json');
  fs.writeFileSync(badShape, '{"tickets":[{"key":"SHOP-5","acceptance_criteria":"not an array"}]}');
  assert.throws(() => intakeRequirements(ws, { ticketsFile: badShape }), /acceptance_criteria must be an array/);

  const duplicateKeys = path.join(ext, 'tickets-dupe.json');
  fs.writeFileSync(duplicateKeys, '[{"key":"SHOP-6"},{"key":"SHOP-6"}]');
  assert.throws(() => intakeRequirements(ws, { ticketsFile: duplicateKeys }), /duplicate ticket key/);

  const missingKey = path.join(ext, 'tickets-missing-key.json');
  fs.writeFileSync(missingKey, '[{"title":"No key"}]');
  assert.throws(() => intakeRequirements(ws, { ticketsFile: missingKey }), /key is required/);

  // Workspace inside the repository is refused.
  assert.throws(() => intakeRequirements(process.cwd(), {}), /outside the repository/);
  assert.throws(() => intakeRequirements(path.join(root, 'missing-ws'), {}), /does not exist/);

  // Symlink inside workspace inputs/docs and a planted file symlink are refused.
  const symlinkWs = initializeWorkspace('v2-intake-ws-link-');
  const outsideDir = path.join(symlinkWs.root, 'outside-docs');
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'outside.md'), '# Outside\n\nOutside requirement.\n');
  fs.rmSync(path.join(symlinkWs.ws, 'inputs', 'docs'), { recursive: true, force: true });
  fs.symlinkSync(outsideDir, path.join(symlinkWs.ws, 'inputs', 'docs'));
  assert.throws(() => intakeRequirements(symlinkWs.ws, {}), /symlink/);

  const targetWs = initializeWorkspace('v2-intake-target-link-');
  const outsideDoc = path.join(targetWs.root, 'outside-doc.md');
  fs.writeFileSync(outsideDoc, '# Outside target\n');
  fs.rmSync(path.join(targetWs.ws, 'inputs', 'docs', 'good.md'), { force: true });
  fs.symlinkSync(outsideDoc, path.join(targetWs.ws, 'inputs', 'docs', 'good.md'));
  assert.throws(() => intakeRequirements(targetWs.ws, { docs: [goodDoc] }), /symlink/);
  assert.equal(fs.readFileSync(outsideDoc, 'utf8'), '# Outside target\n');

  // Every refusal above happened before mutating the first workspace.
  assert.equal(fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8'), inventoryBefore);
  assert.equal(fs.existsSync(path.join(ws, 'inputs', 'docs', 'good.md')), false);
});

// ---------------------------------------------------------------- end-to-end pipeline, broker, analysis

function specForCase(ws: string, testCase: TestCase, fileName: string): string {
  const ticketsHeader = testCase.tickets.length > 0 ? testCase.tickets.join(', ') : 'none';
  const lines = [
    `// case: ${testCase.id}`,
    `// tickets: [${ticketsHeader}]`,
    `// name: ${testCase.id}`,
    '// tags: [regression]',
    "import { test, expect } from '@playwright/test';",
    `test('${testCase.id}', async ({ page }) => {`,
    "  await page.goto('/checkout');",
    "  await page.getByTestId('cart-total-text').click();",
  ];
  for (const step of testCase.steps) {
    for (const item of step.items ?? []) {
      lines.push(`  await expect(page.getByTestId('cart-total-text'), '${item.id}').toBeVisible();`);
    }
  }
  lines.push('});', '');
  const rel = `e2e/web/${fileName}`;
  fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
  fs.writeFileSync(path.join(ws, rel), lines.join('\n'));
  return rel;
}

test('free-text workspace runs through the pipeline, connectors and PRD analysis end to end', async () => {
  const { root, ws } = initializeWorkspace('v2-intake-pipeline-');
  fs.rmSync(path.join(ws, 'inputs', 'docs'), { recursive: true, force: true });
  fs.rmSync(path.join(ws, 'inputs', 'designs'), { recursive: true, force: true });
  fs.rmSync(path.join(ws, 'inputs', 'tracker'), { recursive: true, force: true });

  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });
  const prd = path.join(ext, 'prd.md');
  fs.writeFileSync(prd, '# Checkout\n\n- A shopper can apply one coupon per order.\n');
  const api = path.join(ext, 'api-spec.md');
  fs.writeFileSync(api, '# Checkout API\n\nPOST /checkout returns 200 when a valid coupon is applied.\n');
  const flow = path.join(ext, 'checkout-flow.md');
  fs.writeFileSync(flow, '# Checkout flow\n\n- Applying a coupon reduces the cart total.\n');
  const design = path.join(ext, 'checkout.txt');
  fs.writeFileSync(design, '# Checkout design\n\n- Coupon field is shown on checkout.\n');
  const ticketsFile = path.join(ext, 'tickets.json');
  writeJson(ticketsFile, [
    {
      key: 'SHOP-12',
      type: 'story',
      status: 'ready for test',
      priority: 'high',
      labels: ['checkout'],
      summary: 'Coupon checkout',
      description: 'Shoppers can apply a coupon at checkout.',
      acceptance_criteria: ['AC1: A valid coupon reduces the total.'],
    },
  ]);

  const intake = intakeRequirements(ws, {
    mode: 'auto',
    docs: [prd, api, flow],
    designs: [design],
    ticketsFile,
    replace: true,
  });
  const expectedIds = ['PRD P1', 'API P1', 'DOC CHECKOUT-FLOW P1', 'DESIGN checkout P1', 'SHOP-12 P1', 'SHOP-12 AC1'];
  for (const id of expectedIds) {
    assert.ok(intake.statements.some((statement) => statement.id === id), `inventory lacks ${id}`);
  }
  assert.equal(runVerifyGate(loadWorkspaceMeta(ws)).ok, true, 'verify gate accepts updated tracker hash');

  const job = { jobId: 'intake-connectors', role: 'analyst', allowedTools: ['source_get', 'source_search'], workspaceDir: ws };
  const apiStatement = intake.statements.find((statement) => statement.id === 'API P1')!;
  const got = runConnectorTool('source_get', job, { id: 'API P1' }) as Record<string, unknown>;
  assert.equal(got.__toolError, undefined);
  assert.equal(got.id, 'API P1');
  assert.equal(got.text, apiStatement.text);
  assert.equal(got.sha256, apiStatement.sha256);
  assert.equal(got.untrusted, true);
  const searched = runConnectorTool('source_search', job, { q: 'coupon checkout' }) as Record<string, unknown>;
  assert.equal(searched.__toolError, undefined);
  assert.ok((searched.total as number) >= 1);
  assert.ok((searched.matches as Array<{ id: string }>).some((match) => match.id === 'SHOP-12 P1'));
  assert.equal(searched.untrusted, true);

  const inventory = new Map(intake.statements.map((statement) => [statement.id, statement]));
  // The strategist groups the SHOP-12 key, which stands for every SHOP-12
  // statement, so both its tagged AC and its free-text description need parts.
  const statementIdsForRules = ['PRD P1', 'API P1', 'DOC CHECKOUT-FLOW P1', 'DESIGN checkout P1', 'SHOP-12 P1', 'SHOP-12 AC1'];
  const rules: AtomicRule[] = statementIdsForRules.map((source) => ({
    rule_id: `${source}-R1`,
    source,
    condition: `condition for ${source}`,
    expected: `expected for ${source}`,
  }));
  const partsFor = (statementId: string, partId: string): StatementPart => ({
    part_id: partId,
    text: inventory.get(statementId)!.text,
    kind: 'testable',
    rule_ids: [`${statementId}-R1`],
  });
  const statementParts = statementIdsForRules.map((statementId, index) => ({
    statement_id: statementId,
    parts: [partsFor(statementId, `part-${index + 1}`)],
  }));
  const uiItems = statementIdsForRules.map((statementId, index) => ({
    id: `checkout-001.1.${String.fromCharCode(97 + index)}`,
    kind: 'expectation' as const,
    text: `check ${statementId}`,
    source: statementId,
    expected_kind: 'literal' as const,
    expected_value: true,
  }));
  const apiItems = [
    {
      id: 'checkout-002.1.a',
      kind: 'expectation' as const,
      text: 'check API P1',
      source: 'API P1',
      expected_kind: 'literal' as const,
      expected_value: true,
    },
  ];
  const cases: TestCase[] = [
    {
      id: 'checkout-001',
      title: 'Checkout coupon UI',
      type: 'regression',
      suite: 'regression',
      group: 'checkout',
      tickets: ['SHOP-12'],
      status: 'ready',
      covers_rules: rules.map((rule) => rule.rule_id),
      can_fail_rationale: 'Fails if the coupon UI requirement regresses.',
      steps: [
        {
          kind: 'check',
          action: 'apply coupon on checkout',
          expected: 'coupon applies',
          sources: statementIdsForRules,
          items: uiItems,
        },
      ],
    },
    {
      id: 'checkout-002',
      title: 'Checkout coupon API',
      type: 'api',
      suite: 'regression',
      group: 'checkout',
      tickets: ['SHOP-12'],
      status: 'ready',
      covers_rules: rules.map((rule) => rule.rule_id),
      can_fail_rationale: 'Fails if the coupon API result changes.',
      steps: [
        {
          kind: 'check',
          action: 'POST /checkout with coupon',
          expected: '200 response',
          sources: ['API P1'],
          items: apiItems,
        },
      ],
    },
  ];
  const analystOutput: Record<string, unknown> = {
    schema_version: 2,
    area: 'checkout',
    statement_parts: statementParts,
    rules,
    cases,
    clarifications: [],
  };

  const baseUsage = { ...EMPTY_USAGE('fake'), turns: 1 };
  const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
    const ok = (parsed: unknown): AdapterResult => {
      fs.rmSync(path.join(ws, req.outputPath), { force: true });
      return { status: 'ok', parsed, usage: baseUsage, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    };
    if (req.role.id === 'watcher') {
      const watchPath = path.join(ws, req.contextFiles[0]);
      const watchData = fs.existsSync(watchPath)
        ? readJson<{ changedTickets?: Array<{ key: string }>; tickets?: Array<{ key: string }> }>(watchPath)
        : {};
      const changed = watchData.changedTickets ?? watchData.tickets ?? [];
      return ok({
        date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-16',
        tickets: changed.map((ticket) => ({ key: ticket.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
        chat: [],
        quoted_instructions: [],
      });
    }
    if (req.role.id === 'strategist') {
      return ok({
        groups: [
          {
            id: 'checkout',
            area: 'checkout',
            title: 'Checkout coupon',
            inputs: ['PRD P1', 'API P1', 'DOC CHECKOUT-FLOW P1', 'DESIGN checkout P1', 'SHOP-12 P1', 'SHOP-12'],
            test_types: ['smoke', 'regression', 'api'],
            why: 'coupon checkout flow',
          },
        ],
        excluded: [],
      });
    }
    if (req.role.id === 'analyst') return ok(analystOutput);
    if (req.role.id === 'automation-web') {
      const ready = cases.filter((testCase) => testCase.status === 'ready' && testCase.type !== 'api');
      const specs = ready.map((testCase) => ({
        case_id: testCase.id,
        spec_path: specForCase(ws, testCase, `${testCase.id}-web.spec.ts`),
        state: 'verified',
        run_id: `run-${testCase.id}`,
        evidence: 'ok',
        checked_rules: testCase.covers_rules,
      }));
      return ok({ kind: 'web', area: 'checkout', specs });
    }
    if (req.role.id === 'automation-api') {
      const ready = cases.filter((testCase) => testCase.status === 'ready' && testCase.type === 'api');
      const specs = ready.map((testCase) => ({
        case_id: testCase.id,
        spec_path: specForCase(ws, testCase, `${testCase.id}-api.spec.ts`),
        state: 'verified',
        run_id: `run-${testCase.id}`,
        evidence: 'ok',
        checked_rules: testCase.covers_rules,
      }));
      return ok({ kind: 'api', area: 'checkout', specs });
    }
    if (req.role.id === 'auditor') {
      return ok({
        auditor_model: 'gemini-4-neon',
        verdict: 'agree',
        checks_performed: { cases_checked: 2, specs_checked: 2, findings_checked: 0 },
        disagreements: [],
        summary: 'All clean.',
      });
    }
    throw new Error(`unexpected role ${req.role.id}`);
  });
  const registry: AdapterRegistry = { opencode: fake, fake };
  const options: EngineOptions = {
    workspaceDir: ws,
    adapters: registry,
    concurrency: 1,
    autoAcceptStrategy: true,
    flagsProvider: () => ({ 'WEB-flag': false }),
    suiteExecutor: async (): Promise<RunRecord[]> => [
      { caseId: 'checkout-001', ok: true },
      { caseId: 'checkout-002', ok: true },
    ],
  };
  const outcome = await runPipeline(options);
  assert.equal(outcome.status, 'completed', outcome.message);
  assert.equal(outcome.state.stage, 'completed');

  const savedCases = readJson<AreaCasesOutput>(path.join(ws, 'work', 'cases', 'checkout.json'));
  assert.equal(savedCases.schema_version, 2);
  assert.deepEqual(
    savedCases.statement_parts?.map((decomposition) => decomposition.statement_id),
    statementIdsForRules,
  );
  assert.ok(savedCases.statement_parts?.some((decomposition) => decomposition.statement_id === 'DOC CHECKOUT-FLOW P1'));
  assert.ok(savedCases.statement_parts?.some((decomposition) => decomposition.statement_id === 'SHOP-12 P1'));
  assert.equal(runVerifyGate(loadWorkspaceMeta(ws)).ok, true);

  // Spec headers carrying real-world tracker keys (`SHOP-12`) pass spec_lint,
  // checkAutomationAreaGate (already run above) and planSpecPublication, while
  // unknown non-TM keys are still refused by lintSpecFile.
  const targetRepo = path.join(root, 'app-repo');
  fs.mkdirSync(targetRepo, { recursive: true });
  const publishPlan = planSpecPublication(ws, { targetRepo, requireVerified: true, noGit: true });
  assert.deepEqual(publishPlan.specs.flatMap((spec) => spec.caseIds), ['checkout-001', 'checkout-002']);

  const badTicketSpecRel = 'e2e/web/checkout-001-unknown-ticket.spec.ts';
  fs.writeFileSync(
    path.join(ws, badTicketSpecRel),
    fs.readFileSync(path.join(ws, publishPlan.specs[0].sourcePath), 'utf8').replace('[SHOP-12]', '[XX-1]'),
  );
  const badLint = lintSpecFile(ws, badTicketSpecRel, cases);
  assert.equal(badLint.ok, false);
  assert.ok(badLint.problems.some((problem) => problem.rule === 'tickets'));
  fs.rmSync(path.join(ws, badTicketSpecRel));

  // checkCaseSuggestionsGate accepts free-text statements and tickets too.
  const suggestion = checkCaseSuggestionsGate(analystOutput, {
    area: 'checkout',
    inventory: intake.statements,
    ticketKeys: new Set(['SHOP-12']),
    requireV2: true,
  });
  assert.equal(suggestion.ok, true, suggestion.errors.join('; '));

  const analysis = buildPrdAnalysis(ws);
  assert.equal(analysis.summary.total_statements, intake.totalStatements);
  const byId = new Map(analysis.statements.map((statement) => [statement.id, statement]));
  for (const id of ['PRD P1', 'API P1', 'DOC CHECKOUT-FLOW P1', 'DESIGN checkout P1', 'SHOP-12 P1']) {
    const entry = byId.get(id);
    assert.ok(entry, `PRD analysis lacks ${id}`);
    assert.equal(entry.text, inventory.get(id)!.text);
    assert.equal(entry.covered, true, `${id} must be traced through rules and cases`);
    assert.equal(entry.rules.length, 1);
    assert.equal(entry.cases.length >= 1, true);
  }
  const markdown = renderPrdAnalysisMarkdown(analysis);
  assert.match(markdown, /DOC CHECKOUT-FLOW P1/);
  assert.match(markdown, /SHOP-12 P1/);
  assert.match(markdown, /Applying a coupon reduces the cart total\./);
});

// ---------------------------------------------------------------- CLI

test('CLI intake-requirements works in-process, keeps --json stdout pure and exits 3 on errors', async () => {
  const { root, ws } = initializeWorkspace('v2-intake-cli-');
  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });
  const doc1 = path.join(ext, 'checkout.md');
  fs.writeFileSync(doc1, '# Checkout\n\n- Users can pay at checkout.\n');
  const doc2 = path.join(ext, 'extra.txt');
  fs.writeFileSync(doc2, 'Extra requirement sentence.');
  const design = path.join(ext, 'checkout-wizard.txt');
  fs.writeFileSync(design, '# Checkout\n\n- Design requirement sentence.\n');
  // designs/checkout.txt would share the bench designs/checkout.md prefix.
  const collidingDesign = path.join(ext, 'checkout.txt');
  fs.writeFileSync(collidingDesign, '# Checkout\n\n- Colliding design requirement.\n');
  const tickets = path.join(ext, 'tickets.json');
  writeJson(tickets, [{ key: 'SHOP-12', title: 'CLI ticket', description: 'Ticket description sentence.' }]);

  const jsonRun = await captureMain([
    'intake-requirements',
    '--workspace', ws,
    '--doc', doc1,
    '--doc', doc2,
    '--design', design,
    '--tickets', tickets,
    '--mode', 'auto',
    '--json',
  ]);
  assert.equal(jsonRun.code, 0, jsonRun.stderr);
  assert.equal(jsonRun.stderr, '');
  const parsed = JSON.parse(jsonRun.stdout) as {
    mode: string;
    totalStatements: number;
    ingestedDocs: string[];
    ingestedDesigns: string[];
    ingestedTicketCount: number;
    statements: Array<{ id: string }>;
  };
  assert.equal(parsed.mode, 'auto');
  assert.deepEqual(parsed.ingestedDocs, ['docs/checkout.md', 'docs/extra.txt']);
  assert.deepEqual(parsed.ingestedDesigns, ['designs/checkout-wizard.txt']);
  assert.equal(parsed.ingestedTicketCount, 1);
  assert.ok(parsed.statements.some((statement) => statement.id === 'DOC CHECKOUT P1'));
  assert.ok(parsed.statements.some((statement) => statement.id === 'SHOP-12 P1'));

  const human = await captureMain(['intake-requirements', '--workspace', ws, '--mode', 'free-text']);
  assert.equal(human.code, 0, human.stderr);
  assert.match(human.stdout, /requirements intake \(free-text\)/);
  assert.match(human.stdout, /inventory:/);

  const replace = path.join(ext, 'replace.json');
  writeJson(replace, [{ key: 'SHOP-40', title: 'Replacement CLI ticket' }]);
  const replaced = await captureMain(['intake-requirements', '--workspace', ws, '--tickets', replace, '--replace', '--json']);
  assert.equal(replaced.code, 0, replaced.stderr);
  const replacedJson = JSON.parse(replaced.stdout) as { ingestedTicketCount: number };
  assert.equal(replacedJson.ingestedTicketCount, 1);

  const errorCases: Array<{ args: string[]; pattern: RegExp }> = [
    { args: ['intake-requirements'], pattern: /--workspace is required|usage:/ },
    { args: ['intake-requirements', '--workspace', ws, '--replace'], pattern: /--replace is only accepted with --tickets/ },
    { args: ['intake-requirements', '--workspace', ws, '--mode', 'bogus'], pattern: /invalid intake mode/ },
    { args: ['intake-requirements', '--workspace', ws, '--doc', path.join(ext, 'bad.json')], pattern: /must end in \.md or \.txt/ },
    { args: ['intake-requirements', '--workspace', ws, '--bogus'], pattern: /v2 error:/ },
    { args: ['intake-requirements', '--workspace', path.join(root, 'missing'), '--json'], pattern: /v2 error:/ },
    { args: ['intake-requirements', '--workspace', ws, '--design', collidingDesign, '--json'], pattern: /statement prefix "DESIGN checkout"/ },
  ];
  for (const { args, pattern } of errorCases) {
    const result = await captureMain(args);
    assert.equal(result.code, 3, `${args.join(' ')}: ${result.stderr}`);
    assert.equal(result.stdout, '', `${args.join(' ')} wrote to stdout`);
    assert.match(result.stderr, pattern);
  }

  for (const command of ['intake-requirements']) {
    const help = await captureMain([command, '--help']);
    assert.equal(help.code, 0);
    assert.match(help.stderr, /intake-requirements --workspace <dir>/);
    for (const flag of ['--doc', '--design', '--tickets', '--mode', '--replace', '--json']) {
      assert.ok(help.stderr.includes(flag), `usage lacks ${flag}`);
    }
  }
});

test('CLI subprocess intake-requirements: help, --json purity, exit codes and fail-closed errors', () => {
  const help = spawnSync(process.execPath, ['v2/cli.ts', '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(help.status, 0);
  for (const token of ['intake-requirements', '--doc', '--design', '--tickets', '--mode', '--replace']) {
    assert.ok(help.stderr.includes(token), `usage lacks ${token}`);
  }
  const subHelp = spawnSync(process.execPath, ['v2/cli.ts', 'intake-requirements', '--help'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(subHelp.status, 0);
  assert.ok(subHelp.stderr.includes('auto|free-text|tagged-only'));

  const { root, ws } = initializeWorkspace('v2-intake-subprocess-');
  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });
  const doc = path.join(ext, 'sub.md');
  fs.writeFileSync(doc, '# Subprocess\n\n- Subprocess requirement sentence.\n');

  const ok = spawnSync(
    process.execPath,
    ['--no-warnings', 'v2/cli.ts', 'intake-requirements', '--workspace', ws, '--doc', doc, '--mode', 'auto', '--json'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, '');
  const parsed = JSON.parse(ok.stdout) as { ingestedDocs: string[]; statements: Array<{ id: string }> };
  assert.deepEqual(parsed.ingestedDocs, ['docs/sub.md']);
  assert.ok(parsed.statements.some((statement) => statement.id === 'DOC SUB P1'));

  const badReplace = spawnSync(
    process.execPath,
    ['v2/cli.ts', 'intake-requirements', '--workspace', ws, '--replace'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(badReplace.status, 3);
  assert.equal(badReplace.stdout, '');
  assert.match(badReplace.stderr, /--replace is only accepted with --tickets/);

  const unknownFlag = spawnSync(
    process.execPath,
    ['v2/cli.ts', 'intake-requirements', '--workspace', ws, '--nope'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(unknownFlag.status, 3);
  assert.equal(unknownFlag.stdout, '');
  assert.match(unknownFlag.stderr, /v2 error:/);

  const symlinkDoc = path.join(ext, 'link.md');
  fs.symlinkSync(doc, symlinkDoc);
  const badLink = spawnSync(
    process.execPath,
    ['v2/cli.ts', 'intake-requirements', '--workspace', ws, '--doc', symlinkDoc],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(badLink.status, 3);
  assert.equal(badLink.stdout, '');
  assert.match(badLink.stderr, /symlink/);

  const badMode = spawnSync(
    process.execPath,
    ['v2/cli.ts', 'intake-requirements', '--workspace', ws, '--mode', 'nope', '--json'],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(badMode.status, 3);
  assert.equal(badMode.stdout, '');
  assert.match(badMode.stderr, /invalid intake mode/);
});

// ---------------------------------------------------------------- Stage 1 review regressions

test('parser: Setext headings become sections, and an inline unclosed <!-- stays literal text', () => {
  const doc = [
    'Checkout',
    '========',
    '',
    'Payment rules',
    '-------------',
    '',
    'A coupon reduces totals.',
    '',
    '- item one',
    '  continuation line',
    '---',
    '',
    'Line one of a paragraph',
    'line two of a paragraph',
    '---',
    '',
    'Users must verify their email.',
    '---',
    '',
    'Comments start with `<!--` in HTML markup.',
    '',
    'The next requirement must stay visible.',
    '',
    '<!-- a block comment that is never closed',
    'hidden requirement text',
  ].join('\n');
  const entries = extractFreeTextDocumentStatements(doc, { file: 'docs/x.md', prefix: 'DOC X' });
  assert.deepEqual(
    entries.map((entry) => [entry.text, entry.section]),
    [
      ['A coupon reduces totals.', 'Checkout > Payment rules'],
      ['item one continuation line', 'Checkout > Payment rules'],
      ['Line one of a paragraph line two of a paragraph', 'Checkout > Payment rules'],
      ['Users must verify their email.', 'Checkout > Payment rules'],
      ['Comments start with `<!--` in HTML markup.', 'Checkout > Payment rules'],
      ['The next requirement must stay visible.', 'Checkout > Payment rules'],
    ],
  );

  // Tagged statements in auto mode take their section from a Setext heading too.
  const dir = tmpDir('v2-intake-setext-');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'prd.md'), 'Payments\n========\n\n§1.1: Card payments settle.\n');
  const tagged = extractStatementInventory(dir, [], { mode: 'auto' });
  assert.deepEqual(tagged.map((entry) => [entry.id, entry.section]), [['PRD §1.1', 'Payments']]);
});

test('auto and free-text refuse statement prefix collisions, duplicate IDs and unsafe names; tagged-only keeps the bench behaviour', () => {
  const collide = tmpDir('v2-intake-collide-');
  fs.mkdirSync(path.join(collide, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(collide, 'docs', 'foo bar.md'), '- Collision requirement text.');
  fs.writeFileSync(path.join(collide, 'docs', 'foo-bar.md'), '- Second collision requirement text.');
  for (const mode of ['auto', 'free-text'] as const) {
    assert.throws(
      () => extractStatementInventory(collide, [], { mode }),
      /statement prefix "DOC FOO-BAR" is derived from both docs\/foo bar\.md and docs\/foo-bar\.md/,
    );
  }
  assert.deepEqual(extractStatementInventory(collide, []), [], 'tagged-only never indexes these documents');

  const extensions = tmpDir('v2-intake-ext-collide-');
  fs.mkdirSync(path.join(extensions, 'designs'), { recursive: true });
  fs.writeFileSync(path.join(extensions, 'designs', 'cart.md'), 'D1: Badge shows count.');
  fs.writeFileSync(path.join(extensions, 'designs', 'cart.txt'), '- Cart free requirement.');
  assert.throws(() => extractStatementInventory(extensions, [], { mode: 'auto' }), /statement prefix "DESIGN cart"/);

  const sanitized = tmpDir('v2-intake-design-name-');
  fs.mkdirSync(path.join(sanitized, 'designs'), { recursive: true });
  fs.writeFileSync(path.join(sanitized, 'designs', 'Checkout Flow (v2).md'), '- Wizard requirement text.');
  assert.deepEqual(
    extractStatementInventory(sanitized, [], { mode: 'auto' }).map((entry) => entry.id),
    ['DESIGN Checkout-Flow-v2 P1'],
  );

  const duplicateTags = tmpDir('v2-intake-dup-tags-');
  fs.mkdirSync(path.join(duplicateTags, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(duplicateTags, 'docs', 'prd.md'), '§1.1: First.\n§1.1: Second.\n');
  assert.throws(
    () => extractStatementInventory(duplicateTags, [], { mode: 'auto' }),
    /duplicate statement ID "PRD §1\.1" \(docs\/prd\.md:1 and docs\/prd\.md:2\)/,
  );
  assert.deepEqual(
    extractStatementInventory(duplicateTags, []).map((entry) => entry.text),
    ['First.', 'Second.'],
    'tagged-only keeps the exact bench extraction',
  );

  const empty = tmpDir('v2-intake-dup-ac-');
  const duplicateAc: IntakeTicket[] = [{ key: 'SHOP-1', acceptance_criteria: ['AC1: First criterion.', 'AC1: Second criterion.'] }];
  assert.throws(() => extractStatementInventory(empty, duplicateAc, { mode: 'free-text' }), /duplicate statement ID "SHOP-1 AC1"/);

  const unsafeName = tmpDir('v2-intake-unsafe-name-');
  fs.mkdirSync(path.join(unsafeName, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(unsafeName, 'docs', 'bad\nname.md'), '- Requirement text.');
  assert.throws(() => extractStatementInventory(unsafeName, [], { mode: 'auto' }), /unsafe file name/);
});

test('tagged statements are redacted in auto and free-text modes and kept verbatim in tagged-only', () => {
  const dir = tmpDir('v2-intake-tag-redact-');
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'prd.md'), '§1.1: Use api_key=supersecretvalue for auth.\n');
  const tickets: IntakeTicket[] = [{ key: 'SHOP-1', acceptance_criteria: ['AC1: token=abc123 works.'] }];
  for (const mode of ['auto', 'free-text'] as const) {
    const entries = extractStatementInventory(dir, tickets, { mode });
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    assert.equal(byId.get('PRD §1.1')?.text, 'Use api_key=[REDACTED:key-value] for auth.');
    assert.equal(byId.get('PRD §1.1')?.sha256, sha256Hex('Use api_key=[REDACTED:key-value] for auth.'));
    assert.equal(byId.get('SHOP-1 AC1')?.text, 'token=[REDACTED:key-value] works.');
    assert.doesNotMatch(JSON.stringify(entries), /supersecretvalue|abc123/);
  }
  assert.deepEqual(
    extractStatementInventory(dir, tickets).map((entry) => entry.text),
    ['Use api_key=supersecretvalue for auth.', 'token=abc123 works.'],
  );
});

test('intakeRequirements keeps the tracker valid JSON when a redacted secret precedes an escaped quote', () => {
  const { root, w } = (() => {
    const base = tmpDir('v2-intake-quote-');
    const ws = path.join(base, 'ws');
    fs.mkdirSync(ws);
    return { root: base, w: ws };
  })();
  const ticketsFile = path.join(root, 'tickets.json');
  writeJson(ticketsFile, [{ key: 'SHOP-1', title: 'Quote ticket', description: 'password=abc"def stays out of the tracker.' }]);
  const result = intakeRequirements(w, { ticketsFile });
  const trackerText = fs.readFileSync(path.join(w, 'inputs', 'tracker', 'all-tickets.json'), 'utf8');
  const tracker = JSON.parse(trackerText) as { tickets: Array<{ description: string }> };
  assert.equal(tracker.tickets[0].description, 'password=[REDACTED:key-value]"def stays out of the tracker.');
  assert.doesNotMatch(trackerText, /abc/);
  assert.ok(result.statements.some((statement) => statement.id === 'SHOP-1 P1'));
});

function snapshotTree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(dir)) return out;
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        out[`${path.relative(dir, abs)}/`] = 'dir';
        visit(abs);
      } else {
        out[path.relative(dir, abs)] = sha256Hex(fs.readFileSync(abs));
      }
    }
  };
  visit(dir);
  return out;
}

test('intakeRequirements rolls back every write, the verify stamp and created directories when intake fails after writing', () => {
  const { root, ws, meta } = initializeWorkspace('v2-intake-rollback-');
  assert.equal(runVerifyGate(meta).ok, true);
  const ctrl = controlDirFor(ws);
  const beforeInputs = snapshotTree(path.join(ws, 'inputs'));
  const beforeControl = snapshotTree(ctrl);
  assert.ok(beforeControl['verify-stamp.json']);

  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });
  // Two distinct destinations that share the DOC FOO-BAR prefix: both are
  // written, then the inventory rebuild refuses the collision.
  fs.writeFileSync(path.join(ext, 'foo bar.md'), '- First colliding requirement.');
  fs.writeFileSync(path.join(ext, 'foo-bar.md'), '- Second colliding requirement.');
  const ticketsFile = path.join(ext, 'tickets.json');
  writeJson(ticketsFile, [{ key: 'SHOP-1', title: 'Rollback ticket' }]);
  const design = path.join(ext, 'wizard.txt');
  fs.writeFileSync(design, '- Wizard design requirement.');

  assert.throws(
    () => intakeRequirements(ws, {
      docs: [path.join(ext, 'foo bar.md'), path.join(ext, 'foo-bar.md')],
      designs: [design],
      ticketsFile,
    }),
    /statement prefix "DOC FOO-BAR"/,
  );
  assert.deepEqual(snapshotTree(path.join(ws, 'inputs')), beforeInputs, 'inputs are byte-identical after rollback');
  assert.deepEqual(snapshotTree(ctrl), beforeControl, 'meta.json and verify-stamp.json are restored');
  assert.equal(runVerifyGate(loadWorkspaceMeta(ws)).ok, true);

  // A fresh directory: the failed intake removes the directories it created
  // and never creates a control directory.
  const fresh = path.join(root, 'fresh');
  fs.mkdirSync(fresh);
  const duplicateAc = path.join(ext, 'duplicate-ac.json');
  writeJson(duplicateAc, [{ key: 'SHOP-2', acceptance_criteria: ['AC1: First criterion.', 'AC1: Second criterion.'] }]);
  assert.throws(() => intakeRequirements(fresh, { ticketsFile: duplicateAc }), /duplicate statement ID "SHOP-2 AC1"/);
  assert.deepEqual(fs.readdirSync(fresh), []);
  assert.equal(fs.existsSync(`${fresh}.control`), false);

  const ok = intakeRequirements(fresh, { ticketsFile });
  assert.ok(ok.statements.some((statement) => statement.id === 'SHOP-1 P1'));
  assert.equal(fs.existsSync(`${fresh}.control`), false, 'intake never creates a control directory');
});

test('intakeRequirements refuses case-variant destinations, sources inside the workspace or control directory, and reserved or secret-looking ticket keys', () => {
  const { root, ws } = initializeWorkspace('v2-intake-confine-');
  const ext = path.join(root, 'external');
  fs.mkdirSync(path.join(ext, 'a'), { recursive: true });
  fs.mkdirSync(path.join(ext, 'b'), { recursive: true });
  fs.writeFileSync(path.join(ext, 'a', 'Spec.md'), 'First spec requirement.');
  fs.writeFileSync(path.join(ext, 'b', 'spec.md'), 'Second spec requirement.');
  const inventoryBefore = fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8');

  assert.throws(
    () => intakeRequirements(ws, { docs: [path.join(ext, 'a', 'Spec.md'), path.join(ext, 'b', 'spec.md')] }),
    /duplicate --doc destination: docs\/spec\.md \(already used by docs\/Spec\.md\)/,
  );

  fs.writeFileSync(path.join(ws, 'inputs', 'docs', 'Notes.md'), 'Existing notes requirement.');
  fs.writeFileSync(path.join(ext, 'notes.md'), 'Replacement notes requirement.');
  assert.throws(() => intakeRequirements(ws, { docs: [path.join(ext, 'notes.md')] }), /differs only by case or normalization from existing docs\/Notes\.md/);
  fs.rmSync(path.join(ws, 'inputs', 'docs', 'Notes.md'));

  fs.mkdirSync(path.join(ws, 'work'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'work', 'agent-notes.md'), 'Agent-written requirement.');
  assert.throws(() => intakeRequirements(ws, { docs: [path.join(ws, 'work', 'agent-notes.md')] }), /inside the workspace or its control directory/);
  fs.writeFileSync(path.join(controlDirFor(ws), 'control-notes.md'), 'Control-plane note.');
  assert.throws(() => intakeRequirements(ws, { designs: [path.join(controlDirFor(ws), 'control-notes.md')] }), /inside the workspace or its control directory/);
  const insideTickets = path.join(ws, 'work', 'tickets.json');
  writeJson(insideTickets, [{ key: 'SHOP-1', title: 'Inside ticket' }]);
  assert.throws(() => intakeRequirements(ws, { ticketsFile: insideTickets }), /inside the workspace or its control directory/);

  for (const key of ['PRD', 'API', 'DESIGN-NOTES', 'DESIGN', 'DOC']) {
    const reserved = path.join(ext, `reserved-${key}.json`);
    writeJson(reserved, [{ key, title: 'Reserved key ticket' }]);
    assert.throws(() => intakeRequirements(ws, { ticketsFile: reserved }), /reserved document statement prefix/);
  }
  const secretKey = path.join(ext, 'secret-key.json');
  writeJson(secretKey, [{ key: 'sk-fake-0123456789', title: 'Secret-looking key' }]);
  assert.throws(() => intakeRequirements(ws, { ticketsFile: secretKey }), /looks like a secret/);

  assert.equal(fs.readFileSync(path.join(ws, 'inputs', 'statement-inventory.json'), 'utf8'), inventoryBefore);
});

test('gates match ticket statements exactly and expand any tracker key to all of its statements', () => {
  // A prefix test would count `DESIGN profile P1` as a statement of a ticket keyed DESIGN.
  const strategy = checkStrategyGate(
    {
      groups: [{ id: 'profile', area: 'profile', title: 'Profile', inputs: ['DESIGN profile P1'], test_types: ['regression'], why: 'profile' }],
      excluded: [],
    },
    [{ id: 'DESIGN profile P1', file: 'designs/profile.md', text: 'Profile shows the avatar.' }],
    [{ key: 'DESIGN', type: 'story', status: 'ready for test', sprint: null }],
    [],
  );
  assert.equal(strategy.ok, false);
  assert.ok(strategy.errors.some((error) => error.includes('in-scope ticket DESIGN')));

  const inventory = [
    { id: 'SHOP-12 AC-F1', file: 'tracker/all-tickets.json', text: 'Expired coupons show an error.' },
    { id: 'SHOP-12 P1', file: 'tracker/all-tickets.json', text: 'Shoppers apply a coupon at checkout.' },
  ];
  const groups: StrategyGroup[] = [{ id: 'checkout', area: 'checkout', title: 'Checkout', inputs: ['SHOP-12'], test_types: ['regression'], why: 'coupon' }];
  const informational = (statementId: string, partId: string) => ({
    statement_id: statementId,
    parts: [{ part_id: partId, text: inventory.find((entry) => entry.id === statementId)!.text, kind: 'informational', reason: 'context only' }],
  });
  const output = (parts: unknown[]) => ({ schema_version: 2, area: 'checkout', statement_parts: parts, rules: [], cases: [], clarifications: [] });

  const partial = checkAreaCasesGate(output([informational('SHOP-12 P1', 'p1')]), groups, inventory, new Set(['SHOP-12']));
  assert.equal(partial.ok, false);
  assert.ok(partial.errors.includes('group "checkout" input "SHOP-12 AC-F1" has no statement_parts entry'), partial.errors.join('; '));

  const complete = checkAreaCasesGate(
    output([informational('SHOP-12 AC-F1', 'p1'), informational('SHOP-12 P1', 'p2')]),
    groups,
    inventory,
    new Set(['SHOP-12']),
  );
  assert.equal(complete.ok, true, complete.errors.join('; '));
});

test('prose-safe redaction preserves English requirements and Markdown tables while redacting real secrets', () => {
  const doc = [
    '# Security rules',
    '',
    '- Password: must be at least 12 characters.',
    '- Password: never logged in plaintext.',
    '- Token: expires after 15 minutes.',
    '- Inline assignment password=supersecret and password: FAKE-PW-11 and token: abc123 works.',
    '',
    '| Password | Token |',
    '| --- | --- |',
    '| Must be 12+ chars | Expires in 15m |',
    '| Required | secret=should-redact |',
    '',
  ].join('\n');

  const statements = extractFreeTextDocumentStatements(doc, {
    file: 'docs/security.md',
    prefix: 'DOC SECURITY',
  });
  assert.equal(statements.length, 6);
  assert.equal(statements[0].text, 'Password: must be at least 12 characters.');
  assert.equal(statements[1].text, 'Password: never logged in plaintext.');
  assert.equal(statements[2].text, 'Token: expires after 15 minutes.');
  assert.equal(
    statements[3].text,
    'Inline assignment password=[REDACTED:key-value] and password: [REDACTED:key-value] and token: [REDACTED:key-value] works.',
  );
  assert.equal(statements[4].text, 'Password: Must be 12+ chars; Token: Expires in 15m');
  assert.equal(statements[5].text, 'Password: Required; Token: secret=[REDACTED:key-value]');
});

test('parser handles inline triple-backticks, list-indented code fences, Setext under tagged lines and 0-token inputs', () => {
  const doc = [
    '```POST /checkout``` returns 200 for a valid cart.',
    '',
    '1. Example with indented fence:',
    '    ```text',
    '    §1.1: fake tag inside list fence',
    '    ```',
    '',
    'After the indented fence, orders stay auditable.',
    '',
  ].join('\n');
  const parsed = extractFreeTextDocumentStatements(doc, {
    file: 'docs/inline-code.md',
    prefix: 'DOC INLINE-CODE',
  });
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].text, '```POST /checkout``` returns 200 for a valid cart.');
  assert.equal(parsed[1].text, 'Example with indented fence:');
  assert.equal(parsed[2].text, 'After the indented fence, orders stay auditable.');

  // Indented code fence inside a list must not trigger auto-mode tag matching,
  // and 0-token tagged/fallback inputs must not emit empty/punctuation statements.
  const { root, ws } = initializeWorkspace('v2-intake-parser-edge-');
  fs.rmSync(path.join(ws, 'inputs', 'docs'), { recursive: true, force: true });
  fs.rmSync(path.join(ws, 'inputs', 'designs'), { recursive: true, force: true });
  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });
  const fencedDoc = path.join(ext, 'fenced.md');
  fs.writeFileSync(fencedDoc, doc);
  const setextTagged = path.join(ext, 'setext-tagged.md');
  fs.writeFileSync(
    setextTagged,
    [
      '§1.1: Card payments settle immediately',
      '---',
      '§1.2:   ',
      '§1.3: ---',
      '§1.4: Refunds post within five days',
      '',
    ].join('\n'),
  );
  const ticketsFile = path.join(ext, 'punct-tickets.json');
  writeJson(ticketsFile, [
    { key: 'SHOP-90', title: '---', acceptance_criteria: ['AC1:   ', 'AC2: ---'] },
    { key: 'SHOP-91', title: 'Valid fallback title' },
  ]);

  const res = intakeRequirements(ws, {
    mode: 'auto',
    docs: [fencedDoc, setextTagged],
    ticketsFile,
    replace: true,
  });
  const ids = res.statements.map((entry) => entry.id);
  assert.ok(ids.includes('DOC FENCED P1'));
  assert.ok(ids.includes('DOC FENCED P3'));
  assert.ok(!ids.some((id) => id.includes('§1.1') && id.startsWith('DOC FENCED')));
  assert.ok(ids.includes('DOC SETEXT-TAGGED §1.1'));
  assert.ok(ids.includes('DOC SETEXT-TAGGED §1.4'));
  assert.ok(!ids.includes('DOC SETEXT-TAGGED §1.2'));
  assert.ok(!ids.includes('DOC SETEXT-TAGGED §1.3'));
  assert.ok(!ids.some((id) => id.startsWith('SHOP-90 ')));
  assert.ok(ids.includes('SHOP-91 P1'));
  // Tagged line above `---` was not converted into a Setext heading for §1.4.
  assert.equal(res.statements.find((entry) => entry.id === 'DOC SETEXT-TAGGED §1.4')?.section, '');
});

test('relative external paths, symmetric repo overlap, ticket key bounds, tagged-only safety and auto warnings work fail-closed', async () => {
  const { root, ws } = initializeWorkspace('v2-intake-edges-');
  const ext = path.join(root, 'external');
  fs.mkdirSync(path.join(ext, 'nested'), { recursive: true });
  const versionedDoc = path.join(ext, 'v1..v2.md');
  fs.writeFileSync(versionedDoc, '# Mixed\n\n- §1.1: Tagged requirement.\n- Untagged prose requirement.\n');

  // Relative path with `..` outside the workspace succeeds, and `v1..v2.md` is allowed.
  const relFromNested = path.join(ext, 'nested', '..', 'v1..v2.md');
  const res = intakeRequirements(ws, { mode: 'auto', docs: [relFromNested] });
  assert.deepEqual(res.ingestedDocs, ['docs/v1..v2.md']);
  assert.ok(res.warnings.some((w) => w.includes('docs/v1..v2.md') && w.includes('untagged free-text block')));

  // Relative `..` path that lands inside the workspace is still refused.
  fs.mkdirSync(path.join(ws, 'work'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'work', 'leak.md'), 'Leaked agent output.\n');
  const relIntoWs = path.join(ext, '..', path.basename(ws), 'work', 'leak.md');
  assert.throws(() => intakeRequirements(ws, { docs: [relIntoWs] }), /inside the workspace or its control directory/);

  // Parent directory containing the repository is refused (symmetric overlap check).
  assert.throws(() => intakeRequirements(path.dirname(ROOT), {}), /outside the repository/);

  // Header-breaking, reserved, oversized ticket keys and direct duplicate IDs fail closed.
  for (const badKey of ['none', 'NONE', 'SHOP,12', 'SHOP[1]', 'SHOP]1', 'A'.repeat(65)]) {
    const f = path.join(ext, `bad-${badKey.replace(/[^a-zA-Z0-9]/g, '_')}.json`);
    writeJson(f, [{ key: badKey, title: 'Bad ticket key' }]);
    assert.throws(() => intakeRequirements(ws, { ticketsFile: f }), /\.key/);
  }
  assert.throws(
    () => extractTicketStatements([{ key: 'API', title: 'Reserved key in direct call' }], 'auto'),
    /reserved document statement prefix/,
  );
  assert.throws(
    () => extractTicketStatements([{ key: 'SHOP-1', acceptance_criteria: ['AC1: First.', 'AC1: Second.'] }], 'auto'),
    /duplicate statement ID "SHOP-1 AC1"/,
  );

  // Statement IDs exceeding 240 characters fail closed.
  assert.throws(
    () => extractFreeTextDocumentStatements('Substantive requirement text.', { file: 'docs/x.md', prefix: `DOC ${'X'.repeat(240)}` }),
    /exceeds 240 characters/,
  );

  // `--tickets --replace` handles `active_sprints` (replaces or clears stale sprints).
  const sprintTickets = path.join(ext, 'sprint-tickets.json');
  writeJson(sprintTickets, { active_sprints: ['S20'], tickets: [{ key: 'SHOP-20', title: 'Sprint 20 work' }] });
  intakeRequirements(ws, { ticketsFile: sprintTickets, replace: true });
  assert.deepEqual(readJson<{ active_sprints?: string[] }>(path.join(ws, 'inputs', 'tracker', 'all-tickets.json')).active_sprints, ['S20']);
  const noSprintTickets = path.join(ext, 'no-sprint-tickets.json');
  writeJson(noSprintTickets, [{ key: 'SHOP-21', title: 'Unscheduled work' }]);
  intakeRequirements(ws, { ticketsFile: noSprintTickets, replace: true });
  assert.equal(readJson<{ active_sprints?: string[] }>(path.join(ws, 'inputs', 'tracker', 'all-tickets.json')).active_sprints, undefined);

  // `tagged-only` extracts CRLF bench docs, counts only bench files in filesIndexed,
  // and refuses non-bench `--doc` / `.txt` `--design` destinations.
  const crlfWs = initializeWorkspace('v2-intake-crlf-');
  const prdPath = path.join(crlfWs.ws, 'inputs', 'docs', 'prd.md');
  fs.writeFileSync(prdPath, fs.readFileSync(prdPath, 'utf8').replace(/\n/g, '\r\n'));
  const crlfRes = intakeRequirements(crlfWs.ws, { mode: 'tagged-only' });
  assert.ok(crlfRes.statements.some((s) => s.id.startsWith('PRD §')));
  assert.equal(crlfRes.filesIndexed, 3 + fs.readdirSync(path.join(crlfWs.ws, 'inputs', 'designs')).filter((n) => n.endsWith('.md')).length);
  const nonBenchDoc = path.join(ext, 'extra.md');
  fs.writeFileSync(nonBenchDoc, 'Extra doc.\n');
  assert.throws(() => intakeRequirements(crlfWs.ws, { mode: 'tagged-only', docs: [nonBenchDoc] }), /not indexed in tagged-only mode/);

  // CLI refuses repeated --tickets, --mode and --workspace flags with exit 3.
  const dupTicketsExit = await main([
    'intake-requirements',
    '--workspace',
    ws,
    '--tickets',
    sprintTickets,
    '--tickets',
    noSprintTickets,
  ]);
  assert.equal(dupTicketsExit, 3);
  const dupModeExit = await main(['intake-requirements', '--workspace', ws, '--mode', 'auto', '--mode', 'free-text']);
  assert.equal(dupModeExit, 3);
  const dupWsExit = await main(['intake-requirements', '--workspace', ws, '--workspace', crlfWs.ws]);
  assert.equal(dupWsExit, 3);
});

test('intakeRequirements clears state.verifyStampPath (with rollback) and post-intake run reopens approved/edited dec-strategy', async () => {
  const { root, ws } = initializeWorkspace('v2-intake-reopen-strategy-');
  const ctrl = controlDirFor(ws);
  fs.rmSync(path.join(ws, 'inputs', 'docs'), { recursive: true, force: true });
  fs.rmSync(path.join(ws, 'inputs', 'designs'), { recursive: true, force: true });
  fs.rmSync(path.join(ws, 'inputs', 'tracker'), { recursive: true, force: true });

  const ext = path.join(root, 'external');
  fs.mkdirSync(ext, { recursive: true });
  const docV1 = path.join(ext, 'feature.md');
  fs.writeFileSync(docV1, '# Feature\n\n- Checkout applies valid gift cards.\n');
  const ticketsV1 = path.join(ext, 'tickets.json');
  writeJson(ticketsV1, [{ key: 'SHOP-1', type: 'story', status: 'ready for test', title: 'Gift card checkout' }]);
  intakeRequirements(ws, { docs: [docV1], ticketsFile: ticketsV1, replace: true });

  let strategyCalls = 0;
  const baseUsage = { ...EMPTY_USAGE('fake'), turns: 1 };
  const fake = new FakeAdapter((req: JobRequest): AdapterResult => {
    const ok = (parsed: unknown): AdapterResult => {
      fs.rmSync(path.join(ws, req.outputPath), { force: true });
      return { status: 'ok', parsed, usage: baseUsage, toolTrace: [], denials: [], provider: req.provider, model: req.model };
    };
    if (req.role.id === 'watcher') {
      const watchPath = path.join(ws, req.contextFiles[0]);
      const watchData = fs.existsSync(watchPath)
        ? readJson<{ changedTickets?: Array<{ key: string }>; tickets?: Array<{ key: string }> }>(watchPath)
        : {};
      const changed = watchData.changedTickets ?? watchData.tickets ?? [];
      return ok({
        date: req.contextFiles[0].match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? '2026-03-16',
        tickets: changed.map((ticket) => ({ key: ticket.key, group: 'no-test-impact', summary: 'Seen', next_step: 'None' })),
        chat: [],
        quoted_instructions: [],
      });
    }
    if (req.role.id === 'strategist') {
      strategyCalls += 1;
      const inventory = readJson<{ statements: Array<{ id: string }> }>(path.join(ws, 'inputs', 'statement-inventory.json')).statements;
      return ok({
        groups: [
          {
            id: `checkout-v${strategyCalls}`,
            area: 'checkout',
            title: `Checkout v${strategyCalls}`,
            inputs: inventory.map((entry) => entry.id),
            test_types: ['regression'],
            why: `strategy pass ${strategyCalls}`,
          },
        ],
        excluded: [],
      });
    }
    throw new Error(`unexpected role ${req.role.id}`);
  });
  const registry: AdapterRegistry = { opencode: fake, fake };

  // Run 1 stops at awaiting_strategy_decision; owner approves (and then we also test edited).
  const first = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 1, toStage: 'strategist' });
  assert.equal(first.status, 'awaiting_decision');
  decideItem(ctrl, 'dec-strategy', 'approved', 'human:owner', 'Approved v1');

  // Plant verify-stamp.json + state.verifyStampPath and confirm rollback restores both on failure.
  const stampPath = path.join(ctrl, 'verify-stamp.json');
  fs.writeFileSync(stampPath, JSON.stringify({ verified: true }) + '\n');
  const stateWithStamp = loadRunState(ctrl);
  stateWithStamp.verifyStampPath = stampPath;
  saveRunState(ctrl, stateWithStamp);

  const colliding = path.join(ext, 'feature.txt');
  fs.writeFileSync(colliding, 'Collides with docs/feature.md.\n');
  assert.throws(() => intakeRequirements(ws, { docs: [colliding] }), /statement prefix "DOC FEATURE"/);
  assert.equal(fs.existsSync(stampPath), true);
  assert.equal(loadRunState(ctrl).verifyStampPath, stampPath);

  // Successful intake removes verify-stamp.json AND clears state.verifyStampPath.
  const docV2 = path.join(ext, 'returns.md');
  fs.writeFileSync(docV2, '# Returns\n\n- Customers can request returns within 30 days.\n');
  intakeRequirements(ws, { docs: [docV2] });
  assert.equal(fs.existsSync(stampPath), false);
  assert.equal(loadRunState(ctrl).verifyStampPath, undefined);

  // Re-running the pipeline reopens strategist AND resets dec-strategy back to pending.
  const second = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 1, toStage: 'strategist' });
  assert.equal(second.status, 'awaiting_decision');
  assert.equal(strategyCalls, 2);
  const decAfterApproved = loadInbox(ctrl).items.find((item) => item.id === 'dec-strategy');
  assert.equal(decAfterApproved?.status, 'pending');
  assert.equal((decAfterApproved?.payload as { groups: Array<{ id: string }> }).groups[0]?.id, 'checkout-v2');

  // Same check when dec-strategy was previously `edited`: new intake reopens it instead of silently keeping stale edit.
  decideItem(ctrl, 'dec-strategy', 'edited', 'human:owner', 'Edited v2', {
    groups: [{ id: 'owner-edited', area: 'checkout', title: 'Edited', inputs: ['DOC FEATURE P1', 'SHOP-1'], test_types: ['regression'], why: 'edited' }],
    excluded: [],
  });
  const docV3 = path.join(ext, 'shipping.md');
  fs.writeFileSync(docV3, '# Shipping\n\n- Express shipping delivers within two days.\n');
  intakeRequirements(ws, { docs: [docV3] });
  const third = await runPipeline({ workspaceDir: ws, adapters: registry, concurrency: 1, toStage: 'strategist' });
  assert.equal(third.status, 'awaiting_decision');
  assert.equal(strategyCalls, 3);
  const decAfterEdited = loadInbox(ctrl).items.find((item) => item.id === 'dec-strategy');
  assert.equal(decAfterEdited?.status, 'pending');
  assert.equal((decAfterEdited?.payload as { groups: Array<{ id: string }> }).groups[0]?.id, 'checkout-v3');
});
