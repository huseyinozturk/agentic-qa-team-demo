// Suggests a failure class from an error message. A human confirms it (see docs/design.md).
// Playwright rules first (they are the most specific), then the Maestro rules.
import type { FailureClass } from './lib.ts';

export type Hints = { backendOtpDelayMs?: number };

export function classify(error: string, hints: Hints = {}): FailureClass {
  // Playwright: the browser could not start at all
  if (/browserType\.launch|Executable doesn't exist|playwright driver failed/i.test(error)) return 'driver';
  // Playwright: the web app or a service was not reachable
  if (/net::ERR_CONNECTION_REFUSED|net::ERR_NAME_NOT_RESOLVED/i.test(error)) return 'env';
  // Playwright: a click/fill waited for an element that never appeared
  if (/element\(s\) not found/i.test(error) || /locator\.\w+: Test timeout/i.test(error)) return 'selector';
  // Playwright: an assertion on a value that was wrong
  if (/Expected/.test(error) && /Received/.test(error)) return 'app';
  // the Maestro rules (unchanged)
  if (/driver|did not start|device (is )?(offline|not found)|UiAutomator|XCTest|simulator (is )?not booted/i.test(error)) return 'driver';
  if (/ECONNREFUSED|ETIMEDOUT|backend unreachable|network request failed/i.test(error)) return 'env';
  if (hints.backendOtpDelayMs && /otp/i.test(error)) return 'env';
  if (/Unknown command|Invalid flow|YAML|syntax error|variable .* (is )?not defined/i.test(error)) return 'test';
  if (/Element not found|No (visible )?elements? (found )?matching|Id matching regex/i.test(error)) return 'selector';
  if (/Assertion|expected|but found|is false/i.test(error)) return 'app';
  return 'test';
}
