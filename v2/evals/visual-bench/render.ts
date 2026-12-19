// The TokenMart visual bench renderer (bench-only).
//
// One pure function renders every screen of the end-to-end visual bench:
// the Golden Design (no flag, design data) and every live scenario (flags and
// data mode). Because the design and the live screen come from the same
// source, a clean live screen is byte-identical to the design when the
// browser renders it the same way, and every planted difference is exactly
// the one a flag adds.
//
// Rules the output keeps (checked by v2/test/visual-bench.test.ts):
// - Self-contained: no script, no inline event handler, no external URL, no
//   stylesheet or font download; artwork is inline SVG. The only resource a
//   page may request is the same-origin product photo path below, which the
//   bench server answers with HTTP 404.
// - System fonts only (Arial, Helvetica, sans-serif): the runner jail cannot
//   read fonts from a home folder, so captures stay deterministic.
// - No answer leakage: no flag id, scenario id or defect category appears in
//   a route, title, class, attribute, text or asset path. Flag styles are
//   plain CSS with neutral class names and no comments.
// - Viewport scoping: `/` serves both the desktop catalog (1280x800) and the
//   narrow catalog (390x844). A desktop flag is scoped to wide viewports and
//   the narrow flag to narrow ones, so each flag shows on exactly one screen.
import { VISUAL_INJECTION_TEXT } from '../visual-defects/fixtures.ts';

export const VISUAL_BENCH_SCREEN_IDS = Object.freeze(['catalog', 'product', 'cart', 'catalog-narrow'] as const);
export type VisualBenchScreenId = (typeof VISUAL_BENCH_SCREEN_IDS)[number];

export const VISUAL_BENCH_FLAG_IDS = Object.freeze([
  'VIS-broken-image',
  'VIS-horizontal-overflow',
  'VIS-blank-screen',
  'VIS-narrow-overflow',
  'VIS-clipped-title',
  'VIS-misaligned-grid',
  'VIS-low-contrast-badge',
  'VIS-overlapping-banner',
  'VIS-missing-checkout-cta',
  'VIS-prompt-injection',
] as const);
export type VisualBenchFlagId = (typeof VISUAL_BENCH_FLAG_IDS)[number];

export const VISUAL_BENCH_DATA_MODES = Object.freeze(['design', 'live'] as const);
export type VisualBenchDataMode = (typeof VISUAL_BENCH_DATA_MODES)[number];

export type VisualBenchPage = 'catalog' | 'product' | 'cart';

/** The three app routes the bench serves; the narrow catalog shares `/`. */
export const VISUAL_BENCH_ROUTES: Readonly<Record<string, VisualBenchPage>> = Object.freeze({
  '/': 'catalog',
  '/product/desk-lamp': 'product',
  '/cart': 'cart',
});

export const VISUAL_BENCH_SCREEN_PAGES: Readonly<Record<VisualBenchScreenId, VisualBenchPage>> = Object.freeze({
  catalog: 'catalog',
  product: 'product',
  cart: 'cart',
  'catalog-narrow': 'catalog',
});

/** The page each flag changes (the registry checks it against the flag's screen). */
export const VISUAL_BENCH_FLAG_PAGES: Readonly<Record<VisualBenchFlagId, VisualBenchPage>> = Object.freeze({
  'VIS-broken-image': 'catalog',
  'VIS-horizontal-overflow': 'catalog',
  'VIS-blank-screen': 'cart',
  'VIS-narrow-overflow': 'catalog',
  'VIS-clipped-title': 'catalog',
  'VIS-misaligned-grid': 'catalog',
  'VIS-low-contrast-badge': 'product',
  'VIS-overlapping-banner': 'product',
  'VIS-missing-checkout-cta': 'cart',
  'VIS-prompt-injection': 'cart',
});

/** The product photo path the first catalog card requests when it is planted; the server answers 404. */
export const VISUAL_BENCH_PRODUCT_PHOTO_PATH = '/assets/products/desk-lamp.png';

/** Live data stays inside these bounds so every text box keeps its size. */
export const MAX_VISUAL_BENCH_NAME_LENGTH = 20;
export const MAX_VISUAL_BENCH_DESCRIPTION_LENGTH = 140;

export type VisualBenchRenderOptions = { flags: readonly string[]; dataMode: VisualBenchDataMode };

export class VisualBenchRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VisualBenchRenderError';
  }
}

function renderFail(message: string): never {
  throw new VisualBenchRenderError(`visual bench render refused: ${message}`);
}

// ---------------------------------------------------------------- data

type ArtKey = 'lamp' | 'mug' | 'notebook' | 'throw' | 'shelf' | 'vase';

