// Step 5.0: which cases one author gets, which files it may write, and whether
// its first turn fits the model (docs/adr/stage5-packet-decomposition.md).
//
// Pure and without a model: the same cases, profile, atlas and helpers give the
// same packets in the same order, in whatever order the cases arrive. What
// decides a group are fields and addresses: the actor of a permission rule, a
// step's `route`, a route the profile declares, an HTTP call. No word of any
// language ("modal", "drawer") is read as a hint.
import type { TargetProfile } from '../../profile.ts';
import type { AreaCasesOutput, TestCase } from '../../schemas.ts';
import { atlasSliceForPacket, type Stage5Atlas } from './atlas.ts';
import { groundingLines } from './capabilities.ts';
import { actorsOf, caseKind, caseLine, pageFocusOf, screensOf, type PageFocus } from './case-facts.ts';
import { buildContractSlice, MAX_CONTRACT_SLICE_TOKENS, textsOf, type ContractIndex, type ContractSlice } from './contract-slice.ts';
import type { HelperSignatures } from './helper-signatures.ts';
import { resolveAutomationConfig } from './limits.ts';
import { conditionalPromptTokens, contractPromptTokens, packetPromptOverheadTokens } from './prompts.ts';
import { byText, CASE_ID_RE, estimateTokens, hashOf, sha256, SPEC_DIR } from './shared.ts';

// ---------------------------------------------------------------- the budget of the first turn

/** The first turn of a packet takes at most this part of the context window. The rest is for lint rounds and files. */
export const TURN1_WINDOW_SHARE = 0.25;
/** Part of the first turn that a group of web cases leaves to the atlas, and what a large case alone must leave. */
const ATLAS_SHARE = { group: 0.3, solo: 0.1 } as const;
/** More pages than this do not help an author, however large the window is: two of the largest, and usually one or two small ones. */
const MAX_ATLAS_TOKENS = 8_000;
/**
 * A web case costs its author pages to read and several lint rounds, so more than three
 * in one packet outlast a call of a slow model. A profile can ask for fewer, not for more.
 */
export const MAX_WEB_CASES_PER_PACKET = 3;
/** The most tokens of the first turn of a packet. */
export const turn1CeilingTokens = (contextWindowTokens: number): number => Math.floor(contextWindowTokens * TURN1_WINDOW_SHARE);
/** The most cases that one packet of a surface holds. */
export const packetCaseCap = (kind: 'api' | 'web', maxCasesPerPacket: number): number => (kind === 'web' ? Math.min(maxCasesPerPacket, MAX_WEB_CASES_PER_PACKET) : maxCasesPerPacket);
/** The part of the first turn that the documents of the endpoints may take: 1,200 tokens of a window of 32,000. */
const CONTRACT_SHARE = 0.15;

export type PacketBudget = {
  turn1_ceiling_tokens: number;
  /** Prompt text and helper signatures. */
  overhead_tokens: number;
  case_tokens: number;
  /** The documents of the endpoints with the text around them. 0 when no document describes one. */
  contract_tokens: number;
  /** The room of the atlas slice: its share of the first turn, or what the rest leaves when that is less. 0 for API packets. */
  atlas_tokens: number;
};

export class CaseExceedsContextBudgetError extends Error {
  readonly cases: ReadonlyArray<{ case_id: string; tokens: number }>;
  readonly available_tokens: number;
  constructor(cases: ReadonlyArray<{ case_id: string; tokens: number }>, available: number, contextWindowTokens: number) {
    super(
      `${cases.map((c) => `case ${c.case_id} needs about ${c.tokens} tokens`).join(', ')}, but a packet of its own has room for ${Math.max(0, available)} ` +
      `in a context window of ${contextWindowTokens}. Split the case, or raise automation.context_window_tokens if the model really has more. Nothing was sent to a model.`,
    );
    this.name = 'CaseExceedsContextBudgetError';
    this.cases = cases;
    this.available_tokens = Math.max(0, available);
  }
}

// ---------------------------------------------------------------- what a packet is

