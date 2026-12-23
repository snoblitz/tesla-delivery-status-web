import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { createAuthHandler, getTeslaConfig } from '../api/auth.ts';

const origin = 'https://tesla-delivery-status-web.vercel.app';
const env = {
  TESLA_CLIENT_ID: 'test-client-id',
  TESLA_CLIENT_SECRET: 'test-server-secret',
  TESLA_REDIRECT_URI: `${origin}/auth/callback`,
  TESLA_FLEET_API_BASE_URL: 'https://fleet-api.prd.na.vn.cloud.tesla.com',
  NODE_ENV: 'production',
};
const verifier = 'a'.repeat(43);
const tokens = { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600, scope: 'openid offline_access vehicle_device_data' };
const publicKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'pem', type: 'spki' }).toString();

function fakeFetch(body: unknown = tokens, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  return { fetcher, calls };
}

async function invoke(options: {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  environment?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  chunks?: string[];
  handler?: ReturnType<typeof createAuthHandler>;
  loadPublicKey?: () => Promise<string>;
} = {}) {
  const { fetcher: fallback } = fakeFetch();
  const req = Readable.from(options.chunks || []) as IncomingMessage & { body?: unknown };
  req.method = options.method || 'POST';
  req.headers = { origin, 'content-type': 'application/json', ...options.headers };
  if ('body' in options) req.body = options.body;
  const headers: Record<string, string> = {};
  let output = '';
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string) { headers[name.toLowerCase()] = String(value); return this; },
    end(value: string) { output = value; return this; },
  };
  const handler = options.handler || createAuthHandler(options.environment || env, options.fetcher || fallback, options.loadPublicKey || (async () => publicKey));
  await handler(req, res as unknown as ServerResponse);
  return { status: res.statusCode, headers, body: JSON.parse(output), output };
}

test('public config exposes only browser settings and disables caching', async () => {
  const { fetcher, calls } = fakeFetch();
  const result = await invoke({ method: 'GET', fetcher });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    clientId: env.TESLA_CLIENT_ID, redirectUri: env.TESLA_REDIRECT_URI,
    scope: 'openid offline_access vehicle_device_data',
  });
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['access-control-allow-origin'], undefined);
  assert.ok(!result.output.includes(env.TESLA_CLIENT_SECRET));
  assert.equal(calls.length, 0);
});

test('missing, legacy or unsafe configuration fails closed', async () => {
  const invalid = [
    { TESLA_CLIENT_SECRET: '' }, { TESLA_CLIENT_ID: 'ownerapi' },
    { TESLA_CLIENT_ID: 'replace-with-your-client-id' },
    { TESLA_CLIENT_SECRET: 'replace-with-your-client-secret' },
    { TESLA_FLEET_API_BASE_URL: 'https://example.com' },
    { TESLA_FLEET_API_BASE_URL: 'https://fleet-api.prd.na.vn.cloud.tesla.com.evil.example' },
    { TESLA_REDIRECT_URI: 'http://example.com/auth/callback' },
    { TESLA_REDIRECT_URI: 'https://example.com/auth/callback?code=not-allowed' },
    { TESLA_REDIRECT_URI: 'https://user:password@example.com/auth/callback' },
    { TESLA_REDIRECT_URI: 'https://example.com/different/callback' },
    { TESLA_REDIRECT_URI: 'http://localhost:3000/auth/callback' },
  ];
  for (const values of invalid) {
    const result = await invoke({ method: 'GET', environment: { ...env, ...values } });
    assert.equal(result.status, 503);
    assert.equal(result.body.error, 'configuration_required');
    assert.ok(!result.output.includes(env.TESLA_CLIENT_SECRET));
  }
  assert.equal(getTeslaConfig({ ...env, NODE_ENV: 'development', TESLA_REDIRECT_URI: 'http://localhost:3000/auth/callback' }).origin, 'http://localhost:3000');
});

test('authorization exchange uses registered server credentials and exact callback', async () => {
  const { fetcher, calls } = fakeFetch({ ...tokens, client_secret: 'never-return-this', id_token: 'unused' });
  const result = await invoke({ body: { grant_type: 'authorization_code', code: 'test-code', codeVerifier: verifier }, fetcher });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ...tokens, token_type: 'Bearer' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token');
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(Object.fromEntries(calls[0].init.body as URLSearchParams), {
    grant_type: 'authorization_code', client_id: env.TESLA_CLIENT_ID,
    client_secret: env.TESLA_CLIENT_SECRET, redirect_uri: env.TESLA_REDIRECT_URI,
    audience: env.TESLA_FLEET_API_BASE_URL, code: 'test-code', code_verifier: verifier,
  });
  assert.ok(!result.output.includes('never-return-this'));
});

