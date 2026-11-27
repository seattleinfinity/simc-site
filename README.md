# Seattle Infinity Math Circle site

React/Vite static site for Seattle Infinity Math Circle.

## Local development

```sh
npm install
npm run dev
```

Build the deployable static site with:

```sh
npm run build
```

The build is written to `dist/client`.

## Content structure

Every public event, press release, and past test is a self-contained folder:

- `src/events/<slug>/index.md` → `/events/<slug>`
- `src/press-releases/<slug>/index.md` → `/press-releases/<slug>`
- `src/past-tests/<slug>/index.md` → `/past-tests/<slug>`

Images and other local assets belong beside the Markdown that uses them. Past-test problem PDFs are embedded on their detail pages when a direct PDF URL is available; solutions remain exact external links. The archive does not invent replacement materials when the source has no usable file.

The attached classroom image used on the home and About pages is `public/assets/images/about-classroom.png`. Sponsor marks and student portraits are also local files under `public/assets/images/`.

## Redirects

Legacy URL redirects are authored in `redirects.json`. `npm run build` generates the Cloudflare `dist/client/_redirects` artifact and checks content front-matter aliases against the same manifest. Do not edit the generated artifact directly.

## Deployment

Cloudflare Workers Builds watches the production `main` branch and runs `npm run build` followed by `npx wrangler deploy` on every push.

## Mailing list: Cloudflare and Google Sheets setup

Both signup forms save addresses in a private D1 table. They do not send email or verify mailbox ownership. No email service, public subscriber API, or admin UI is required. Existing Google Form responses are not imported.

1. In Cloudflare **Turnstile**, create an **Invisible** widget for `seattleinfinity.org` (include any other hostname where you serve the site). The site's `/privacy` notice references Cloudflare's [Turnstile Privacy Addendum](https://www.cloudflare.com/turnstile-privacy-policy/). Keep the widget's site key and secret key.
2. From this repository, create the database and table. The first command writes the binding into `wrangler.jsonc` automatically; keep that config change:

   ```sh
   npx wrangler@4.94.0 d1 create simc-mailing-list --binding MAILING_LIST_DB --update-config
   npx wrangler@4.94.0 d1 execute simc-mailing-list --remote --file worker/migrations/0001_mailing_list.sql
   ```

3. In Google Cloud, enable the **Google Sheets API**, create a service account, and create a JSON key for it. Use the private Drive copy `SIMC Mailing List Sync (D1)` and its existing `Mailing List` tab. Share the spreadsheet with the service account email as an **Editor** only after approving that access: Sheets permissions apply to the whole copy, including its original form responses and archived export. Share authorized teammates as **Viewers**. The Worker only writes to the `Mailing List` tab; the D1 table is the source of truth, so manual edits there are overwritten on the next sync.

   The current D1 schema has only `email` and `subscribed_at`; the sheet contains those two columns. A new subscriber appears after its queue event is consumed. Direct D1 changes and missed queue events are reconciled every five minutes. Repeated events replace the tab contents from the full D1 snapshot, so they cannot append duplicate rows. The target tab is created if it is missing; other tabs are left alone.

4. Create the queue and its dead-letter queue:

   ```sh
   npx wrangler@4.94.0 queues create mailing-list-sync
   npx wrangler@4.94.0 queues create mailing-list-sync-dlq
   ```

5. Paste each key at its prompt (none goes into Git). For `GOOGLE_PRIVATE_KEY`, paste the `private_key` PEM value from the service-account JSON; the Worker accepts its normal multiline form:

   ```sh
   npx wrangler@4.94.0 secret put TURNSTILE_SITE_KEY
   npx wrangler@4.94.0 secret put TURNSTILE_SECRET_KEY
   npx wrangler@4.94.0 secret put GOOGLE_CLIENT_EMAIL
   npx wrangler@4.94.0 secret put GOOGLE_PRIVATE_KEY
   npx wrangler@4.94.0 secret put GOOGLE_SHEET_ID
   npx wrangler@4.94.0 secret put GOOGLE_SHEET_TAB_NAME
   ```

   `GOOGLE_SHEET_ID` is the ID from the copied spreadsheet URL; `GOOGLE_SHEET_TAB_NAME` should be `Mailing List`.

6. Deploy using the existing `main` build, or run:

   ```sh
   npm run build
   npx wrangler@4.94.0 deploy
   ```

Wrangler prompts for Cloudflare login if needed. No build-time environment variables are needed. The public site key is served by `/api/mailing-list/config`; credentials stay in the Worker. Missing Turnstile settings disable signup instead of showing a false success. A Sheets or Queue outage does not block signup; the five-minute reconciliation retries missed syncs. Queue failures use exponential delays from 30 to 480 seconds, then move to `mailing-list-sync-dlq` after five retries. A DLQ message requires investigation; the next scheduled reconciliation still attempts to restore the current D1 snapshot.

After deployment, submit your own address and confirm its row in **D1 → simc-mailing-list → Console**. Addresses and signup timestamps are visible only to authorized Cloudflare account members. Handle removal requests sent through the form's “email us” link there, and use your mailing provider's confirmation/unsubscribe flow before sending campaigns. This feature only collects addresses; Turnstile does not prove ownership of an email address.

Security: server-verified Turnstile tokens with hostname/action checks, same-origin JSON requests, a 4 KB body limit, email validation, parameterized SQL, case-insensitive deduplication, and identical new/existing responses. The configured rate limit is 10 attempts per minute per IP per Cloudflare location; it is approximate, not a global quota. No addresses, IPs, or tokens are logged by application code. Basic browser security headers also cover static assets; the CSP restricts framing, forms, base URLs, and objects, but is not a complete script allowlist.

The initial full sync is queued automatically by the Cron Trigger, no later than five minutes after the trigger is active. Cloudflare notes trigger changes can take up to 15 minutes to propagate. Check the `mailing-list-sync` queue and its consumer logs for failures; inspect the DLQ if messages exhaust retries. After fixing credentials or Sheet permissions, the next scheduled run resends the full snapshot.

Run `npm run test:mailing-list` with Node 22.13+ or 24, then `npm run build`. Tests use in-memory SQLite and mocked Cloudflare bindings, Turnstile, and Google API calls; they never read or write the live list or spreadsheet. `npm run dev` and `npm run preview` only serve the frontend; use `npx wrangler@4.94.0 dev` for the Worker after configuring local D1, local Turnstile keys, and mock/test Sheets credentials. Live signup and sync still need the deployment check above.

Cloudflare references: [D1 setup](https://developers.cloudflare.com/d1/get-started/), [Turnstile validation](https://developers.cloudflare.com/turnstile/get-started/server-side-validation/), [Queues](https://developers.cloudflare.com/queues/get-started/), [Cron Triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/), and [rate limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/).