export type Packet = {
  /** Named after its first case, so other packets of the area do not change it. */
  packet_id: string;
  kind: 'api' | 'web';
  area: string;
  /** Null when neither a permission rule nor the profile names one. */
  primary_actor: string | null;
  /** A route, or for an API case the start of its first endpoint. Null when the case names none. */
  primary_screen: string | null;
  /** Whose signed-in pages the atlas captures for the packet, the primary actor first. */
  actors: string[];
  routes: string[];
  /** Whose pages, and which, each case is about. Only those stand in the prompt (`atlasSliceForPacket`). */
  page_focus: Record<string, PageFocus>;
  cases: TestCase[];
  /** The one file of each case. The jail of the author grants these and no folder. */
  spec_paths: Record<string, string>;
  /** Whether a single case needed the room that a group shares. */
  solo: boolean;
  /** What the documents of the customer say about the endpoints these cases name; null when they say nothing. */
  contract_slice: ContractSlice | null;
  budget: PacketBudget;
  /** Equal inputs, equal hash: a resumed run skips the author of a packet it already has. */
  input_sha256: string;
};

export type AreaPacketPlan = {
  kind: 'api' | 'web';
  area: string;
  context_window_tokens: number;
  packets: Packet[];
};

export type PlanInput = {
  area: AreaCasesOutput;
  kind: 'api' | 'web';
  profile: TargetProfile;
  /** Default: `automation.context_window_tokens` of the profile. */
  contextWindowTokens?: number;
  /**
   * Tokens of the first turn that are neither a case, the atlas nor a helper.
   * Default: the fixed text of the author prompt. A caller whose agent program
   * sends a system prompt or tool descriptions adds those.
   */
  promptOverheadTokens?: number;
  /** The lines about actors and capabilities that the author prompt will show. Default: those of the profile alone (`groundingLines`). */
  grounding?: readonly string[];
  helpers?: Pick<HelperSignatures, 'text' | 'sha256'>;
  atlas?: Stage5Atlas | null;
  /** The API documents of the workspace (`loadContractIndex`). Without them no packet has a contract slice. */
  contract?: ContractIndex | null;
};

// ---------------------------------------------------------------- file names

const MAX_SLUG_CHARS = 48;
/** Letters that Unicode does not take apart into a base letter and a mark. */
const LETTERS: Readonly<Record<string, string>> = { ı: 'i', ß: 'ss', ø: 'o', đ: 'd', ł: 'l', æ: 'ae', œ: 'oe', þ: 'th', ð: 'd', ħ: 'h' };

/** Lower-case ASCII words of a title; a title in another script gives a short hash instead of nothing. */
function slugOf(title: string): string {
  const words = title.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/[ıßøđłæœþðħ]/g, (letter) => LETTERS[letter])
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (words === '') return `t${sha256(title).slice(0, 8)}`;
  if (words.length <= MAX_SLUG_CHARS) return words;
  const cut = words.slice(0, MAX_SLUG_CHARS + 1);
  return (cut.includes('-') ? cut.slice(0, cut.lastIndexOf('-')) : cut.slice(0, MAX_SLUG_CHARS)).replace(/-+$/, '');
}

/**
 * The spec file of every case, `e2e/web/<case-id>-<slug>.spec.ts` for both
 * kinds, because the runner and every gate look there. Only the id and the title
 * decide it. Two cases that would share a name both get a suffix from their id,
 * so neither depends on which one comes first.
 */
export function pinnedSpecPaths(cases: readonly TestCase[]): Map<string, string> {
  const names = new Map<string, string>();
  const users = new Map<string, number>();
  for (const { id, title } of cases) {
    if (!CASE_ID_RE.test(id)) throw new Error(`case id ${JSON.stringify(id)} cannot be part of a file name`);
    if (names.has(id)) throw new Error(`duplicate case id: ${id}`);
    const name = `${id}-${slugOf(String(title ?? ''))}`;
    names.set(id, name);
    users.set(name, (users.get(name) ?? 0) + 1);
  }
  const paths = new Map([...names].map(([id, name]) => [id, `${SPEC_DIR}/${name}${users.get(name)! > 1 ? `-${sha256(id).slice(0, 10)}` : ''}.spec.ts`]));
  if (new Set(paths.values()).size !== paths.size) throw new Error('two cases would share one spec file');
  return paths;
}

