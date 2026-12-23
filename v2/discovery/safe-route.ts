// One spelling for an address, wherever it comes from (real, Phase 3 of
// docs/adr/startup-onboarding-roadmap.md): a crawled route, a path in an API
// description and a path in a document compare as equal text.
import { safePagePath } from '../visual-page-text.ts';
import { routeTemplate } from './routes.ts';

/**
 * A route somebody else chose, cleaned like any path in a report. A segment that
 * only looks like a key is shown as a record, so the route keeps its shape.
 */
export function safeRoute(raw: string): string {
  const [pathname, hash] = [raw.split('#')[0]!, raw.includes('#') ? raw.slice(raw.indexOf('#') + 1) : null];
  const part = (value: string): string => {
    const cleaned = safePagePath(value).split('/').map((segment) => (segment.includes('[REDACTED:') ? ':id' : segment)).join('/');
    return cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
  };
  return hash === null ? part(pathname) : `${part(pathname)}#${part(hash)}`;
}

/** A segment with a parameter as people write it: `{orderId}`, `:orderId`, `<id>`, `[id]`, `{id}.json`. */
const PARAMETER_RE = /^(?::[A-Za-z_]|<|\[)|\{/;

/** The route of a path in a document or an API description, spelled like a crawled one: `/orders/{id}/` is `/orders/:id`. */
export function describedRoute(path: string): string {
  const [pathname, hash] = [path.split('#')[0]!, /#!?(\/.*)$/.exec(path)?.[1]];
  const part = (value: string): string => routeTemplate(value.split('/').map((segment) => (PARAMETER_RE.test(segment) ? ':id' : segment)).join('/'));
  return safeRoute(hash === undefined || part(hash) === '/' ? part(pathname) : `${part(pathname)}#${part(hash)}`);
}
