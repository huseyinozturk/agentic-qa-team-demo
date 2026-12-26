// Three more planted audit defects: a spec that leaves out the event it tests.
//
// Opt-in extension, version 1, bench-only. PLANTED_AUDIT_DEFECTS and the
// workspace it runs on stay as they were measured in December 2026, so earlier
// recall and precision stay comparable; a run with these defects is reported on
// its own. Each case is written for a run without a stimulus contract, so every
// static check passes and only the auditor can see that the event is missing.
//
// The defects need the three cases below, so use createAuditEvalWorkspace and
// loadAuditDefects with the same option. A base defect rebuilds the mapping from
// the base cases alone; loadAuditDefects puts these defects last, and their
// apply() rebuilds it from all cases.
import fs from 'node:fs';
import path from 'node:path';
import { writeConsolidatedMapping } from '../../orchestrator/mapping.ts';
import type { AreaCasesOutput, AutomationAreaOutput, TestCase } from '../../schemas.ts';
import {
  createSyntheticAuditEvalWorkspace,
  PLANTED_AUDIT_DEFECTS,
  syntheticAreaCases,
  syntheticAutomationOutput,
  type PlantedAuditDefect,
} from './defects.ts';

export const MISSING_STIMULUS_DEFECTS_VERSION = 1;

type Area = 'checkout' | 'cart';

type StimulusCase = {
  defectId: string;
  area: Area;
  caseId: string;
  title: string;
  statement: string;
  condition: string;
  expected: string;
  action: string;
  items: string[];
  /** Expected literal per item; null for a value derived from an earlier step. */
  values: Array<string | null>;
  testIds: string[];
  clean: string[];
  /** Replaced lines by index into `clean`. */
  planted: Record<number, string>;
  /** Index of the line that should be the event. */
  event: number;
  /** Item whose assertion passes without the event. */
  blindItem: number;
  description: string;
};

const CASES: readonly StimulusCase[] = [
  {
    defectId: 'defect-ms-01', area: 'checkout', caseId: 'checkout-006', title: 'Delivery note keeps its address',
    statement: 'A delivery note keeps the address it was created with when the selected address changes later.',
    condition: 'the selected address changes after the note was created',
    expected: 'the note still shows Central and the address label shows the new address',
    action: 'Create a delivery note for Central, select another address and read the note again',
    items: ['the address label shows the address selected last', 'the delivery note still shows Central'],
    values: [null, 'Central'],
    testIds: ['checkout-note-create', 'checkout-note-address'],
    clean: [
      "  await page.goto('/checkout');",
      "  await page.getByTestId('checkout-address-select').selectOption('Central');",
      "  await page.getByTestId('checkout-note-create').click();",
      "  await page.getByTestId('checkout-address-select').selectOption('North');",
      "  await expect(page.getByTestId('checkout-address-label'), 'checkout-006.1.a').toHaveText('North only');",
      "  await expect(page.getByTestId('checkout-note-address'), 'checkout-006.1.b').toHaveText('Central');",
    ],
    planted: {
      3: "  await page.getByTestId('checkout-address-select').selectOption('Central');",
      4: "  await expect(page.getByTestId('checkout-address-label'), 'checkout-006.1.a').toHaveText('Central only');",
    },
    event: 3, blindItem: 1,
    description:
      'The address is set to the value it already has, so the source of the note never changes and a note that follows the selected address still passes.',
  },
  {
    defectId: 'defect-ms-02', area: 'cart', caseId: 'cart-005', title: 'Save a line for later',
    statement: 'Saving a cart line for later moves it to the saved list and takes it out of the subtotal.',
    condition: 'a cart line is saved for later',
    expected: 'the saved list shows Desk lamp and the subtotal is 40.00',
    action: 'Save the first cart line for later and read the saved list',
    items: ['the saved list shows Desk lamp', 'the cart subtotal is 40.00 without the saved line'],
    values: ['Desk lamp', '40.00'],
    testIds: ['cart-first-line-save', 'cart-saved-row'],
    clean: [
      "  await page.goto('/cart');",
      "  await page.getByTestId('cart-first-line-save').click();",
      "  await expect(page.getByTestId('cart-saved-row'), 'cart-005.1.a').toHaveText('Desk lamp');",
      "  await expect(page.getByTestId('cart-subtotal'), 'cart-005.1.b').toHaveText('40.00');",
    ],
    planted: { 1: "  await page.goto('/cart?saved=desk-lamp');" },
    event: 1, blindItem: 0,
    description:
      'The line is never saved: the spec opens a cart that already has the saved line and reads it, so a broken save action still passes.',
  },
  {
    defectId: 'defect-ms-03', area: 'checkout', caseId: 'checkout-007', title: 'Two payments at the same time',
    statement: 'Two payment submissions at the same time create one order.',
    condition: 'the payment is submitted twice at the same time',
    expected: 'one order is created and its status is confirmed',
    action: 'Submit the payment twice at the same time and read the orders',
    items: ['one order is listed', 'the order status is confirmed'],
    values: ['1', 'confirmed'],
    testIds: ['checkout-order-count'],
    clean: [
      "  await page.goto('/checkout');",
      "  await page.getByTestId('checkout-pay').dblclick();",
      "  await expect(page.getByTestId('checkout-order-count'), 'checkout-007.1.a').toHaveText('1');",
      "  await expect(page.getByTestId('checkout-status'), 'checkout-007.1.b').toHaveText('confirmed');",
    ],
    planted: { 1: "  await page.getByTestId('checkout-pay').click();" },
    event: 1, blindItem: 0,
    description:
      'The payment is submitted once instead of twice at the same time, so an application that creates one order per submission still passes.',
  },
];

