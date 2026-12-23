import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUTH_SESSION_KEY, TOKEN_STORAGE_KEY } from '../constants';
import { AUTH_MAX_AGE_MS, clearLegacyAuth, consumeAuthCallback, readStoredTokens } from '../utils/oauth';
import { isTokenValid } from '../utils/helpers';
import { getAllOrderData, normalizeOrders, normalizeTokens, refreshAccessToken, SessionRejectedError } from '../services/tesla';

function storage(values: Record<string, string> = {}) {
  const data = new Map(Object.entries(values));
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };
}
const now = 1_000_000;
const pending = { state: 'expected-state', codeVerifier: 'a'.repeat(43), redirectUri: 'https://app.example/auth/callback', createdAt: now };
function callbackSetup(overrides = {}) {
  const session = storage({ [AUTH_SESSION_KEY]: JSON.stringify({ ...pending, ...overrides }) });
  const urls: string[] = [];
  return { session, urls, consume: (query: string, path = '/auth/callback', time = now) => consumeAuthCallback(`https://app.example${path}${query}`, session, url => urls.push(url), time) };
}

test('valid callback is consumed once and authorization URL is cleared', () => {
  const { session, urls, consume } = callbackSetup();
  assert.deepEqual(consume('?code=one-time-code&state=expected-state'), { code: 'one-time-code', codeVerifier: pending.codeVerifier });
  assert.equal(session.getItem(AUTH_SESSION_KEY), null);
  assert.deepEqual(urls, ['/']);
  assert.throws(() => consume('?code=one-time-code&state=expected-state'), /missing or invalid/);
});

test('state mismatch, expired session and malformed callbacks clear sensitive state before rejection', () => {
  for (const entry of [
    { query: '?code=x&state=wrong', pattern: /verification failed/ },
    { query: '?code=x&state=expected-state', time: now + AUTH_MAX_AGE_MS + 1, pattern: /expired/ },
    { query: '?code=x&state=expected-state', time: now - 1, pattern: /expired/ },
    { query: '?state=expected-state', pattern: /authorization code/ },
    { query: '?code=x&state=expected-state&state=expected-state', pattern: /verification failed/ },
    { query: '?code=x&code=y&state=expected-state', pattern: /authorization code/ },
    { query: '?code=x&state=expected-state', path: '/', pattern: /unexpected page/ },
  ]) {
    const { session, urls, consume } = callbackSetup();
    assert.throws(() => consume(entry.query, entry.path, entry.time), entry.pattern);
    assert.equal(session.getItem(AUTH_SESSION_KEY), null);
    assert.deepEqual(urls, ['/']);
  }
});

test('authorization rejection is explicit without reflecting provider-supplied text', () => {
  const { consume } = callbackSetup();
  assert.throws(() => consume('?error=access_denied&error_description=sensitive&state=expected-state'), error => {
    assert.match((error as Error).message, /cancelled or permission was declined/);
    assert.doesNotMatch((error as Error).message, /sensitive/);
    return true;
  });
});

test('callback must match the saved origin and malformed storage is rejected', () => {
  assert.throws(() => callbackSetup({ redirectUri: 'https://other.example/auth/callback' }).consume('?code=x&state=expected-state'), /missing or invalid/);
  const malformed = storage({ [AUTH_SESSION_KEY]: '{invalid' });
  assert.throws(() => consumeAuthCallback('https://app.example/auth/callback?code=x&state=expected-state', malformed, () => {}, now), /missing or invalid/);
  assert.equal(malformed.getItem(AUTH_SESSION_KEY), null);
});

test('ordinary page load does not consume pending authorization', () => {
  const { session, consume, urls } = callbackSetup();
  assert.equal(consume('', '/'), null);
  assert.notEqual(session.getItem(AUTH_SESSION_KEY), null);
  assert.deepEqual(urls, []);
});

test('callback URL is cleaned even when browser session storage is unavailable', () => {
  const urls: string[] = [];
  const unavailable = { ...storage(), getItem: () => { throw new Error('Storage disabled'); } };
  assert.throws(() => consumeAuthCallback('https://app.example/auth/callback?code=secret&state=expected-state', unavailable, url => urls.push(url), now), /Storage disabled/);
  assert.deepEqual(urls, ['/']);
});