test('refresh returns the rotated refresh token with documented refresh fields', async () => {
  const { fetcher, calls } = fakeFetch();
  const result = await invoke({ body: { grant_type: 'refresh_token', refresh_token: 'old-refresh' }, fetcher });
  assert.equal(result.status, 200);
  assert.equal(result.body.refresh_token, 'new-refresh');
  assert.deepEqual(Object.fromEntries(calls[0].init.body as URLSearchParams), {
    grant_type: 'refresh_token', client_id: env.TESLA_CLIENT_ID, refresh_token: 'old-refresh',
  });
});

test('orders uses only the configured Fleet API host', async () => {
  const order = { referenceNumber: 'RN123', orderStatus: 'BOOKED', modelCode: 'my' };
  const { fetcher, calls } = fakeFetch({ response: [order], ignored: 'unused' });
  const result = await invoke({ body: { action: 'orders', accessToken: 'test-access' }, fetcher });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { response: [order] });
  assert.equal(calls[0].url, `${env.TESLA_FLEET_API_BASE_URL}/api/1/users/orders`);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(new Headers(calls[0].init.headers).get('Authorization'), 'Bearer test-access');
});

test('untrusted origins, mixed actions, arbitrary URLs and malformed credentials never reach Tesla', async () => {
  const { fetcher, calls } = fakeFetch();
  const invalid = [
    { body: { action: 'orders', accessToken: 'test-access' }, headers: { origin: 'https://another-site.example' }, expected: 403 },
    { body: { action: 'orders', accessToken: 'test-access' }, headers: { origin: '' }, expected: 403 },
    { body: { action: 'proxy', targetUrl: 'https://another-site.example', accessToken: 'test-access' }, expected: 400 },
    { body: { action: 'orders', targetUrl: 'https://another-site.example', accessToken: 'test-access' }, expected: 400 },
    { body: { action: 'orders', accessToken: 'a\r\nInjected: b' }, expected: 400 },
    { body: { action: 'orders', accessToken: 'test-access', grant_type: 'refresh_token', refresh_token: 'test' }, expected: 400 },
    { body: { grant_type: 'authorization_code', code: 'test', codeVerifier: 'too-short' }, expected: 400 },
    { body: { grant_type: 'refresh_token', refresh_token: '' }, expected: 400 },
    { body: [], expected: 400 }, { body: null, expected: 400 }, { body: '{', expected: 400 },
  ];
  for (const { expected, ...options } of invalid) assert.equal((await invoke({ ...options, fetcher })).status, expected);
  assert.equal(calls.length, 0);
});

test('parsed and streamed bodies enforce JSON and a bounded request size', async () => {
  const { fetcher, calls } = fakeFetch();
  assert.equal((await invoke({ body: '{}', headers: { 'content-type': 'text/plain' }, fetcher })).status, 415);
  assert.equal((await invoke({ body: { text: 'a'.repeat(33000) }, fetcher })).status, 413);
  assert.equal((await invoke({ body: '{}', headers: { 'content-length': '33000' }, fetcher })).status, 413);
  assert.equal((await invoke({ chunks: ['a'.repeat(33000)], fetcher })).status, 413);
  assert.equal(calls.length, 0);
  assert.equal((await invoke({ chunks: ['{"grant_type":"refresh_token",', '"refresh_token":"old-refresh"}'], fetcher })).status, 200);
});

test('upstream failures preserve useful status without reflecting credentials', async () => {
  for (const [status, expected] of [[400, 400], [401, 401], [402, 402], [403, 403], [429, 429], [500, 502]]) {
    const { fetcher } = fakeFetch({ error: 'test-server-secret old-refresh private-detail' }, status);
    const result = await invoke({ body: { grant_type: 'refresh_token', refresh_token: 'old-refresh' }, fetcher });
    assert.equal(result.status, expected);
    assert.ok(!/test-server-secret|old-refresh|private-detail/.test(result.output));
    assert.equal(result.headers['cache-control'], 'no-store');
  }
  const fetcher = (async () => { throw new Error('request contained secret'); }) as typeof fetch;
  const result = await invoke({ body: { action: 'orders', accessToken: 'token' }, fetcher });
  assert.equal(result.status, 502);
  assert.ok(!result.output.includes('request contained secret'));
});

