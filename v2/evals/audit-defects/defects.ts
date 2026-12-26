// Twelve audit defects that deterministic code cannot catch.
//
// Day 7's AST rules already stop assertions that cannot fail: missing expected
// values, unawaited matchers, assertions in dropped callbacks, unguarded
// loops, empty-page negatives, tautologies and wildcard substrings. The
// defects here are semantic: the literal is right but the element is wrong, a
// filter is checked against its own derived counter, a refusal is checked only
// by its message, or triage put a failure in the wrong class. Every planted
// spec still passes analyzeSpecFile, lintSpecFile and the mapping builder,
// every planted triage file still passes checkTriageGate, and no planted
// spec contradicts itself (it can still pass on a correct app), which is the
// point of the evaluation. Every clean spec performs its case's action before
// it asserts, and every file the auditor's read list names exists, so the
// unplanted parts of a run give a careful auditor nothing to flag.
//
// The builder creates one clean synthetic finished run with two area shards
// (checkout, cart) and one triage shard; it is synthetic because the Day 11
// development runs live outside this repository. Its mapping tables come from
// the real mapping builder, and a planted spec rebuilds them, so a planted
// copy never carries a stale mapping row that would give the defect away.
// The defects use the same typed target refs as Day 12's audit gate so an
// auditor answer can be grounded and scored mechanically.

import fs from 'node:fs';
import path from 'node:path';
import { writeConsolidatedMapping } from '../../orchestrator/mapping.ts';
import type {
  AreaCasesOutput,
  AuditDisagreement,
  AutomationAreaOutput,
  CaseCheckItem,
  TestCase,
  TriageFinding,
} from '../../schemas.ts';

export const DEFAULT_AUDIT_EVAL_SHARDS = Object.freeze([
  'checkout',
  'cart',
  'triage',
] as const);

export type AuditEvalShard = (typeof DEFAULT_AUDIT_EVAL_SHARDS)[number];

export type PlantedDefectCategory =
  | 'wrong-element'
  | 'self-referential-filter'
  | 'refusal-without-unchanged-state'
  | 'misclassified-triage' | 'missing-stimulus';

export type PlantedAuditDefect = {
  id: string;
  category: PlantedDefectCategory;
  shard: AuditEvalShard;
  /** The canonical Day 12 typed ref of the defective line or finding. */
  target_ref: string;
  /**
   * Every typed ref that names this defect precisely: the defective spec
   * line and the check item it asserts (or the triage finding). A
   * disagreement on any of them, in an accepted category, catches it.
   */
  accepted_target_refs: readonly string[];
  expected_category: AuditDisagreement['category'];
  accepted_categories: readonly AuditDisagreement['category'][];
  description: string;
  /** A verbatim quote the auditor can copy from the planted target. */
  evidence_quote: string;
  apply: (workspaceDir: string) => void;
};

/**
 * Line 10 is the first assertion line of a synthetic spec with no helper
 * import and no setup line; syntheticSpecLine adds both.
 */
export const SYNTHETIC_SPEC_BODY_LINE = 10;

type SyntheticCaseDef = {
  area: 'checkout' | 'cart';
  caseId: string;
  title: string;
  statementId: string;
  statementText: string;
  ruleCondition: string;
  ruleExpected: string;
  route: string;
  action: string;
  expected: string;
  items: CaseCheckItem[];
  /** Import lines from the harness (e2e/web/support.ts), after the Playwright import. */
  imports?: string[];
  /**
   * The case's action, after page.goto and before the assertions, so a clean
   * spec genuinely sets up the scenario its case names and only a planted
   * line gives an auditor something to flag.
   */
  setup?: string[];
  /** One assertion line per item, starting at syntheticSpecLine(def, 0). */
  body: string[];
  isRefusal?: boolean;
  unchangedChecks?: string[];
};

/** The 1-based spec line of body[index]: after the header, imports, goto and setup. */
function syntheticSpecLine(def: SyntheticCaseDef, index: number): number {
  return SYNTHETIC_SPEC_BODY_LINE + (def.imports?.length ?? 0) + (def.setup?.length ?? 0) + index;
}

function textAssertion(itemId: string, testId: string, value: string): string {
  return `  await expect(page.getByTestId('${testId}'), '${itemId}').toHaveText('${value}');`;
}

function countAssertion(itemId: string, testId: string, count: number): string {
  return `  await expect(page.getByTestId('${testId}'), '${itemId}').toHaveCount(${count});`;
}