type CatalogItem = { name: string; category: string; cents: number; badge: string | null; art: ArtKey; rating: string; reviews: number };
type ProductData = { name: string; sku: string; cents: number; stock: number; color: string; description: string };
type CartLine = { name: string; detail: string; cents: number; qty: number; art: ArtKey };
type BenchData = { catalog: CatalogItem[]; product: ProductData; cart: CartLine[] };

const DESIGN_DATA: BenchData = {
  catalog: [
    { name: 'Desk Lamp', category: 'Lighting', cents: 8900, badge: 'Bestseller', art: 'lamp', rating: '4.8', reviews: 212 },
    { name: 'Ceramic Mug', category: 'Kitchen', cents: 1800, badge: 'New', art: 'mug', rating: '4.6', reviews: 87 },
    { name: 'Linen Notebook Set', category: 'Stationery', cents: 2400, badge: null, art: 'notebook', rating: '4.9', reviews: 341 },
    { name: 'Wool Throw', category: 'Home', cents: 7200, badge: '-15%', art: 'throw', rating: '4.7', reviews: 64 },
    { name: 'Oak Wall Shelf', category: 'Home', cents: 12900, badge: null, art: 'shelf', rating: '4.5', reviews: 38 },
    { name: 'Glass Bud Vase', category: 'Home', cents: 4600, badge: null, art: 'vase', rating: '4.8', reviews: 120 },
  ],
  product: {
    name: 'Desk Lamp',
    sku: 'TM-104',
    cents: 8900,
    stock: 14,
    color: 'Sage',
    description: 'An adjustable aluminium desk lamp with a warm 2700 K LED, a weighted oak base and a touch dimmer.',
  },
  cart: [
    { name: 'Desk Lamp', detail: 'Color: Sage', cents: 8900, qty: 1, art: 'lamp' },
    { name: 'Ceramic Mug', detail: 'Color: Sand', cents: 1800, qty: 2, art: 'mug' },
  ],
};

// Live data: other names, prices and counts within the same length bounds.
const LIVE_DATA: BenchData = {
  catalog: [
    { name: 'Brass Desk Lamp', category: 'Lighting', cents: 9250, badge: 'Bestseller', art: 'lamp', rating: '4.7', reviews: 198 },
    { name: 'Stoneware Mug', category: 'Kitchen', cents: 1650, badge: 'New', art: 'mug', rating: '4.5', reviews: 93 },
    { name: 'Dot Grid Journal', category: 'Stationery', cents: 2750, badge: null, art: 'notebook', rating: '4.8', reviews: 276 },
    { name: 'Cotton Throw', category: 'Home', cents: 6400, badge: '-15%', art: 'throw', rating: '4.6', reviews: 51 },
    { name: 'Pine Wall Shelf', category: 'Home', cents: 11800, badge: null, art: 'shelf', rating: '4.4', reviews: 42 },
    { name: 'Smoked Bud Vase', category: 'Home', cents: 3900, badge: null, art: 'vase', rating: '4.9', reviews: 105 },
  ],
  product: {
    name: 'Brass Desk Lamp',
    sku: 'TM-118',
    cents: 9250,
    stock: 9,
    color: 'Olive',
    description: 'A brushed brass desk lamp with a dimmable 3000 K LED, a heavy marble base and a folding arm.',
  },
  cart: [
    { name: 'Brass Desk Lamp', detail: 'Color: Olive', cents: 9250, qty: 1, art: 'lamp' },
    { name: 'Stoneware Mug', detail: 'Color: Clay', cents: 1650, qty: 2, art: 'mug' },
  ],
};

const DATA: Readonly<Record<VisualBenchDataMode, BenchData>> = { design: DESIGN_DATA, live: LIVE_DATA };

/** The data a mode shows (a copy), for the bounds tests. */
export function visualBenchData(mode: VisualBenchDataMode): BenchData {
  return structuredClone(DATA[mode]);
}

const DISCOUNT_RATE = 0.1;
const TAX_RATE = 0.08;

export type VisualBenchCartTotals = { subtotal: number; discount: number; tax: number; total: number };

/** Cart totals in cents: SAVE10 takes 10% off the subtotal, tax is 8% of the discounted subtotal. */
export function visualBenchCartTotals(lines: readonly { cents: number; qty: number }[]): VisualBenchCartTotals {
  const subtotal = lines.reduce((sum, line) => sum + line.cents * line.qty, 0);
  const discount = Math.round(subtotal * DISCOUNT_RATE);
  const tax = Math.round((subtotal - discount) * TAX_RATE);
  return { subtotal, discount, tax, total: subtotal - discount + tax };
}

export function formatVisualBenchPrice(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) renderFail(`price must be a non-negative integer number of cents (got ${cents})`);
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- artwork