test('invalid upstream JSON or incomplete success payloads fail safely', async () => {
  const htmlFetcher = (async () => new Response('<html>token=private</html>')) as typeof fetch;
  assert.equal((await invoke({ body: { action: 'orders', accessToken: 'token' }, fetcher: htmlFetcher })).status, 502);
  const { fetcher } = fakeFetch({ access_token: 'partial' });
  assert.equal((await invoke({ body: { grant_type: 'refresh_token', refresh_token: 'old' }, fetcher })).status, 502);
  assert.equal((await invoke({ body: { action: 'orders', accessToken: 'token' }, fetcher })).status, 502);
});

test('unsupported methods receive 405 and no permissive CORS response', async () => {
  for (const method of ['PUT', 'DELETE', 'OPTIONS']) {
    const result = await invoke({ method });
    assert.equal(result.status, 405);
    assert.equal(result.headers.allow, 'GET, POST');
    assert.equal(result.headers['access-control-allow-origin'], undefined);
  }
});

const ordersUrl = `${env.TESLA_FLEET_API_BASE_URL}/api/1/users/orders`;
const partnerUrl = `${env.TESLA_FLEET_API_BASE_URL}/api/1/partner_accounts`;
const tokenUrl = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
const keyUrl = `${origin}/.well-known/appspecific/com.tesla.3p.public-key.pem`;
const publicJwk = createPublicKey(publicKey).export({ format: 'jwk' });
const publicPoint = '04' + Buffer.from(publicJwk.x!, 'base64url').toString('hex') + Buffer.from(publicJwk.y!, 'base64url').toString('hex');
const registered = { response: { client_id: env.TESLA_CLIENT_ID, domain: new URL(origin).hostname, public_key: publicPoint } };
const orderRequest = { action: 'orders', accessToken: 'user-access' };

type UpstreamStep = { url: string; status?: number; body: unknown; raw?: boolean };
function scriptedFetch(steps: UpstreamStep[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const step = steps[calls.length - 1];
    assert.ok(step, 'Unexpected upstream request');
    assert.equal(String(url), step.url);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    return new Response(step.raw ? String(step.body) : JSON.stringify(step.body), { status: step.status || 200 });
  }) as typeof fetch;
  return { fetcher, calls };
}

const registrationSteps = (): UpstreamStep[] => [
  { url: ordersUrl, status: 412, body: { error: 'unregistered_account' } },
  { url: keyUrl, body: publicKey, raw: true },
  { url: tokenUrl, body: { access_token: 'server-partner-token' } },
  { url: partnerUrl, body: registered },
];

test('orders 412 validates deployed key, registers server-side and retries once with the same user token', async () => {
  const { fetcher, calls } = scriptedFetch([...registrationSteps(), { url: ordersUrl, body: { response: [{ referenceNumber: 'RN1' }] } }]);
  const result = await invoke({ body: orderRequest, fetcher });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { response: [{ referenceNumber: 'RN1' }] });
  assert.equal(calls.length, 5);
  assert.equal(new Headers(calls[0].init.headers).get('authorization'), 'Bearer user-access');
  assert.equal(new Headers(calls[4].init.headers).get('authorization'), 'Bearer user-access');
  assert.deepEqual(Object.fromEntries(calls[2].init.body as URLSearchParams), {
    grant_type: 'client_credentials', client_id: env.TESLA_CLIENT_ID,
    client_secret: env.TESLA_CLIENT_SECRET, audience: env.TESLA_FLEET_API_BASE_URL,
  });
  assert.deepEqual(JSON.parse(String(calls[3].init.body)), { domain: new URL(origin).hostname });
  assert.equal(new Headers(calls[3].init.headers).get('authorization'), 'Bearer server-partner-token');
  assert.ok(!/test-server-secret|server-partner-token|user-access/.test(result.output));
});

test('401, 403 and wrong-region 421 never attempt registration', async () => {
  for (const status of [401, 403, 421]) {
    const { fetcher, calls } = scriptedFetch([{ url: ordersUrl, status, body: { error: 'private-error-detail' } }]);
    const result = await invoke({ body: orderRequest, fetcher });
    assert.equal(result.status, status);
    if (status === 421) assert.equal(result.body.error, 'incorrect_region');
    assert.equal(calls.length, 1);
    assert.ok(!result.output.includes('private-error-detail'));
  }
});

