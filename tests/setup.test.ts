import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicKey } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { generateTeslaKeys } from '../scripts/generate-tesla-keys.mjs';
import { registrationConfig, registerApplication } from '../scripts/register-tesla-app.mjs';

const env = {
  TESLA_CLIENT_ID: 'test-client', TESLA_CLIENT_SECRET: 'test-secret',
  TESLA_REDIRECT_URI: 'https://example.com/auth/callback',
  TESLA_FLEET_API_BASE_URL: 'https://fleet-api.prd.na.vn.cloud.tesla.com',
};
const publicPath = join(process.cwd(), 'public/.well-known/appspecific/com.tesla.3p.public-key.pem');
const publicKey = readFileSync(publicPath, 'utf8');

test('key generation produces matching P-256 keys and refuses to overwrite either file', () => {
  const directory = mkdtempSync(join(process.cwd(), '.key-test-'));
  try {
    const paths = generateTeslaKeys(directory);
    const privateKey = readFileSync(paths.privatePath, 'utf8');
    const generatedPublic = readFileSync(paths.publicPath, 'utf8');
    assert.equal(createPublicKey(privateKey).asymmetricKeyDetails?.namedCurve, 'prime256v1');
    assert.equal(createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }), generatedPublic);
    assert.equal(statSync(paths.privatePath).mode & 0o777, 0o600);
    assert.throws(() => generateTeslaKeys(directory), /never overwrites/);
    assert.equal(readFileSync(paths.privatePath, 'utf8'), privateKey);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('registration rejects placeholders and untrusted Fleet destinations', () => {
  assert.throws(() => registrationConfig({ ...env, TESLA_CLIENT_ID: 'replace-with-client-id' }), /real TESLA_CLIENT_ID/);
  assert.throws(() => registrationConfig({ ...env, TESLA_FLEET_API_BASE_URL: 'https://fleet-api.prd.na.vn.cloud.tesla.com.attacker.example' }), /NA or EU/);
  assert.throws(() => registrationConfig({ ...env, TESLA_REDIRECT_URI: 'http://example.com/auth/callback' }), /HTTPS callback/);
  assert.equal(registrationConfig(env).domain, 'example.com');
});

test('registration verifies hosted public key before sending credentials, then registers exact domain', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const mockFetch = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (calls.length === 1) {
      assert.equal(url, 'https://example.com/.well-known/appspecific/com.tesla.3p.public-key.pem');
      assert.equal(init.headers, undefined);
      return new Response(publicKey);
    }
    if (calls.length === 2) {
      assert.equal(url, 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token');
      const params = init.body as URLSearchParams;
      assert.equal(params.get('grant_type'), 'client_credentials');
      assert.equal(params.get('client_secret'), 'test-secret');
      assert.equal(params.get('audience'), env.TESLA_FLEET_API_BASE_URL);
      return Response.json({ access_token: 'partner-token' });
    }
    assert.equal(url, env.TESLA_FLEET_API_BASE_URL + '/api/1/partner_accounts');
    assert.equal((init.headers as Record<string,string>).Authorization, 'Bearer partner-token');
    assert.deepEqual(JSON.parse(init.body as string), { domain: 'example.com' });
    return Response.json({ response: { domain: 'example.com' } });
  };
  const result = await registerApplication(registrationConfig(env), publicKey, mockFetch as typeof fetch);
  assert.equal(result.domain, 'example.com');
  assert.equal(calls.length, 3);
  assert.ok(calls.every(call => call.init.redirect === 'error'));
});

test('an undeployed or different key prevents any credential request', async () => {
  let calls = 0;
  await assert.rejects(registerApplication(registrationConfig(env), publicKey, async () => {
    calls++;
    return new Response('not found', { status: 404 });
  }), /Deploy the public key/);
  assert.equal(calls, 1);
  const directory = mkdtempSync(join(process.cwd(), '.key-test-'));
  try {
    const differentKey = readFileSync(generateTeslaKeys(directory).publicPath, 'utf8');
    calls = 0;
    await assert.rejects(registerApplication(registrationConfig(env), publicKey, async () => {
      calls++;
      return new Response(differentKey);
    }), /does not match/);
    assert.equal(calls, 1);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('registration failures do not reflect upstream secrets or tokens', async () => {
  let calls = 0;
  await assert.rejects(registerApplication(registrationConfig(env), publicKey, async () => {
    calls++;
    return calls === 1 ? new Response(publicKey) : new Response('test-secret partner-token', { status: 401 });
  }), error => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /HTTP 401/);
    assert.doesNotMatch(error.message, /test-secret|partner-token/);
    return true;
  });
});
