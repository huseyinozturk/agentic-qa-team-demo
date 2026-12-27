// What a model may answer in Stage 5: which files it wrote (5.2), and a fixed
// draft or a finding (5.4b). Neither says whether a test passed. A field that
// would say so is refused, `unverified` included, because only the orchestrator
// can know it.
import { warningOptOutProblems, type WarningOptOut } from '../../schemas.ts';
import { EXCUSE_RE } from '../gates.ts';
import type { Packet } from './plan.ts';
import { byteLength, isPlainObject, safeLine } from './shared.ts';

export type PacketSidecar = {
  packet_id: string;
  specs: Array<{ case_id: string; spec_path: string | null; missing_need: string | null }>;
  warning_opt_outs: WarningOptOut[];
};

export type DraftFixAnswer =
  | { case_id: string; result: 'patched'; spec_source: string }
  | { case_id: string; result: 'finding'; finding: string };

export type Parsed<T> = { value: T; problems: [] } | { value: null; problems: string[] };

/** A model's key or value inside a message: short and without hidden characters. */
const shown = (value: unknown): string => JSON.stringify(safeLine(String(value), 80));
const unknownKeys = (value: Record<string, unknown>, known: readonly string[], where: string): string[] =>
  Object.keys(value).filter((key) => !known.includes(key)).map((key) => `${where}unknown field ${shown(key)}`);
const own = (value: Record<string, unknown>, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);

/** The sidecar of a packet: every case of the packet once, each with its own file or a technical need. */
export function parsePacketSidecar(raw: unknown, packet: Pick<Packet, 'packet_id' | 'spec_paths'>): Parsed<PacketSidecar> {
  if (!isPlainObject(raw)) return { value: null, problems: ['the answer must be a JSON object'] };
  const problems = unknownKeys(raw, ['packet_id', 'specs', 'warning_opt_outs'], '');
  if (own(raw, 'packet_id') !== packet.packet_id) problems.push(`packet_id must be ${packet.packet_id}`);
  const specs: PacketSidecar['specs'] = [];
  const entries = own(raw, 'specs');
  if (!Array.isArray(entries)) return { value: null, problems: [...problems, 'specs must be an array'] };
  const seen = new Set<string>();
  entries.forEach((entry: unknown, i) => {
    const where = `specs[${i}]`;
    if (!isPlainObject(entry)) return problems.push(`${where} must be an object`);
    problems.push(...unknownKeys(entry, ['case_id', 'spec_path', 'missing_need'], `${where}: `));
    const caseId = own(entry, 'case_id');
    if (typeof caseId !== 'string' || !Object.hasOwn(packet.spec_paths, caseId)) return problems.push(`${where}.case_id ${shown(caseId)} is no case of this packet`);
    if (seen.has(caseId)) return problems.push(`${where}: case ${caseId} is listed twice`);
    seen.add(caseId);
    const specPath = own(entry, 'spec_path') ?? null;
    const need = own(entry, 'missing_need') ?? null;
    if (specPath === null) {
      // As a reader sees it, whole: a hidden character or a line break would hide an excuse, and so would a cut.
      const visible = typeof need === 'string' ? safeLine(need, Infinity) : '';
      if (typeof need !== 'string' || visible === '') problems.push(`${where}: case ${caseId} without a spec needs missing_need`);
      else if (EXCUSE_RE.test(need) || EXCUSE_RE.test(visible)) problems.push(`${where}: missing_need of case ${caseId} is no technical need (${shown(need)})`);
      else return specs.push({ case_id: caseId, spec_path: null, missing_need: safeLine(need) });
      return undefined;
    }
    if (specPath !== packet.spec_paths[caseId]) return problems.push(`${where}.spec_path must be ${packet.spec_paths[caseId]}`);
    if (need !== null) return problems.push(`${where}: case ${caseId} has a spec, so missing_need must be null`);
    return specs.push({ case_id: caseId, spec_path: specPath, missing_need: null });
  });
  for (const caseId of Object.keys(packet.spec_paths)) if (!seen.has(caseId)) problems.push(`case ${caseId} has no entry in specs`);
  const optOuts = own(raw, 'warning_opt_outs') ?? [];
  problems.push(...warningOptOutProblems(optOuts));
  if (problems.length > 0) return { value: null, problems };
  const paths = new Set(specs.map((entry) => entry.spec_path));
  const foreign = (optOuts as WarningOptOut[]).filter((entry) => !paths.has(entry.spec_path));
  if (foreign.length > 0) return { value: null, problems: foreign.map((entry) => `warning_opt_outs names ${shown(entry.spec_path)}, which this packet did not write`) };
  return { value: { packet_id: packet.packet_id, specs, warning_opt_outs: optOuts as WarningOptOut[] }, problems: [] };
}

/** A longer spec is no test of one case. The record of a draft has to hold it twice (`MAX_DRAFT_BYTES`). */
export const MAX_SPEC_BYTES = 200_000;

/** The answer of a draft fix. A patch still has to pass `checkDraftFix`. */
export function parseDraftFixAnswer(raw: unknown, caseId: string): Parsed<DraftFixAnswer> {
  if (!isPlainObject(raw)) return { value: null, problems: ['the answer must be a JSON object'] };
  const result = own(raw, 'result');
  const field = result === 'patched' ? 'spec_source' : result === 'finding' ? 'finding' : null;
  if (field === null) return { value: null, problems: [`result must be patched or finding (got ${shown(result)})`] };
  const problems = unknownKeys(raw, ['case_id', 'result', field], '');
  if (own(raw, 'case_id') !== caseId) problems.push(`case_id must be ${caseId}`);
  const text = own(raw, field);
  if (typeof text !== 'string' || text.trim() === '') problems.push(`${field} must be a text`);
  else if (byteLength(text) > MAX_SPEC_BYTES) problems.push(`${field} is longer than ${MAX_SPEC_BYTES} bytes`);
  if (problems.length > 0) return { value: null, problems };
  return field === 'spec_source'
    ? { value: { case_id: caseId, result: 'patched', spec_source: text as string }, problems: [] }
    : { value: { case_id: caseId, result: 'finding', finding: safeLine(text as string, 1_000) }, problems: [] };
}
