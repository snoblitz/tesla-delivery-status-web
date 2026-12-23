import type { IncomingMessage, ServerResponse } from 'node:http';

const TOKEN_URL = 'https://fleet-auth.prd.vn.cloud.tesla.com/oauth2/v3/token';
const SCOPE = 'openid offline_access vehicle_device_data';
const MAX_BODY_BYTES = 32 * 1024;
const FLEET_API_BASE_URLS = new Set([
  'https://fleet-api.prd.na.vn.cloud.tesla.com',
  'https://fleet-api.prd.eu.vn.cloud.tesla.com',
]);

type Environment = Record<string, string | undefined>;
type ApiRequest = IncomingMessage & { body?: unknown };
type Fetch = typeof fetch;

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
  if (status === 403) return new HttpError(403, 'access_denied', 'Tesla denied access. Check the application registration and granted permissions.');
  if (status === 429) return new HttpError(429, 'rate_limited', 'Tesla is receiving too many requests. Please try again later.');
  if (kind === 'tokens' && status === 400) {
    return new HttpError(400, 'authorization_failed', 'Tesla could not complete sign-in. Start sign-in again; if it continues, check the application credentials and callback URL.');
  }
  return new HttpError(502, 'tesla_unavailable', 'Tesla could not complete the request. Please try again later.');
}

async function requestTesla(fetcher: Fetch, url: string, init: RequestInit, kind: 'tokens' | 'orders'): Promise<any> {
  let response: Response;
  try {
    response = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(15000) });
  } catch { throw upstreamError(502, kind); }
  if (!response.ok) throw upstreamError(response.status, kind);
  try { return await response.json(); } catch { throw upstreamError(502, kind); }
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

export function createAuthHandler(env: Environment = process.env, fetcher: Fetch = fetch) {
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
        const data = await requestTesla(fetcher, `${config.audience}/api/1/users/orders`, {
          method: 'GET', headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
        }, 'orders');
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
