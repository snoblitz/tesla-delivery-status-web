import type { IncomingMessage, ServerResponse } from 'node:http';
import { createPublicKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const TOKEN_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
const SCOPE = 'openid offline_access vehicle_device_data';
const MAX_BODY_BYTES = 32 * 1024;
const PUBLIC_KEY_PATH = '/.well-known/appspecific/com.tesla.3p.public-key.pem';
const MAX_PUBLIC_KEY_BYTES = 4096;
const FLEET_API_BASE_URLS = new Set([
  'https://fleet-api.prd.na.vn.cloud.tesla.com',
  'https://fleet-api.prd.eu.vn.cloud.tesla.com',
]);

type Environment = Record<string, string | undefined>;
type ApiRequest = IncomingMessage & { body?: unknown };
type Fetch = typeof fetch;
type PublicKeyLoader = () => Promise<string>;

export interface TeslaConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  origin: string;
  audience: string;
  scope: string;
}

class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

function configurationError(): never {
  throw new HttpError(
    503,
    'configuration_required',
    'Tesla sign-in is not configured. Check the Tesla environment variables in Vercel and redeploy.',
  );
}

export function getTeslaConfig(env: Environment): TeslaConfig {
  const clientId = env.TESLA_CLIENT_ID?.trim();
  const clientSecret = env.TESLA_CLIENT_SECRET?.trim();
  const redirectUri = env.TESLA_REDIRECT_URI?.trim();
  const audience = env.TESLA_FLEET_API_BASE_URL?.trim().replace(/\/$/, '');
  if (!clientId || clientId === 'ownerapi' || !clientSecret || !redirectUri || !audience
    || clientId.toLowerCase().startsWith('replace-with')
    || clientSecret.toLowerCase().startsWith('replace-with')) configurationError();
  if (!FLEET_API_BASE_URLS.has(audience)) configurationError();

  let redirect: URL;
  try { redirect = new URL(redirectUri); } catch { configurationError(); }
  const localDevelopment = env.NODE_ENV !== 'production'
    && ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname)
    && redirect.protocol === 'http:';
  if ((redirect.protocol !== 'https:' && !localDevelopment) || redirect.pathname !== '/auth/callback'
    || redirect.username || redirect.password || redirect.search || redirect.hash) configurationError();

  return { clientId, clientSecret, redirectUri, origin: redirect.origin, audience, scope: SCOPE };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

function invalidRequest(message = 'Invalid Tesla authentication request.'): never {
  throw new HttpError(400, 'invalid_request', message);
}

async function readJsonBody(req: ApiRequest): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || ''))) {
    throw new HttpError(415, 'unsupported_media_type', 'Send requests as application/json.');
  }
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    throw new HttpError(413, 'request_too_large', 'Request body is too large.');
  }

  let body = req.body;
  if (body === undefined) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request_too_large', 'Request body is too large.');
      chunks.push(bytes);
    }
    body = Buffer.concat(chunks);
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  if (typeof body === 'string') {
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) throw new HttpError(413, 'request_too_large', 'Request body is too large.');
    try { body = JSON.parse(body); } catch { invalidRequest('The request body must contain valid JSON.'); }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalidRequest();
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) throw new HttpError(413, 'request_too_large', 'Request body is too large.');
  return body as Record<string, unknown>;
}

function textField(body: Record<string, unknown>, key: string, maxLength = 16384): string {
  const value = body[key];
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength || /[\x00-\x20\x7f]/.test(value)) {
    invalidRequest(`Missing or invalid ${key}.`);
  }
  return value;
}

function allowFields(body: Record<string, unknown>, fields: string[]): void {
  if (Object.keys(body).some(key => !fields.includes(key))) invalidRequest();
}

