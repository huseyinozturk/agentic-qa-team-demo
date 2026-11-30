// Static checks for the web specs: the four-line header, selectors that must
// exist in web/src, and words that hide flakiness or failures.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, E2E_DIR, loadConfig, readJson, walk } from './lib.ts';
import { loadWebFlows, webDir } from './webflows.ts';

// The payment provider's modes, mirrored from integrations/payment/server.ts and
// e2e/web/support.ts (which a workspace carries). A node test keeps the three
// lists equal; this copy exists because a workspace has no integrations source.
export const PAYMENT_MODES = [
  'none',
  'decline',
  'timeout',
  'duplicate-webhook',
  'delayed-webhook',
  'three-ds-required',
  'refund-fails',
  'injected-memo',
  'late-approval',
] as const;

// The shipping carrier's modes, mirrored from integrations/shipping/server.ts and
// e2e/web/support.ts (which a workspace carries). A node test keeps the three
// lists equal; this copy exists because a workspace has no integrations source.
export const SHIPPING_MODES = [
  'none',
  'delayed-scans',
  'lost-package',
  'tracking-regression',
  'address-rejected',
  'create-timeout',
  'outage',
] as const;

// The sellers service's modes, mirrored from integrations/sellers/server.ts and
// e2e/web/support.ts, like the two lists above.
export const SELLERS_MODES = [
  'none',
  'stale-feed',
  'malformed-record',
  'wrong-currency',
  'duplicate-sku',
  'injected-description',
  'outage',
] as const;