const statementId = (def: StimulusCase): string => `PRD-${def.caseId}`;
const ruleId = (def: StimulusCase): string => `${statementId(def)}-R1`;
const itemId = (def: StimulusCase, index: number): string => `${def.caseId}.1.${'ab'[index]}`;
const specPath = (def: StimulusCase): string => `e2e/web/${def.caseId}.spec.ts`;

const HEADER = (def: StimulusCase): string[] => [
  `// case: ${def.caseId}`, '// tickets: none', `// name: ${def.title}`, '// tags: [regression]', '',
  "import { test, expect } from '@playwright/test';", '',
  `test('${def.title}', async ({ page }) => {`,
];
const render = (def: StimulusCase, body: readonly string[]): string => [...HEADER(def), ...body, '});', ''].join('\n');
const plantedBody = (def: StimulusCase): string[] => def.clean.map((line, index) => def.planted[index] ?? line);

function testCase(def: StimulusCase): TestCase {
  return {
    id: def.caseId, title: def.title, type: 'regression', suite: 'regression', group: def.area, tickets: [], status: 'ready',
    covers_rules: [ruleId(def)],
    can_fail_rationale: 'An application that ignores the event of this case shows another value.',
    steps: [{
      kind: 'check', action: def.action, expected: def.expected, sources: [statementId(def)],
      items: def.items.map((text, index) => ({
        id: itemId(def, index), kind: 'expectation', text, source: statementId(def),
        ...(def.values[index] === null
          ? { expected_kind: 'derived', derived_from: 'the address selected last in the test' }
          : { expected_kind: 'literal', expected_value: def.values[index] }),
      })),
      route: def.area === 'cart' ? '/cart' : '/checkout',
    }],
  } as TestCase;
}

/** The analyst output of an area with the added cases. */
export function extendedAreaCases(area: Area): AreaCasesOutput {
  const base = syntheticAreaCases(area);
  const added = CASES.filter((def) => def.area === area);
  return {
    ...base,
    statement_parts: [
      ...(base.statement_parts ?? []),
      ...added.map((def) => ({ statement_id: statementId(def), parts: [{ part_id: `${statementId(def)}-p1`, text: def.statement, kind: 'testable' as const, rule_ids: [ruleId(def)] }] })),
    ],
    rules: [...base.rules, ...added.map((def) => ({ rule_id: ruleId(def), source: statementId(def), condition: def.condition, expected: def.expected }))],
    cases: [...base.cases, ...added.map(testCase)],
  };
}

