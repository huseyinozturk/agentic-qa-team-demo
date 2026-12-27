// Testability debt: what the application could improve so that tests can find
// its controls, under a semantic-first target profile (real).
//
// Such a run never waits for a test id. A weak spot in the app's accessible
// surface is written to work/testability-debt.json and to the run report, and
// changes neither the exit code nor spec publication. An entry needs concrete
// evidence from this run:
//   - testid-request:    the testability judge saw the feature without its test
//                        id and its words are in the captured page, or every case
//                        that uses the id passed in this execution;
//   - ambiguous-locator: Playwright resolved one locator to several elements, or
//                        triage settled on an ambiguous locator;
//   - unnamed-control:   the failing step looked for a named control, and the
//                        captured page shows that role without a name.
// A missing entry in app-facts/testids.json alone is never evidence, and neither
// is a judge's answer that nothing captured in this run supports.
//
// Page text, model text and file names all end up in these entries, so every
// text field is made one line, stripped of invisible characters and redacted.
import type { TestabilityOutput, TestCase, TriageOutput } from '../schemas.ts';
import { redact } from '../../scripts/redact.ts';
import { UNSAFE_TEXT_RE } from '../profile.ts';
import { caseUiTargets } from '../ui-targets.ts';
import type { MissingTestIdRef } from './gates.ts';
import type { EvidencePacket } from './runner.ts';
import { extractAriaSnapshot } from './aria-excerpt.ts';
import { readJsonFile, readRegularFile } from './safe-fs.ts';

export const TESTABILITY_DEBT_FILE = 'work/testability-debt.json';

export type TestabilityDebtKind = 'testid-request' | 'ambiguous-locator' | 'unnamed-control';

export type TestabilityDebtItem = {
  id: string;
  kind: TestabilityDebtKind;
  case_ids: string[];
  /** Single-line observation from this run; page text in it is untrusted data. */
  evidence: string;
  evidence_refs: string[];
  suggestion: string;
  test_id?: string;
  screen?: string;
  route?: string;
};

export type TestabilityDebt = {
  schema_version: 1;
  execution_id: string;
  /** Always false: debt is advice for the application team, never a gate. */
  blocking: false;
  items: TestabilityDebtItem[];
};

const MAX_TEXT_CHARS = 300;
const MAX_SUGGESTION_CHARS = 1000;
const PRE_FLOW_EVIDENCE_FILE = 'work/missing-testids-evidence.json';
const STRICT_MODE_RE = /strict mode violation:\s*(.+?)\s+resolved to\s+(\d+)\s+elements/gi;
/** Any terminal control sequence, not only colours. */
const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');
const UNSAFE_TEXT_GLOBAL_RE = new RegExp(UNSAFE_TEXT_RE.source, 'gu');

/** One redacted line without control, bidi, zero-width or tag characters. */
function singleLine(text: string, maxChars = MAX_TEXT_CHARS): string {
  const visible = text.replace(ANSI_RE, '').replace(/\s+/g, ' ').replace(UNSAFE_TEXT_GLOBAL_RE, '');
  // Redaction comes after the invisible characters are gone, so none can split a secret, and before the cut.
  const flat = redact(visible.replace(/\s+/g, ' ').trim()).text;
  if (flat.length <= maxChars) return flat;
  // Never leave half of a surrogate pair at the cut.
  return `${flat.slice(0, maxChars - 3).replace(/[\uD800-\uDBFF]$/, '')}...`;
}

function cleanItem(item: TestabilityDebtItem): TestabilityDebtItem {
  return {
    id: singleLine(item.id, 2 * MAX_TEXT_CHARS),
    kind: item.kind,
    case_ids: item.case_ids.map((id) => singleLine(id)),
    evidence: singleLine(item.evidence),
    evidence_refs: item.evidence_refs.map((ref) => singleLine(ref)),
    suggestion: singleLine(item.suggestion, MAX_SUGGESTION_CHARS),
    ...(item.test_id === undefined ? {} : { test_id: singleLine(item.test_id) }),
    ...(item.screen === undefined ? {} : { screen: singleLine(item.screen) }),
    ...(item.route === undefined ? {} : { route: singleLine(item.route) }),
  };
}

/** Lower-case text with single spaces, for comparing what two sources say. */
const comparable = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

type AriaNode = { role: string; name: string | null; line: string };

