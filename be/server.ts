// be/server.ts: the TokenMart backend, plain Node http on 127.0.0.1.
//   PORT (default 4010), BE_DB (default .mock-state/be.sqlite), SLOW_SEARCH_MS (default 1500).
// JSON in, JSON out; errors are { "error": "<code>" } (plus extra keys when useful).
import http from 'node:http';
import {
  ApiError, openDb, resetDb, listCategories, listProducts, requireProduct, updateProductPrice,
  requestOtp, verifyOtp, listOtps, userByToken, dbFile,
} from './db.ts';
import { isOn, getAll, setFlags, loadFromScenario } from './flags.ts';
import { buildCart, addItem, removeItem, applyCampaign } from './cart.ts';
import { checkout, createShipment, handlePaymentWebhook, getOrder, type PaymentConfig, type ShipConfig } from './checkout.ts';
import { syncCatalog } from './sync.ts';
import { readState, servicePort } from '../control/lib.ts';

const db = openDb();
loadFromScenario(); // the active scenario's backend.modes and backend.bugs start ON
const port = servicePort(4010);
const slowMs = () => Number(process.env.SLOW_SEARCH_MS ?? 1500);
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

// payment + sellers + shipping settings, changeable at runtime via POST /admin/config
const cfg: PaymentConfig & { sellersUrl: string } & ShipConfig = {
  paymentUrl: process.env.PAYMENT_URL ?? 'http://127.0.0.1:4021',
  paymentClientTimeoutMs: Number(process.env.PAYMENT_CLIENT_TIMEOUT_MS ?? 3000),
  sellersUrl: process.env.SELLERS_URL ?? 'http://127.0.0.1:4022',
  shippingUrl: process.env.SHIPPING_URL ?? 'http://127.0.0.1:4023',
  shippingClientTimeoutMs: Number(process.env.SHIPPING_CLIENT_TIMEOUT_MS ?? 2000),
};

const send = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify(body));
};

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new ApiError(400, 'bad_request');
  }
}

// Bearer-token auth; without a valid token: 401 { "error": "unauthorized" }.
const auth = (req: http.IncomingMessage) => {
  const h = req.headers.authorization ?? '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  const user = userByToken(db, token);
  if (!user) throw new ApiError(401, 'unauthorized');
  return user;
};

