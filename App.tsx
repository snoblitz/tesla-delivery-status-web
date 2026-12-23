import React, { useState, useEffect, useCallback, useRef } from 'react';
import { TeslaTokens } from './types';
import { exchangeCodeForTokens, handleTeslaLogin, refreshAccessToken, SessionRejectedError, TokenExpiredError } from './services/tesla';
import { isTokenValid } from './utils/helpers';
import { clearLegacyAuth, consumeAuthCallback, readStoredTokens } from './utils/oauth';
import { AUTH_SESSION_KEY, TOKEN_STORAGE_KEY } from './constants';
import LoginScreen from './components/LoginScreen';
import Dashboard from './components/Dashboard';
import Spinner from './components/Spinner';

type Theme = 'light' | 'dark';

async function initializeSession(): Promise<TeslaTokens | null> {
  clearLegacyAuth(localStorage, sessionStorage);
  const callback = consumeAuthCallback(window.location.href, sessionStorage,
    url => window.history.replaceState({}, document.title, url));
  if (callback) return exchangeCodeForTokens(callback.code, callback.codeVerifier);
  const stored = readStoredTokens(localStorage);
  if (!stored) return null;
  return isTokenValid(stored) ? stored : refreshAccessToken(stored.refresh_token);
}

const App: React.FC = () => {
  const [tokens, setTokens] = useState<TeslaTokens | null>(null);
  const tokensRef = useRef<TeslaTokens | null>(null);
  const sessionVersion = useRef(0);
  // React StrictMode replays effects. Reuse initialization so codes are exchanged once.
  const initialization = useRef<Promise<TeslaTokens | null> | null>(null);
  const [loading, setLoading] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [theme, setTheme] = useState<Theme>(() => {
    const storedTheme = localStorage.getItem('theme');
    if (storedTheme === 'light' || storedTheme === 'dark') return storedTheme;
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  });

  const toggleTheme = useCallback(() => setTheme(value => value === 'light' ? 'dark' : 'light'), []);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('theme', theme);
  }, [theme]);

  const saveTokens = useCallback((next: TeslaTokens) => {
    localStorage.setItem(TOKEN_STORAGE_KEY, JSON.stringify(next));
    tokensRef.current = next;
    setTokens(next);
  }, []);

  const handleLogout = useCallback(() => {
    sessionVersion.current += 1;
    tokensRef.current = null;
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(AUTH_SESSION_KEY);
    clearLegacyAuth(localStorage, sessionStorage);
    setTokens(null);
  }, []);

  const handleRefreshAndRetry = useCallback(async <T,>(apiRequest: (accessToken: string) => Promise<T>): Promise<T | null> => {
    let current = tokensRef.current;
    if (!current) return null;
    const version = sessionVersion.current;
    const refresh = async () => {
      const next = await refreshAccessToken(current.refresh_token);
      if (sessionVersion.current !== version) return null;
      saveTokens(next);
      return next;
    };
    try {
      if (!isTokenValid(current)) {
        current = await refresh();
        if (!current) return null;
      }
      try {
        return await apiRequest(current.access_token);
      } catch (error) {
        if (!(error instanceof TokenExpiredError)) throw error;
        // Another request may already have rotated the session while this ran.
        current = tokensRef.current?.access_token !== current.access_token
          ? tokensRef.current : await refresh();
        if (!current || sessionVersion.current !== version) return null;
        return await apiRequest(current.access_token);
      }
    } catch (error) {
      if (error instanceof TokenExpiredError || error instanceof SessionRejectedError) {
        if (sessionVersion.current === version) {
          handleLogout();
          setAuthError(error.message);
        }
        return null;
      }
      throw error;
    }
  }, [handleLogout, saveTokens]);

  const startLogin = async () => {
    if (isSubmitting) return;
    setIsSubmitting(true);
    setAuthError(null);
    handleLogout();
    try { await handleTeslaLogin(); }
    catch (error) {
      sessionStorage.removeItem(AUTH_SESSION_KEY);
      setAuthError(error instanceof Error ? error.message : 'Could not start Tesla sign-in. Please try again.');
      setIsSubmitting(false);
    }
  };

  useEffect(() => {
    let active = true;
    initialization.current ??= initializeSession();
    initialization.current.then(next => {
      if (!active) return;
      if (next) saveTokens(next);
    }).catch(error => {
      if (!active) return;
      // Preserve stored credentials for transient service errors; discard rejected sessions.
      if (error instanceof TokenExpiredError || error instanceof SessionRejectedError) handleLogout();
      setAuthError(error instanceof Error ? error.message : 'Could not restore your session. Please sign in again.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [handleLogout, saveTokens]);

  if (loading) return (
    <div className="flex flex-col items-center justify-center min-h-screen" role="status">
      <Spinner />
      <p className="mt-4 text-lg text-gray-600 dark:text-tesla-gray-300">Completing sign-in…</p>
    </div>
  );

  return tokens ? (
    <Dashboard tokens={tokens} onLogout={handleLogout} handleRefreshAndRetry={handleRefreshAndRetry} theme={theme} toggleTheme={toggleTheme} />
  ) : (
    <LoginScreen error={authError} onSignIn={startLogin} isSubmitting={isSubmitting} />
  );
};

export default App;