function upstreamError(status: number, kind: 'tokens' | 'orders'): HttpError {
  if (status === 401) return new HttpError(401, 'login_required', 'Your Tesla session has expired. Please sign in again.');
  if (status === 402) return new HttpError(402, 'payment_required', 'Tesla requires a billing update for this application. Check Billing and Usage in the Tesla developer dashboard.');
  if (status === 403) return new HttpError(403, 'access_denied', 'Tesla denied access. Check the application registration and granted permissions.');
  if (status === 429) return new HttpError(429, 'rate_limited', 'Tesla is receiving too many requests. Please try again later.');
  if (status === 421) return new HttpError(421, 'incorrect_region', 'Your Tesla account belongs to a different region. Check the Fleet API region configured for this application.');
  if (kind === 'tokens' && status === 400) {
    return new HttpError(400, 'authorization_failed', 'Tesla could not complete sign-in. Start sign-in again; if it continues, check the application credentials and callback URL.');
  }
  return new HttpError(502, 'tesla_unavailable', 'Tesla could not complete the request. Please try again later.');
}

async function fetchTesla(fetcher: Fetch, url: string, init: RequestInit, timeoutMs = 15000): Promise<Response> {
  try {
    return await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  } catch { throw upstreamError(502, 'orders'); }
}

async function readTeslaJson(response: Response, kind: 'tokens' | 'orders'): Promise<any> {
  if (!response.ok) throw upstreamError(response.status, kind);
  try { return await response.json(); } catch { throw upstreamError(502, kind); }
}

async function requestTesla(fetcher: Fetch, url: string, init: RequestInit, kind: 'tokens' | 'orders'): Promise<any> {
  return readTeslaJson(await fetchTesla(fetcher, url, init), kind);
}

function registrationError(): HttpError {
  return new HttpError(
    502,
    'registration_failed',
    'Tesla application registration could not be completed. Check the deployed public key, Tesla application domain, credentials, and Fleet API region, then refresh your orders.',
  );
}

function publicKeyBytes(pem: string): Buffer {
  if (Buffer.byteLength(pem) > MAX_PUBLIC_KEY_BYTES
    || !/^\s*-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\s*$/.test(pem)) {
    throw registrationError();
  }
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw registrationError();
  }
  return key.export({ type: 'spki', format: 'der' });
}

async function readHostedPublicKey(response: Response): Promise<string> {
  if (response.status !== 200 || Number(response.headers.get('content-length')) > MAX_PUBLIC_KEY_BYTES || !response.body) {
    throw registrationError();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_PUBLIC_KEY_BYTES) {
        await reader.cancel();
        throw registrationError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function registerApplication(config: TeslaConfig, fetcher: Fetch, loadPublicKey: PublicKeyLoader): Promise<void> {
  try {
    const callback = new URL(config.redirectUri);
    if (callback.protocol !== 'https:' || callback.port) throw registrationError();
    const expectedKey = publicKeyBytes(await loadPublicKey());
    const jwk = createPublicKey({ key: expectedKey, type: 'spki', format: 'der' }).export({ format: 'jwk' });
    const expectedPoint = '04' + Buffer.from(jwk.x!, 'base64url').toString('hex') + Buffer.from(jwk.y!, 'base64url').toString('hex');
    const hostedKey = await fetchTesla(fetcher, config.origin + PUBLIC_KEY_PATH, { method: 'GET' }, 8000);
    if (!publicKeyBytes(await readHostedPublicKey(hostedKey)).equals(expectedKey)) throw registrationError();

    const partnerResponse = await fetchTesla(fetcher, TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials', client_id: config.clientId,
        client_secret: config.clientSecret, audience: config.audience,
      }),
    }, 8000);
    if (partnerResponse.status !== 200) throw registrationError();
    const partnerData = await partnerResponse.json();
    const partnerToken = partnerData?.access_token;
    if (typeof partnerToken !== 'string' || !partnerToken || partnerToken.length > 16384
      || /[\x00-\x20\x7f]/.test(partnerToken)) throw registrationError();

    const registrationResponse = await fetchTesla(fetcher, config.audience + '/api/1/partner_accounts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${partnerToken}` },
      body: JSON.stringify({ domain: callback.hostname }),
    }, 8000);
    if (registrationResponse.status !== 200) throw registrationError();
    const registrationData = await registrationResponse.json();
    const account = registrationData?.response;
    if (registrationData?.error || !account || typeof account !== 'object' || Array.isArray(account)
      || account.domain !== callback.hostname || account.client_id !== config.clientId
      || typeof account.public_key !== 'string' || account.public_key.toLowerCase() !== expectedPoint) throw registrationError();
  } catch {
    // Registration failures must not become 401 responses that discard the user's valid session.
    throw registrationError();
  }
}

