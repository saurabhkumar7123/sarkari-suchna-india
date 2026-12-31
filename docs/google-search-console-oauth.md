# Google Search Console OAuth 2.0 setup

This document is for administrators and developers connecting the existing Admin SEO Monitoring Dashboard to Google Search Console.

Search Console in this project uses **OAuth 2.0 only**. Service account authentication is not used for Search Console. GA4 continues to use its existing service-account Data API integration.

The OAuth app **Sarkari Suchna India SEO** is currently in **Testing** publishing status. It is **not production-ready** while it remains in Testing. Only authorized test users can complete Google consent until the app is published.

## Required Google Cloud APIs

In Google Cloud project `sarkari-suchna-india-seo`:

1. Enable **Google Search Console API**.
2. Do not enable the Google Indexing API for this integration.

## OAuth consent screen

1. User type: **External**.
2. App name: **Sarkari Suchna India SEO**.
3. Publishing status: **Testing** until a later production publishing decision.
4. Add authorized test user: `saurabhkumar7123@gmail.com`.
5. Add only this scope:

```
https://www.googleapis.com/auth/webmasters.readonly
```

Do not add write, Indexing API, Analytics, profile, or email scopes for this Search Console connection.

## Authorized JavaScript origins

Production:

```
https://www.sarkarisuchnaindia.com
```

Local development, only if you test OAuth on this machine:

```
http://localhost:3000
```

Use the canonical production hostname `www.sarkarisuchnaindia.com`. Do not register the apex host as the production origin.

## Exact production redirect URI

```
https://www.sarkarisuchnaindia.com/admin/seo-monitoring/oauth/callback
```

This path is an admin-only Express route. Google redirects the browser here after consent. The route requires an existing admin session.

Local development redirect URI, if used:

```
http://localhost:3000/admin/seo-monitoring/oauth/callback
```

The redirect URI in Google Cloud must match `GOOGLE_SEARCH_CONSOLE_REDIRECT_URI` exactly, including scheme, host, path, and trailing slash absence.

## OAuth Client ID and Client Secret

1. Create or reuse a **Web application** OAuth client.
2. Put the client ID and client secret only in server environment variables.
3. Never place the client secret in frontend JavaScript, HTML, or API responses.
4. Do not reuse a previously exposed client secret. Rotate the secret in Google Cloud if it was exposed, then update the server environment.

## Environment variables

Set these on the server. Do not commit real values.

```
GSC_SITE_URL=https://www.sarkarisuchnaindia.com/
GOOGLE_SEARCH_CONSOLE_CLIENT_ID=
GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET=
GOOGLE_SEARCH_CONSOLE_REDIRECT_URI=https://www.sarkarisuchnaindia.com/admin/seo-monitoring/oauth/callback
GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY=
# Optional. Prefer the admin Connect flow.
# GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN=
```

`GOOGLE_SEARCH_CONSOLE_TOKEN_ENCRYPTION_KEY` must be a 32-byte key encoded as 64 hex characters, a 32-byte base64 value, or a passphrase of at least 32 characters. The server uses it for AES-256-GCM encryption of the refresh token.

The refresh token is normally created by **Connect Google Search Console**. `GOOGLE_SEARCH_CONSOLE_REFRESH_TOKEN` is an optional bootstrap value. If it is set, Disconnect in admin does not remove it until the environment value is cleared.

GA4 uses separate service-account variables. Those variables are not used for Search Console. See `docs/google-analytics-4-data-api.md`.

## Database migration

Apply the additive migration:

```
db/migrations/2026-12-30-gsc-oauth.sql
```

It creates `seo_gsc_oauth` and `seo_gsc_oauth_state`. Refresh tokens are stored only as ciphertext. Access tokens are not stored.

## Connect procedure

1. Sign in to the admin dashboard.
2. Open `/admin/seo-monitoring`.
3. Click **Connect Google Search Console**.
4. Sign in with the authorized test user that already has access to `https://www.sarkarisuchnaindia.com/` in Search Console.
5. Approve the read-only Search Console permission.
6. After Google returns to the callback URL, use **Refresh Data**.

The dashboard shows Search Console numbers only after the Search Console API returns a real response. A successful Google login is not treated as measured analytics data.

## Reconnect procedure

Reconnect when:

- Google returns `invalid_grant`
- the refresh token was revoked
- the encryption key changed and the stored token can no longer be decrypted
- the connected Google account must change

Steps:

1. Click **Disconnect Google Search Console**.
2. Confirm the Google Cloud client secret and redirect URI still match the server environment.
3. Click **Connect Google Search Console** again and approve consent.
4. Use **Refresh Data**.

If Google does not return a refresh token, disconnect, reconnect, and approve the consent screen again. The server requests `access_type=offline` and `prompt=consent`.

## Testing versus production publishing

While the OAuth app remains in **Testing**:

- Only listed test users can authorize.
- Refresh tokens issued in Testing can expire after 7 days unless the app is published or the user is a test user under current Google rules. Reconnect if Google invalidates the grant.
- Do not describe the integration as production-ready.

Production publishing is a separate Google Cloud decision. This project does not enable automatic publishing.

## Security notes

- Search Console API calls stay on the server.
- Admin authentication is required for connect, disconnect, refresh, dashboard, and the OAuth callback.
- OAuth `state` is random, stored server-side, bound to the admin session, and single-use.
- The requested scope is only `webmasters.readonly`. Sitemap submission is not available with this scope.
- Tokens, authorization codes, and client secrets must never be logged.
