# FiMs Dashboard — agent notes

Mobile PWA replacing the Google Sheet "Strategy" dashboard. Bun + Vite + React 19 + TypeScript + TailwindCSS v3 (`tailwind.config.ts`). All icons from `@tabler/icons-react`. Serverless API routes live in `api/` and deploy on **Vercel** (project `fims-dashboard`, git-linked — a push to `master` auto-deploys production; never use `vercel --prod`). `server.ts`/`server.mjs`/`railway.json` are legacy from the Railway interlude (trial expired 2026-12-17). Serverless rules: **never fire-and-forget** — work detached from the response (`void promise`) is killed when the invocation freezes; await scans/writes, use watermarks so killed work resumes, and put explicit timeouts on every outbound call. Cold instances re-read each Neon KV key once per process — acceptable for a single-user app.

**Neon compute-hours are the scarce resource** (scale-to-zero needs 5 min of silence, every query resets the timer). All persistence access goes through `src/lib/storage.ts`, which is memory-first: `lastGood` is memory-only, `tracked_positions`/`offchain`/`push_subscriptions`/`alert:state` are read-through cached with invalidation on writes — a fully cached `/api/dashboard` or `/api/cron` run performs **zero** Neon queries. Only rare durable user writes (position/offchain edits, push subscribe) and once-per-process cold reads hit the DB. Invalidation is per-instance — sibling serverless instances can serve cached reads until recycled (accepted degradation: Neon stays the source of truth, worst case is minutes of stale positions/alerts, no corruption). One exception: the post-execution grace window (`invalidateLastGood` after rebalance/topup/restore/switch tx) is DURABLE — its bypass timestamp is written to Neon KV and mirrored by every instance (≤1 small query per 20s per instance while the dashboard is being read), so members always refetch live positions right after an operation no matter which instance serves them. Cron cadence: cron-job.org day job every 10 min (7h–22h Europe/Paris) + night job every 30 min (23h–6h).

**Node version matters: the Vercel project is pinned to Node 24.x (`engines`/`/.nvmrc` agree) — Node 26's undici hangs outbound fetches.** Neon queries go through a dedicated undici `Agent` with keep-alive disabled (`src/lib/storage.ts`) so idle-killed pooled sockets can't hang requests.

## Commands

- `bun test` — fixture tests reproducing the Strategy sheet cells
- `bun run typecheck` — tsc across app / node (api) / service-worker configs
- `bun run lint` — eslint
- `bun run build` — vite build + service worker (`dist/sw.js`) + manifest
- `bunx prettier --write .` — formatting (config in package.json)

## Versioning

V1 starts at `1.0.0` (shown in Settings from `package.json`). Every commit touching `Dashboard/` bumps the patch version (`1.0.0` → `1.0.1`…), done automatically by the local hook `.git/hooks/pre-commit` (skipped if the commit already changes `"version"` by hand — use that for minor/major bumps). The hook is not versioned: if it's missing, bump `package.json` manually in each commit.

## Fixture mode

`http://localhost:<port>/?fixture` loads `src/lib/__fixtures__/sheet-2026-11-06.json` instead of `/api/dashboard`. Gated on localhost hostname — unreachable in production. Used for screenshots/tests.

**Fixture test expectations come from the Google Sheet snapshot of 2026-11-06 — never edit them to make tests pass.** If a computed value differs, fix the code or report the mismatch.

## Environment variables (names only — see `.env.example`)

`GOOGLE_API_KEY`, `JUPITER_API_KEY`, `DASHBOARD_PASSWORD`, `AUTH_SECRET`, `CRON_SECRET`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`, `DATABASE_URL` (Neon Postgres — optional locally; app degrades to no persistence), `HELIUS_API_KEY` (Solana RPC for the Rebalance/Restore features — server-side only), `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` (cron danger e-mails — recipients are `ALERT_EMAILS` in `src/lib/config.ts`), `CRONJOB_ORG_API_KEY` (cron-job.org REST key for `/api/cronwatch` — hourly audit of every job on the account: disabled/failing/stalled alerts by push + e-mail; `CRONWATCH_IGNORE` optionally overrides the built-in dev-job exclusion list). Schema: `db/schema.sql` (`kv` + `push_subscriptions` + `tracked_positions` tables). `tracked_positions` holds user-added positions (manual / jupiter wallet / kamino wallet) managed via `api/positions.ts` (auth required); they feed `Inputs.extraPositions` — displayed and added to €/day totals but never injected into the sheet formula rows.

Auth fails closed: without `DASHBOARD_PASSWORD` + `AUTH_SECRET`, `/api/login` returns 500 and all authed routes return 401.

## Scheduling

Alert checks run via `GET|POST /api/cron` (auth: `Authorization: Bearer ${CRON_SECRET}` or `x-cron-secret` header). Scheduling is via **cron-job.org every 10 min — never Vercel cron** (Hobby plan limit breaks deploys).