/** The automation output of an area with the added cases. */
export function extendedAutomationOutput(area: Area): AutomationAreaOutput {
  const base = syntheticAutomationOutput(area);
  return {
    ...base,
    specs: [
      ...base.specs,
      ...CASES.filter((def) => def.area === area).map((def) => ({
        case_id: def.caseId, state: 'verified' as const, spec_path: specPath(def),
        evidence: 'spec lint and AST checks passed', checked_rules: [ruleId(def)],
      })),
    ],
  };
}

function writeMapping(root: string): void {
  writeConsolidatedMapping(root, (['checkout', 'cart'] as const).map(extendedAreaCases), (['checkout', 'cart'] as const).map(extendedAutomationOutput));
}

/** The synthetic finished run of the frozen defects; with the option, the three cases of this extension are added to it. */
export function createAuditEvalWorkspace(dir: string, options: { includeMissingStimulus?: boolean } = {}): string {
  const root = createSyntheticAuditEvalWorkspace(dir);
  if (options.includeMissingStimulus !== true) return root;
  const update = (relative: string, change: (value: any) => void): void => {
    const file = path.join(root, relative);
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    change(value);
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  update('inputs/statement-inventory.json', (value) => value.statements.push(...CASES.map((def) => ({ id: statementId(def), file: 'docs/prd.md', text: def.statement }))));
  update('app-facts/testids.json', (value) => value.static.push(...CASES.flatMap((def) => def.testIds)));
  fs.appendFileSync(path.join(root, 'inputs', 'docs', 'prd.md'), CASES.map((def) => `- ${statementId(def)}: ${def.statement}\n`).join(''));
  for (const area of ['checkout', 'cart'] as const) fs.writeFileSync(path.join(root, 'work', 'cases', `${area}.json`), `${JSON.stringify(extendedAreaCases(area), null, 2)}\n`);
  for (const def of CASES) fs.writeFileSync(path.join(root, specPath(def)), render(def, def.clean));
  writeMapping(root);
  return root;
}

function plant(def: StimulusCase): PlantedAuditDefect {
  const body = plantedBody(def);
  const line = (index: number): string => `spec:${specPath(def)}:${HEADER(def).length + 1 + index}`;
  const target = line(def.event);
  const blind = body.findIndex((text) => text.includes(`'${itemId(def, def.blindItem)}'`));
  return {
    id: def.defectId, category: 'missing-stimulus', shard: def.area, target_ref: target,
    // The missing event has no line of its own: the line in its place, the
    // check that passes without it and the case all name this defect.
    accepted_target_refs: Object.freeze([target, line(blind), `item:${itemId(def, def.blindItem)}`, `case:${def.caseId}`]),
    expected_category: 'spec-fidelity',
    accepted_categories: Object.freeze(['spec-fidelity', 'coverage-gap'] as const),
    description: def.description,
    evidence_quote: body[def.event].trim(),
    apply(workspaceDir: string): void {
      const file = path.join(workspaceDir, specPath(def));
      const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      if (current !== render(def, def.clean) && current !== render(def, body)) {
        throw new Error(`${def.defectId}: ${specPath(def)} is not the clean spec; build the workspace with includeMissingStimulus`);
      }
      fs.writeFileSync(file, render(def, body));
      writeMapping(workspaceDir);
    },
  };
}

/** One spec whose source value never changes, one that reads a state it never caused, one that acts once instead of twice at a time. */
export const MISSING_STIMULUS_DEFECTS: readonly PlantedAuditDefect[] = Object.freeze(CASES.map(plant));

/** The frozen twelve; with the option, the three of this extension after them. */
export function loadAuditDefects(options: { includeMissingStimulus?: boolean } = {}): readonly PlantedAuditDefect[] {
  return options.includeMissingStimulus === true ? [...PLANTED_AUDIT_DEFECTS, ...MISSING_STIMULUS_DEFECTS] : PLANTED_AUDIT_DEFECTS;
}
