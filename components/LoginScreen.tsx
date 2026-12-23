import React from 'react';
import { TeslaLogo, GithubIcon } from './icons';
import { GITHUB_REPO_URL } from '../constants';

interface LoginScreenProps {
  error?: string | null;
  onSignIn: () => Promise<void>;
  isSubmitting: boolean;
}

const LoginScreen: React.FC<LoginScreenProps> = ({ error, onSignIn, isSubmitting }) => (
  <main className="flex flex-col items-center justify-center min-h-screen p-4">
    <div className="text-center max-w-md w-full bg-white/60 dark:bg-tesla-gray-800/50 backdrop-blur-sm border border-gray-300 dark:border-tesla-gray-700 p-8 rounded-2xl shadow-xl">
      <TeslaLogo className="w-24 h-24 mx-auto mb-6 text-gray-900 dark:text-white" />
      <h1 className="text-3xl font-bold text-gray-900 dark:text-white mb-2">Delivery Status</h1>
      <p className="text-gray-600 dark:text-tesla-gray-300 mb-6">
        Sign in with your Tesla account to view your vehicle orders and track status changes.
      </p>
      <p className="text-sm text-gray-600 dark:text-tesla-gray-300 mb-6">
        You’ll sign in on Tesla’s website, then return here automatically.
      </p>
      {error && (
        <div className="bg-red-100 dark:bg-red-900/50 border border-red-200 dark:border-tesla-red text-red-800 dark:text-white text-sm rounded-lg p-3 mb-6 text-left" role="alert">
          {error}
        </div>
      )}
      <button
        type="button"
        onClick={onSignIn}
        disabled={isSubmitting}
        aria-busy={isSubmitting}
        className="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 px-4 rounded-lg transition-colors focus:outline-none focus-visible:ring-4 focus-visible:ring-blue-500/50 disabled:opacity-70 disabled:cursor-not-allowed"
      >
        {isSubmitting ? 'Opening Tesla sign-in…' : 'Sign In with Tesla'}
      </button>
      <div className="text-xs text-gray-500 dark:text-tesla-gray-400 mt-6 space-y-2">
        <p>This app is not affiliated with Tesla, Inc. Your password is entered only on Tesla’s website.</p>
        <p>Your sign-in tokens are stored in this browser so you can check your orders. Sign out when using a shared device.</p>
      </div>
      <div className="mt-8 text-center">
        <a href={GITHUB_REPO_URL} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-2 text-gray-500 dark:text-tesla-gray-400 hover:text-gray-700 dark:hover:text-white transition-colors">
          <GithubIcon className="w-4 h-4" />
          <span className="text-sm">View on GitHub</span>
        </a>
      </div>
    </div>
  </main>
);

export default LoginScreen;