function tokenResponse(data: any, scope: string): Record<string, unknown> {
  if (!data || typeof data.access_token !== 'string' || !data.access_token
    || typeof data.refresh_token !== 'string' || !data.refresh_token
    || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw upstreamError(502, 'tokens');
  // Only return the credentials the application uses, never arbitrary upstream fields.
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_in: data.expires_in,
    token_type: 'Bearer',
    scope: typeof data.scope === 'string' ? data.scope : scope,
  };
}

export function createAuthHandler(
  env: Environment = process.env,
  fetcher: Fetch = fetch,
  loadPublicKey: PublicKeyLoader = () => readFile(resolve('public' + PUBLIC_KEY_PATH), 'utf8'),
) {
  const registrations = new Map<string, Promise<void>>();
  const ensureRegistration = async (config: TeslaConfig): Promise<void> => {
    const key = JSON.stringify([config.clientId, config.clientSecret, config.origin, config.audience]);
    let pending = registrations.get(key);
    if (!pending) {
      pending = registerApplication(config, fetcher, loadPublicKey);
      registrations.set(key, pending);
    }
    try { await pending; } finally {
      if (registrations.get(key) === pending) registrations.delete(key);
    }
  };
  return async (req: ApiRequest, res: ServerResponse): Promise<void> => {
    try {
      if (req.method !== 'GET' && req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        throw new HttpError(405, 'method_not_allowed', 'Method not allowed.');
      }
      const config = getTeslaConfig(env);
      if (req.method === 'GET') {
        json(res, 200, { clientId: config.clientId, redirectUri: config.redirectUri, scope: config.scope });
        return;
      }
      if (req.headers.origin !== config.origin) {
        throw new HttpError(403, 'origin_not_allowed', 'Sign-in requests must come from this application.');
      }
      const body = await readJsonBody(req);

      if (body.grant_type === 'authorization_code') {
        allowFields(body, ['grant_type', 'code', 'codeVerifier']);
        const code = textField(body, 'code', 4096);
        const verifier = textField(body, 'codeVerifier', 128);
        if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) invalidRequest('Invalid codeVerifier.');
        const params = new URLSearchParams({
          grant_type: 'authorization_code', client_id: config.clientId,
          client_secret: config.clientSecret, redirect_uri: config.redirectUri,
          audience: config.audience, code, code_verifier: verifier,
        });
        const data = await requestTesla(fetcher, TOKEN_URL, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params,
        }, 'tokens');
        json(res, 200, tokenResponse(data, config.scope));
        return;
      }

      if (body.grant_type === 'refresh_token') {
        allowFields(body, ['grant_type', 'refresh_token']);
        const params = new URLSearchParams({
          grant_type: 'refresh_token', client_id: config.clientId,
          refresh_token: textField(body, 'refresh_token'),
        });
        const data = await requestTesla(fetcher, TOKEN_URL, {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: params,
        }, 'tokens');
        json(res, 200, tokenResponse(data, config.scope));
        return;
      }

      if (body.action === 'orders') {
        allowFields(body, ['action', 'accessToken']);
        const accessToken = textField(body, 'accessToken');
        const url = `${config.audience}/api/1/users/orders`;
        const init = {
          method: 'GET', headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        };
        let response = await fetchTesla(fetcher, url, init);
        if (response.status === 412) {
          await response.body?.cancel();
          await ensureRegistration(config);
          response = await fetchTesla(fetcher, url, init);
          if (response.status === 412) {
            await response.body?.cancel();
            throw registrationError();
          }
        }
        const data = await readTeslaJson(response, 'orders');
        if (!data || !Array.isArray(data.response)) throw upstreamError(502, 'orders');
        json(res, 200, { response: data.response });
        return;
      }
      invalidRequest('Unsupported Tesla request.');
    } catch (error) {
      const failure = error instanceof HttpError
        ? error : new HttpError(500, 'internal_error', 'The application could not complete the request.');
      // Do not log upstream errors: URLs, headers and response bodies may contain credentials.
      json(res, failure.status, { error: failure.code, error_description: failure.message });
    }
  };
}

export default createAuthHandler();