// The data-testids the web app really has: static ones and dynamic template prefixes.
// In a workspace there is no web source: the app facts carry the ids instead.
export function webTestIds(): { static: string[]; dynamic: string[] } {
  const staticIds: string[] = [];
  const dynamicPrefixes: string[] = [];
  const srcDir = path.join(ROOT, 'web/src');
  if (!fs.existsSync(srcDir)) {
    const facts = path.join(ROOT, 'app-facts', 'testids.json');
    if (fs.existsSync(facts)) {
      const j = JSON.parse(fs.readFileSync(facts, 'utf8')) as { static?: unknown; dynamic?: unknown };
      return {
        static: Array.isArray(j.static) ? j.static.filter((x): x is string => typeof x === 'string') : [],
        dynamic: Array.isArray(j.dynamic) ? j.dynamic.filter((x): x is string => typeof x === 'string') : [],
      };
    }
  }
  for (const f of walk(srcDir).filter((p) => /\.(tsx?|jsx?)$/.test(p))) {
    const text = fs.readFileSync(f, 'utf8');
    for (const m of text.matchAll(/data-testid="([^"]+)"/g)) staticIds.push(m[1]);
    for (const m of text.matchAll(/data-testid=\{`([^`]+)`\}/g)) {
      const tpl = m[1];
      const prefix = tpl.includes('${') ? tpl.slice(0, tpl.indexOf('${')) : tpl;
      if (prefix) dynamicPrefixes.push(prefix);
    }
  }
  return { static: [...new Set(staticIds)], dynamic: [...new Set(dynamicPrefixes)] };
}

// A spec selector matches if it is a static id, or starts with a dynamic prefix
// (the dynamic ids in the specs use concrete values, e.g. product-card-p-1003).
export const webIdMatches = (id: string, ids: { static: string[]; dynamic: string[] }): boolean =>
  ids.static.includes(id) || ids.dynamic.some((p) => p !== '' && id.startsWith(p));

export function lintWeb(): { errors: string[]; specs: number; ids: number } {
  const errors: string[] = [];
  const cfg = loadConfig();
  const allow = readJson<Record<'smoke' | 'critical', string[]>>(path.join(E2E_DIR, 'smoke-allowlist.json'));
  const ids = webTestIds();
  const flows = loadWebFlows();
  const seen = new Map<string, string>();
  let checked = 0;

  for (const f of flows) {
    const at = (msg: string) => errors.push(`${f.file}: ${msg}`);
    if (!/^[a-z]+-\d{3}$/.test(f.caseId)) at('header "case" missing or not like signin-001');
    // [none]: a case of a rule no ticket covers (an API case of the strategy)
    if (!f.tickets.length || (f.tickets.join() !== 'none' && f.tickets.some((t) => !/^TM-\d+$/.test(t)))) at('header "tickets" missing or malformed (TM-<n>, or none alone)');
    if (!f.name) at('header "name" missing');
    if (!f.tags.length) at('header "tags" missing');
    for (const t of f.tags) {
      if (!cfg.allowedTags.includes(t)) at(`tag "${t}" is not allowed`);
      if ((t === 'smoke' || t === 'critical') && !allow[t].includes(f.caseId))
        at(`tag "${t}" needs the owner to list ${f.caseId} in e2e/smoke-allowlist.json`);
    }
    if (f.caseId && !path.basename(f.file).startsWith(f.caseId)) at(`file name should start with the case id "${f.caseId}"`);
    if (f.caseId && seen.has(f.caseId)) at(`duplicate case id (also in ${seen.get(f.caseId)})`);
    if (f.caseId) seen.set(f.caseId, f.file);

    const body = fs.readFileSync(path.join(ROOT, f.file), 'utf8');
    if (/test\.skip/.test(body)) at('test.skip hides a failure - not allowed');
    if (/test\.fixme/.test(body)) at('test.fixme hides a failure - not allowed');
    if (/\.only\(/.test(body)) at('.only() runs just one test - not allowed');
    if (/waitForTimeout/.test(body)) at('waitForTimeout hides flakiness - wait with an assertion');
    if (/(['"`])[^'"`\n]*\/admin\//.test(body)) at('an /admin/ call changes the shared environment - not allowed in a spec');
    if (/page\.pause/.test(body)) at('page.pause is not allowed in committed specs');
    if (/\bwithPaymentMode\s*\(\s*(['"`])none\1/.test(body))
      at("withPaymentMode('none') is refused: a spec must not neutralise the payment mode in effect; run under it and report the failure");
    if (/\bsetPaymentMode\s*\(/.test(body))
      at('setPaymentMode() changes shared payment state - use withPaymentMode(mode, fn) so the mode is restored');
    for (const m of body.matchAll(/\b(?:withPaymentMode|setPaymentMode)\s*\(\s*(['"])([^'"]*)\1/g)) {
      if (!(PAYMENT_MODES as readonly string[]).includes(m[2]))
        at(`payment mode "${m[2]}" is not valid (valid modes: ${PAYMENT_MODES.join(', ')})`);
    }
    if (/\bwithShippingMode\s*\(\s*(['"`])none\1/.test(body))
      at("withShippingMode('none') is refused: a spec must not neutralise the shipping mode in effect; run under it and report the failure");
    if (/\bsetShippingMode\s*\(/.test(body))
      at('setShippingMode() changes shared carrier state - use withShippingMode(mode, fn) so the mode is restored');
    for (const m of body.matchAll(/\b(?:withShippingMode|setShippingMode)\s*\(\s*(['"])([^'"]*)\1/g)) {
      if (!(SHIPPING_MODES as readonly string[]).includes(m[2]))
        at(`shipping mode "${m[2]}" is not valid (valid modes: ${SHIPPING_MODES.join(', ')})`);
    }

    if (/\bwithSellersMode\s*\(\s*(['"`])none\1/.test(body))
      at("withSellersMode('none') is refused: a spec must not neutralise the sellers mode in effect; run under it and report the failure");
    for (const m of body.matchAll(/\bwithSellersMode\s*\(\s*(['"])([^'"]*)\1/g)) {
      if (!(SELLERS_MODES as readonly string[]).includes(m[2]))
        at(`sellers mode "${m[2]}" is not valid (valid modes: ${SELLERS_MODES.join(', ')})`);
    }

    for (const m of body.matchAll(/getByTestId\((['"`])([^'"`]+)\1\)/g)) {
      checked += 1;
      // a template-literal argument matches by its static prefix
      const arg = m[1] === '`' && m[2].includes('${') ? m[2].slice(0, m[2].indexOf('${')) : m[2];
      if (!webIdMatches(arg, ids)) at(`selector "${m[2]}" is not a data-testid in web/src`);
    }
  }
  return { errors, specs: flows.length, ids: checked };
}