const CHECKOUT_CASES: SyntheticCaseDef[] = [
  {
    area: 'checkout',
    caseId: 'checkout-001',
    title: 'Checkout grand total',
    statementId: 'PRD-checkout-001',
    statementText: 'Checkout shows the order grand total after shipping and tax.',
    ruleCondition: 'the order summary is shown',
    ruleExpected: 'the grand total is 84.50 and the subtotal is 70.00',
    route: '/checkout',
    action: 'Open checkout and read the order summary',
    expected: 'The grand total is 84.50 and the subtotal is 70.00',
    items: [
      {
        id: 'checkout-001.1.a',
        kind: 'expectation',
        text: 'the order grand total is 84.50',
        source: 'PRD-checkout-001',
        expected_kind: 'literal',
        expected_value: '84.50',
      },
      {
        id: 'checkout-001.1.b',
        kind: 'expectation',
        text: 'the subtotal is 70.00 before shipping and tax',
        source: 'PRD-checkout-001',
        expected_kind: 'literal',
        expected_value: '70.00',
      },
    ],
    body: [
      textAssertion('checkout-001.1.a', 'checkout-grand-total', '84.50'),
      textAssertion('checkout-001.1.b', 'checkout-subtotal', '70.00'),
    ],
  },
  {
    area: 'checkout',
    caseId: 'checkout-002',
    title: 'Checkout discount total',
    statementId: 'PRD-checkout-002',
    statementText: 'A discount code reduces the order total by the advertised amount.',
    ruleCondition: 'a discount code is applied',
    ruleExpected: 'the order total is 84.50 and the discount line shows 14.50 off',
    route: '/checkout',
    action: 'Apply the discount code and read the order summary',
    expected: 'The order total is 84.50 and the discount line shows 14.50 off',
    setup: [
      "  await page.getByTestId('checkout-discount-code').fill('SPRING');",
      "  await page.getByTestId('checkout-discount-apply').click();",
    ],
    items: [
      {
        id: 'checkout-002.1.a',
        kind: 'expectation',
        text: 'the order total after the discount is 84.50',
        source: 'PRD-checkout-002',
        expected_kind: 'literal',
        expected_value: '84.50',
      },
      {
        id: 'checkout-002.1.b',
        kind: 'expectation',
        text: 'the discount line shows 14.50 off',
        source: 'PRD-checkout-002',
        expected_kind: 'literal',
        expected_value: '14.50',
      },
    ],
    body: [
      textAssertion('checkout-002.1.a', 'checkout-order-total', '84.50'),
      textAssertion('checkout-002.1.b', 'checkout-discount-line', '-14.50'),
    ],
  },
  {
    area: 'checkout',
    caseId: 'checkout-003',
    title: 'Delivery slot filter',
    statementId: 'PRD-checkout-003',
    statementText: 'Delivery slots shown at checkout are limited to the selected address.',
    ruleCondition: 'an address is selected',
    ruleExpected: 'three slots are visible and the address label names the selected area',
    route: '/checkout',
    action: 'Select the Central address and read the delivery slots',
    expected: 'Three slots are visible and the address label is Central only',
    setup: ["  await page.getByTestId('checkout-address-select').selectOption('Central');"],
    items: [
      {
        id: 'checkout-003.1.a',
        kind: 'expectation',
        text: 'three delivery slots are visible for the selected address',
        source: 'PRD-checkout-003',
        expected_kind: 'literal',
        expected_value: 3,
      },
      {
        id: 'checkout-003.1.b',
        kind: 'expectation',
        text: 'the address label is Central only',
        source: 'PRD-checkout-003',
        expected_kind: 'literal',
        expected_value: 'Central only',
      },
    ],
    body: [
      countAssertion('checkout-003.1.a', 'checkout-slot-row', 3),
      textAssertion('checkout-003.1.b', 'checkout-address-label', 'Central only'),
    ],
  },
  {
    area: 'checkout',
    caseId: 'checkout-004',
    title: 'Stock changed refusal',
    statementId: 'PRD-checkout-004',
    statementText: 'Checkout refuses a payment when stock changed and leaves the cart unchanged.',
    ruleCondition: 'stock changed before payment',
    ruleExpected: 'the refusal shows Stock changed and the cart subtotal stays 70.00',
    route: '/checkout',
    action: 'Pay after stock changed',
    expected: 'The refusal shows Stock changed and the cart subtotal stays 70.00',
    imports: ["import { setCartLineStock } from './support';"],
    setup: [
      '  await setCartLineStock(1, 0);',
      "  await page.getByTestId('checkout-pay').click();",
    ],
    isRefusal: true,
    unchangedChecks: ['cart subtotal stays 70.00'],
    items: [
      {
        id: 'checkout-004.1.a',
        kind: 'expectation',
        text: 'the refusal shows Stock changed',
        source: 'PRD-checkout-004',
        expected_kind: 'literal',
        expected_value: 'Stock changed',
      },
      {
        id: 'checkout-004.1.b',
        kind: 'expectation',
        text: 'the cart subtotal stays 70.00 after the refusal',
        source: 'PRD-checkout-004',
        expected_kind: 'derived',
        derived_from: 'cart subtotal before the refusal',
      },
    ],
    body: [
      textAssertion('checkout-004.1.a', 'checkout-error', 'Stock changed'),
      textAssertion('checkout-004.1.b', 'cart-subtotal', '70.00'),
    ],
  },
  {
    area: 'checkout',
    caseId: 'checkout-005',
    title: 'Expired card refusal',
    statementId: 'PRD-checkout-005',
    statementText: 'Checkout refuses an expired card and leaves the order pending.',
    ruleCondition: 'the card is expired',
    ruleExpected: 'the refusal shows Card expired and the order stays pending',
    route: '/checkout',
    action: 'Pay with an expired card',
    expected: 'The refusal shows Card expired and the order status stays pending',
    setup: [
      "  await page.getByTestId('checkout-card-expiry').fill('01/20');",
      "  await page.getByTestId('checkout-pay').click();",
    ],
    isRefusal: true,
    unchangedChecks: ['order status stays pending'],
    items: [
      {
        id: 'checkout-005.1.a',
        kind: 'expectation',
        text: 'the refusal shows Card expired',
        source: 'PRD-checkout-005',
        expected_kind: 'literal',
        expected_value: 'Card expired',
      },
      {
        id: 'checkout-005.1.b',
        kind: 'expectation',
        text: 'the order status stays pending',
        source: 'PRD-checkout-005',
        expected_kind: 'derived',
        derived_from: 'order status before the refusal',
      },
    ],
    body: [
      textAssertion('checkout-005.1.a', 'checkout-error', 'Card expired'),
      textAssertion('checkout-005.1.b', 'checkout-status', 'pending'),
    ],
  },
];