/** Roles and accessible names from a Playwright aria snapshot (`- button "Save" [disabled]`). */
function ariaNodes(snapshot: string): AriaNode[] {
  return snapshot.split('\n').flatMap((line) => {
    const node = /^\s*-\s+'?([a-z]+)(?:\s+"((?:\\.|[^"\\])*)")?/.exec(line);
    if (!node) return [];
    return [{ role: node[1], name: node[2] === undefined ? null : node[2].replace(/\\(.)/g, '$1'), line: line.trim() }];
  });
}

type Decision = TestabilityOutput['decisions'][number];

/** What one execution says about each case, and which cases use each missing test id. */
export type ExecutionFacts = {
  executionId: string;
  /** The execution each case's current outcome comes from. */
  caseExecutions: Readonly<Record<string, string>>;
  caseOutcomes: Readonly<Record<string, 'passed' | 'failed'>>;
  missingIds: readonly MissingTestIdRef[];
};

/**
 * The cases that prove a feature is there without its test id: every case that
 * uses the id, whether the judge named it or not, passed in this very
 * execution. Null when one failed, did not run, or passed in another execution.
 */
function passingUsers(d: Decision, facts: ExecutionFacts): string[] | null {
  const users = [...new Set([...d.blocks_cases, ...facts.missingIds.flatMap((m) => (m.test_id === d.test_id ? m.cases : []))])].sort();
  const passed = (id: string): boolean => Object.hasOwn(facts.caseOutcomes, id) && facts.caseOutcomes[id] === 'passed'
    && Object.hasOwn(facts.caseExecutions, id) && facts.caseExecutions[id] === facts.executionId;
  return users.length > 0 && users.every(passed) ? users : null;
}

const executionProof = (users: string[], executionId: string): string =>
  `Execution ${executionId} passed ${users.join(', ')} with semantic locators, so the feature is present without this test id.`;

/**
 * The execution can overrule the judge's page-text verdict. A case under a
 * semantic-first profile runs without the missing test id, so when every case
 * that uses the id has passed in this execution, the feature is there and only
 * its test id is missing. Any other outcome leaves the verdict alone.
 */
export function settleByExecution(testability: TestabilityOutput, facts: ExecutionFacts): TestabilityOutput {
  return {
    ...testability,
    decisions: testability.decisions.map((d) => {
      const users = d.verdict === 'missing-feature-bug' ? passingUsers(d, facts) : null;
      if (users === null) return d;
      const proof = executionProof(users, facts.executionId);
      return { ...d, verdict: 'testid-request' as const, page_text_evidence: proof, reason: `${proof} Judge's page-text reason: ${d.reason}` };
    }),
  };
}

export type TestabilityDebtInput = ExecutionFacts & {
  workspaceDir: string;
  failingCases: string[];
  cases: TestCase[];
  testability: TestabilityOutput;
  triage: TriageOutput;
};

/** A captured accessibility tree under work/evidence/, read without following a link; null when there is none. */
function readSnapshot(workspaceDir: string, ref: unknown): string | null {
  if (typeof ref !== 'string' || !ref.startsWith('work/evidence/') || ref.includes('\\') || ref.split('/').includes('..')) return null;
  const text = readRegularFile(workspaceDir, ref);
  return text === null ? null : extractAriaSnapshot(text);
}

/** What a captured page itself says: its text lines, or the names and texts of an accessibility tree. */
function pageTexts(captured: string): string[] {
  return captured.split('\n').map((line) => line.trim()).flatMap((line) => {
    // Section marks, addresses and "(none)" are the collector's words, not the page's.
    if (/^(?:==|page:|page-text unavailable|no route known|\(none\)$)/.test(line)) return [];
    if (!line.startsWith('- ')) return [line];
    const content = /^- '?[a-z]+(?:\s+"(?:\\.|[^"\\])*")?[^:"]*:\s+(.+)$/.exec(line);
    return [...ariaNodes(line).flatMap((node) => node.name ?? []), ...(content ? [content[1]] : [])];
  }).map(comparable).filter(Boolean);
}

/**
 * True when the judge's evidence repeats something the captured page says: the
 * whole evidence, a part it quotes, or one of the page's own texts.
 */
