# Moderaty on Coolify (implementation plan & operator runbook)

Status: scaffolding implemented and repo-side verified (2026-08-18:
adapter builds, migrate gate against dev Turso, node-server smoke test, and
the §8 doc claims confirmed; the `ORIGIN` claim is superseded by adapter-node 6, see §8); cutover (§7) is pending and
human-only.
Sources for every platform claim: [`docs/coolify-research.md`](coolify-research.md).

The repo supports **two deploy targets**. Netlify (unchanged, see
[`DEPLOY.md`](../DEPLOY.md)) stays as the managed option; **Coolify is the
operator's self-hosted dev/prod environment**, and Netlify is retired
for the operator after a verified cutover (§7). A deployer picks either
target — the choice is the build-time `MODERATY_ADAPTER` env (`node` vs unset), nothing
else differs.

## 1. Architecture

```
GitHub ──push──▶ Coolify (self-hosted server)
                   ├─ app "moderaty-prod"  branch main   ──▶ users (public domain)
                   │    · scheduled task every minute → /api/cron (localhost)
                   └─ app "moderaty-dev"   branch dev    ──▶ users (dev domain)
                        · scheduled task every minute → /api/cron (localhost)

Turso (external): prod app → production DB · dev app → dev-2 DB
Netlify: unchanged until cutover; its production scheduled function keeps
ticking the SAME production DB — safe, because /api/cron claims each channel
with an expiring DB lease (channels.lease_expires_at), so a second scheduler
cannot claim a channel while its lease remains held.
```

Requirements met by this design:

- **Every commit auto-deploys on Coolify.** Both apps use the Coolify GitHub
  App integration: push events to `main` redeploy the prod app, push events to
  `dev` redeploy the dev app (Auto Deploy is on by default; the branch is
  fixed per app at resource creation). The App's webhook endpoint
  (`https://<coolify>/webhooks/source/github/events`) must be reachable from
  GitHub or auto-deploys silently stop — verify with a test push.
- **Fail-loud, bounded, idempotent — the same invariants as Netlify.**
  The image build is gated by `scripts/netlify-migrate.mjs` (migrate + verify
  before build; `CONTEXT` unset = the conservative always-run default); the
  health check hits `/api/health` (fails on a dead database); each cron tick
  runs at most one workload via the lease-protected `/api/cron`;
  `DRY_RUN=true` until verified (I8). Operator-actionable tick failures exit
  non-zero and appear in the scheduled-task log; channel-owner-only failures
  are suppressed as described in the Scheduled Task setup below.

## 2. What already ships in the repo (this change)