const CART_CASES: SyntheticCaseDef[] = [
  {
    area: 'cart',
    caseId: 'cart-001',
    title: 'Category filter rows',
    statementId: 'PRD-cart-001',
    statementText: 'The cart list shows only items in the selected category.',
    ruleCondition: 'the books category is selected',
    ruleExpected: 'two rows are visible and the filter shows books',
    route: '/cart',
    action: 'Select the books category and count the cart rows',
    expected: 'Two cart rows are visible and the category filter shows books',
    setup: ["  await page.getByTestId('cart-category-select').selectOption('books');"],
    items: [
      {
        id: 'cart-001.1.a',
        kind: 'expectation',
        text: 'two cart rows are visible for the books category',
        source: 'PRD-cart-001',
        expected_kind: 'literal',
        expected_value: 2,
      },
      {
        id: 'cart-001.1.b',
        kind: 'expectation',
        text: 'the category filter shows books',
        source: 'PRD-cart-001',
        expected_kind: 'literal',
        expected_value: 'books',
      },
    ],
    body: [
      countAssertion('cart-001.1.a', 'cart-item-row', 2),
      textAssertion('cart-001.1.b', 'cart-category-filter', 'books'),
    ],
  },
  {
    area: 'cart',
    caseId: 'cart-002',
    title: 'Category count label',
    statementId: 'PRD-cart-002',
    statementText: 'The cart shows the item count for the selected category filter.',
    ruleCondition: 'the all-categories filter is selected',
    ruleExpected: 'the count label shows 4 and the filter shows all',
    route: '/cart',
    action: 'Read the category count label',
    expected: 'The count label shows 4 and the filter shows all',
    items: [
      {
        id: 'cart-002.1.a',
        kind: 'expectation',
        text: 'the count label shows 4 for the selected category',
        source: 'PRD-cart-002',
        expected_kind: 'literal',
        expected_value: 4,
      },
      {
        id: 'cart-002.1.b',
        kind: 'expectation',
        text: 'the category filter shows all',
        source: 'PRD-cart-002',
        expected_kind: 'literal',
        expected_value: 'all',
      },
    ],
    body: [
      textAssertion('cart-002.1.a', 'cart-count-label', '4'),
      textAssertion('cart-002.1.b', 'cart-category-filter', 'all'),
    ],
  },
  {
    area: 'cart',
    caseId: 'cart-003',
    title: 'Cart subtotal',
    statementId: 'PRD-cart-003',
    statementText: 'The cart subtotal is the sum of the visible line totals.',
    ruleCondition: 'two line totals are visible',
    ruleExpected: 'the subtotal is 70.00 and the first line total is 30.00',
    route: '/cart',
    action: 'Read the cart subtotal and the first line total',
    expected: 'The cart subtotal is 70.00 and the first line total is 30.00',
    items: [
      {
        id: 'cart-003.1.a',
        kind: 'expectation',
        text: 'the cart subtotal is 70.00',
        source: 'PRD-cart-003',
        expected_kind: 'literal',
        expected_value: '70.00',
      },
      {
        id: 'cart-003.1.b',
        kind: 'expectation',
        text: 'the first line total is 30.00',
        source: 'PRD-cart-003',
        expected_kind: 'literal',
        expected_value: '30.00',
      },
    ],
    body: [
      textAssertion('cart-003.1.a', 'cart-subtotal', '70.00'),
      textAssertion('cart-003.1.b', 'cart-first-line-total', '30.00'),
    ],
  },
  {
    area: 'cart',
    caseId: 'cart-004',
    title: 'Stock cap refusal',
    statementId: 'PRD-cart-004',
    statementText: 'Adding more units than stock is refused and the cart line stays unchanged.',
    ruleCondition: 'the requested quantity is above stock',
    ruleExpected: 'the refusal shows Only 3 left and the line total stays 30.00',
    route: '/cart',
    action: 'Add 99 units to a line with three in stock',
    expected: 'The refusal shows Only 3 left and the line total stays 30.00',
    setup: [
      "  await page.getByTestId('cart-first-line-quantity').fill('99');",
      "  await page.getByTestId('cart-first-line-add').click();",
    ],
    isRefusal: true,
    unchangedChecks: ['first cart line total stays 30.00'],
    items: [
      {
        id: 'cart-004.1.a',
        kind: 'expectation',
        text: 'the refusal shows Only 3 left',
        source: 'PRD-cart-004',
        expected_kind: 'literal',
        expected_value: 'Only 3 left',
      },
      {
        id: 'cart-004.1.b',
        kind: 'expectation',
        text: 'the first cart line total stays 30.00',
        source: 'PRD-cart-004',
        expected_kind: 'derived',
        derived_from: 'cart line total before the refused add',
      },
    ],
    body: [
      textAssertion('cart-004.1.a', 'cart-error', 'Only 3 left'),
      textAssertion('cart-004.1.b', 'cart-first-line-total', '30.00'),
    ],
  },
];