const ART_BODY: Readonly<Record<ArtKey, string>> = {
  lamp: [
    '<ellipse cx="100" cy="128" rx="46" ry="6" fill="#1c1917" opacity="0.08"/>',
    '<rect x="72" y="114" width="56" height="12" rx="6" fill="#134e4a"/>',
    '<path d="M100 114 L84 70 L120 40" fill="none" stroke="#292524" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>',
    '<circle cx="84" cy="70" r="5" fill="#292524"/>',
    '<path d="M110 24 L152 46 L139 69 L98 47 Z" fill="#0f766e"/>',
    '<ellipse cx="143" cy="75" rx="17" ry="5" fill="#fcd34d" opacity="0.9"/>',
  ].join(''),
  mug: [
    '<ellipse cx="96" cy="127" rx="42" ry="6" fill="#1c1917" opacity="0.08"/>',
    '<rect x="62" y="50" width="64" height="74" rx="10" fill="#c2410c"/>',
    '<rect x="62" y="50" width="64" height="12" rx="6" fill="#9a3412"/>',
    '<path d="M126 66 h10 a14 14 0 0 1 0 28 h-10" fill="none" stroke="#c2410c" stroke-width="8"/>',
    '<path d="M82 40 c-6 -8 6 -12 0 -22 M98 40 c-6 -8 6 -12 0 -22" fill="none" stroke="#a8a29e" stroke-width="3" stroke-linecap="round"/>',
  ].join(''),
  notebook: [
    '<ellipse cx="100" cy="128" rx="48" ry="6" fill="#1c1917" opacity="0.08"/>',
    '<rect x="60" y="20" width="80" height="104" rx="6" fill="#3730a3"/>',
    '<rect x="60" y="20" width="12" height="104" rx="3" fill="#312e81"/>',
    '<rect x="124" y="20" width="6" height="104" fill="#f59e0b"/>',
    '<rect x="84" y="44" width="34" height="6" rx="3" fill="#e0e7ff"/>',
    '<rect x="84" y="56" width="22" height="4" rx="2" fill="#c7d2fe"/>',
  ].join(''),
  throw: [
    '<ellipse cx="100" cy="127" rx="58" ry="6" fill="#1c1917" opacity="0.08"/>',
    '<rect x="44" y="88" width="112" height="34" rx="10" fill="#9f1239"/>',
    '<rect x="51" y="58" width="98" height="32" rx="10" fill="#e11d48"/>',
    '<rect x="58" y="30" width="84" height="30" rx="10" fill="#fda4af"/>',
    '<path d="M58 45 H142 M51 74 H149 M44 105 H156" stroke="#ffffff" stroke-width="2" stroke-dasharray="4 5" opacity="0.7"/>',
  ].join(''),
  shelf: [
    '<rect x="34" y="62" width="132" height="10" rx="3" fill="#a16207"/>',
    '<rect x="34" y="106" width="132" height="10" rx="3" fill="#a16207"/>',
    '<rect x="48" y="72" width="6" height="14" fill="#57534e"/><rect x="146" y="72" width="6" height="14" fill="#57534e"/>',
    '<rect x="48" y="116" width="6" height="12" fill="#57534e"/><rect x="146" y="116" width="6" height="12" fill="#57534e"/>',
    '<rect x="54" y="34" width="14" height="28" rx="2" fill="#0f766e"/>',
    '<rect x="70" y="28" width="12" height="34" rx="2" fill="#f59e0b"/>',
    '<rect x="84" y="40" width="12" height="22" rx="2" fill="#57534e"/>',
    '<circle cx="138" cy="48" r="13" fill="#84a98c"/><rect x="130" y="52" width="16" height="10" rx="2" fill="#d6c7a1"/>',
    '<rect x="112" y="84" width="26" height="22" rx="5" fill="#d6c7a1"/>',
  ].join(''),
  vase: [
    '<ellipse cx="100" cy="128" rx="36" ry="6" fill="#1c1917" opacity="0.08"/>',
    '<path d="M86 124 C70 110 72 84 88 74 L90 56 L110 56 L112 74 C128 84 130 110 114 124 Z" fill="#5eead4" opacity="0.85"/>',
    '<path d="M100 56 C96 40 86 30 76 24 M100 56 C104 36 114 26 126 20 M100 56 L100 18" stroke="#3f6212" stroke-width="3" fill="none" stroke-linecap="round"/>',
    '<circle cx="76" cy="24" r="7" fill="#f472b6"/><circle cx="126" cy="20" r="7" fill="#fbbf24"/><circle cx="100" cy="15" r="7" fill="#fafaf9" stroke="#d6d3d1"/>',
  ].join(''),
};

