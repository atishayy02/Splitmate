# SplitMate

SplitMate is an expense-sharing web app for friends, trips, and households. The initial implementation uses Next.js App Router, TypeScript, PostgreSQL, Drizzle ORM, and Auth.js credentials sessions. Money is stored as integer minor units (paise for INR).

## Requirements

- Node.js 20.9 or later and npm
- PostgreSQL 14 or later
- Windows PowerShell (commands below also work in a POSIX shell with path changes)

## Setup on Windows

1. Install Node.js and PostgreSQL.
2. In this directory, run `npm ci`. If npm is configured for offline cache resolution, use `npm ci --offline=false --prefer-online --no-audit --no-fund` so npm resolves the complete lockfile.
3. Create a local development database named `splitmate_dev` if it does not already exist (or create it using pgAdmin).
4. Create `.env.local` from `.env.example` and set `DATABASE_URL=postgresql://<user>:<URL-encoded-password>@localhost:5432/splitmate_dev`, a new random `AUTH_SECRET`, and `AUTH_URL=http://localhost:3000`. Keep `.env.local` private; Git ignores it.
5. Apply the checked-in migrations to the development database with `npm run db:migrate`. The Drizzle config loads `.env.local`. `npm run db:generate` is for schema changes and is not needed for setup.
6. Start the app using `npm run dev`, then open http://localhost:3000.
7. Create an account from the sign-up page.

Use `npm test`, `npm run typecheck`, `npm run lint`, and `npm run build` for checks. A development seed script and demo credentials are not included yet. On Windows, security software or sandbox restrictions can prevent Vitest/Next from starting subprocesses; run those commands in a normal local terminal if they report `spawn EPERM`.

## Current functionality

- Account registration with bcrypt password hashing and Auth.js credential login/session cookies.
- Private dashboard, group creation, active group membership view, and expense history/details.
- Expense editing with revision snapshots and soft deletion with activity history.
- Multiple payers and equal, exact-amount, percentage, and weighted expense splits, with stable integer-paise allocation.
- New groups use pairwise settlements between a debtor and creditor. A payment stays pending until the recipient confirms it; pending payments reserve pair capacity but do not lower balances. Recipients can dispute, payers can cancel pending payments, and confirmed payments require an audited reversal. Existing groups keep legacy group-net accounting until an admin reviews and accepts an opening-balance cutover.
- Expiring invitation links with optional email restriction and revocation.
- Financial helpers for equal/exact/percentage/weighted splits, balances, pairwise attribution, suggested transfers, and partial settlement arithmetic.
- PostgreSQL schema for users, groups, memberships, invitations, expenses, payers, shares, settlements, and activity events.
- Responsive dashboard and mobile bottom navigation.

## Current limitations

Analytics views, profile/account settings, receipt uploads, rate limiting, invitation email delivery, and development seed data are not implemented. Expense and settlement activity is recorded, but the activity view is currently group-level. Membership lifecycle controls are documented and implemented; visual browser usability for those controls was not verified in Phase 4. No demo credentials are provided.

PostgreSQL is configured locally for development. Earlier browser smoke checks covered registration/login and core group/expense flows. The current Phase 4 verification and its exact scope are recorded in [BUILD_STATUS.md](BUILD_STATUS.md) and [SPLITMATE_AUDIT_REPORT.md](SPLITMATE_AUDIT_REPORT.md); current authentication, database persistence, restart, and browser limitations supersede older notes below.

## Phase 1 security and validation notes

- Registration handles duplicate emails as an inline form error and normalizes whitespace/case.
- Form actions return safe feedback for expected validation and authorization failures. Unexpected failures are logged with a sanitized database error code and shown through the shared generic error boundary.
- INR monetary inputs are capped at ₹21,474,836.47 (2,147,483,647 paise), matching PostgreSQL `integer` storage.
- Production responses set CSP, frame, MIME-sniffing, referrer, and permissions headers. HSTS is emitted only for production configured with an HTTPS `AUTH_URL`. CSP permits inline scripts and styles used by the current Next.js rendering and CSS output; `unsafe-eval` is not enabled.
- The unit tests use a mocked database. Opt-in real PostgreSQL action tests target only `splitmate_phase2_20261022`; the HTTP auth smoke uses the real Next.js app and that same scratch database.

## Real PostgreSQL integration tests

Create the dedicated `splitmate_phase2_20261022` database once if it does not exist, then run:

```powershell
npm run db:migrate:test
npm run test:db
npm run test:auth-http
```

These helpers rewrite the configured local database URL to the fixed scratch database before migration or tests. They do not run against `splitmate_dev`, do not clear existing test data, and create uniquely named test accounts and records on each run. `test:db` exercises the actual Server Actions, Drizzle queries, PostgreSQL transactions, and concurrency while substituting only Auth.js session/request context. `test:auth-http` runs signup, duplicate signup, login, session lookup, protected-route access, and logout over HTTP through a real local Next.js server.

Phase 4 auth HTTP testing confirms copied pre-logout JWT replay is rejected after logout, while a fresh login works. Revocation increments a database-backed per-user session version, so logout also invalidates that user's other active sessions. The log scan covered captured auth-flow output; it did not inject unexpected database failures.

Missing Analytics and Settings links were removed from the overview. Logout is now available in a shared top bar for authenticated routes; the HTTP smoke verified it on the group-creation page.

Phase 3's scratch suite passes 8 PostgreSQL integration tests for cutover, settlement states, expense corrections, concurrency, lifecycle, archiving, and rejoining. `splitmate_dev` has the additive Phase 3 and Phase 4 migrations; its affected legacy group remains in legacy mode pending admin review. Existing settlements were not reinterpreted. Phase 4 added a scratch persistence check across application restart; see the reports for exact scope and remaining risks. GitHub Actions CI is configured but has not run on GitHub.

## Phase 4 verification (2026-10-23)

Verified locally: `npm run typecheck`, `npm run lint`, `npm test` (15 passed; 24 DB-opt-in tests skipped in this default run), `npm run test:db` (15 passed), `npm run test:phase3-db` (8 passed), `npm run test:auth-http` (including old-JWT replay rejection and fresh login), `npm run test:phase4-persistence` (including application restart and fresh reads), and `npm run build` all passed. Phase 4 used an isolated scratch PostgreSQL database; the PostgreSQL service was not restarted. The development legacy group remains unaccepted, and its financial rows were preserved. Visual browser/mobile QA was not possible because the available browser automation could not connect to the local server. See [BUILD_STATUS.md](BUILD_STATUS.md) for limits and test details.

The dependency advisory lookup could not refresh during Phase 2 because `registry.npmjs.org` did not resolve in this environment. The last successful Phase 1 audit reported zero production advisories and 12 development-tool advisory entries.