// ---------------------------------------------------------------- the plan

/** The most text of the documents that a packet of this window shows. */
const contractTextTokens = (ceiling: number): number => Math.min(MAX_CONTRACT_SLICE_TOKENS, Math.floor(ceiling * CONTRACT_SHARE));

/**
 * The contract slice of some cases in at most `room` tokens of the prompt. It gets
 * smaller or is left out when there is no room, because a case comes before its
 * documents: no case becomes impossible to plan because somebody wrote more of them.
 */
export function fitContractSlice(contract: ContractIndex | null | undefined, cases: readonly TestCase[], room: number, ceiling: number): { slice: ContractSlice | null; tokens: number } {
  if (!contract) return { slice: null, tokens: 0 };
  for (let maxTokens = Math.min(contractTextTokens(ceiling), Math.floor(room) - contractPromptTokens('')); ;) {
    // The index of the endpoints helps every author: hardly any case names the calls that set it up.
    const slice = buildContractSlice(contract, cases, { maxTokens, indexAlone: true });
    const tokens = slice === null ? 0 : contractPromptTokens(slice.text);
    if (slice === null || tokens <= room) return { slice, tokens };
    // The fence around a document grows with the fences in it.
    maxTokens -= tokens - Math.floor(room);
  }
}

/** Plans the packets of one area and kind. Throws before any call when a case cannot fit. */
export function planAreaPackets(input: PlanInput): AreaPacketPlan {
  const { area, kind, profile } = input;
  const config = resolveAutomationConfig(profile);
  const window = input.contextWindowTokens ?? config.contextWindowTokens;
  // The author prompt always says what a test can use, so a caller who does not know these lines yet still has to leave room for them.
  const promptOverhead = input.promptOverheadTokens ?? packetPromptOverheadTokens(kind, profile, undefined, input.grounding ?? groundingLines(profile, null));
  if (!Number.isSafeInteger(window) || window <= 0) throw new Error(`context window must be a positive integer (got ${String(window)})`);
  if (!Number.isSafeInteger(promptOverhead) || promptOverhead < 0) throw new Error(`prompt overhead must be a non-negative integer (got ${String(promptOverhead)})`);

  const paths = pinnedSpecPaths(area.cases);
  const ready = area.cases.filter((testCase) => testCase.status === 'ready' && caseKind(testCase) === kind).sort((a, b) => byText(a.id, b.id));
  const ceiling = turn1CeilingTokens(window);
  const overhead = promptOverhead + (input.helpers ? estimateTokens(input.helpers.text) : 0);
  const free = ceiling - overhead;
  const atlasShare = kind === 'web' ? ATLAS_SHARE : { group: 0, solo: 0 };
  const groupRoom = free - Math.ceil(ceiling * atlasShare.group);
  const soloRoom = free - Math.ceil(ceiling * atlasShare.solo);

  const rules = new Map(area.rules.map((rule) => [rule.rule_id, rule]));
  const facts = ready.map((testCase) => ({
    testCase,
    specPath: paths.get(testCase.id)!,
    // The line break after each case costs a token too.
    tokens: estimateTokens(caseLine(testCase, paths.get(testCase.id)!)) + 1,
    actor: actorsOf(testCase, rules, profile),
    screen: screensOf(testCase, profile),
  }));
  const tooLarge = facts.filter(({ tokens }) => tokens > soloRoom);
  if (tooLarge.length > 0) throw new CaseExceedsContextBudgetError(tooLarge.map(({ testCase, tokens }) => ({ case_id: testCase.id, tokens })), soloRoom, window);

  type Fact = (typeof facts)[number];
  const groups = new Map<string, Fact[]>();
  for (const fact of facts) {
    const key = JSON.stringify([fact.actor.primary ?? '', fact.screen.primary ?? '']);
    groups.set(key, [...(groups.get(key) ?? []), fact]);
  }

  const packets: Packet[] = [];
  const close = (members: Fact[], solo: boolean): void => {
    const caseTokens = members.reduce((sum, member) => sum + member.tokens, 0);
    const contract = fitContractSlice(input.contract, members.map((member) => member.testCase), (solo ? soloRoom : groupRoom) - caseTokens, ceiling);
    const [first] = members;
    const packet: Packet = {
      packet_id: `${kind}-${first.testCase.id}`,
      kind,
      area: area.area,
      primary_actor: first.actor.primary,
      primary_screen: first.screen.primary,
      actors: [...new Set(members.flatMap((member) => member.actor.shown))],
      routes: [...new Set([...(first.screen.primary === null ? [] : [first.screen.primary]), ...members.flatMap((member) => member.screen.routes)])],
      page_focus: Object.fromEntries(members.map(({ testCase }) => [testCase.id, pageFocusOf(testCase, textsOf(testCase).join('\n'), rules, profile)])),
      cases: members.map((member) => member.testCase),
      spec_paths: Object.fromEntries(members.map((member) => [member.testCase.id, member.specPath])),
      solo,
      contract_slice: contract.slice,
      budget: {
        turn1_ceiling_tokens: ceiling,
        overhead_tokens: overhead,
        case_tokens: caseTokens,
        contract_tokens: contract.tokens,
        // Its share and no more: what small cases leave of the first turn is no reason to fill it with pages.
        atlas_tokens: kind === 'web' ? Math.min(MAX_ATLAS_TOKENS, Math.ceil(ceiling * ATLAS_SHARE.group), Math.max(0, free - caseTokens - contract.tokens - conditionalPromptTokens(kind, members.map((member) => member.testCase)))) : 0,
      },
      input_sha256: '',
    };
    packet.input_sha256 = packetInputSha256(packet, {
      atlasSliceSha256: input.atlas && kind === 'web' ? atlasSliceForPacket(input.atlas, packet).sha256 : null,
      helperSha256: input.helpers?.sha256 ?? null,
      contractSliceSha256: contract.slice?.sha256 ?? null,
    });
    packets.push(packet);
  };

  const maxCases = packetCaseCap(kind, config.maxCasesPerPacket);
  for (const key of [...groups.keys()].sort(byText)) {
    let open: Fact[] = [];
    let used = 0;
    const flush = (): void => {
      if (open.length > 0) close(open, false);
      open = [];
      used = 0;
    };
    for (const fact of groups.get(key)!) {
      if (fact.tokens > groupRoom) {
        close([fact], true);
        continue;
      }
      // One more case may bring one more endpoint, and its document needs a place, too.
      const documents = (): number => fitContractSlice(input.contract, [...open, fact].map((member) => member.testCase), Infinity, ceiling).tokens;
      if (open.length >= maxCases || used + fact.tokens > groupRoom || (open.length > 0 && used + fact.tokens + documents() > groupRoom)) flush();
      open.push(fact);
      used += fact.tokens;
    }
    flush();
  }
  if (packets.reduce((sum, packet) => sum + packet.cases.length, 0) !== ready.length) throw new Error(`the plan of ${kind}/${area.area} lost a case`);
  return { kind, area: area.area, context_window_tokens: window, packets };
}

/**
 * What decides the work of an author, and nothing else: not a run, a failure or
 * the page of a failure, or a resumed run would write the specs again.
 */
export function packetInputSha256(
  packet: Pick<Packet, 'kind' | 'area' | 'cases' | 'spec_paths'>,
  inputs: { atlasSliceSha256: string | null; helperSha256: string | null; contractSliceSha256?: string | null },
): string {
  return hashOf({
    version: 1,
    kind: packet.kind,
    area: packet.area,
    cases: packet.cases.map((testCase) => ({ spec_path: packet.spec_paths[testCase.id], case: testCase })),
    atlas_slice_sha256: inputs.atlasSliceSha256,
    helper_sha256: inputs.helperSha256,
    contract_slice_sha256: inputs.contractSliceSha256 ?? null,
  });
}
