import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeUrl, formatPageText } from '../src/pagetext.ts';

test('page-text: only a route of the local web app is opened', () => {
  assert.equal(routeUrl('/product/p-1003'), 'http://127.0.0.1:5173/#/product/p-1003');
  assert.equal(routeUrl('#/cart'), 'http://127.0.0.1:5173/#/cart');
  assert.equal(routeUrl('/'), 'http://127.0.0.1:5173/#/');
  for (const bad of ['http://example.com', '//example.com/x', 'product/p-1', '/a b', '']) assert.equal(routeUrl(bad), null, bad);
});

test('page-text: the output names the page, the visible text and the test ids', () => {
  const out = formatPageText({ url: 'u', text: 'Desk Lamp\nArticulated desk lamp', testIds: ['product-name-text'] });
  assert.match(out, /^page: u\n\n== visible text\nDesk Lamp\nArticulated desk lamp\n\n== test ids on the page\nproduct-name-text$/);
  assert.match(formatPageText({ url: 'u', text: '', testIds: [] }), /== visible text\n\(none\)[\s\S]*== test ids on the page\n\(none\)/);
});
