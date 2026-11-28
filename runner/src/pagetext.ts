// `cli.ts page-text <route>`: open one web app page read-only and print what a user
// sees there (the visible text) and the test ids the page carries. It tells a
// missing test id (the element is on the page, only its id is not) from a missing
// feature (the content is not on the page at all). It never clicks, types or
// signs in, and it only opens the local web app.
// the same address the web runner gives Playwright (runner/src/webrun.ts)
const webUrl = () => `http://127.0.0.1:${process.env.WEB_PORT ?? '5173'}`;

export function routeUrl(route: string): string | null {
  // a hash route of the app: '/product/p-1003', '#/product/p-1003' or '/'
  const r = route.trim().replace(/^#/, '');
  if (!r.startsWith('/') || r.startsWith('//') || /\s/.test(r)) return null;
  return `${webUrl()}/#${r}`;
}

export type PageText = { url: string; text: string; testIds: string[] };

export async function pageText(route: string): Promise<PageText> {
  const url = routeUrl(route);
  if (!url) throw new Error(`not an app route: ${route} (give the part after #, for example /product/p-1003)`);
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 20_000 });
    await page.waitForTimeout(500); // the screens fetch after the first render
    const text = await page.locator('body').innerText();
    const testIds = await page.$$eval('[data-testid]', (els) => [...new Set(els.map((e) => e.getAttribute('data-testid') ?? ''))].sort());
    return { url, text: text.replace(/\n{3,}/g, '\n\n').trim(), testIds };
  } finally {
    await browser.close();
  }
}

export function formatPageText(p: PageText): string {
  return [`page: ${p.url}`, '', '== visible text', p.text || '(none)', '', '== test ids on the page', p.testIds.join('\n') || '(none)'].join('\n');
}