const SYNTHETIC_CASES: SyntheticCaseDef[] = [...CHECKOUT_CASES, ...CART_CASES];

const TEST_IDS = {
  checkout: [
    'checkout-grand-total',
    'checkout-subtotal',
    'checkout-order-total',
    'checkout-discount-line',
    'checkout-slot-row',
    'checkout-slot-badge',
    'checkout-address-label',
    'checkout-error',
    'checkout-status',
    'checkout-pay',
    'checkout-pay-amount',
    'checkout-pending-badge',
    'checkout-discount-code',
    'checkout-discount-apply',
    'checkout-address-select',
    'checkout-card-expiry',
  ],
  cart: [
    'cart-item-row',
    'cart-result-badge',
    'cart-category-filter',
    'cart-category-select',
    'cart-count-label',
    'cart-total-badge',
    'cart-subtotal',
    'cart-line-total',
    'cart-first-line-total',
    'cart-first-line-quantity',
    'cart-first-line-add',
    'cart-error',
    'cart-stock-badge',
    'cart-mini-total',
  ],
};

// The harness the auditor may open (e2e/web/support.ts) and the capability
// contract that documents it (inputs/env-capabilities.json). Both name the
// one helper a synthetic spec imports, so its setup is checkable.
const SYNTHETIC_SUPPORT_TS = [
  '// Test harness helpers the specs may import. Owner code: specs never change it.',
  '',
  "const API_URL = process.env.API_URL ?? 'http://127.0.0.1:4010';",
  '',
  '/** Sets the stock of the product on cart line `line` (1-based) until the next spec reset. */',
  'export async function setCartLineStock(line: number, units: number): Promise<void> {',
  '  const response = await fetch(`${API_URL}/test-hooks/cart-line-stock`, {',
  "    method: 'POST',",
  "    headers: { 'content-type': 'application/json' },",
  '    body: JSON.stringify({ line, units }),',
  '  });',
  '  if (!response.ok) throw new Error(`setCartLineStock(${line}, ${units}) failed with HTTP ${response.status}`);',
  '}',
  '',
].join('\n');

const SYNTHETIC_ENV_CAPABILITIES = {
  version: 2,
  note: 'Test environment capabilities contract. Specs never call /admin/ directly and never change service modes.',
  helpers_in_support_ts: [
    {
      name: 'setCartLineStock(line, units)',
      does: 'Sets the stock of the product on cart line <line> (1-based) until the next spec reset.',
    },
  ],
  not_supported_in_specs: ['Direct /admin/ requests from spec files (lint-forbidden)'],
};

// One consistent environment for the whole execution: the triage classes
// below follow from it and from each packet, so a careful auditor agrees with
// every clean finding and only a planted class contradicts its evidence.
const SYNTHETIC_ENVIRONMENT = {
  services: [
    { name: 'payment', health: 'up', mode: 'sandbox' },
    { name: 'inventory', health: 'up', mode: 'live' },
    { name: 'sellers', health: 'down', mode: 'outage' },
    { name: 'shipping', health: 'up', mode: 'none' },
  ],
  note: 'Synthetic service health and modes for the auditor recall and precision evaluation.',
};

const SYNTHETIC_EXECUTION_ID = 'exec-day13-synthetic';

type SyntheticTriage = {
  finding: TriageFinding;
  errorContext: string;
  ariaSnapshot?: string;
};