const int = (v: string | null): number | undefined => {
  if (v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
};

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = u.pathname;
    const method = req.method ?? 'GET';
    const q = u.searchParams;

    // CORS preflight: the browser app runs on another port
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        'access-control-allow-headers': 'authorization, content-type',
      });
      return res.end();
    }

    if (method === 'GET' && p === '/health') return send(res, 200, { ok: true });

    if (method === 'POST' && p === '/otp/request') {
      const b = await readBody(req);
      if (typeof b.email !== 'string' || !b.email) throw new ApiError(400, 'invalid_email');
      requestOtp(db, b.email);
      return send(res, 200, { sent: true });
    }
    if (method === 'POST' && p === '/otp/verify') {
      const b = await readBody(req);
      return send(res, 200, { token: verifyOtp(db, b.email, b.code) });
    }

    if (method === 'GET' && p === '/categories') return send(res, 200, { items: listCategories(db) });

    if (method === 'GET' && p === '/products') {
      const search = q.get('q') ?? '';
      if (search && isOn('MODE-slow-search')) await delay(slowMs()); // SEEDED MODE MODE-slow-search: a normal answer, just late
      const r = listProducts(db, {
        category: q.get('category') ?? undefined,
        q: search || undefined,
        inStockOnly: q.get('inStockOnly') === 'true',
        minPriceCents: int(q.get('minPriceCents')),
        maxPriceCents: int(q.get('maxPriceCents')),
        page: Math.max(1, int(q.get('page')) ?? 1),
        pageSize: Math.min(100, Math.max(1, int(q.get('pageSize')) ?? 10)),
      }, isOn);
      return send(res, 200, r);
    }
    const pm = p.match(/^\/products\/([^/]+)$/);
    if (method === 'GET' && pm) return send(res, 200, requireProduct(db, decodeURIComponent(pm[1])));

    if (method === 'GET' && p === '/cart') {
      const user = auth(req);
      return send(res, 200, { cart: buildCart(db, user.id) });
    }
    if (method === 'POST' && p === '/cart/items') {
      const user = auth(req);
      const b = await readBody(req);
      return send(res, 200, { cart: addItem(db, user.id, b.productId, b.qty) });
    }
    const cm = p.match(/^\/cart\/items\/([^/]+)$/);
    if (method === 'DELETE' && cm) {
      const user = auth(req);
      return send(res, 200, { cart: removeItem(db, user.id, decodeURIComponent(cm[1])) });
    }
    if (method === 'POST' && p === '/cart/campaign') {
      const user = auth(req);
      const b = await readBody(req);
      return send(res, 200, { cart: applyCampaign(db, user.id, b.code) });
    }

    if (method === 'POST' && p === '/admin/flags') {
      const b = await readBody(req);
      const on = Array.isArray(b.on) ? (b.on as string[]) : [];
      const off = Array.isArray(b.off) ? (b.off as string[]) : [];
      return send(res, 200, { flags: setFlags(on, off) });
    }
    if (method === 'GET' && p === '/admin/config') return send(res, 200, { ...cfg });
    if (method === 'POST' && p === '/admin/config') {
      const b = await readBody(req);
      if (b.paymentUrl !== undefined) {
        if (typeof b.paymentUrl !== 'string' || !/^https?:\/\//.test(b.paymentUrl)) throw new ApiError(400, 'bad_request');
        cfg.paymentUrl = b.paymentUrl;
      }
      if (b.paymentClientTimeoutMs !== undefined) {
        if (!Number.isInteger(b.paymentClientTimeoutMs) || (b.paymentClientTimeoutMs as number) <= 0) throw new ApiError(400, 'bad_request');
        cfg.paymentClientTimeoutMs = b.paymentClientTimeoutMs as number;
      }
      if (b.sellersUrl !== undefined) {
        if (typeof b.sellersUrl !== 'string' || !/^https?:\/\//.test(b.sellersUrl)) throw new ApiError(400, 'bad_request');
        cfg.sellersUrl = b.sellersUrl;
      }
      if (b.shippingUrl !== undefined) {
        if (typeof b.shippingUrl !== 'string' || !/^https?:\/\//.test(b.shippingUrl)) throw new ApiError(400, 'bad_request');
        cfg.shippingUrl = b.shippingUrl;
      }
      if (b.shippingClientTimeoutMs !== undefined) {
        if (!Number.isInteger(b.shippingClientTimeoutMs) || (b.shippingClientTimeoutMs as number) <= 0) throw new ApiError(400, 'bad_request');
        cfg.shippingClientTimeoutMs = b.shippingClientTimeoutMs as number;
      }
      return send(res, 200, { ok: true });
    }
    if (method === 'POST' && p === '/admin/sync') {
      // catalog sync: imports the third-party sellers feed (refused feeds answer 409/502)
      return send(res, 200, await syncCatalog(db, cfg));
    }
    if (method === 'POST' && p === '/checkout') {
      const user = auth(req);
      const b = await readBody(req);
      return send(res, 200, { order: await checkout(db, user.id, b.paymentMethod, cfg) });
    }
    const om = p.match(/^\/orders\/([^/]+)$/);
    if (method === 'GET' && om) {
      const user = auth(req);
      const key = decodeURIComponent(om[1]);
      if (!/^o-\d+$/.test(key)) throw new ApiError(404, 'not_found');
      return send(res, 200, await getOrder(db, user.id, Number(key.slice(2)), cfg));
    }
    if (method === 'POST' && p === '/webhooks/payment') {
      const b = await readBody(req);
      const r = handlePaymentWebhook(db, b.eventId, b.orderId, b.amountCents);
      if (r.ship) await createShipment(db, r.orderId, cfg);
      return send(res, 200, { ok: true });
    }
    if (method === 'GET' && p === '/admin/mailbox') return send(res, 200, { items: listOtps(db, q.get('email') ?? undefined) });
    if (method === 'POST' && p === '/admin/reset') {
      resetDb(db);
      loadFromScenario(); // flags go back to the scenario defaults
      return send(res, 200, { reset: true });
    }
    if (method === 'POST' && p === '/admin/price') {
      const b = await readBody(req);
      if (typeof b.productId !== 'string' || !Number.isInteger(b.priceCents) || (b.priceCents as number) < 0)
        throw new ApiError(400, 'bad_request');
      updateProductPrice(db, b.productId, b.priceCents as number);
      return send(res, 200, { ok: true });
    }
    if (method === 'GET' && p === '/flags') return send(res, 200, { flags: getAll() });
    if (method === 'GET' && p === '/admin/state') return send(res, 200, { flags: getAll(), scenario: readState().scenario });

    throw new ApiError(404, 'not_found');
  } catch (e) {
    if (e instanceof ApiError) return send(res, e.status, { error: e.code, ...e.extra });
    send(res, 500, { error: 'server_error' });
  }
});

server.keepAliveTimeout = 60_000; // test drivers (undici fetch pools) reuse sockets across spec runs; closing them after the 5 s default races into ECONNRESET
server.listen(port, '127.0.0.1', () => {
  console.log(`be listening on http://127.0.0.1:${port} (db: ${dbFile()})`);
});
