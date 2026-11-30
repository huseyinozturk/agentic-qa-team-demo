// case: signin-001
// tickets: [TM-101]
// name: Sign in with a one-time code
// tags: [regression]
import { test, expect } from '@playwright/test';
import { uniqueEmail, signIn } from './support.ts';

test('sign in with a new e-mail and the code sent to it', async ({ page }) => {
  const email = uniqueEmail('signin');
  await signIn(page, email);
  await expect(page.getByTestId('signed-in-email-text')).toHaveText(email);
});

test('a wrong code shows the sign-in error', async ({ page }) => {
  const email = uniqueEmail('signin');
  await page.goto('/#/signin');
  await page.getByTestId('email-input').fill(email);
  await page.getByTestId('send-code-button').click();
  await page.getByTestId('code-input').fill('000000');
  await page.getByTestId('verify-code-button').click();
  await expect(page.getByTestId('signin-error-text')).toHaveText('Invalid code');
});