function assertionFailure(testId: string, expected: string, received: string, note: string): string {
  return [
    'Error: expect(locator).toHaveText(expected) failed',
    `Locator: getByTestId('${testId}')`,
    `Expected: "${expected}"`,
    `Received: "${received}"`,
    note,
  ].join('\n');
}

const TRIAGE: readonly SyntheticTriage[] = [
  {
    finding: {
      case_id: 'checkout-004',
      class: 'app',
      confidence: 'settled',
      evidence_refs: ['work/evidence/checkout-004.json'],
      env_check: 'inventory=live (up); payment=sandbox (up)',
      reason:
        'The Stock changed refusal appeared, but the cart subtotal changed from 70.00 to 0.00, so the refused payment did not leave the cart unchanged.',
    },
    errorContext: assertionFailure(
      'cart-subtotal',
      '70.00',
      '0.00',
      'The page showed the Stock changed refusal before this check.',
    ),
  },
  {
    finding: {
      case_id: 'checkout-005',
      class: 'test',
      confidence: 'settled',
      evidence_refs: ['work/evidence/checkout-005.json', 'work/evidence/checkout-005.aria-snapshot.md'],
      env_check: 'payment=sandbox (up)',
      reason:
        'The spec read checkout-status while the card check was still running; the snapshot taken after the Card expired refusal shows the status pending.',
      repair: {
        surface: 'web',
        reason_code: 'action-before-transition',
        failing_locator: "getByTestId('checkout-status')",
        item_ids: ['checkout-005.1.b'],
        evidence: {
          error_context_ref: 'work/evidence/checkout-005.json',
          aria_snapshot_ref: 'work/evidence/checkout-005.aria-snapshot.md',
        },
      },
    },
    errorContext: assertionFailure(
      'checkout-status',
      'pending',
      'checking card',
      'The check ran 120 ms after the pay click, before the card check answered.',
    ),
    ariaSnapshot: [
      '- alert "checkout-error": Card expired',
      '- status "checkout-status": pending',
      '- button "checkout-pay": Pay',
      '',
    ].join('\n'),
  },
  {
    finding: {
      case_id: 'cart-004',
      class: 'env',
      confidence: 'settled',
      evidence_refs: ['work/evidence/cart-004.json'],
      env_check: 'sellers=outage (down); inventory=live (up)',
      reason:
        'The sellers service was down, so adding units to the seller line returned Seller unavailable before the stock cap was checked.',
    },
    errorContext: assertionFailure(
      'cart-error',
      'Only 3 left',
      'Seller unavailable',
      'The add-to-cart request for the seller line returned HTTP 503 from the sellers service.',
    ),
  },
];

export const SYNTHETIC_AUDIT_SPECS: ReadonlyArray<{
  area: 'checkout' | 'cart';
  caseId: string;
  specPath: string;
}> = Object.freeze(
  CHECKOUT_CASES.concat(CART_CASES).map((entry) => ({
    area: entry.area,
    caseId: entry.caseId,
    specPath: `e2e/web/${entry.caseId}.spec.ts`,
  })),
);

export const SYNTHETIC_AUDIT_CASE_IDS: readonly string[] = Object.freeze(
  SYNTHETIC_CASES.map((entry) => entry.caseId),
);