| File | Purpose |
| --- | --- |
| `sveltekit.options.js` | Dual adapter: `MODERATY_ADAPTER=node` → adapter-node; unset → adapter-netlify; any other value fails the build loudly. Netlify builds unchanged. Passed to the `sveltekit()` plugin in `vite.config.ts` (SvelteKit 3 no longer reads `svelte.config.js`). Guarded by `sveltekit.options.test.ts`. |
| `src/env.ts` | Declares every private env var the app reads. SvelteKit 3 exposes only declared names through `$env/dynamic/private`; an undeclared name reads as `undefined`. Add new variables here — `src/env.test.ts` fails when one is missing. |
| `Dockerfile` | Multi-stage (node:24-alpine): `npm ci --ignore-scripts` (docker:S6505) → migrate+verify gate (TURSO_* arrive as **BuildKit secret mounts** — `--secret id=KEY,env=KEY` with Coolify's "Use Docker Build Secrets", never ARG/ENV, docker:S6472) → `MODERATY_ADAPTER=node` build → runtime stage with prod deps only, `scripts/` included for the in-container cron command, unprivileged `app` user, `PORT=3000`, `HEALTHCHECK /api/health`. |
| `.dockerignore` | Keeps `drizzle/` + `scripts/` in the build context (migrations run in-build); excludes `.env`, `node_modules`, `build`, worktrees. |
| `scripts/dev-cron.mjs` | Now also the container scheduler: Coolify Scheduled Task runs `APP_URL=http://127.0.0.1:3000 node scripts/dev-cron.mjs --once` every minute (localhost, so the tick never leaves the container). |
| `docs/coolify-research.md` | Platform research with doc citations (kept for audit). |

Note: `netlify.toml`, `netlify/functions/cron.mjs`, and adapter-netlify stay
in the repo — the Netlify target remains fully supported as the "choice of
either" option.

## 3. Coolify — production app (`moderaty-prod`, branch `main`)

One-time setup (human, in the Coolify dashboard):

1. Install the Coolify **GitHub App** on the repo (or, without the App: create
   the resource with a deploy key, enable Auto Deploy, and add Coolify's
   per-source webhook URL + secret to the GitHub repo for "Just the push
   event"). Verify `https://<coolify>/webhooks/source/github/events` is
   reachable — the App route is what makes push-to-deploy work.
2. Create application → **Build Pack: Dockerfile**, **branch: `main`**.
3. **Ports Exposes: 3000**; **Health Check**: path `/api/health` (the
   container also ships a Dockerfile HEALTHCHECK).
4. **Environment Variables** (same ten keys as the Netlify production
   context, plus the Coolify additions):

   | Variable | prod | dev app | Notes |
   | --- | --- | --- | --- |
   | `TURSO_DATABASE_URL` | production DB | `dev-2` DB | **Build Variable ON** + runtime; delivered to the build as a BuildKit secret |
   | `TURSO_AUTH_TOKEN` | production | dev | Build Variable ON + runtime; delivered to the build as a BuildKit secret |
   | `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | production client | dev client | keep the existing clients — grants survive |
   | `OPENAI_API_KEY` | production | dev | |
   | `OPENAI_JAILBREAK_MODEL` | optional | optional | prompt-injection detector model; defaults to `gpt-6-luna` |
   | `YOUTUBE_API_KEY` | production key | dev key | YouTube Data API v3 key for the public comment finder (`/tools/youtube-comment-searcher/`); restrict it to the YouTube Data API. Put it in its own Google Cloud project so finder searches never spend the moderation project's quota. Unset makes every search fail loudly |
   | `ADDRESS_HEADER` / `XFF_DEPTH` | `X-Forwarded-For` / `1` | `X-Forwarded-For` / `1` | lets adapter-node read the visitor's IP from the header the Coolify proxy adds. Without it every visitor shares the proxy's address, so the comment finder's per-visitor limit becomes one limit for everyone |
   | `ENCRYPTION_KEY` | production value | dev value | `crypto.randomBytes(32).toString('hex')` per env |
   | `CRON_SECRET` | production value | dev value | any long random string |
   | `APP_URL` | `https://<public-domain>` | `https://<dev-domain>` | drives OAuth `redirect_uri` + Secure cookies |
   | `ORIGIN` | _do not set_ | _do not set_ | ignored by adapter-node 6 — the origin comes from the `Host` header (scheme defaults to `https`); set `PROTOCOL_HEADER`/`HOST_HEADER` only if the proxy rewrites them |
   | `DRY_RUN` | `true` → `false` after verification | `true` | I8 |
   | `DEMO_PAGES_ENABLED` | never set | optional `true` for screenshots | screenshot-only `/demo/*` pages with fictional data; noindex, never in the sitemap; refused on the production domain and the production Google client |
   | `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | production | dev | Stripe is live on this branch |
   | `STRIPE_TEST_PRODUCT` | optional | optional | a Product (`prod_…`) or Price (`price_…`) id in the app's own Stripe environment — enables the "Test checkout" card that smoke-tests the billing pipeline with a real purchase (grants 1 credit); the card renders only for the operator account hardcoded in `src/lib/server/billing/checkout.ts`, never for other users |
   | `PROTON_SMTP_USERNAME` / `PROTON_SMTP_TOKEN` | production token | dev token | Proton Mail SMTP for transactional e-mail (contact-form verification and service notices, incl. zero-credit account warnings). Username = the custom-domain sender mailbox and doubles as the From address (domain active in Proton, SPF/DKIM/DMARC verified); token from Proton → Settings → All settings → IMAP/SMTP → SMTP tokens — never the mailbox password, and a separate token per environment |
   | `PROTON_FROM_NAME` | `Moderaty` | `Moderaty` | optional sender display name; defaults to `Moderaty` |
   | `ANALYTICS_ENABLED` | `false` until activation checklist passes | `false` until staging verification | optional Umami opt-in; Runtime Variable only, **Build Variable OFF** |
   | `UMAMI_URL` / `UMAMI_WEBSITE_ID` | own HTTPS collector origin / production website UUID | separate staging website UUID | Runtime Variables only, **Build Variable OFF**; no configured values in Docker images |
   | `ANALYTICS_ALLOWED_HOSTNAMES` | exact production browser hostnames | exact staging browser hostnames | comma-separated DNS names, at most 100 characters each; Runtime Variable only, **Build Variable OFF** |
   | `UNLIMITED_ACCESS_EMAILS` | comma-separated owner e-mails with complimentary access | comma-separated dev test-owner e-mails | never metered or charged, history unlocked, deployment OpenAI key; empty grants nobody; unset makes the billing checks fail loudly on the hosted app |
   | `MODERATY_DEPLOYMENT` | `official-hosted` | `official-hosted` | Runtime Variable only, **Build Variable OFF**. Required on every hosted app: unset or invalid makes the billing gate throw. Self-hosted installs set `self-hosted` |

   No Coolify variable names a Stripe Price: Prices are set up in each
   Stripe account (live for production, test for dev) and found by lookup
   key — `credits_500` and `credits_2000` one-time,
   `credits_100` one-time and never offered, `hosted_monthly` (USD 9 monthly
   recurring) and `lifetime` (USD 49 one-time). For the plans the app
   validates mode, currency, amount, and interval; auto top-up validates the
   bundle Prices' active/currency/type. Every hosted Price that can still renew
   must also carry the Stripe Price metadata `included_credits` (`900` on the
   USD 9 Price; `100` on the retired USD 5 Price while a subscription still
   bills it) — a renewal on a Price without it is rejected and grants nothing.

   **Optional audience measurement.** Use a separate Umami service and PostgreSQL
   volume; Moderaty's database is unchanged. Keep production measurement disabled
   until the privacy assessment, disclosures/notices, transfer records, tested
   retention and actual-proxy browser acceptance are complete. Public pages read
   settings from the no-store `/api/analytics` endpoint. No tracking script, Google request or GTM fallback is installed.
   DNT, GPC and the public footer's Audience measurement preference suppress
   collection. Exact browser hostname checks protect forks and configured
   aliases. See [ANALYTICS.md](ANALYTICS.md) for the service setup, strict payload
   policy, operator checklist and rollback procedure.

   **Stripe webhook endpoint is per-environment, per-sandbox.** Register
   `https://<app-domain>/api/stripe/webhook` under **Developers → Webhooks**
   (Workbench → Event destinations) once per app — `moderaty-prod`'s in the
   live environment, `moderaty-dev`'s inside whichever test environment or
   *named sandbox* owns that app's `STRIPE_SECRET_KEY` and Prices. Endpoints
   do not cross environments: an endpoint registered in the default test
   environment never receives a sandbox's events, and vice versa — that
   mismatch silently starves every webhook (`stripe_events` stays empty,
   plans never flip to `hosted`, saved cards never appear). Pin each
   endpoint's API version to the SDK's (`2026-07-29.dahlia`, see
   `src/lib/server/stripe/client.ts`) and copy *that endpoint's* signing
   secret into the app's `STRIPE_WEBHOOK_SECRET` — a `stripe listen` secret
   or another endpoint's `whsec_` fails verification with
   `400 invalid signature`. Subscribe the endpoint to every event the
   dispatcher handles (full list in DEPLOY.md §2); after a HOSTED purchase,
   the endpoint's Deliveries should show 2xx for `customer.subscription.created`
   and `invoice.paid`, and the Usage page should show the new plan and saved
   card — a LIFETIME purchase is a one-time payment, so it produces
   `checkout.session.completed`/`payment_intent.succeeded`/`charge.succeeded`
   but no subscription events. A `500 handler failed` delivery is an
   application bug — check the app log, not the endpoint config.

   Do not set `MODERATY_ADAPTER` at runtime — it is build-time only (the
   Dockerfile sets it). Do not set `CONTEXT` — unset is the always-migrate
   default.

   **E-mail cutover (per app, env before code).** The transport is fixed —
   `smtp.protonmail.ch:587`, mandatory STARTTLS
   (`src/lib/server/protonMail.ts`). Set `PROTON_SMTP_USERNAME`,
   `PROTON_SMTP_TOKEN`, and `PROTON_FROM_NAME` as Runtime Variables BEFORE
   the deploy that sends e-mail reaches the app; the transport fails loudly
   with a variable-specific `is not configured` error until both required
   vars exist, so env-before-code ordering makes the switch a config step,
   not an outage. The container must egress outbound **TCP 587** — verify
   on the actual deployment by submitting the contact form once and
   expecting the verification e-mail (or a loud `500 e-mail could not be
   sent (...)`); a copy lands in the Proton mailbox's Sent folder as the
   submission record (SMTP acceptance, not recipient delivery — there are
   no delivery webhooks on this transport). Failure mapping is
   generic-to-client with sanitized codes in the server
   log: `authentication failure` (bad/absent/expired token), `TLS failure`,
   `provider throttled the request` (every Proton 4xx maps to this label —
   check the logged response code before assuming a send limit; Proton is
   a mailbox service, not a bulk-mail platform),
   `provider rejected the request` (5xx), `send timed out`. Token rotation:
   mint the new SMTP token, update the var, verify a send, THEN revoke the
   old one. Rollback: redeploy the previous release and remove the
   `PROTON_*` vars — no Mailjet env was ever provisioned, so rollback
   restores the unconfigured-transport state; there is no Mailjet side to
   retire.

   **Critical build setting**: enable **Use Docker Build Secrets** for the
   application — in current Coolify it lives on the application's
   **Environment Variables** settings page (not the Advanced menu). The
   Dockerfile's migrate+verify gate reads the TURSO_* build variables
   exclusively as BuildKit secret mounts (`--secret id=KEY,env=KEY`,
   docker:S6472 — never as `--build-arg`). Without the setting (or without
   the Build Variable flags, or without BuildKit secret support on the build
   server) the secret mounts are **empty**, the env vars never reach the
   build, and the gate aborts loudly: the 2026-08-19 production symptom was
   `netlify-migrate: TURSO_DATABASE_URL is not set` (drizzle-kit dying with
   `TURSO_DATABASE_URL is required` from `drizzle.config.ts` is the same root
   cause one step later). The gate's preflight error names the fix. This is
   by design: the credentials must never appear in build args, image history,
   or baked layers.

   **Interrupted npm downloads.** The dependency-install step runs
   `scripts/install-dependencies.mjs`, keeping `npm ci --ignore-scripts` and
   npm's fetch retries. A connection reset while reading a tarball can escape
   those fetch retries. The helper logs and retries the whole locked install
   for `ECONNRESET`, `ETIMEDOUT`, or `EAI_AGAIN`, with at most three attempts
   and waits of 5 then 10 seconds. A BuildKit npm cache retains verified
   downloads; `npm ci` replaces partial `node_modules`. Permanent errors
   (including invalid lockfiles, integrity failures, and authentication
   failures) stop immediately. If all three attempts fail, the image build
   remains blocked: inspect the build server's registry connectivity and
   retry the deployment after it recovers.

   **Operator checklist (all three, then redeploy):**
   1. **Use Docker Build Secrets** is ON (Environment Variables settings).
   2. **Build Variable ON for `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`
      only** — Coolify passes exactly the build-flagged variables as secrets
      (`is_buildtime`); a variable with Build Variable OFF never reaches the
      gate. The 2026-08-19 14:16 retry failed for exactly this reason: every
      variable had Build Variable OFF, so no secret arrived.
   3. The build server's Docker supports BuildKit secrets — Coolify probes
      `docker build --help | grep -q secret` and, if it fails, **silently
      falls back to `--build-arg`** even with the setting on, failing the
      gate with the same symptom. Requires Docker 18.09+ with BuildKit.
   4. **Include Source Commit in Build** is ON (app settings) — Coolify
      excludes `SOURCE_COMMIT` from builds by default (cache preservation).
      The Dockerfile bakes it into `static/__moderaty_commit.txt` (via a
      BuildKit secret mount in secrets mode, `--build-arg SOURCE_COMMIT`
      otherwise) so release checks (`scripts/public-launch-preflight.mjs`)
      can confirm the deploy serves the pushed commit; without it the marker
      reads `unknown`.

   **Expired Turso tokens fail loudly now.** After the credential env check,
   the gate's first spawned step is `scripts/db-preflight.mjs`, a `SELECT 1`
   through the same `@libsql/client`
   driver drizzle-kit uses — added because drizzle-kit exits 1 with *no*
   output on connection failures (the 2026-09-17 dev deploy showed only
   spinner frames; the cause was a 30-day `TURSO_AUTH_TOKEN` that had expired
   12 days earlier). If the gate fails with `db-preflight: cannot reach the
   database — ... HTTP status 401`, mint a non-expiring token for the
   database in the failing `TURSO_DATABASE_URL` — `turso db tokens create
   dev-2 -e never` for the dev app, `turso db tokens create
   moderaty-bonobo791 -e never` for prod (never a dev token for a prod
   outage) — and update every copy: the
   worktree `.env`, this app's env vars, and the Netlify branch-deploys
   context.

   **An extra migration hash can indicate a lost journal entry.** The
   2026-10-04 deployment of `bd7e04e` passed preflight and migration, then
   verification rejected `EXTRA applied hash da0cfc786b88…` (66 applied,
   65 journal entries). That hash belongs to the unchanged
   `0064_cron_workload_fairness.sql`; a merge had omitted its journal entry.
   The repair restores that entry and the snapshot chain. Additive migration
   `0066_repair_scheduler_journal` also handles installations that already
   applied 0065 without 0064: it creates the missing scheduler table and
   records the replayed 0064 hash, preserving an existing scheduler turn.
   Deploy the repaired source through the normal migrate-and-verify gate.
   Do not erase applied hashes or disable verification to clear this error.

   **Build Variable flags — only the two TURSO_* variables need them.**
   Coolify injects an `ARG` statement into the Dockerfile for every env var
   with Build Variable ON (a misconfigured app logs hadolint
   `SecretsUsedInArgOrEnv` warnings for `ARG CRON_SECRET`, `ARG
   ENCRYPTION_KEY`, `ARG TURSO_AUTH_TOKEN` — those injected ARGs are exactly
   why the runtime secrets must be Runtime-only). Keep Build Variable ON only
   for `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`; every other secret
   (`CRON_SECRET`, `ENCRYPTION_KEY`, `GOOGLE_CLIENT_SECRET`, `OPENAI_API_KEY`,
   `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `PROTON_SMTP_TOKEN`, …)
   should be **Runtime Variable only**, so they never travel as build args
   and no injected `ARG` block appears.

5. **Scheduled Task** (Scheduled Tasks → application): expression `* * * * *`,
   command `APP_URL=http://127.0.0.1:3000 node scripts/dev-cron.mjs --once`.
   One task replaces the Netlify Scheduled Function. Without pending feedback
   previews, N eligible live channels rotate about every N schedule intervals.
   When previews and live moderation are both ready, they alternate slots, so
   the live rotation is about 2N schedule intervals; neither class can monopolize
   ticks. See [cron workload fairness](cron-workload-fairness.md) for leases,
   retry expiry, and examples at different schedule intervals.
   The script exits
   non-zero (→ Coolify's task-failure notification) only for
   operator-actionable failures: configuration or transport errors,
   non-suppressed HTTP failures, invalid response bodies, failed sweeps or
   auxiliary jobs, `budgetExhausted`, a lost run-health write, or a channel
   error category the owner cannot fix. A non-OK response whose only channel
   failures are `credits` or `token`, with no operator problems, is suppressed.
   These channel-owner states —
   `credits` (top-up needed) and `token` (reconnect needed) — are persistent
   and already surfaced on the dashboard, so they log a warning and keep the
   task green instead of emailing once a minute until the owner acts.
   Failure output includes safe nested diagnostics (category, known code,
   syscall, provider/service, HTTP error status and operation) plus a
   server-generated `run` identifier matching `cronRunId` in the structured
   `cron failure:` log entry. For example, `EAI_AGAIN` with
   `operation=auto_topup.lifetime_candidates` identifies a database lookup
   failure before lifetime reconciliation or new charges. Cause traversal is
   limited to eight nodes; `causeChainTruncated=true` marks a longer or cyclic
   chain. SQL, parameters, URLs, tokens, customer identifiers and raw provider
   bodies are excluded. Older responses without safe diagnostics name the
   failed job and withhold their raw details. These diagnostics do not change
   alert decisions, add retries, or resolve the underlying network failure.
   Optionally set **`HEALTHCHECK_PING_URL`** (Runtime Variable; healthchecks.io
   or a Uptime Kuma push monitor) — every tick the app answers with a valid
   payload attempts the ping. A tick that reports operator problems POSTs the
   sanitized error summary as the ping body (visible in the monitor's event
   log) and still exits non-zero, so Coolify emails the report. Only an
   unanswered tick (unreachable app, invalid or non-JSON body) stays silent,
   so the monitor alerts on silence when the app or the task is down, which an
   exit code can't report.
6. **Domain**: add the public domain to the app's Domains in Coolify and
   point its DNS at the Coolify server.

## 4. Coolify — dev app (`moderaty-dev`, branch `dev`)

Same as §3 with these deltas: branch `dev`; the **dev** Turso database, dev
Google OAuth client, dev Stripe keys; `DRY_RUN=true`; its own domain. The **Use Docker
Build Secrets** build setting (§3.4) applies here exactly as on prod — the
dev TURSO_* build variables reach the migrate gate as secret mounts, never
as build args. Scheduled Task
identical (ticks the dev DB). Every push to `dev` auto-deploys here, so this
instance doubles as the live branch-deploy that Netlify used to provide.

## 5. Google OAuth

- `APP_URL` constructs every OAuth `redirect_uri`
  (`src/lib/server/google.ts`), so `APP_URL` **must** be the public
  domain on prod and the dev domain on dev.
- Add to the **existing** clients (grants are per-client, so reusing the
  clients means **no channel reconnects**):
  - production client: `https://<public-domain>/api/auth/google/callback` and
    `https://<public-domain>/api/auth/google/login/callback`
  - dev client: the same two paths on `https://<dev-domain>`
- Keep the existing Netlify URIs registered until Netlify is retired (§7).

## 6. Cron model after cutover

- Prod and dev each drain through their own container's Scheduled Task; both
  hit `/api/cron` on localhost with `CRON_SECRET` in the Authorization header.
- Until Netlify is retired its production Scheduled Function keeps ticking the
  same production DB. Overlap requires every writer to run the same
  reservation-aware moderation version. The per-channel DB lease coordinates
  cron runs; it does not make older queue actions or reconciliation workers
  honor newer human-dispatch reservations.
- Retention sweeps (consent e-mails 10y, handles 30d) run inside the same
  endpoint and move to Coolify with it; `DRY_RUN` keeps both no-ops (I8).

## 7. Cutover & Netlify retirement (human-only, in order)

Each step has a verify gate; do not proceed past a failed gate.

For the first deployment of `human_dispatch_token` / `human_dispatch_state`,
pause both cron schedules and quiesce older moderation writers, including
manual queue/Undo requests and every app replica, before starting the new
version. Drain outstanding requests and investigate any unresolved remote
outcome. Apply and verify the additive migrations, start only reservation-aware
writers, and then resume scheduling. Both deployment targets must honor the
reservation before their schedules overlap. This is a human-operated cutover;
the additive database schema alone does not provide that runtime barrier.

Do not roll back to reservation-unaware code while a reservation exists.
Keep affected writers paused and investigate instead of clearing ownership
to permit a rollback. A paused dispatch can be released only with evidence
that its request never began or has settled; elapsed time and the current
YouTube comment state alone do not prove an earlier request cannot still land.
Record the evidence and reconcile the exact comment, intent, and dispatch
token with a guarded update so a newer owner cannot be overwritten. Production
record changes remain human-only.

1. **Dev app first** (dev DB is safe to break): deploy, check health, sign in,
   connect a channel, confirm the scheduled task ticks with `dryRun: true`.
2. **Prod app**: deploy, health, `DRY_RUN=true` manual tick
   (`curl -H "Authorization: Bearer <CRON_SECRET>" https://<app-fqdn>/api/cron`)
   → expect dry-run audit rows and no YouTube-side changes.
3. **DNS cutover** to the Coolify prod app's public domain — the externally
   visible step; schedule it.
4. **OAuth on the public domain** end-to-end, including an existing channel's
   token refresh (proves the reused prod client's grant is intact).
5. **Go live**: `DRY_RUN=false` on prod, trigger one tick, verify held
   comments appear in YouTube Studio.
6. **Soak 1–2 weeks** with Netlify production still published (its cron
   overlaps under the version barrier in §6 — or pause it from Netlify's Functions UI).
7. **Retire Netlify**: delete the Netlify site (stops its builds and
   Scheduled Function); optionally remove the Netlify redirect URIs from both
   Google clients. Leave `netlify.toml`, `netlify/`, and adapter-netlify in
   the repo — Netlify stays a supported target for anyone who wants it.

## 8. Open items / unverified details

- Exact current-UI location of Coolify **Scheduled Tasks** and the
  per-application webhook tab (research could not confirm; the features exist
  and are application-level — locate them in your Coolify version).
  **Verified 2026-08-18 against current Coolify docs** (llms-full.txt):
  application-level tasks exist and are scoped per application
  (`application_uuid` is included in `task_success`/`task_failed` webhook
  payloads; the API lists "Scheduled tasks on app/service") — only the exact
  dashboard tab location is undocumented, so locate it in your Coolify
  version at setup.
- `ORIGIN` no longer applies. **Verified 2026-11-10 against adapter-node 6.0.1 source and a built-server smoke test**: the handler does not read
  `ORIGIN`. It builds the request origin from the `Host` header (or `HOST_HEADER`) and assumes `https` unless `PROTOCOL_HEADER` names a header.
  SvelteKit 3's CSRF check compares a form POST's `Origin` header with that origin, so a proxy that rewrites `Host` or the scheme makes every
  form POST fail with 403 "Cross-site POST form submissions are forbidden". Deploy to `moderaty-dev` first, submit a form (the language
  switcher) and expect a 303. If it is a 403, set `PROTOCOL_HEADER=x-forwarded-proto` and `HOST_HEADER=x-forwarded-host` on the Coolify app
  (safe only when the proxy overwrites those headers).
  An app that still has `ORIGIN` set gets no boot error now (adapter-node 5 threw on an invalid value),
  so delete the variable on `moderaty-dev` and `moderaty-prod` when upgrading.
- Turso embedded replicas on the Coolify server are a possible future
  optimization (persistent disk) — out of scope; do not paper over
  availability with silent fallbacks (DEPLOY.md §6).