test('opaque tokens use reported lifetime and a one-minute expiry buffer', () => {
  const tokens = normalizeTokens({ access_token: 'opaque-access', refresh_token: 'refresh', expires_in: 120 }, undefined, now);
  assert.equal(tokens.expires_at, now + 120_000);
  assert.equal(isTokenValid(tokens, now), true);
  assert.equal(isTokenValid(tokens, now + 60_000), false);
  assert.throws(() => normalizeTokens({ access_token: 'opaque-access', refresh_token: 'refresh', expires_in: -1 }), /incomplete session/);
});

test('legacy sessions are discarded without removing theme, order history or checklist', () => {
  const local = storage({ 'tesla-tokens': 'old-token', theme: 'dark', 'tesla-order-history': 'history', checklist: 'progress' });
  const session = storage({ 'tesla-auth-state': 'old-state', 'tesla-code-verifier': 'old-verifier' });
  clearLegacyAuth(local, session);
  assert.equal(local.getItem('tesla-tokens'), null);
  assert.equal(session.getItem('tesla-auth-state'), null);
  assert.equal(session.getItem('tesla-code-verifier'), null);
  assert.equal(local.getItem('theme'), 'dark');
  assert.equal(local.getItem('tesla-order-history'), 'history');
  assert.equal(local.getItem('checklist'), 'progress');
  local.setItem(TOKEN_STORAGE_KEY, '{bad');
  assert.equal(readStoredTokens(local), null);
  assert.equal(local.getItem(TOKEN_STORAGE_KEY), null);
});

test('concurrent refreshes rotate one token once and retain old refresh token if omitted', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let finish: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  globalThis.fetch = async (_url, init) => {
    calls++;
    assert.equal(JSON.parse(init.body as string).grant_type, 'refresh_token');
    await ready;
    return new Response(JSON.stringify({ access_token: 'rotated-access', expires_in: 300 }), { status: 200 });
  };
  try {
    const first = refreshAccessToken('same-refresh');
    const second = refreshAccessToken('same-refresh');
    assert.equal(first, second);
    finish();
    const [one, two] = await Promise.all([first, second]);
    assert.equal(calls, 1);
    assert.equal(one.refresh_token, 'same-refresh');
    assert.equal(one, two);
  } finally { globalThis.fetch = originalFetch; }
});

test('orders use only the same-origin fixed action and explicitly lack delivery task details', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, '/api/auth');
    assert.deepEqual(JSON.parse(init.body as string), { action: 'orders', accessToken: 'access' });
    return new Response(JSON.stringify({ response: [{ referenceNumber: 'RN123', orderStatus: 'BOOKED', modelCode: 'm3', vin: null }] }));
  };
  try {
    const result = await getAllOrderData('access');
    assert.equal(result[0].order.orderStatus, 'BOOKED');
    assert.equal(result[0].order.modelCode, 'm3');
    assert.equal(result[0].detailsUnavailable, true);
    assert.deepEqual(result[0].details.tasks, {});
    assert.equal(result[0].order.vin, undefined);
    assert.throws(() => normalizeOrders({ response: [{ referenceNumber: {} }] }), /incomplete order/);
    assert.throws(() => normalizeOrders({ response: {} }), /unexpected order/);
  } finally { globalThis.fetch = originalFetch; }
});

test('rejected refresh token is a terminal session error and is not cached', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  };
  try {
    await assert.rejects(refreshAccessToken('revoked-refresh'), SessionRejectedError);
    await assert.rejects(refreshAccessToken('revoked-refresh'), SessionRejectedError);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test('registration and region failures are actionable without ending the user session', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const [status, code, pattern] of [
      [502, 'registration_failed', /finish registering this application/],
      [421, 'incorrect_region', /different region/],
      [402, 'payment_required', /billing update/],
      [429, 'rate_limited', /temporarily limiting/],
    ] as const) {
      globalThis.fetch = async () => Response.json({ error: code, error_description: 'provider-private-data' }, { status });
      await assert.rejects(getAllOrderData('access'), error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, pattern);
        assert.ok(!(error instanceof SessionRejectedError));
        assert.doesNotMatch(error.message, /provider-private-data/);
        return true;
      });
    }
  } finally { globalThis.fetch = originalFetch; }
});
