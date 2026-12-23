# Delivery Status

A React dashboard for Tesla vehicle orders, using Tesla Fleet API and a Vercel server-side OAuth endpoint. Sign-in returns directly to the website; copying a Tesla callback URL is no longer required.

**Available:** active orders, VIN, model/configuration, status, locally saved change history, and a personal delivery checklist.

**Unavailable through this integration:** detailed delivery dates, readiness gates, appointments, and Tesla app tasks. The old undocumented delivery-task endpoint is not called with Fleet credentials. Use the Tesla app for these details. Existing local history and the mock-data developer panel remain available.

## Set up the Tesla application

This repository is configured for `https://tesla-delivery-status-web.vercel.app` and the North America/Asia-Pacific Fleet region. An existing personal Tesla account is supported; it needs a verified email and MFA.

1. Open the [Tesla Developer dashboard](https://developer.tesla.com/dashboard) and create an application. Use your actual account/legal details where requested. Suggested values:

   | Field | Value |
   | --- | --- |
   | Name | `snoblitz Delivery Tracker` (must be unique) |
   | Purpose | Personal read-only dashboard for active vehicle orders |
   | Website / allowed origin | `https://tesla-delivery-status-web.vercel.app` |
   | Redirect URI | `https://tesla-delivery-status-web.vercel.app/auth/callback` |
   | API permission | **Vehicle Information** (`vehicle_device_data`) |

   The login requests `openid offline_access vehicle_device_data`. No vehicle commands or location access are requested. Review any Tesla account approval and billing requirements presented in the portal; creating an app does not guarantee it is ready for API calls.

2. Save the application's client ID and secret. In **Vercel → Project → Settings → Environment Variables**, add these to the **Production** environment:

   ```text
   TESLA_CLIENT_ID=<your application client ID>
   TESLA_CLIENT_SECRET=<your application client secret>
   TESLA_REDIRECT_URI=https://tesla-delivery-status-web.vercel.app/auth/callback
   TESLA_FLEET_API_BASE_URL=https://fleet-api.prd.na.vn.cloud.tesla.com
   ```

   Mark the client secret sensitive. These are server-only variables: never add a `VITE_` prefix, commit real values, or paste the secret into an issue or chat. Changes to Vercel environment variables need a new deployment.

3. Deploy this branch's code and the public key to the production domain. Vercel should use the **Vite** framework, `npm run build`, and `dist` output. The `/api/auth` function is built by Vercel separately. The callback rewrite is in `vercel.json`.

   Verify that this URL returns a PEM public key, not the app's HTML:

   ```text
   https://tesla-delivery-status-web.vercel.app/.well-known/appspecific/com.tesla.3p.public-key.pem
   ```

   A public key is included in this checkout. Its matching private key was generated locally at `.keys/tesla-private-key.pem` and is excluded from Git. Securely back up that file from the original workspace. It is not needed by the read-only login/order code and must never be put in `public/` or committed. If this is a new installation and you need a different pair, deliberately replace the existing public key with your own pair **before** first registration. `npm run tesla:keys` generates a pair only when neither file exists; it refuses to overwrite either key. Do not rotate a registered application's key casually.

4. Open the production website and select **Sign In with Tesla**. Tesla asks for consent and returns to `/auth/callback`. Grant Vehicle Information so orders can load.

   If Tesla responds that this application is not registered in the configured region (HTTP 412), the Vercel function checks the hosted public key, obtains a partner token using its server-only credentials, registers the configured domain, and retries loading orders once. Credentials stay in Vercel. Registration failures are shown on the dashboard; they do not discard the signed-in session. A wrong-region response (HTTP 421) requires correcting the region variable and redeploying.

   The first successful sign-in/order load is the live verification step. A successful build or configuration check alone cannot confirm the Tesla credentials, account approval, or registration.

### Optional manual registration

Automatic registration is normally sufficient. To register explicitly from a trusted machine with Node.js 22+:

```sh
npm ci
cp .env.example .env.local
# Edit .env.local with the same real server variables from step 2.
npm run tesla:register
```

The script checks the deployed key before obtaining a partner token and calling `/api/1/partner_accounts`. It does not print tokens or secrets. Keep the public key hosted after registration.

For Europe/Middle East/Africa, use `https://fleet-api.prd.eu.vn.cloud.tesla.com` and register in that region too. China requires a separate regional integration and is not implemented here. Random Vercel preview URLs are not registered callback URLs; testing a preview requires its own exact registered origin/callback and matching environment variables. Do not point a preview at the production callback.

## Development and verification

```sh
npm ci
npm run typecheck
npm test
npm run build
```

`npm run dev` starts the Vite UI only. For `/api/auth` locally, use `npx vercel dev --listen 3000` from a linked Vercel project, with server variables in `.env.local`. The backend permits HTTP only on loopback hosts for local development; Tesla must also accept and have registered that exact callback. If it does not, use a stable HTTPS development deployment. The frontend refuses a callback on a different origin.

Tests mock Tesla responses. They cover callback state/expiry/replay handling, session refresh, server-side exchange parameters, origin/destination restrictions, registration prerequisites, and the one-retry registration recovery path. They do not establish that a real Tesla account is approved or that a live login succeeds; complete step 4 after deployment.

## Data and session behavior

- The client secret stays in the server function. Auth/API responses use `Cache-Control: no-store`.
- Access/refresh tokens remain in browser `localStorage`, as in the original app, under a new Fleet-specific key. Legacy Owner API sessions are discarded. Sign out on shared devices.
- OAuth state and PKCE verifier are short-lived, single-use values in `sessionStorage`. The callback query is removed before token exchange.
- History and checklists remain in browser storage after logout. A switch from legacy details to order summaries does not create false "removed task" changes.
- `/api/auth` handles only configuration, token exchange/refresh, and the fixed Fleet orders endpoint. It is not an arbitrary URL proxy and does not use the former third-party Cloudflare Worker.

## References

- [Tesla onboarding](https://developer.tesla.com/docs/fleet-api/getting-started/what-is-fleet-api)
- [Third-party OAuth tokens](https://developer.tesla.com/docs/fleet-api/authentication/third-party-tokens)
- [Orders and required Vehicle Information scope](https://developer.tesla.com/docs/fleet-api/endpoints/user-endpoints#orders)
- [Partner tokens](https://developer.tesla.com/docs/fleet-api/authentication/partner-tokens) and [domain registration](https://developer.tesla.com/docs/fleet-api/endpoints/partner-endpoints#register)
