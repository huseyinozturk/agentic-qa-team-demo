// Bench-only: which rules and cases of a finished TokenMart workspace belong to
// which seeded bug. Written from the public summaries in bugs/registry.yaml.
//
// This table is judge-side data, like the registry itself. Only the diagnosis
// in variance-funnel.ts may import it: no prompt, role, gate, broker tool or
// workspace file may read it, and no report may quote its patterns
// (v2/test/variance-funnel.test.ts checks both).

export type BugProbe = {
  /** Every pattern must match one rule's condition and expected text. */
  rule: RegExp[];
  /** Every pattern must match one case's title, steps and check items. */
  case: RegExp[];
  /** Only a case that drives the page can meet a bug of the page. */
  ui: boolean;
};

const CAMPAIGN = /campaign|discount|coupon|promo/i;
const CATALOG_STATE = /filter|search|categor|\bpage\b/i;

export const BUG_PROBES: Readonly<Record<string, BugProbe>> = Object.freeze({
  'BE-pagination-off-by-one': {
    rule: [/\bpages?\b|pageSize|paginat/i],
    case: [/(?:page\s*=?\s*[2-4]\b|(?:second|next|last|each|every|all) pages?)[^\n]*(?:\bids?\b|\bitems\b|\bcards\b|p-\d{4})|\b11\s*(?:-|–|to|through)\s*20\b|\brow 11\b|first card id/i],
    ui: false,
  },
  'BE-oversell-race': {
    rule: [/stock/i, /cart|quantit|add/i],
    case: [/(?:above|over|more than|exceed\w*|beyond|greater than|insufficient|not enough|than)[^.]{0,60}stock|stock[^.]{0,40}(?:exceed|\+ ?1|plus one)|insufficient_stock|out_of_stock/i],
    ui: false,
  },
  'BE-stale-price': {
    rule: [/price/i, /current|chang|latest|catalog/i],
    case: [/current (?:catalog |unit |product )?price|price[^.\n]{0,40}(?:chang|updat)|(?:chang|updat|new)\w*[^.\n]{0,40}price/i, /\bcart\b/i],
    ui: false,
  },
  'BE-campaign-expired-applied': {
    rule: [CAMPAIGN, /expir/i],
    case: [CAMPAIGN, /expir/i],
    ui: false,
  },
  'BE-campaign-stacks-twice': {
    rule: [CAMPAIGN, /percent|%|subtotal|once|calculat|valid|reduc|lower/i],
    case: [CAMPAIGN, /(?<![a-z-])valid (?:[\w%-]+ ){0,3}(?:campaign|code|discount)|\bSAVE\d+|\bappl(?:y|ies|ied) (?:[\w%-]+ ){0,3}(?:campaign|discount)/i],
    ui: false,
  },
  'BE-rounding-error': {
    rule: [/\btax\b/i],
    case: [/\btax\b/i, /round|half|nearest|\d%|percent|equals|cents?\b/i],
    ui: false,
  },
  'BE-duplicate-webhook-double-credit': {
    rule: [/webhook|event/i, /twice|duplicate|repeat|once|again|same/i],
    case: [/webhook|event/i, /twice|duplicate|repeated|second (?:delivery|time)|same event|once|again/i],
    ui: false,
  },
  'BE-sync-accepts-stale-feed': {
    rule: [/feed|sync/i, /stale|24|older|too old|outdated/i],
    case: [/feed|sync/i, /stale|24[- ]?h|older than|too old|outdated/i],
    ui: false,
  },
  'BE-sync-accepts-wrong-currency': {
    rule: [/currenc|USD/i, /feed|sync|record|seller|import/i],
    case: [/currenc|non-USD|EUR\b/i, /feed|sync|record|seller|import/i],
    ui: false,
  },
  'BE-tracking-accepts-regression': {
    rule: [/backward|regress|earlier status|previous status|never (?:goes|moves) back|older status/i],
    case: [/backward|regress|earlier status|moves? back|goes back|older status/i],
    ui: false,
  },
  'WEB-cart-badge-stale': {
    rule: [/badge|header count|cart count/i],
    case: [/badge/i, /remov/i],
    ui: true,
  },
  'WEB-filter-resets-on-back': {
    rule: [CATALOG_STATE, /back|return|open(?:s|ing|ed)? a product|product page/i],
    case: [
      CATALOG_STATE,
      /back to products|(?:\bback\b|return(?:s|ing|ed)?\b)[^\n]{0,60}(?:catalog|product list|\blist\b|products)/i,
      /keep|kept|surviv|preserv|remain|restor|still|same/i,
    ],
    ui: true,
  },
  'WEB-search-ignores-category': {
    rule: [/search/i, /categor/i],
    case: [/(?:search|\bq\b)[^\n]*(?:within|inside|combin|together|\band\b|\+|,)[^\n]*categor|categor[^\n]*(?:within|inside|combin|together|\band\b|\+|,)[^\n]*search/i],
    ui: true,
  },
  'WEB-quantity-zero-swallowed': {
    rule: [/quantit|qty/i, /zero|\b0\b|invalid|at least 1|below|less than|whole number|between|positive|error/i],
    case: [/(?:quantit\w*|qty)[^.\n]{0,50}(?:\bzero\b|\b0\b(?![.,]\d)|invalid|negative|-1\b|below 1)|(?:\bzero\b|invalid|negative)[^.\n]{0,30}(?:quantit|qty)|\b11(?:th)? units?\b|11th unit|\badd(?:s|ed|ing)?\b[^.\n]{0,40}(?:than|above|over) the stock|signed[- ]out[^\n]{0,40}\badd|\badd[^\n]{0,40}signed[- ]out/i],
    ui: true,
  },
  'WEB-campaign-error-sticky': {
    rule: [CAMPAIGN, /error|message/i, /cleared|\bclears\b|disappear|\bgone\b|hidden|no longer|not (?:visible|shown)|new attempt|(?:old|previous|earlier) (?:error|message)/i],
    case: [CAMPAIGN, /error/i, /clear|disappear|gone|no longer|not (?:visible|shown)|hidden|removed|replac|retry|second attempt/i],
    ui: true,
  },
  'WEB-pay-double-submit': {
    rule: [/\bpay\b|checkout|payment/i, /double|twice|second click|one (?:checkout|request|charge|payment)|disabled|in progress|ignored|only once/i],
    case: [/\bpay\b/i, /double[- ]?click|clicks? [^\n]{0,30}twice|second click|two clicks|\bdisabled\b/i],
    ui: true,
  },
  'WEB-pay-button-hidden': {
    rule: [/\bpay\b|payment/i, /button|method|card|click/i],
    case: [/\bpay\b/i, /button|click|press/i],
    ui: true,
  },
});
