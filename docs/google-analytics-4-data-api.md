# Google Analytics 4 Data API setup

This document is for administrators and developers connecting the Admin SEO Monitoring Dashboard to the existing GA4 property.

GA4 Data API access uses a **Google service account**. Search Console uses a separate OAuth 2.0 client. Do not mix those credentials.

The browser Measurement ID `G-BP0FYV1KDE` stays unchanged. This Data API integration never replaces or edits the tracking snippet.

## Existing property

- Property ID: `538207871`
- Measurement ID: `G-BP0FYV1KDE`

Do not create a duplicate GA4 property.

## Required Google Cloud APIs

In Google Cloud project `sarkari-suchna-india-seo`:

1. Enable **Google Analytics Data API**.
2. Do not enable the Google Indexing API for this integration.

## Service account

1. Create or reuse a dedicated GA4 service account.
2. Download the JSON key and store it outside git and outside the public web root, for example `secrets/ga4-service-account.json`.
3. Copy the `client_email` value from that JSON.

## GA4 Viewer access

1. Open [Google Analytics](https://analytics.google.com/).
2. Select property `538207871`.
3. Open **Admin → Property access management**.
4. Click **+**.
5. Add the service account email.
6. Assign the **Viewer** role.
7. Save.

Browser login to Google Analytics does not grant Data API access.

## Environment variables

Set these on the server. Do not commit real values.

```
GA4_PROPERTY_ID=538207871
GA4_SERVICE_ACCOUNT_JSON=secrets/ga4-service-account.json
```

Alternative, if you cannot store a JSON file:

```
GA4_PROPERTY_ID=538207871
GA4_CLIENT_EMAIL=
GA4_PRIVATE_KEY=
```

Keep `GA4_PRIVATE_KEY` in quotes and preserve `\n` line breaks.

Legacy `GSC_SERVICE_ACCOUNT_JSON`, `GSC_CLIENT_EMAIL`, and `GSC_PRIVATE_KEY` are still accepted when the `GA4_*` values are empty. New setups should use the `GA4_*` names.

## Dashboard check

1. Sign in to the admin dashboard.
2. Open `/admin/seo-monitoring`.
3. Confirm GA4 shows **Not Connected** until credentials and Viewer access are in place.
4. Click **Refresh Data**.
5. GA4 shows **Connected** only after the Data API returns a real response.
6. GA4 shows **Error** when credentials exist but token exchange, Viewer access, or the Data API request fails.

The dashboard shows visitors, sessions, page views, top pages, and traffic sources only from that API snapshot. Missing credentials do not produce placeholder numbers.
