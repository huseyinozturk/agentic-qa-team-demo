// The facts a role needs about the app, without the app's source (phase 7C-1):
// where the services listen, and which data-testids the web app has.
//
//   node scripts/app-facts.ts --out <dir>
//
// Writes exactly two files into <dir>:
//   urls.json    { web, api, payment, sellers, shipping } - http://127.0.0.1:<port>
//   testids.json { static: [...], dynamic: [...] } sorted - ids and template
//                prefixes only, found by webTestIds() in the web app's source
//
// The ports come from WEB_PORT, BE_PORT, PAYMENT_PORT, SELLERS_PORT and
// SHIPPING_PORT with the stack's defaults. Importing this file has no side
// effects (the CLI runs only when it is the entry point).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { webTestIds } from '../runner/src/weblint.ts';

export type Urls = { web: string; api: string; payment: string; sellers: string; shipping: string };
export type TestIds = { static: string[]; dynamic: string[] };

const port = (name: string, fallback: number): string => {
  const raw = (process.env[name] ?? '').trim();
  return /^\d+$/.test(raw) ? raw : String(fallback);
};
const at = (p: string) => `http://127.0.0.1:${p}`;

export function urls(): Urls {
  return {
    web: at(port('WEB_PORT', 5173)),
    api: at(port('BE_PORT', 4010)),
    payment: at(port('PAYMENT_PORT', 4021)),
    sellers: at(port('SELLERS_PORT', 4022)),
    shipping: at(port('SHIPPING_PORT', 4023)),
  };
}

// the ids the web app really has, sorted and deduplicated; no code, no file names
export function testids(): TestIds {
  const found = webTestIds();
  return { static: [...new Set(found.static)].sort(), dynamic: [...new Set(found.dynamic)].sort() };
}

export function writeFacts(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'urls.json'), JSON.stringify(urls(), null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'testids.json'), JSON.stringify(testids(), null, 2) + '\n');
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = process.argv.slice(2);
  const i = args.indexOf('--out');
  const out = i >= 0 ? args[i + 1] : undefined;
  if (i < 0 || !out || args.length !== 2) {
    console.error('usage: node scripts/app-facts.ts --out <dir>');
    process.exit(2);
  }
  writeFacts(path.resolve(out));
  console.log(`app facts written to ${path.resolve(out)}`);
}