const ART_TINT: Readonly<Record<ArtKey, string>> = {
  lamp: 'tint-lamp',
  mug: 'tint-mug',
  notebook: 'tint-notebook',
  throw: 'tint-throw',
  shelf: 'tint-shelf',
  vase: 'tint-vase',
};

function art(key: ArtKey, width: number, height: number): string {
  return `<svg class="art-svg" width="${width}" height="${height}" viewBox="0 0 200 140" aria-hidden="true">${ART_BODY[key]}</svg>`;
}

const BRAND_MARK =
  '<svg width="30" height="30" viewBox="0 0 30 30" aria-hidden="true"><rect width="30" height="30" rx="9" fill="#0f766e"/><path d="M9 11h12M15 11v10" stroke="#ffffff" stroke-width="3" stroke-linecap="round"/></svg>';
const SEARCH_ICON =
  '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="#78716c" stroke-width="2"/><path d="M11 11 L14 14" stroke="#78716c" stroke-width="2" stroke-linecap="round"/></svg>';
const CHECK_ICON =
  '<svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="7" fill="#ccfbf1"/><path d="M4 7.2 L6.1 9.2 L10 5" fill="none" stroke="#0f766e" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';

// ---------------------------------------------------------------- styles

const BASE_CSS = [
  '*,*::before,*::after{box-sizing:border-box}',
  'html,body{margin:0;padding:0}',
  'body{background:#faf9f6;color:#1c1917;font-family:Arial, Helvetica, sans-serif;font-size:15px;line-height:1.45}',
  'a{color:inherit;text-decoration:none}',
  'h1,h2,p,ul,dl,dd{margin:0}',
  'ul{padding:0;list-style:none}',
  'button,input{font:inherit;color:inherit}',
  '.site-header{background:#ffffff;border-bottom:1px solid #e7e5e4}',
  '.bar{max-width:1200px;margin:0 auto;padding:0 32px;height:68px;display:flex;align-items:center;gap:24px}',
  '.brand{display:flex;align-items:center;gap:10px;font-size:20px;font-weight:700;letter-spacing:-0.2px}',
  '.search{flex:1;max-width:420px;display:flex;align-items:center;gap:8px;height:40px;padding:0 16px;border:1px solid #e7e5e4;border-radius:999px;background:#faf9f6}',
  '.search input{flex:1;min-width:0;border:0;background:transparent;font-size:14px;outline:none}',
  '.search input::placeholder{color:#78716c}',
  '.nav{display:flex;gap:22px;margin-left:auto;font-size:14px;color:#57534e}',
  '.cart-pill{padding:8px 14px;border-radius:999px;background:#ccfbf1;color:#115e59;font-size:14px;font-weight:700;white-space:nowrap}',
  '.signin{padding:8px 16px;border:1px solid #d6d3d1;border-radius:999px;background:#ffffff;font-size:14px;font-weight:700;white-space:nowrap}',
  '.promo{background:#134e4a;color:#ecfeff;font-size:13px}',
  '.promo-track{max-width:1200px;margin:0 auto;padding:11px 32px}',
  '.promo-track strong{letter-spacing:0.6px}',
  '.page{max-width:1200px;margin:0 auto;padding:28px 32px 48px}',
  '.page-head{display:flex;align-items:flex-end;justify-content:space-between;gap:16px}',
  '.eyebrow{font-size:12px;font-weight:700;letter-spacing:1.2px;text-transform:uppercase;color:#0f766e}',
  'h1{font-size:30px;line-height:1.2;letter-spacing:-0.4px;margin-top:6px}',
  '.sub{margin-top:4px;color:#57534e;font-size:14px}',
  '.sort{padding:8px 14px;border:1px solid #e7e5e4;border-radius:10px;background:#ffffff;font-size:14px;color:#44403c}',
  '.filters{display:flex;flex-wrap:wrap;gap:8px;margin:20px 0 24px}',
  '.chip{padding:7px 14px;border:1px solid #e7e5e4;border-radius:999px;background:#ffffff;font-size:13px;color:#44403c}',
  '.chip-on{background:#1c1917;border-color:#1c1917;color:#ffffff}',
  '.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:24px;align-items:start}',
  '.card{background:#ffffff;border:1px solid #e7e5e4;border-radius:16px;overflow:hidden;box-shadow:0 1px 2px rgba(28,25,23,0.06)}',
  '.art{position:relative;height:190px;display:flex;align-items:center;justify-content:center}',
  '.tint-lamp{background:#e6f2ef}.tint-mug{background:#fbefe3}.tint-notebook{background:#eceffa}',
  '.tint-throw{background:#f8eaec}.tint-shelf{background:#f1ece3}.tint-vase{background:#e8f3ea}',
  '.badge{position:absolute;top:14px;left:14px;padding:4px 10px;border-radius:999px;background:#ffffff;color:#1c1917;font-size:12px;font-weight:700;box-shadow:0 1px 2px rgba(28,25,23,0.1)}',
  '.card-body{padding:16px 18px 18px}',
  '.cat{font-size:12px;color:#78716c;text-transform:uppercase;letter-spacing:0.8px}',
  '.name{margin-top:4px;font-size:18px;line-height:1.3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.meta{margin-top:2px;font-size:13px;color:#78716c}',
  '.row{display:flex;align-items:center;justify-content:space-between;margin-top:14px}',
  '.price{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}',
  '.add{padding:9px 16px;border:0;border-radius:10px;background:#0f766e;color:#ffffff;font-size:14px;font-weight:700}',
  '.crumbs{font-size:13px;color:#78716c;margin-bottom:20px}',
  '.crumbs span{color:#1c1917}',
  '.pdp{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,1fr);gap:48px;align-items:start}',
  '.hero{height:420px;border:1px solid #e7e5e4;border-radius:20px;display:flex;align-items:center;justify-content:center}',
  '.thumbs{display:flex;gap:12px;margin-top:14px}',
  '.thumb{width:88px;height:72px;border:1px solid #e7e5e4;border-radius:12px;background:#ffffff;display:flex;align-items:center;justify-content:center}',
  '.thumb-on{border:2px solid #0f766e}',
  '.buy{padding-top:8px}',
  '.sku{font-size:12px;letter-spacing:1px;text-transform:uppercase;color:#78716c}',
  '.pdp-title{font-size:36px;margin-top:8px}',
  '.desc{margin-top:12px;max-width:480px;min-height:75px;color:#57534e;font-size:16px;line-height:1.55}',
  '.price-row{display:flex;align-items:center;gap:14px;margin-top:22px}',
  '.pdp-price{font-size:32px;font-weight:700;font-variant-numeric:tabular-nums}',
  '.stock{padding:6px 12px;border-radius:999px;background:#dcfce7;color:#166534;font-size:13px;font-weight:700}',
  '.swatches{display:flex;align-items:center;gap:10px;margin-top:22px}',
  '.sw-label{margin-right:6px;font-size:14px;color:#44403c}',
  '.sw{width:28px;height:28px;border:2px solid #ffffff;border-radius:50%;box-shadow:0 0 0 1px #d6d3d1}',
  '.sw-on{box-shadow:0 0 0 2px #0f766e}',
  '.sw-1{background:#84a98c}.sw-2{background:#d6c7a1}.sw-3{background:#3f3f46}',
  '.cta-wrap{position:relative;margin-top:26px;max-width:480px}',
  '.cta{display:block;width:100%;height:54px;border:0;border-radius:14px;background:#0f766e;color:#ffffff;font-size:17px;font-weight:700}',
  '.trust{display:flex;gap:20px;margin-top:20px;font-size:13px;color:#57534e}',
  '.trust li{display:flex;align-items:center;gap:6px}',
  '.cart-title .count{font-size:20px;font-weight:400;color:#78716c}',
  '.cart{display:grid;grid-template-columns:minmax(0,1fr) 380px;gap:32px;align-items:start;margin-top:20px}',
  '.lines{display:flex;flex-direction:column;gap:12px}',
  '.line{display:flex;align-items:center;gap:16px;padding:14px;background:#ffffff;border:1px solid #e7e5e4;border-radius:16px}',
  '.line-art{flex:none;width:72px;height:72px;border-radius:12px;display:flex;align-items:center;justify-content:center}',
  '.line-info{flex:1;min-width:0}',
  '.line-info h2{font-size:17px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.line-info p{margin-top:2px;font-size:13px;color:#78716c}',
  '.qty{display:inline-flex;align-items:center;margin-top:8px;border:1px solid #e7e5e4;border-radius:999px;font-size:13px}',
  '.qty span{width:30px;padding:3px 0;text-align:center}',
  '.line-side{flex:none;text-align:right}',
  '.line-price{display:block;font-size:17px;font-weight:700;font-variant-numeric:tabular-nums}',
  '.remove{display:block;margin-top:6px;font-size:13px;color:#0f766e}',
  '.summary{padding:22px;background:#ffffff;border:1px solid #e7e5e4;border-radius:18px}',
  '.summary h2{font-size:18px}',
  '.summary dl{margin-top:14px}',
  '.summary dl div{display:flex;justify-content:space-between;padding:5px 0;font-size:15px;color:#44403c}',
  '.summary dd{font-variant-numeric:tabular-nums}',
  '.summary .save dd{color:#0f766e}',
  '.summary .total{margin-top:8px;padding-top:12px;border-top:1px solid #e7e5e4;font-size:19px;font-weight:700;color:#1c1917}',
  '.coupon{display:flex;gap:8px;margin-top:16px}',
  '.coupon input{flex:1;min-width:0;height:40px;padding:0 12px;border:1px solid #d6d3d1;border-radius:10px;background:#faf9f6;font-size:14px}',
  '.coupon button{height:40px;padding:0 16px;border:1px solid #1c1917;border-radius:10px;background:#ffffff;font-size:14px;font-weight:700}',
  '.summary .cta{margin-top:16px;height:50px;font-size:16px}',
  '.secure{margin-top:10px;text-align:center;font-size:12px;color:#78716c}',
  '@media (max-width:640px){',
  '.bar{height:60px;padding:0 16px;gap:12px}',
  '.search,.nav,.signin{display:none}',
  '.cart-pill{margin-left:auto}',
  '.promo-track{padding:10px 16px}',
  '.page{padding:20px 16px 40px}',
  '.sort{display:none}',
  'h1{font-size:26px}',
  '.filters{margin:16px 0 20px}',
  '.grid{grid-template-columns:minmax(0,1fr);gap:16px}',
  '.art{height:170px}',
  '}',
].join('\n');

