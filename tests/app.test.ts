import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement, StrictMode } from 'react';
import { JSDOM } from 'jsdom';
import { AUTH_SESSION_KEY, TOKEN_STORAGE_KEY } from '../constants';

// Real React effect replay exercises one-use authorization codes across StrictMode.
test('StrictMode callback exchanges once, cleans the URL, and loads Fleet order summaries', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'https://app.example/auth/callback?code=test-code&state=test-state',
    pretendToBeVisual: true,
  });
  const previous = new Map<string, PropertyDescriptor | undefined>();
  const install = (key: string, value: unknown) => {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  };
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node', 'localStorage', 'sessionStorage']) {
    install(key, dom.window[key]);
  }
  install('getComputedStyle', dom.window.getComputedStyle.bind(dom.window));
  install('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }),
  });
  dom.window.sessionStorage.setItem(AUTH_SESSION_KEY, JSON.stringify({
    state: 'test-state', codeVerifier: 'v'.repeat(43),
    redirectUri: 'https://app.example/auth/callback', createdAt: Date.now(),
  }));
  const calls: Array<{ url: string; body: Record<string, string> }> = [];
  install('fetch', async (url: string, options: RequestInit) => {
    const body = JSON.parse(options.body as string);
    calls.push({ url, body });
    assert.equal(url, '/api/auth');
    if (body.grant_type === 'authorization_code') {
      assert.equal(body.code, 'test-code');
      assert.equal(body.codeVerifier, 'v'.repeat(43));
      // URL and pending authorization must already be removed before exchange.
      assert.equal(dom.window.location.href, 'https://app.example/');
      assert.equal(dom.window.sessionStorage.getItem(AUTH_SESSION_KEY), null);
      return new Response(JSON.stringify({ access_token: 'test-access', refresh_token: 'test-refresh', expires_in: 3600 }));
    }
    assert.equal(body.action, 'orders');
    assert.equal(body.accessToken, 'test-access');
    assert.equal(body.targetUrl, undefined);
    return new Response(JSON.stringify({ response: [{
      referenceNumber: 'RN-STRICTMODE', orderStatus: 'BOOKED', modelCode: 'm3',
      vehicleMapId: 12345, countryCode: 'US',
    }] }));
  });
  let root: ReturnType<typeof import('react-dom/client').createRoot> | undefined;
  try {
    const { createRoot } = await import('react-dom/client');
    const { default: App } = await import('../App');
    root = createRoot(dom.window.document.getElementById('root'));
    await act(async () => { root.render(createElement(StrictMode, null, createElement(App))); });

    assert.equal(calls.filter(call => call.body.grant_type === 'authorization_code').length, 1);
    assert.ok(calls.some(call => call.body.action === 'orders'));
    assert.ok(calls.every(call => call.body.grant_type === 'authorization_code' || call.body.action === 'orders'));
    assert.match(dom.window.document.body.textContent, /RN-STRICTMODE/);
    assert.match(dom.window.document.body.textContent, /BOOKED/i);
    assert.ok(dom.window.document.querySelector('[aria-label="Logout"]'));
    const stored = JSON.parse(dom.window.localStorage.getItem(TOKEN_STORAGE_KEY));
    assert.equal(stored.access_token, 'test-access');
    assert.ok(stored.expires_at > Date.now());
    const history = JSON.parse(dom.window.localStorage.getItem('tesla-order-history-RN-STRICTMODE'));
    assert.equal(history[0].data.order.vehicleMapId, 12345);
    assert.equal(history[0].data.detailsUnavailable, true);
    assert.deepEqual(history[0].data.details.tasks, {});
  } finally {
    if (root) await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
