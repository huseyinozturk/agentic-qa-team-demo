// ClearLedger Playwright helpers. The runner injects test-account credentials
// only into the runner jail under QA_ACTOR_<NAME>_USER / QA_ACTOR_<NAME>_SECRET;
// spec files never read those variables directly.
import { expect, type Page } from '@playwright/test';

export const API_URL = (process.env.API_URL ?? 'http://127.0.0.1:3100').replace(/\/+$/, '');
export const WEB_URL = (process.env.WEB_URL ?? 'http://127.0.0.1:3100').replace(/\/+$/, '');

export type ClearLedgerResponse = { status: number; body: any };

function actorCredentials(actor: string): { email: string; password: string } {
  const segment = actor.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  const userVar = `QA_ACTOR_${segment}_USER`;
  const secretVar = `QA_ACTOR_${segment}_SECRET`;
  const email = process.env[userVar];
  const password = process.env[secretVar];
  if (!email || !password) {
    throw new Error(
      `ClearLedger helper needs runner-injected test credentials for actor "${actor}" (${userVar} and ${secretVar} are missing)`,
    );
  }
  return { email, password };
}

// Call the ClearLedger API directly. Every status is returned, never thrown,
// so a spec checks a refusal (for example 400 or 409) like any other answer.
export async function apiCall(
  method: string,
  route: string,
  opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<ClearLedgerResponse> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${API_URL}${route}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await response.text();
  let body: unknown = text;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  } else {
    body = null;
  }
  return { status: response.status, body };
}

// Sign in as a seeded actor through POST /api/auth/login and return the bearer token.
export async function apiSignInAs(actor: string): Promise<string> {
  const { email, password } = actorCredentials(actor);
  const response = await apiCall('POST', '/api/auth/login', { body: { email, password } });
  if (response.status !== 200 || typeof response.body?.token !== 'string') {
    throw new Error(`apiSignInAs("${actor}") failed: POST /api/auth/login answered HTTP ${response.status}`);
  }
  return response.body.token;
}

// Sign in through the ClearLedger sign-in screen and wait for the application shell.
export async function signInAs(page: Page, actor: string): Promise<void> {
  const { email, password } = actorCredentials(actor);
  await page.goto(`${WEB_URL}/`);
  const form = page.locator('#login-form');
  await form.getByLabel('Work email').fill(email);
  await form.getByLabel('Password').fill(password);
  await form.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByTestId('app-shell')).toBeVisible();
}
