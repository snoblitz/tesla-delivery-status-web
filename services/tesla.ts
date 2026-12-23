import { TeslaTokens, TeslaOrder, CombinedOrder } from '../types';
import { AUTH_API_URL, AUTH_CALLBACK_PATH, AUTH_SESSION_KEY, AUTH_URL } from '../constants';
import { generateCodeVerifier, generateCodeChallenge } from '../utils/helpers';
import { PendingAuthorization } from '../utils/oauth';

export class TokenExpiredError extends Error {
  constructor(message = 'Your Tesla session has expired. Please sign in again.') {
    super(message);
    this.name = 'TokenExpiredError';
  }
}

export class SessionRejectedError extends Error {
  constructor(message = 'Tesla could not authorize this session. Please sign in again and grant the requested permissions.') {
    super(message);
    this.name = 'SessionRejectedError';
  }
}

async function request(body?: Record<string, string>): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(AUTH_API_URL, {
      method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new Error('Could not connect to the sign-in service. Check your connection and try again.');
  }
  const data = await response.json().catch(() => null);
  if (response.status === 401) throw new TokenExpiredError();
  if (response.status === 403) throw new SessionRejectedError();
  if (!response.ok) {
    if (data?.error === 'payment_required') {
      throw new Error('Tesla requires a billing update for this application. The site owner should check Billing and Usage in the Tesla developer dashboard.');
    }
    if (data?.error === 'rate_limited') {
      throw new Error('Tesla is temporarily limiting requests. Please wait before refreshing your orders again.');
    }
    if (data?.error === 'registration_failed') {
      throw new Error('Tesla could not finish registering this application. The site owner should check the application settings and deployed public key, then refresh orders to try again.');
    }
    if (data?.error === 'incorrect_region') {
      throw new Error('This Tesla account belongs to a different region. The site owner needs to update the Fleet API region setting.');
    }
    if (response.status === 503) {
      throw new Error('Tesla sign-in is not configured yet. The site owner needs to finish the Tesla developer app setup.');
    }
    if (body?.grant_type === 'refresh_token' && response.status === 400) throw new SessionRejectedError();
    throw new Error('The Tesla service could not complete this request. Please try again.');
  }
  if (!data || typeof data !== 'object') {
    throw new Error('The sign-in service returned an invalid response. Check that this site includes its /api/auth server endpoint.');
  }
  return data;
}

export async function handleTeslaLogin(): Promise<void> {
  const config = await request() as Record<string, unknown>;
  if (typeof config.clientId !== 'string' || !config.clientId || config.clientId === 'ownerapi'
    || typeof config.redirectUri !== 'string' || typeof config.scope !== 'string') {
    throw new Error('Tesla sign-in is not configured correctly. Please contact the site owner.');
  }
  const callback = new URL(config.redirectUri);
  if (callback.origin !== window.location.origin || callback.pathname !== AUTH_CALLBACK_PATH
    || callback.search || callback.hash || callback.username || callback.password) {
    throw new Error('This site address does not match its registered Tesla callback. Open the configured site address or contact the site owner.');
  }
  const state = generateCodeVerifier();
  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await generateCodeChallenge(codeVerifier);
  const pending: PendingAuthorization = { state, codeVerifier, redirectUri: config.redirectUri, createdAt: Date.now() };
  sessionStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(pending));
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: config.scope,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  window.location.assign(`${AUTH_URL}?${params}`);
}

export function normalizeTokens(data: unknown, previousRefreshToken?: string, now = Date.now()): TeslaTokens {
  const tokens = data as Partial<TeslaTokens> | null;
  const refreshToken = tokens?.refresh_token ?? previousRefreshToken;
  if (!tokens || typeof tokens.access_token !== 'string' || !tokens.access_token
    || typeof refreshToken !== 'string' || !refreshToken
    || typeof tokens.expires_in !== 'number' || !Number.isFinite(tokens.expires_in) || tokens.expires_in <= 0) {
    throw new Error('Tesla returned an incomplete session. Please sign in again.');
  }
  return {
    access_token: tokens.access_token,
    refresh_token: refreshToken,
    expires_in: tokens.expires_in,
    expires_at: now + tokens.expires_in * 1000,
    scope: typeof tokens.scope === 'string' ? tokens.scope : '',
    token_type: typeof tokens.token_type === 'string' ? tokens.token_type : 'Bearer',
  };
}

export async function exchangeCodeForTokens(code: string, codeVerifier: string): Promise<TeslaTokens> {
  return normalizeTokens(await request({ grant_type: 'authorization_code', code, codeVerifier }));
}

const pendingRefreshes = new Map<string, Promise<TeslaTokens>>();

export function refreshAccessToken(refreshToken: string): Promise<TeslaTokens> {
  const existing = pendingRefreshes.get(refreshToken);
  if (existing) return existing;
  const pending = request({ grant_type: 'refresh_token', refresh_token: refreshToken })
    .then(data => normalizeTokens(data, refreshToken))
    .finally(() => pendingRefreshes.delete(refreshToken));
  pendingRefreshes.set(refreshToken, pending);
  return pending;
}

export function normalizeOrders(data: unknown): TeslaOrder[] {
  const orders = (data as { response?: unknown } | null)?.response;
  if (!Array.isArray(orders)) throw new Error('Tesla returned an unexpected order response. Please try again later.');
  return orders.map(order => {
    if (!order || typeof order !== 'object' || typeof order.referenceNumber !== 'string' || !order.referenceNumber) {
      throw new Error('Tesla returned incomplete order information. Please try again later.');
    }
    return {
      ...order,
      referenceNumber: order.referenceNumber,
      orderStatus: typeof order.orderStatus === 'string' && order.orderStatus ? order.orderStatus : 'Unknown',
      modelCode: typeof order.modelCode === 'string' ? order.modelCode : '',
      vin: typeof order.vin === 'string' ? order.vin : undefined,
      isB2b: typeof order.isB2b === 'boolean' ? order.isB2b : undefined,
      isUsed: typeof order.isUsed === 'boolean' ? order.isUsed : undefined,
      ownerCompanyName: typeof order.ownerCompanyName === 'string' ? order.ownerCompanyName : undefined,
      mktOptions: typeof order.mktOptions === 'string' ? order.mktOptions : undefined,
    };
  });
}

export async function getAllOrderData(accessToken: string): Promise<CombinedOrder[]> {
  const orders = normalizeOrders(await request({ action: 'orders', accessToken }));
  return orders.map(order => ({ order, details: { tasks: {} }, detailsUnavailable: true }));
}
