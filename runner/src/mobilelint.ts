// Static checks for the mobile Maestro flows: the same rules as the old demo
// lint, but every id: selector must exist as a testID in mobile/ (the app).
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, E2E_DIR, loadConfig, readJson, walk } from './lib.ts';
import { loadMobileFlows, mobileDir } from './mobileflows.ts';

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MODES = ['none', 'otp-delay', 'payment-declined', 'duplicate-webhook'];

// The testIDs the mobile app really has: mobile/App.tsx and mobile/src (never node_modules).
export function mobileAppTestIds(): string[] {
  const ids: string[] = [];
  const files = [
    path.join(ROOT, 'mobile', 'App.tsx'),
    ...walk(path.join(ROOT, 'mobile', 'src')).filter((p) => /\.tsx?$/.test(p)),
  ].filter((p) => fs.existsSync(p));
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(/testID=(?:"([^"]+)"|\{(.*?)\}(?=[\s>/]))/g)) {
      if (m[1]) ids.push(m[1]);
      else for (const s of (m[2] ?? '').matchAll(/['`]([^'`]+)['`]/g)) ids.push(s[1]);
    }
    for (const m of src.matchAll(/\bid="([^"]+)"/g)) ids.push(m[1]);
  }
  return [...new Set(ids)];
}

export const idMatches = (selector: string, ids: string[]) =>
  ids.some((id) => id === selector || (id.includes('${') && new RegExp('^' + id.replace(/\$\{[^}]*\}/g, '.+') + '$').test(selector)));

export function lintMobile(): { errors: string[]; checked: number; ids: number } {
  const errors: string[] = [];
  const cfg = loadConfig();
  const allow = readJson<Record<'smoke' | 'critical', string[]>>(path.join(E2E_DIR, 'smoke-allowlist.json'));
  const ids = mobileAppTestIds();

  for (const id of ids) {
    if (!KEBAB.test(id.replace(/\$\{[^}]*\}/g, 'x'))) errors.push(`mobile app: testID "${id}" is not kebab-case`);
  }

  const seen = new Map<string, string>();
  const flows = loadMobileFlows();
  for (const f of flows) {
    const at = (msg: string) => errors.push(`${f.file}: ${msg}`);
    if (!/^[a-z]+-\d{3}$/.test(f.caseId)) at('header "case" missing or not like auth-001');
    if (!f.tickets.length || f.tickets.some((t) => !/^TM-\d+$/.test(t))) at('header "tickets" missing or malformed (TM-<n>)');
    if (!f.name) at('"name" missing');
    if (!f.tags.length) at('"tags" missing');
    for (const t of f.tags) if (!cfg.allowedTags.includes(t)) at(`tag "${t}" is not allowed`);
    for (const t of ['smoke', 'critical'] as const) if (f.tags.includes(t) && !allow[t].includes(f.caseId)) at(`tag "${t}" needs the owner to list ${f.caseId} in e2e/smoke-allowlist.json`);
    if (!MODES.includes(f.backendMode)) at(`unknown backend-mode "${f.backendMode}"`);
    if (!path.basename(f.file).startsWith(f.caseId)) at(`file name should start with the case id "${f.caseId}"`);
    if (seen.has(f.caseId)) at(`duplicate case id (also in ${seen.get(f.caseId)})`);
    seen.set(f.caseId, f.file);
    if (/optional:\s*true|retryTapIfNoChange|^\s*-\s*skip\b/m.test(f.body)) at('hides failures (optional/retryTapIfNoChange/skip) - not allowed');
    for (const m of f.body.matchAll(/\bid:\s*"?([A-Za-z0-9_-]+)"?/g)) {
      if (!idMatches(m[1], ids)) at(`selector id "${m[1]}" is not a testID in the app`);
    }
  }
  // subflows: selectors only
  const sub = path.join(mobileDir(), 'subflows');
  for (const p of walk(sub)) {
    if (!p.endsWith('.yaml')) continue;
    const body = fs.readFileSync(p, 'utf8');
    for (const m of body.matchAll(/\bid:\s*"?([A-Za-z0-9_-]+)"?/g))
      if (!idMatches(m[1], ids)) errors.push(`${path.relative(ROOT, p)}: selector id "${m[1]}" is not a testID in the app`);
  }
  return { errors, checked: flows.length, ids: ids.length };
}
