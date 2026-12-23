// `ui_targets`: how a case names a UI element without a test id.
//
// Under a semantic-first target profile the Analyst describes each element the
// way a user (and assistive technology) finds it: its accessible role plus its
// accessible name or its label. Automation turns that into getByRole or
// getByLabel, the repair checks treat the names as part of the design, and the
// testability debt check compares them with the captured accessibility tree.
// The field is optional, so cases written before it stay valid.
import { UNSAFE_TEXT_RE } from './profile.ts';

export type UiTarget = {
  /** ARIA role, for example button, textbox, dialog or row. */
  role: string;
  /** Accessible name, exactly as the source or design states it. */
  name?: string;
  /** Visible label of a form control. */
  label?: string;
  /** App route where the element appears, for example /cart. */
  route?: string;
};

/** The ARIA roles `page.getByRole` accepts. */
export const ARIA_ROLES: ReadonlySet<string> = new Set([
  'alert', 'alertdialog', 'application', 'article', 'banner', 'blockquote', 'button', 'caption', 'cell', 'checkbox',
  'code', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'definition', 'deletion', 'dialog', 'directory',
  'document', 'emphasis', 'feed', 'figure', 'form', 'generic', 'grid', 'gridcell', 'group', 'heading', 'img',
  'insertion', 'link', 'list', 'listbox', 'listitem', 'log', 'main', 'marquee', 'math', 'menu', 'menubar', 'menuitem',
  'menuitemcheckbox', 'menuitemradio', 'meter', 'navigation', 'none', 'note', 'option', 'paragraph', 'presentation',
  'progressbar', 'radio', 'radiogroup', 'region', 'row', 'rowgroup', 'rowheader', 'scrollbar', 'search', 'searchbox',
  'separator', 'slider', 'spinbutton', 'status', 'strong', 'subscript', 'superscript', 'switch', 'tab', 'table',
  'tablist', 'tabpanel', 'term', 'textbox', 'time', 'timer', 'toolbar', 'tooltip', 'tree', 'treegrid', 'treeitem',
]);

const UI_TARGET_KEYS = new Set(['role', 'name', 'label', 'route']);
const MAX_TARGETS = 50;
const MAX_TEXT_CHARS = 200;
const ROUTE_RE = /^#?\/(?!\/)[^\s]*$/;

/** A plain JSON object: a target may not inherit fields from another prototype. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Every problem with an optional `ui_targets` value; an absent field has none. */
export function uiTargetProblems(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return [`${label} must be an array`];
  if (value.length > MAX_TARGETS) return [`${label} must have at most ${MAX_TARGETS} entries`];
  const errors: string[] = [];
  for (const [i, target] of value.entries()) {
    const at = `${label}[${i}]`;
    if (!isPlainObject(target)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    const entry = target;
    for (const key of Object.keys(entry)) if (!UI_TARGET_KEYS.has(key)) errors.push(`${at} has unknown field ${key}`);
    if (typeof entry.role !== 'string' || !ARIA_ROLES.has(entry.role)) {
      errors.push(`${at}.role must be an ARIA role (got ${JSON.stringify(entry.role) ?? 'nothing'})`);
    }
    for (const key of ['name', 'label'] as const) {
      const text = entry[key];
      if (text === undefined) continue;
      if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_TEXT_CHARS || UNSAFE_TEXT_RE.test(text)) {
        errors.push(`${at}.${key} must be single-line text of 1 to ${MAX_TEXT_CHARS} characters, without control, bidi or zero-width characters`);
      }
    }
    const { route } = entry;
    if (route !== undefined && (typeof route !== 'string' || route.length > MAX_TEXT_CHARS || !ROUTE_RE.test(route) || UNSAFE_TEXT_RE.test(route))) {
      errors.push(`${at}.route must be an app route that starts with /, without control, bidi or zero-width characters`);
    }
  }
  return errors;
}

/** Every UI target of a case: shared ones on the case, then those of each step. */
export function caseUiTargets(c: { ui_targets?: UiTarget[]; steps?: Array<{ ui_targets?: UiTarget[] }> }): UiTarget[] {
  return [...(c.ui_targets ?? []), ...(c.steps ?? []).flatMap((step) => step.ui_targets ?? [])];
}