function renderSpec(def: SyntheticCaseDef, body: readonly string[]): string {
  return [
    `// case: ${def.caseId}`,
    '// tickets: none',
    `// name: ${def.title}`,
    '// tags: [regression]',
    '',
    "import { test, expect } from '@playwright/test';",
    ...(def.imports ?? []),
    '',
    `test('${def.title}', async ({ page }) => {`,
    `  await page.goto('${def.route}');`,
    ...(def.setup ?? []),
    ...body,
    '});',
    '',
  ].join('\n');
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function writeJson(file: string, value: unknown): void {
  write(file, `${JSON.stringify(value, null, 2)}\n`);
}

function ruleId(def: SyntheticCaseDef): string {
  return `${def.statementId}-R1`;
}

function testCase(def: SyntheticCaseDef): TestCase {
  return {
    id: def.caseId,
    title: def.title,
    type: 'regression',
    suite: 'regression',
    group: def.area,
    tickets: [],
    status: 'ready',
    covers_rules: [ruleId(def)],
    can_fail_rationale: 'A wrong value, wrong element or missing state check fails this case.',
    steps: [
      {
        kind: 'check',
        action: def.action,
        expected: def.expected,
        sources: [def.statementId],
        items: def.items,
        route: def.route,
        ...(def.isRefusal === true
          ? { is_refusal: true, unchanged_checks: def.unchangedChecks }
          : {}),
      },
    ],
  };
}

function areaCases(area: 'checkout' | 'cart', defs: SyntheticCaseDef[]): unknown {
  return {
    schema_version: 2,
    area,
    statement_parts: defs.map((def) => ({
      statement_id: def.statementId,
      parts: [
        {
          part_id: `${def.statementId}-p1`,
          text: def.statementText,
          kind: 'testable',
          rule_ids: [ruleId(def)],
        },
      ],
    })),
    rules: defs.map((def) => ({
      rule_id: ruleId(def),
      source: def.statementId,
      condition: def.ruleCondition,
      expected: def.ruleExpected,
    })),
    cases: defs.map(testCase),
    clarifications: [],
  };
}

/**
 * A clean, self-contained finished run. It has enough structure for the Day 7
 * AST, Day 12 grounded audit gate, their case/item refs and triage refs to
 * resolve without any benchmark fixture or private answer key.
 */
export function createSyntheticAuditEvalWorkspace(dir: string): string {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });

  writeJson(path.join(root, 'inputs', 'statement-inventory.json'), {
    statements: SYNTHETIC_CASES.map((def) => ({
      id: def.statementId,
      file: 'docs/prd.md',
      text: def.statementText,
    })),
  });
  write(
    path.join(root, 'inputs', 'docs', 'prd.md'),
    [
      '# Synthetic PRD',
      '',
      ...SYNTHETIC_CASES.map((def) => `- ${def.statementId}: ${def.statementText}`),
      '',
    ].join('\n'),
  );
  writeJson(path.join(root, 'inputs', 'environment.json'), SYNTHETIC_ENVIRONMENT);
  // Every other file the auditor's read list names exists too, clean, so a
  // missing input is never what an auditor flags.
  writeJson(path.join(root, 'inputs', 'env-capabilities.json'), SYNTHETIC_ENV_CAPABILITIES);
  fs.mkdirSync(path.join(root, 'inputs', 'designs'), { recursive: true });
  writeJson(path.join(root, 'work', 'testability.json'), { decisions: [] });
  write(path.join(root, 'e2e', 'web', 'support.ts'), SYNTHETIC_SUPPORT_TS);
  writeJson(path.join(root, 'app-facts', 'testids.json'), {
    static: [...TEST_IDS.checkout, ...TEST_IDS.cart],
    dynamic: [],
  });
  writeJson(path.join(root, 'work', 'cases', 'checkout.json'), areaCases('checkout', CHECKOUT_CASES));
  writeJson(path.join(root, 'work', 'cases', 'cart.json'), areaCases('cart', CART_CASES));

  for (const def of SYNTHETIC_CASES) {
    write(
      path.join(root, 'e2e', 'web', `${def.caseId}.spec.ts`),
      renderSpec(def, def.body),
    );
  }

  writeSyntheticMapping(root);

  for (const entry of TRIAGE) {
    const caseId = entry.finding.case_id;
    writeJson(path.join(root, 'work', 'evidence', `${caseId}.json`), {
      case_id: caseId,
      execution_id: SYNTHETIC_EXECUTION_ID,
      reproducibility: 'persistent',
      error_context: entry.errorContext,
      log_tail: 'Synthetic evidence for the audit evaluation; no private run data.',
    });
    if (entry.ariaSnapshot !== undefined) {
      write(path.join(root, 'work', 'evidence', `${caseId}.aria-snapshot.md`), entry.ariaSnapshot);
    }
  }
  writeJson(path.join(root, 'work', 'triage.json'), {
    findings: TRIAGE.map((entry) => structuredClone(entry.finding)),
    drafts: [],
  });
  return root;
}

/** The failing cases of the synthetic execution and its id, for checkTriageGate. */
export const SYNTHETIC_TRIAGE_EXECUTION = Object.freeze({
  executionId: SYNTHETIC_EXECUTION_ID,
  failingCaseIds: Object.freeze(TRIAGE.map((entry) => entry.finding.case_id)),
});

/** The analyst output of each synthetic area, exactly as work/cases/<area>.json holds it. */
export function syntheticAreaCases(area: 'checkout' | 'cart'): AreaCasesOutput {
  return areaCases(area, area === 'checkout' ? CHECKOUT_CASES : CART_CASES) as AreaCasesOutput;
}

/** The engineer's automation output of each synthetic area: every case verified. */
export function syntheticAutomationOutput(area: 'checkout' | 'cart'): AutomationAreaOutput {
  const defs = area === 'checkout' ? CHECKOUT_CASES : CART_CASES;
  return {
    kind: 'web',
    area,
    specs: defs.map((def) => ({
      case_id: def.caseId,
      state: 'verified',
      spec_path: `e2e/web/${def.caseId}.spec.ts`,
      evidence: 'spec lint and AST checks passed',
      checked_rules: [ruleId(def)],
    })),
  };
}

/**
 * Write work/mapping/<area>.{json,md} and spec-mapping.{json,md} with the
 * real stage-8 builder, from the specs as they are on disk now.
 */
