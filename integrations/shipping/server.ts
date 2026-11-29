// The shipping carrier mock: a separate HTTP service with switchable failure
// modes. Plain Node http on 127.0.0.1:$PORT (default 4023), state in memory.
// Nothing moves by itself or by the clock: only POST /admin/advance moves
// shipments one scan forward.
//   SHIPPING_HOLD_MS (default 10000)  how long `create-timeout` holds POST /shipments before 504
// Modes: none, delayed-scans, lost-package, tracking-regression, address-rejected, create-timeout, outage.
import http from 'node:http';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export type ShipConfig = { holdMs: number };

export const MODES = ['none', 'delayed-scans', 'lost-package', 'tracking-regression', 'address-rejected', 'create-timeout', 'outage'];

type Shipment = {
  trackingCode: string;
  orderId: string;
  status: string;
  events: { at: string; status: string }[];
};

export function createShippingService(cfg: ShipConfig): http.Server {
  let mode = 'none';
  const boot = crypto.randomBytes(2).toString('hex'); // a random part per process start
  let counter = 0;
  const byOrder = new Map<string, Shipment>();
  const byCode = new Map<string, Shipment>();

  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const readBody = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
    } catch {
      return {};
    }
  };

  // One scan forward. Returns true when the shipment's status changed.
  const scan = (sh: Shipment): boolean => {
    const set = (status: string) => {
      sh.status = status;
      sh.events.push({ at: new Date().toISOString(), status });
    };
    if (mode === 'delayed-scans') return false; // the package never moves
    if (mode === 'lost-package') {
      if (sh.status === 'created') { set('in_transit'); return true; }
      if (sh.status === 'in_transit') { set('lost'); return true; }
      return false; // delivered and lost are final
    }
    if (mode === 'tracking-regression') {
      if (sh.status === 'created') { set('in_transit'); return true; }
      if (sh.status === 'in_transit') { set('created'); return true; } // the status goes backwards
      return false;
    }
    // mode none (and creation modes): created -> in_transit -> delivered
    if (sh.status === 'created') { set('in_transit'); return true; }
    if (sh.status === 'in_transit') { set('delivered'); return true; }
    return false; // delivered and lost are final
  };

  return http.createServer(async (req, res) => {
    try {
      const p = (req.url ?? '/').split('?')[0];
      const method = req.method ?? 'GET';

      if (method === 'GET' && p === '/health') return send(res, 200, { ok: true }); // also in outage
      if (method === 'GET' && p === '/admin/state') return send(res, 200, { mode, shipments: byOrder.size });

      if (method === 'POST' && p === '/admin/mode') {
        const b = await readBody(req);
        if (typeof b.mode !== 'string' || !MODES.includes(b.mode)) return send(res, 400, { error: 'unknown_mode' });
        mode = b.mode;
        return send(res, 200, { mode });
      }
      // forget the shipments, keep the mode: after a backend reset the order ids
      // start again, and an old shipment must not answer for a new order
      if (method === 'POST' && p === '/admin/clear') {
        byOrder.clear();
        byCode.clear();
        return send(res, 200, { mode });
      }
      if (method === 'POST' && p === '/admin/reset') {
        mode = 'none';
        byOrder.clear();
        byCode.clear();
        counter = 0; // restart the tracking counter
        return send(res, 200, { mode });
      }
      // the admin control plane (state/mode/reset) and health answer even in an
      // outage, otherwise the mode could never be switched back
      if (mode === 'outage') {
        if (method === 'POST' && p === '/admin/advance') return send(res, 503, { error: 'unavailable' });
        return send(res, 503, { error: 'unavailable' });
      }
      if (method === 'POST' && p === '/admin/advance') {
        let advanced = 0;
        for (const sh of byOrder.values()) if (scan(sh)) advanced += 1;
        return send(res, 200, { advanced });
      }

      if (method === 'POST' && p === '/shipments') {
        const b = await readBody(req);
        if (typeof b.orderId !== 'string' || !b.orderId) return send(res, 400, { error: 'bad_request' });
        if (mode === 'address-rejected') return send(res, 422, { error: 'address_rejected' });
        if (mode === 'create-timeout') {
          await delay(cfg.holdMs);
          return send(res, 504, { error: 'timeout' });
        }
        // idempotent per order: the same order gets the same shipment
        const existing = byOrder.get(b.orderId);
        if (existing) return send(res, 200, { trackingCode: existing.trackingCode, status: existing.status });
        const sh: Shipment = {
          trackingCode: `TRK-${boot}-${++counter}`,
          orderId: b.orderId,
          status: 'created',
          events: [{ at: new Date().toISOString(), status: 'created' }],
        };
        byOrder.set(b.orderId, sh);
        byCode.set(sh.trackingCode, sh);
        return send(res, 200, { trackingCode: sh.trackingCode, status: sh.status });
      }

      const m = p.match(/^\/shipments\/([^/]+)$/);
      if (method === 'GET' && m) {
        const sh = byCode.get(decodeURIComponent(m[1]));
        if (!sh) return send(res, 404, { error: 'not_found' });
        return send(res, 200, { trackingCode: sh.trackingCode, orderId: sh.orderId, status: sh.status, events: sh.events });
      }

      return send(res, 404, { error: 'not_found' });
    } catch {
      send(res, 500, { error: 'server_error' });
    }
  });
}

// Run directly: read the environment and listen.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4023);
  const srv = createShippingService({ holdMs: Number(process.env.SHIPPING_HOLD_MS ?? 10000) });
  srv.keepAliveTimeout = 60_000; // same keep-alive fix as the other services: pooled fetch clients reuse sockets between runs
  srv.listen(port, '127.0.0.1', () => {
    console.log(`shipping listening on http://127.0.0.1:${port}`);
  });
}
