import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeUrl, formatPageText, parseArgs } from '../src/pagetext.ts';

test('page-text: only a route of the local web app is opened', () => {
  assert.equal(routeUrl('/product/p-1003'), 'http://127.0.0.1:5173/#/product/p-1003');
  assert.equal(routeUrl('#/cart'), 'http://127.0.0.1:5173/#/cart');
  assert.equal(routeUrl('/'), 'http://127.0.0.1:5173/#/');
  for (const bad of ['http://example.com', '//example.com/x', 'product/p-1', '/a b', '']) assert.equal(routeUrl(bad), null, bad);
});

test('page-text: the arguments are one route, or --order without a route', () => {
  assert.deepEqual(parseArgs(['/cart']), { route: '/cart', signedIn: false, order: false });
  assert.deepEqual(parseArgs(['/cart', '--signed-in']), { route: '/cart', signedIn: true, order: false });
  assert.deepEqual(parseArgs(['--order']), { route: null, signedIn: true, order: true });
  for (const bad of [[], ['--signed-in'], ['/cart', '--order'], ['/cart', '/x'], ['/cart', '--other']]) assert.equal(parseArgs(bad), null, bad.join(' '));
});

test('page-text: the sign-in screen in place of another page is called out', () => {
  const p = (url: string, testIds: string[]) => formatPageText({ url, text: 'Sign in', testIds, as: 'signed out' });
  assert.match(p('http://127.0.0.1:5173/#/order/o-1', ['email-input']), /^page: http:\/\/127\.0\.0\.1:5173\/#\/order\/o-1 \(signed out\)\n\nNOTE: this is the sign-in screen/);
  assert.doesNotMatch(p('http://127.0.0.1:5173/#/signin', ['email-input']), /NOTE/);
  assert.doesNotMatch(p('http://127.0.0.1:5173/#/order/o-1', ['order-status-text']), /NOTE/);
});

test('page-text: the output names the page, the visible text and the test ids', () => {
  const out = formatPageText({ url: 'u', text: 'Desk Lamp\nArticulated desk lamp', testIds: ['product-name-text'] });
  assert.match(out, /^page: u\n\n== visible text\nDesk Lamp\nArticulated desk lamp\n\n== test ids on the page\nproduct-name-text$/);
  assert.match(formatPageText({ url: 'u', text: '', testIds: [] }), /== visible text\n\(none\)[\s\S]*== test ids on the page\n\(none\)/);
});