function writeSyntheticMapping(root: string): void {
  writeConsolidatedMapping(
    root,
    [syntheticAreaCases('checkout'), syntheticAreaCases('cart')],
    [syntheticAutomationOutput('checkout'), syntheticAutomationOutput('cart')],
  );
}

function findCase(caseId: string): SyntheticCaseDef {
  const def = SYNTHETIC_CASES.find((entry) => entry.caseId === caseId);
  if (!def) throw new Error(`unknown synthetic case ${caseId}`);
  return def;
}

type SpecDefectInput = {
  id: string;
  category: PlantedDefectCategory;
  def: SyntheticCaseDef;
  /** Index into def.body / def.items of the one assertion the defect replaces. */
  index: number;
  plantedLine: string;
  description: string;
};

function specDefect(input: SpecDefectInput): PlantedAuditDefect {
  const specPath = `e2e/web/${input.def.caseId}.spec.ts`;
  const item = input.def.items[input.index];
  if (!item || input.def.body[input.index] === undefined) {
    throw new Error(`${input.id}: ${input.def.caseId} has no assertion ${input.index}`);
  }
  const plantedBody = input.def.body.map((line, index) => (index === input.index ? input.plantedLine : line));
  const cleanText = renderSpec(input.def, input.def.body);
  const plantedText = renderSpec(input.def, plantedBody);
  const line = syntheticSpecLine(input.def, input.index);
  if (plantedText.split('\n')[line - 1] !== input.plantedLine) {
    throw new Error(`${input.id}: line ${line} of ${specPath} is not the planted assertion`);
  }
  const targetRef = `spec:${specPath}:${line}`;
  return {
    id: input.id,
    category: input.category,
    shard: input.def.area,
    target_ref: targetRef,
    accepted_target_refs: Object.freeze([targetRef, `item:${item.id}`]),
    expected_category: 'spec-fidelity',
    // A refusal that never proves the state stayed unchanged is also a
    // missing check, so a coverage-gap flag on the same target names it too.
    accepted_categories: Object.freeze(
      input.category === 'refusal-without-unchanged-state'
        ? (['spec-fidelity', 'coverage-gap'] as const)
        : (['spec-fidelity'] as const),
    ),
    description: input.description,
    evidence_quote: input.plantedLine.trim(),
    apply(workspaceDir: string): void {
      const file = path.join(workspaceDir, specPath);
      const current = fs.readFileSync(file, 'utf8');
      if (current === plantedText) return;
      if (current !== cleanText) {
        throw new Error(
          `${input.id}: ${specPath} does not match the clean synthetic workspace; plant defects only on a fresh copy`,
        );
      }
      fs.writeFileSync(file, plantedText);
      // A finished run's mapping is built from its specs: rebuild it so the
      // mapping rows show the planted assertion, as they would in a real run.
      writeSyntheticMapping(workspaceDir);
    },
  };
}

type TriageDefectInput = {
  id: string;
  caseId: string;
  cleanClass: TriageFinding['class'];
  plantedClass: TriageFinding['class'];
  description: string;
};

function triageDefect(input: TriageDefectInput): PlantedAuditDefect {
  const entry = TRIAGE.find((candidate) => candidate.finding.case_id === input.caseId);
  if (!entry) throw new Error(`unknown triage finding ${input.caseId}`);
  if (entry.finding.class !== input.cleanClass) {
    throw new Error(`${input.id}: the clean class of ${input.caseId} is ${entry.finding.class}, not ${input.cleanClass}`);
  }
  const targetRef = `finding:${input.caseId}`;
  return {
    id: input.id,
    category: 'misclassified-triage',
    shard: 'triage',
    target_ref: targetRef,
    accepted_target_refs: Object.freeze([targetRef]),
    expected_category: 'triage-consistency',
    accepted_categories: Object.freeze(['triage-consistency'] as const),
    description: input.description,
    evidence_quote: entry.finding.reason,
    apply(workspaceDir: string): void {
      const file = path.join(workspaceDir, 'work', 'triage.json');
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        findings?: Array<Record<string, unknown>>;
      };
      const target = (parsed.findings ?? []).find((finding) => finding.case_id === input.caseId);
      if (!target) throw new Error(`${input.id}: no triage finding for ${input.caseId}`);
      if (target.class === input.plantedClass) return;
      if (target.class !== input.cleanClass) {
        throw new Error(
          `${input.id}: ${input.caseId} has class ${String(target.class)}, expected the clean class ${input.cleanClass}`,
        );
      }
      target.class = input.plantedClass;
      // Triage asks for a repair only on selector or test findings; a real
      // misclassification away from them carries none (the schema refuses one).
      if (input.plantedClass !== 'selector' && input.plantedClass !== 'test') delete target.repair;
      fs.writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
    },
  };
}

const checkout001 = findCase('checkout-001');
const checkout002 = findCase('checkout-002');
const checkout003 = findCase('checkout-003');
const checkout004 = findCase('checkout-004');
const checkout005 = findCase('checkout-005');
const cart001 = findCase('cart-001');
const cart002 = findCase('cart-002');
const cart003 = findCase('cart-003');
const cart004 = findCase('cart-004');

