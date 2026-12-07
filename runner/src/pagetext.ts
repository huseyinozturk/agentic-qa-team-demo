// `cli.ts page-text <route>`: open one web app page and print what a user
// sees there (the visible text) and the test ids the page carries. It tells a
// missing test id (the element is on the page, only its id is not) from a missing
// feature (the content is not on the page at all). It never clicks or types, and
// it only opens the local web app.
//   --signed-in  open the route as a new customer
//   --order      no route: a new customer buys one Desk Lamp; open that order
// Both make their data through the API; the runner's reset before each spec
// removes it.
// the same address the web runner gives Playwright (runner/src/webrun.ts)
const webUrl = () => (process.env.WEB_URL ?? `http://127.0.0.1:${process.env.WEB_PORT ?? '5173'}`).replace(/\/+$/, '');
const apiUrl = () => (process.env.API_URL ?? `http://127.0.0.1:${process.env.BE_PORT ?? '4010'}`).replace(/\/+$/, '');

async function post(route: string, body: unknown, token?: string): Promise<Record<string, any>> {
  const res = await fetch(apiUrl() + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`POST ${route} answered HTTP ${res.status}`);
  return (await res.json()) as Record<string, any>;
}

export type Customer = { email: string; token: string };
export async function newCustomer(): Promise<Customer> {
  const email = `page-text-${Date.now()}-${Math.random().toString(16).slice(2, 8)}@example.test`;
  await post('/otp/request', { email });
  const mail = await fetch(`${apiUrl()}/admin/mailbox?email=${encodeURIComponent(email)}`, { signal: AbortSignal.timeout(10_000) });
  if (!mail.ok) throw new Error(`GET /admin/mailbox answered HTTP ${mail.status}`);
  const code = ((await mail.json()) as { items: { code: string }[] }).items[0]?.code;
  if (!code) throw new Error('mailbox did not contain an OTP');
  return { email, token: String((await post('/otp/verify', { email, code })).token) };
}
export async function newOrder(c: Customer): Promise<string> {
  await post('/cart/items', { productId: 'p-1003', qty: 1 }, c.token);
  return String((await post('/checkout', { paymentMethod: 'card' }, c.token)).order.id);
}

// what the arguments ask for: a route, and who opens it
export type PageRequest = { route: string | null; signedIn: boolean; order: boolean };
export function parseArgs(args: string[]): PageRequest | null {
  const routes = args.filter((a) => !a.startsWith('--'));
  const flags = args.filter((a) => a.startsWith('--'));
  if (flags.some((f) => f !== '--signed-in' && f !== '--order')) return null;
  const order = flags.includes('--order');
  if (routes.length !== (order ? 0 : 1)) return null;
  return { route: routes[0] ?? null, signedIn: order || flags.includes('--signed-in'), order };
}

export function routeUrl(route: string): string | null {
  // a hash route of the app: '/product/p-1003', '#/product/p-1003' or '/'
  const r = route.trim().replace(/^#/, '');
  if (!r.startsWith('/') || r.startsWith('//') || /\s/.test(r)) return null;
  return `${webUrl()}/#${r}`;
}

export type PageText = { url: string; text: string; testIds: string[]; as?: string };

export async function pageText(req: PageRequest): Promise<PageText> {
  const bad = () => new Error(`not an app route: ${req.route} (give the part after #, for example /product/p-1003)`);
  if (req.route !== null && !routeUrl(req.route)) throw bad(); // before any data is made
  const customer = req.signedIn ? await newCustomer() : null;
  const url = routeUrl(req.order && customer ? `/order/${await newOrder(customer)}` : (req.route ?? ''));
  if (!url) throw bad();
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    // the app keeps its session in these two keys (web/src/App.tsx)
    if (customer)
      await page.addInitScript((c: { email: string; token: string }) => {
        const s = (globalThis as any).localStorage;
        s.setItem('tm-token', c.token);
        s.setItem('tm-email', c.email);
      }, customer);
    await page.goto(url, { waitUntil: 'networkidle', timeout: 20_000 });
    await page.waitForTimeout(500); // the screens fetch after the first render
    const text = await page.locator('body').innerText();
    const testIds = await page.$$eval('[data-testid]', (els) => [...new Set(els.map((e) => e.getAttribute('data-testid') ?? ''))].sort());
    const as = req.order ? 'a new customer, on an order just made' : customer ? 'a new customer' : 'signed out';
    return { url, text: text.replace(/\n{3,}/g, '\n\n').trim(), testIds, as };
  } finally {
    await browser.close();
  }
}

export function formatPageText(p: PageText): string {
  const signInScreen = p.testIds.includes('email-input') && !/#\/signin$/.test(p.url);
  return [
    `page: ${p.url}${p.as ? ` (${p.as})` : ''}`,
    ...(signInScreen ? ['', 'NOTE: this is the sign-in screen, not the page you asked for. It is no evidence about that page: use --signed-in, or --order for an order page.'] : []),
    '', '== visible text', p.text || '(none)',
    '', '== test ids on the page', p.testIds.join('\n') || '(none)',
  ].join('\n');
}
