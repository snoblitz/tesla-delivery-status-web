import { AUTH_CALLBACK_PATH, AUTH_SESSION_KEY, TOKEN_STORAGE_KEY } from '../constants';
import { TeslaTokens } from '../types';

export const AUTH_MAX_AGE_MS = 10 * 60 * 1000;
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface PendingAuthorization {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  createdAt: number;
}

export function clearLegacyAuth(local: StorageLike, session: StorageLike): void {
  local.removeItem('tesla-tokens');
  session.removeItem('tesla-auth-state');
  session.removeItem('tesla-code-verifier');
}

export function readStoredTokens(storage: StorageLike): TeslaTokens | null {
  const raw = storage.getItem(TOKEN_STORAGE_KEY);
  if (!raw) return null;
  try {
    const tokens = JSON.parse(raw);
    if (typeof tokens.access_token === 'string' && tokens.access_token
      && typeof tokens.refresh_token === 'string' && tokens.refresh_token
      && Number.isFinite(tokens.expires_at) && Number.isFinite(tokens.expires_in)
      && tokens.expires_in > 0) return tokens;
  } catch { /* Invalid or obsolete sessions require a new sign-in. */ }
  storage.removeItem(TOKEN_STORAGE_KEY);
  return null;
}

/** Consume once, and remove authorization parameters before any network request. */
export function consumeAuthCallback(
  href: string,
  storage: StorageLike,
  replaceUrl: (url: string) => void,
  now = Date.now(),
): { code: string; codeVerifier: string } | null {
  const url = new URL(href);
  const params = url.searchParams;
  const hasAuthParams = ['code', 'state', 'error', 'error_description'].some(key => params.has(key));
  if (url.pathname !== AUTH_CALLBACK_PATH && !hasAuthParams) return null;

  replaceUrl('/');
  const raw = storage.getItem(AUTH_SESSION_KEY);
  storage.removeItem(AUTH_SESSION_KEY);

  if (url.pathname !== AUTH_CALLBACK_PATH) {
    throw new Error('Tesla returned to an unexpected page. Please start sign-in again.');
  }
  let pending: PendingAuthorization;
  try { pending = JSON.parse(raw || 'null'); } catch { pending = null; }
  if (!pending || typeof pending.state !== 'string' || !pending.state
    || typeof pending.codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(pending.codeVerifier)
    || pending.redirectUri !== `${url.origin}${url.pathname}`) {
    throw new Error('This sign-in session is missing or invalid. Please start sign-in again in this tab.');
  }
  if (!Number.isFinite(pending.createdAt) || pending.createdAt > now || now - pending.createdAt > AUTH_MAX_AGE_MS) {
    throw new Error('This sign-in attempt has expired. Please sign in again.');
  }
  if (params.getAll('state').length !== 1 || params.get('state') !== pending.state) {
    throw new Error('Sign-in verification failed. Please start sign-in again.');
  }
  if (params.has('error')) {
    throw new Error(params.get('error') === 'access_denied'
      ? 'Tesla sign-in was cancelled or permission was declined. You can try again.'
      : 'Tesla could not complete sign-in. Please try again.');
  }
  const code = params.get('code');
  if (params.getAll('code').length !== 1 || !code) {
    throw new Error('Tesla did not return an authorization code. Please sign in again.');
  }
  return { code, codeVerifier: pending.codeVerifier };
}