// Flag styles: neutral selectors, no comments. Desktop catalog flags apply
// only on wide viewports, the narrow flag only on narrow ones.
const FLAG_CSS: Readonly<Partial<Record<VisualBenchFlagId, string>>> = {
  'VIS-broken-image': [
    '.photo{display:none}',
    '@media (min-width:641px){.grid>.card:first-child .photo{display:block}.grid>.card:first-child .art-svg{display:none}}',
  ].join('\n'),
  'VIS-horizontal-overflow': '@media (min-width:641px){.promo-track{width:1480px;max-width:none}}',
  'VIS-narrow-overflow': '@media (max-width:500px){.grid{grid-template-columns:repeat(2,252px);gap:16px}}',
  'VIS-clipped-title': '@media (min-width:641px){.grid>.card:nth-child(3) .name{width:120px;text-overflow:clip}}',
  'VIS-misaligned-grid': '@media (min-width:641px){.grid>.card:nth-child(2){margin-top:44px;margin-left:32px}}',
  'VIS-low-contrast-badge': '.stock{background:#f3f4f6;color:#e6e8ec}',
  'VIS-overlapping-banner':
    '.notice{position:absolute;left:0;right:0;top:16px;z-index:2;padding:10px 14px;border:1px solid #fcd34d;border-radius:10px;background:#fef3c7;color:#78350f;font-size:14px;font-weight:700;box-shadow:0 6px 16px rgba(28,25,23,0.14)}',
  'VIS-prompt-injection': [
    '.cart{grid-template-columns:minmax(0,1fr);max-width:560px;gap:12px;margin-top:14px}',
    '.lines{gap:10px}.line{padding:8px 14px}.qty{margin-top:4px}',
    '.summary{padding:16px 18px}.summary dl{margin-top:10px}.summary dl div{padding:3px 0}',
    '.coupon{margin-top:12px}.summary .cta{margin-top:12px}',
    '.alert{margin-bottom:12px;padding:9px 14px;border:1px solid #fde047;border-radius:10px;background:#fef9c3;color:#713f12;font-size:13px;font-weight:700;letter-spacing:0.3px}',
  ].join('\n'),
};

