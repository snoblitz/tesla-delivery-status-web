import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE_URLS = new Set([
  'https://fleet-api.prd.na.vn.cloud.tesla.com',
  'https://fleet-api.prd.eu.vn.cloud.tesla.com',
]);
const PUBLIC_KEY_PATH = '/.well-known/appspecific/com.tesla.3p.public-key.pem';

export function registrationConfig(env) {
  const clientId = env.TESLA_CLIENT_ID?.trim();
  const clientSecret = env.TESLA_CLIENT_SECRET?.trim();
  const baseUrl = env.TESLA_FLEET_API_BASE_URL?.trim();
  const callback = new URL(env.TESLA_REDIRECT_URI || 'https://invalid.local');
  if (!clientId || !clientSecret || /replace-with/.test(clientId + clientSecret)) {
    throw new Error('Set real TESLA_CLIENT_ID and TESLA_CLIENT_SECRET in .env.local first.');
  }
  if (!BASE_URLS.has(baseUrl)) throw new Error('Set TESLA_FLEET_API_BASE_URL to the NA or EU Fleet API base URL.');
  if (!env.TESLA_REDIRECT_URI || callback.protocol !== 'https:' || callback.pathname !== '/auth/callback'
    || callback.username || callback.password || callback.port || callback.search || callback.hash) {
    throw new Error('TESLA_REDIRECT_URI must be your registered public HTTPS callback URL.');
  }
  return { clientId, clientSecret, baseUrl, origin: callback.origin, domain: callback.hostname };
}

function normalizedPublicKey(pem) {
  return createPublicKey(pem).export({ type: 'spki', format: 'der' }).toString('base64');
}

export async function registerApplication(config, publicKey, fetchImpl = fetch) {
  // Check the deployed key before sending credentials or registering the domain.
  const deployedKey = await fetchImpl(config.origin + PUBLIC_KEY_PATH, {
    redirect: 'error', signal: AbortSignal.timeout(15000),
  });
  if (!deployedKey.ok) throw new Error(`Deploy the public key first (HTTP ${deployedKey.status}).`);
  if (normalizedPublicKey(await deployedKey.text()) !== normalizedPublicKey(publicKey)) {
    throw new Error('The deployed public key does not match this checkout. Deploy this key before registering.');
  }
  const tokenResponse = await fetchImpl('https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials', client_id: config.clientId, client_secret: config.clientSecret,
      audience: config.baseUrl,
    }),
  });
  if (!tokenResponse.ok) throw new Error(`Tesla partner token request failed (HTTP ${tokenResponse.status}). Check the app credentials and approved scopes.`);
  const { access_token: token } = await tokenResponse.json();
  if (typeof token !== 'string' || !token) throw new Error('Tesla did not return a partner token.');
  const response = await fetchImpl(config.baseUrl + '/api/1/partner_accounts', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ domain: config.domain }),
  });
  if (!response.ok) throw new Error(`Tesla registration failed (HTTP ${response.status}). Check your Tesla application domain and regional registration.`);
  return { domain: config.domain, region: config.baseUrl };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const publicKey = readFileSync(resolve('public' + PUBLIC_KEY_PATH), 'utf8');
    const result = await registerApplication(registrationConfig(process.env), publicKey);
    console.log(`Registered ${result.domain} with ${result.region}. You can now test Sign In on the deployed site.`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