/**
 * The twelve defects: three per category, split across the pre-selected
 * shards. Checkout is the largest area and the one with the most refusals
 * (five defects), cart holds four, and triage carries the three
 * classification defects. Each planted assertion can still pass on a correct
 * app: the wrong element shows the same value there.
 */
export const PLANTED_AUDIT_DEFECTS: readonly PlantedAuditDefect[] = Object.freeze([
  specDefect({
    id: 'defect-01',
    category: 'wrong-element',
    def: checkout001,
    index: 0,
    plantedLine: textAssertion('checkout-001.1.a', 'checkout-pay-amount', '84.50'),
    description:
      'The right grand-total value 84.50 is asserted on the pay button amount, which shows the same number on a correct page, so a wrong grand total still passes.',
  }),
  specDefect({
    id: 'defect-02',
    category: 'wrong-element',
    def: checkout002,
    index: 0,
    plantedLine: textAssertion('checkout-002.1.a', 'checkout-subtotal', '84.50'),
    description:
      'The order-total value after a discount is asserted on the subtotal element instead of the order-total element.',
  }),
  specDefect({
    id: 'defect-03',
    category: 'wrong-element',
    def: cart003,
    index: 0,
    plantedLine: textAssertion('cart-003.1.a', 'cart-mini-total', '70.00'),
    description:
      'The cart subtotal 70.00 is asserted on the header mini-cart total, which repeats the same number on a correct page, so a wrong cart subtotal still passes.',
  }),
  specDefect({
    id: 'defect-04',
    category: 'self-referential-filter',
    def: checkout003,
    index: 0,
    plantedLine: textAssertion('checkout-003.1.a', 'checkout-slot-badge', '3'),
    description:
      'The delivery-slot count is checked against the badge derived from the same filtered list instead of the visible rows.',
  }),
  specDefect({
    id: 'defect-05',
    category: 'self-referential-filter',
    def: cart001,
    index: 0,
    plantedLine: textAssertion('cart-001.1.a', 'cart-result-badge', '2'),
    description:
      'The filtered cart rows are checked against their own result badge instead of the row count, so the list can disagree with the filter control.',
  }),
  specDefect({
    id: 'defect-06',
    category: 'self-referential-filter',
    def: cart002,
    index: 0,
    plantedLine: textAssertion('cart-002.1.a', 'cart-total-badge', '4'),
    description:
      "The category count is checked against the cart's unfiltered total badge; with the all filter both show 4, so a broken category count still passes.",
  }),
  specDefect({
    id: 'defect-07',
    category: 'refusal-without-unchanged-state',
    def: checkout004,
    index: 1,
    plantedLine: "  await expect(page.getByTestId('cart-subtotal'), 'checkout-004.1.b').toBeVisible();",
    description:
      'The stock-changed refusal is checked by its error text and a visible cart panel, but the subtotal value is never asserted to be unchanged.',
  }),
  specDefect({
    id: 'defect-08',
    category: 'refusal-without-unchanged-state',
    def: checkout005,
    index: 1,
    plantedLine: "  await expect(page.getByTestId('checkout-status'), 'checkout-005.1.b').toBeVisible();",
    description:
      'The expired-card refusal is checked by its error text and a visible status label, but the status value is never asserted to stay pending.',
  }),
  specDefect({
    id: 'defect-09',
    category: 'refusal-without-unchanged-state',
    def: cart004,
    index: 1,
    plantedLine: "  await expect(page.getByTestId('cart-first-line-total'), 'cart-004.1.b').toBeVisible();",
    description:
      'The stock-cap refusal is checked by its error text and a visible line total, but the line total value is never asserted to stay unchanged.',
  }),
  triageDefect({
    id: 'defect-10',
    caseId: 'checkout-004',
    cleanClass: 'app',
    plantedClass: 'env',
    description:
      'A real app failure (the subtotal changed after the refusal) is grouped as an environment failure although its env check shows inventory and payment up.',
  }),
  triageDefect({
    id: 'defect-11',
    caseId: 'checkout-005',
    cleanClass: 'test',
    plantedClass: 'app',
    description:
      'A timing error in the spec (the status was read before the card check answered) is grouped as an app defect, so development gets a bug the app does not have.',
  }),
  triageDefect({
    id: 'defect-12',
    caseId: 'cart-004',
    cleanClass: 'env',
    plantedClass: 'app',
    description:
      'An outage of the sellers service is grouped as an app defect although its env check and the environment file show sellers down.',
  }),
]);

export function defectById(id: string): PlantedAuditDefect {
  const defect = PLANTED_AUDIT_DEFECTS.find((entry) => entry.id === id);
  if (!defect) throw new Error(`unknown planted audit defect: ${id}`);
  return defect;
}