test('registration failures and a second 412 return setup errors without loops or discarded sessions', async () => {
  const scenarios = [
    registrationSteps().slice(0, 2).map((step, i) => i === 1 ? { ...step, status: 404 } : step),
    registrationSteps().slice(0, 3).map((step, i) => i === 2 ? { ...step, status: 401, body: { error: 'test-server-secret' } } : step),
    registrationSteps().map((step, i) => i === 3 ? { ...step, status: 409 } : step),
    registrationSteps().map((step, i) => i === 3 ? { ...step, body: { response: {} } } : step),
    registrationSteps().map((step, i) => i === 3 ? { ...step, body: { response: { domain: 'wrong.example' } } } : step),
    registrationSteps().map((step, i) => i === 3 ? { ...step, body: { response: { ...registered.response, client_id: 'wrong-client' } } } : step),
    registrationSteps().map((step, i) => i === 3 ? { ...step, body: { response: { ...registered.response, public_key: '04' + '0'.repeat(128) } } } : step),
    [...registrationSteps(), { url: ordersUrl, status: 412, body: { error: 'still_unregistered' } }],
  ];
  for (const steps of scenarios) {
    const { fetcher, calls } = scriptedFetch(steps);
    const result = await invoke({ body: orderRequest, fetcher });
    assert.equal(result.status, 502);
    assert.equal(result.body.error, 'registration_failed');
    assert.equal(calls.length, steps.length);
    assert.ok(!/test-server-secret|server-partner-token|still_unregistered/.test(result.output));
  }
});

test('invalid, mismatched, wrong-curve and private hosted keys prevent credential transmission', async () => {
  const otherKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const wrongCurve = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
  for (const pem of [
    'not a PEM key', 'x'.repeat(5000),
    otherKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    otherKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    wrongCurve.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  ]) {
    const steps = registrationSteps().slice(0, 2);
    steps[1] = { ...steps[1], body: pem };
    const { fetcher, calls } = scriptedFetch(steps);
    const result = await invoke({ body: orderRequest, fetcher });
    assert.equal(result.status, 502);
    assert.equal(result.body.error, 'registration_failed');
    assert.equal(calls.length, 2);
  }
  const { fetcher, calls } = scriptedFetch(registrationSteps().slice(0, 1));
  const result = await invoke({ body: orderRequest, fetcher, loadPublicKey: async () => { throw new Error('bundled key missing'); } });
  assert.equal(result.body.error, 'registration_failed');
  assert.equal(calls.length, 1);
});

test('concurrent 412s share one registration and each retry once; later 412s can register again', async () => {
  let orders = 0;
  let registrationCalls = 0;
  let partnerCalls = 0;
  let keyCalls = 0;
  let releaseKey: () => void;
  const keyGate = new Promise<void>(resolve => { releaseKey = resolve; });
  let initialOrdersDone: () => void;
  const initialOrdersGate = new Promise<void>(resolve => { initialOrdersDone = resolve; });
  let laterAttempt = false;
  const fetcher = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === ordersUrl) {
      orders++;
      if (orders <= 2) {
        if (orders === 2) initialOrdersDone();
        return new Response('{}', { status: 412 });
      }
      if (laterAttempt) {
        laterAttempt = false;
        return new Response('{}', { status: 412 });
      }
      return new Response(JSON.stringify({ response: [] }));
    }
    if (url === keyUrl) { keyCalls++; await keyGate; return new Response(publicKey); }
    if (url === tokenUrl) { partnerCalls++; return new Response(JSON.stringify({ access_token: 'server-partner-token' })); }
    if (url === partnerUrl) { registrationCalls++; return new Response(JSON.stringify(registered)); }
    throw new Error('Unexpected request');
  }) as typeof fetch;
  const handler = createAuthHandler(env, fetcher, async () => publicKey);
  const first = invoke({ body: orderRequest, handler });
  const second = invoke({ body: orderRequest, handler });
  await initialOrdersGate;
  // Let both handlers join the in-flight registration before the hosted key returns.
  await new Promise<void>(resolve => setImmediate(resolve));
  releaseKey();
  assert.deepEqual((await Promise.all([first, second])).map(result => result.status), [200, 200]);
  assert.equal(orders, 4);
  assert.equal(keyCalls, 1);
  assert.equal(partnerCalls, 1);
  assert.equal(registrationCalls, 1);
  laterAttempt = true;
  assert.equal((await invoke({ body: orderRequest, handler })).status, 200);
  assert.equal(registrationCalls, 2);
});