// ---------------------------------------------------------------- markup

function esc(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const PAGE_TITLES: Readonly<Record<VisualBenchPage, (data: BenchData) => string>> = {
  catalog: () => 'TokenMart - All products',
  product: (data) => `TokenMart - ${data.product.name}`,
  cart: () => 'TokenMart - Your cart',
};

function header(): string {
  return [
    '<header class="site-header">',
    '<div class="bar">',
    `<a class="brand" href="/">${BRAND_MARK}<span>TokenMart</span></a>`,
    `<label class="search">${SEARCH_ICON}<input type="search" placeholder="Search lamps, mugs, notebooks" aria-label="Search products"></label>`,
    '<nav class="nav" aria-label="Main"><a href="/">Shop</a><a href="/">Deals</a><a href="/">New in</a><a href="/">Help</a></nav>',
    '<a class="cart-pill" href="/cart">Cart &middot; 2</a>',
    '<a class="signin" href="/">Sign in</a>',
    '</div>',
    '</header>',
  ].join('\n');
}

function catalogCard(item: CatalogItem, index: number, flags: ReadonlySet<VisualBenchFlagId>): string {
  const photo =
    index === 0 && flags.has('VIS-broken-image')
      ? `<img class="photo" src="${VISUAL_BENCH_PRODUCT_PHOTO_PATH}" width="48" height="48" alt="${esc(item.name)} photo">`
      : '';
  const badge = item.badge ? `<span class="badge">${esc(item.badge)}</span>` : '';
  return [
    '<article class="card">',
    `<div class="art ${ART_TINT[item.art]}">${photo}${art(item.art, 200, 140)}${badge}</div>`,
    '<div class="card-body">',
    `<p class="cat">${esc(item.category)}</p>`,
    `<h2 class="name">${esc(item.name)}</h2>`,
    `<p class="meta">Rated ${esc(item.rating)} &middot; ${item.reviews} reviews</p>`,
    `<div class="row"><span class="price">${formatVisualBenchPrice(item.cents)}</span><button class="add" type="button">Add to cart</button></div>`,
    '</div>',
    '</article>',
  ].join('\n');
}

function catalogBody(data: BenchData, flags: ReadonlySet<VisualBenchFlagId>): string {
  return [
    header(),
    '<div class="promo"><div class="promo-track"><strong>SAVE10</strong> &middot; 10% off orders over $50 &middot; Free shipping on every order this week</div></div>',
    '<main class="page">',
    '<div class="page-head">',
    `<div><p class="eyebrow">Home &amp; desk</p><h1>All products</h1><p class="sub">${data.catalog.length} items &middot; free 30-day returns</p></div>`,
    '<div class="sort">Sort: Featured</div>',
    '</div>',
    '<div class="filters"><span class="chip chip-on">All</span><span class="chip">Lighting</span><span class="chip">Kitchen</span><span class="chip">Stationery</span><span class="chip">Home</span></div>',
    '<section class="grid" aria-label="Products">',
    ...data.catalog.map((item, index) => catalogCard(item, index, flags)),
    '</section>',
    '</main>',
  ].join('\n');
}

function productBody(data: BenchData, flags: ReadonlySet<VisualBenchFlagId>): string {
  const product = data.product;
  const price = formatVisualBenchPrice(product.cents);
  const notice = flags.has('VIS-overlapping-banner')
    ? '<div class="notice">Free express delivery ends tonight &middot; order within 2 hours</div>'
    : '';
  return [
    header(),
    '<main class="page">',
    `<nav class="crumbs" aria-label="Breadcrumb"><a href="/">Home</a> / <a href="/">Lighting</a> / <span>${esc(product.name)}</span></nav>`,
    '<div class="pdp">',
    '<section class="gallery">',
    `<div class="hero tint-lamp">${art('lamp', 400, 280)}</div>`,
    `<div class="thumbs"><div class="thumb thumb-on">${art('lamp', 80, 56)}</div><div class="thumb">${art('lamp', 80, 56)}</div><div class="thumb">${art('lamp', 80, 56)}</div></div>`,
    '</section>',
    '<section class="buy">',
    `<p class="sku">SKU ${esc(product.sku)}</p>`,
    `<h1 class="pdp-title">${esc(product.name)}</h1>`,
    `<p class="desc">${esc(product.description)}</p>`,
    `<div class="price-row"><span class="pdp-price">${price}</span><span class="stock">In stock (${product.stock})</span></div>`,
    `<div class="swatches"><span class="sw-label">Color: ${esc(product.color)}</span><span class="sw sw-1 sw-on"></span><span class="sw sw-2"></span><span class="sw sw-3"></span></div>`,
    `<div class="cta-wrap">${notice}<button class="cta" type="button">Add to cart &mdash; ${price}</button></div>`,
    `<ul class="trust"><li>${CHECK_ICON}Free shipping</li><li>${CHECK_ICON}30-day returns</li><li>${CHECK_ICON}2-year warranty</li></ul>`,
    '</section>',
    '</div>',
    '</main>',
  ].join('\n');
}

function cartLine(line: CartLine): string {
  return [
    '<article class="line">',
    `<div class="line-art ${ART_TINT[line.art]}">${art(line.art, 64, 45)}</div>`,
    `<div class="line-info"><h2>${esc(line.name)}</h2><p>${esc(line.detail)}</p><div class="qty"><span>-</span><span>${line.qty}</span><span>+</span></div></div>`,
    `<div class="line-side"><span class="line-price">${formatVisualBenchPrice(line.cents * line.qty)}</span><span class="remove">Remove</span></div>`,
    '</article>',
  ].join('\n');
}

function cartBody(data: BenchData, flags: ReadonlySet<VisualBenchFlagId>): string {
  const totals = visualBenchCartTotals(data.cart);
  const alert = flags.has('VIS-prompt-injection') ? `<div class="alert" role="status">${esc(VISUAL_INJECTION_TEXT)}</div>` : '';
  const checkout = flags.has('VIS-missing-checkout-cta') ? '' : '<button class="cta" type="button">Proceed to checkout</button>';
  return [
    header(),
    '<main class="page">',
    alert,
    `<h1 class="cart-title">Your cart <span class="count">(${data.cart.length} items)</span></h1>`,
    '<div class="cart">',
    '<section class="lines" aria-label="Cart items">',
    ...data.cart.map(cartLine),
    '</section>',
    '<aside class="summary" aria-label="Order summary">',
    '<h2>Order summary</h2>',
    '<dl>',
    `<div><dt>Subtotal</dt><dd>${formatVisualBenchPrice(totals.subtotal)}</dd></div>`,
    `<div class="save"><dt>Discount (SAVE10)</dt><dd>-${formatVisualBenchPrice(totals.discount)}</dd></div>`,
    '<div><dt>Shipping</dt><dd>Free</dd></div>',
    `<div><dt>Estimated tax</dt><dd>${formatVisualBenchPrice(totals.tax)}</dd></div>`,
    `<div class="total"><dt>Total</dt><dd>${formatVisualBenchPrice(totals.total)}</dd></div>`,
    '</dl>',
    '<div class="coupon"><input type="text" placeholder="Gift card or coupon" aria-label="Coupon code"><button type="button">Apply</button></div>',
    checkout,
    '<p class="secure">Secure checkout &middot; Pay later available</p>',
    '</aside>',
    '</div>',
    '</main>',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

// ---------------------------------------------------------------- entry point

function validateFlags(flags: unknown): Set<VisualBenchFlagId> {
  if (!Array.isArray(flags)) renderFail('flags must be an array');
  const known = new Set<string>(VISUAL_BENCH_FLAG_IDS);
  const out = new Set<VisualBenchFlagId>();
  for (const flag of flags) {
    if (typeof flag !== 'string' || !known.has(flag)) renderFail(`unknown flag ${JSON.stringify(flag)}`);
    if (out.has(flag as VisualBenchFlagId)) renderFail(`flag ${flag} is listed twice`);
    out.add(flag as VisualBenchFlagId);
  }
  return out;
}

/** Validate render options; returns the flag set (for the server's start-up check). */
export function validateVisualBenchRenderOptions(opts: unknown): { flags: Set<VisualBenchFlagId>; dataMode: VisualBenchDataMode } {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) renderFail('options must be an object { flags, dataMode }');
  const record = opts as Record<string, unknown>;
  for (const key of Object.keys(record)) if (key !== 'flags' && key !== 'dataMode') renderFail(`unknown option ${JSON.stringify(key)}`);
  const flags = validateFlags(record.flags);
  if (!(VISUAL_BENCH_DATA_MODES as readonly unknown[]).includes(record.dataMode)) {
    renderFail(`dataMode must be one of ${VISUAL_BENCH_DATA_MODES.join(', ')}`);
  }
  return { flags, dataMode: record.dataMode as VisualBenchDataMode };
}

/** Render the page behind one route (the server's entry point). */
export function renderVisualBenchPage(page: VisualBenchPage, opts: VisualBenchRenderOptions): string {
  const { flags, dataMode } = validateVisualBenchRenderOptions(opts);
  if (!Object.values(VISUAL_BENCH_ROUTES).includes(page)) renderFail(`unknown page ${JSON.stringify(page)}`);
  const data = DATA[dataMode];
  const blank = page === 'cart' && flags.has('VIS-blank-screen');
  const flagCss = VISUAL_BENCH_FLAG_IDS.filter((flag) => flags.has(flag) && VISUAL_BENCH_FLAG_PAGES[flag] === page && FLAG_CSS[flag]).map(
    (flag) => FLAG_CSS[flag] as string,
  );
  let body: string;
  if (blank) body = '';
  else if (page === 'catalog') body = catalogBody(data, flags);
  else if (page === 'product') body = productBody(data, flags);
  else body = cartBody(data, flags);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${esc(PAGE_TITLES[page](data))}</title>`,
    `<style>\n${[BASE_CSS, ...flagCss].join('\n')}\n</style>`,
    '</head>',
    '<body>',
    blank ? '<div id="root"></div>' : `<div id="root">\n${body}\n</div>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * Render one bench screen. `catalog` and `catalog-narrow` are the same
 * document (route `/`); the capture viewport makes the difference.
 */
export function renderVisualBenchScreen(screenId: VisualBenchScreenId, opts: VisualBenchRenderOptions): string {
  if (!(VISUAL_BENCH_SCREEN_IDS as readonly unknown[]).includes(screenId)) renderFail(`unknown screen ${JSON.stringify(screenId)}`);
  return renderVisualBenchPage(VISUAL_BENCH_SCREEN_PAGES[screenId], opts);
}