function quotesPage(evidence: string, captured: string): boolean {
  const texts = pageTexts(captured);
  const page = texts.join('\n');
  const said = comparable(evidence);
  const quoted = [...evidence.matchAll(/"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`|“([^”\n]+)”/g)].map((m) => comparable(m[1] ?? m[2] ?? m[3] ?? m[4]));
  return [said, ...quoted].some((part) => part.length >= 3 && page.includes(part))
    || texts.some((text) => text.length >= 4 && said.includes(text));
}

/** What backs a `testid-request` in this run, or null when nothing captured does. */
function testIdRequestProof(d: Decision, input: TestabilityDebtInput): { evidence: string; refs: string[] } | null {
  const missing = input.missingIds.find((m) => m.test_id === d.test_id);
  if (!missing) return null;
  const users = passingUsers(d, input);
  const byExecution = users === null ? null : { evidence: executionProof(users, input.executionId), refs: ['work/testability.json'] };
  if (byExecution?.evidence === d.page_text_evidence) return byExecution;
  if (d.post_flow_snapshot_ref !== undefined) {
    const caseId = missing.cases.find((id) => d.post_flow_snapshot_ref === `work/evidence/${id}.aria-snapshot.md`);
    const current = caseId !== undefined && d.execution_id !== undefined && d.execution_id === input.caseExecutions[caseId];
    const snapshot = current ? readSnapshot(input.workspaceDir, d.post_flow_snapshot_ref) : null;
    if (snapshot !== null && quotesPage(d.page_text_evidence, snapshot)) return { evidence: d.page_text_evidence, refs: [d.post_flow_snapshot_ref] };
  } else {
    const captured = readJsonFile<{ missing?: unknown; page_text?: unknown }>(input.workspaceDir, PRE_FLOW_EVIDENCE_FILE);
    const listed = Array.isArray(captured?.missing) && captured.missing.some((m: Partial<MissingTestIdRef> | null) => m?.test_id === d.test_id);
    const texts = captured?.page_text;
    const text: unknown = typeof texts === 'object' && texts !== null && Object.hasOwn(texts, d.test_id) ? (texts as Record<string, unknown>)[d.test_id] : undefined;
    if (listed && typeof text === 'string' && quotesPage(d.page_text_evidence, text)) return { evidence: d.page_text_evidence, refs: [PRE_FLOW_EVIDENCE_FILE] };
  }
  return byExecution;
}

/**
 * True when the failure names this very control: its whole name as a quoted
 * string or a /regex/, and in a getByRole call only with the same role.
 */
function errorNamesControl(error: string, role: string, name: string): boolean {
  const text = error.toLowerCase();
  const wanted = name.toLowerCase();
  const pattern = wanted.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const spellings = [
    ...["'", '"', '`'].map((quote) => `${quote}${wanted.replaceAll(quote, `\\${quote}`)}${quote}`),
    ...[pattern, `^${pattern}$`, `^${pattern}`, `${pattern}$`].map((body) => `/${body}/`),
  ];
  for (const spelling of spellings) {
    for (let at = text.indexOf(spelling); at >= 0; at = text.indexOf(spelling, at + 1)) {
      const byRole = /getbyrole\(\s*['"`]([a-z]+)['"`]\s*,\s*\{[^{}]*\bname:\s*$/.exec(text.slice(0, at));
      if (byRole === null || byRole[1] === role) return true;
    }
  }
  return false;
}

/** The testability debt this execution proves, in a stable order. */
export function collectTestabilityDebt(input: TestabilityDebtInput): TestabilityDebt {
  const items = new Map<string, TestabilityDebtItem>();
  const add = (raw: TestabilityDebtItem): void => {
    const item = cleanItem(raw);
    if (!items.has(item.id)) items.set(item.id, item);
  };

  for (const d of input.testability.decisions) {
    if (d.verdict !== 'testid-request') continue;
    const proof = testIdRequestProof(d, input);
    if (proof === null) continue;
    add({
      id: `testid-request:${d.test_id}`,
      kind: 'testid-request',
      case_ids: [...(input.missingIds.find((m) => m.test_id === d.test_id)?.cases ?? [])].sort(),
      evidence: proof.evidence,
      evidence_refs: proof.refs,
      suggestion: `Optional: add data-testid="${d.test_id}" on ${singleLine(d.screen)}; the specs do not depend on it.`,
      test_id: d.test_id,
      screen: d.screen,
      route: d.route,
    });
  }

  const caseById = new Map(input.cases.map((c) => [c.id, c]));
  const triaged = new Map(input.triage.findings.map((f) => [f.case_id, f]));
  for (const caseId of [...input.failingCases].sort()) {
    const packetRef = `work/evidence/${caseId}.json`;
    const packet = readJsonFile<EvidencePacket>(input.workspaceDir, packetRef);
    // Only this execution's own evidence counts.
    if (!packet || packet.execution_id !== (input.caseExecutions[caseId] ?? input.executionId)) continue;
    const error = `${packet.run_record?.error ?? ''}\n${packet.error_context ?? ''}`.replace(ANSI_RE, '');

    const strict = [...error.matchAll(STRICT_MODE_RE)].find((match) => Number(match[2]) > 1);
    const finding = triaged.get(caseId);
    const triagedAmbiguous = finding?.confidence === 'settled' && finding.repair?.reason_code === 'locator-ambiguous';
    if (strict || triagedAmbiguous) {
      add({
        id: `ambiguous-locator:${caseId}`,
        kind: 'ambiguous-locator',
        case_ids: [caseId],
        evidence: strict ? `${strict[1]} resolved to ${strict[2]} elements` : `${finding?.repair?.failing_locator ?? 'locator'}: ${finding?.reason ?? 'ambiguous'}`,
        evidence_refs: [packetRef],
        suggestion: 'Give each control a distinct accessible name, or put it in a named region, row or dialog.',
      });
    }

    const snapshot = readSnapshot(input.workspaceDir, packet.aria_snapshot_ref);
    const caseDef = caseById.get(caseId);
    if (snapshot === null || !caseDef) continue;
    const nodes = ariaNodes(snapshot);
    for (const target of caseUiTargets(caseDef)) {
      const name = target.name ?? target.label;
      // The run must have failed while looking for this very element.
      if (name === undefined || !errorNamesControl(error, target.role, name)) continue;
      const sameRole = nodes.filter((node) => node.role === target.role);
      // Another control whose longer name merely contains this one is not this control.
      if (sameRole.some((node) => node.name !== null && comparable(node.name) === comparable(name))) continue;
      const unnamed = sameRole.find((node) => node.name === null);
      if (!unnamed) continue;
      add({
        id: `unnamed-control:${caseId}:${target.role}:${name}`,
        kind: 'unnamed-control',
        case_ids: [caseId],
        evidence: `the design names ${target.role} "${name}"; the page shows ${unnamed.line}`,
        evidence_refs: [packetRef, String(packet.aria_snapshot_ref)],
        suggestion: `Give the ${target.role} the accessible name "${name}" (visible label, aria-label or aria-labelledby).`,
        ...(target.route === undefined ? {} : { route: target.route }),
      });
    }
  }

  return {
    schema_version: 1,
    execution_id: input.executionId,
    blocking: false,
    items: [...items.values()].sort((a, b) => a.id.localeCompare(b.id)),
  };
}

const DEBT_KINDS: ReadonlySet<unknown> = new Set<TestabilityDebtKind>(['testid-request', 'ambiguous-locator', 'unnamed-control']);
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === 'string');

const isDebtItem = (item: unknown): item is TestabilityDebtItem => {
  if (typeof item !== 'object' || item === null) return false;
  const entry = item as Record<string, unknown>;
  return DEBT_KINDS.has(entry.kind)
    && ['id', 'evidence', 'suggestion'].every((key) => typeof entry[key] === 'string')
    && ['test_id', 'screen', 'route'].every((key) => entry[key] === undefined || typeof entry[key] === 'string')
    && isStringArray(entry.case_ids) && isStringArray(entry.evidence_refs);
};

/**
 * The debt recorded for one execution; another execution's file or a malformed
 * row is left out. The file lies in the agent-writable work folder, so its
 * texts are cleaned again before a report shows them.
 */
export function readTestabilityDebt(workspaceDir: string, executionId: string | undefined): TestabilityDebtItem[] {
  const parsed = readJsonFile<Partial<TestabilityDebt>>(workspaceDir, TESTABILITY_DEBT_FILE);
  if (!parsed || executionId === undefined || parsed.execution_id !== executionId || !Array.isArray(parsed.items)) return [];
  return parsed.items.filter(isDebtItem).map(cleanItem);
}
