# Build status

Last updated: 2026-10-23

## PostgreSQL development setup

- PostgreSQL 17 service `postgresql-x64-17` is running on `localhost:5432` (server version 17.5). PostgreSQL 18 is also installed on port 5433; SplitMate is configured for the confirmed PG17 instance.
- Checked for `splitmate_dev`; it did not exist, so it was created. No other database was modified.
- Created `.env.local` because none existed. It contains the local `DATABASE_URL`, a newly generated `AUTH_SECRET`, and `AUTH_URL=http://localhost:3000`. Secret values are intentionally not recorded here. `.env.local` is matched by `.gitignore` and verified with `git check-ignore`.
- Updated `drizzle.config.ts` to load the project's `.env.local` through `@next/env`, matching the documented Next.js configuration.
- Applied the two existing migrations (`0000_init`, `0001_audit_and_idempotency`) to `splitmate_dev`. Verified both rows in `drizzle.__drizzle_migrations` and all 10 expected public tables, including the idempotency, soft-membership, and settlement-reversal columns.

## Database-backed smoke flow

Ran the application locally at `http://localhost:3000` and verified:

1. Registered two local test accounts and logged into both.
2. Created a group as the first account and accepted its invitation as the second.
3. Added a ₹120 expense paid by the second account and split equally between both members.
4. Verified the database stores the total and payer contribution as 12,000 minor units and the two shares sum to 12,000. The group showed the payer owed ₹60 and the other member was owed ₹60.
5. Logged in as the owing member, recorded a ₹20 partial settlement followed by a ₹40 completion, and verified both members' balances returned to zero.
6. Reloaded the group page and confirmed the expense, both settlement records, activity, and zero balance persisted.

The development database currently contains these clearly named E2E test accounts, group, invitation, expense, and settlement rows. They were left in place as a reproducible local development fixture. The app server was stopped after testing.

## Checks

- `npm ci --offline=false --prefer-online --no-audit --no-fund` — passed after repairing the lockfile and corrupted dependency install; 408 packages installed. No direct dependency versions were changed.
- `npm run db:migrate` — passed; both checked-in migrations applied to `splitmate_dev`.
- `npm run typecheck` — passed (`tsc --noEmit`).
- `npm run lint` — passed (`eslint .`).
- `npm test` — passed: 1 test file, 6 tests.
- `npm run build` — passed on Next.js 15.5.28; all application routes compiled.
- The sandbox blocks some child processes with `spawn EPERM`; migration, test, build, and browser smoke checks were run with the required local process permissions. The application flow was exercised through the in-app browser against PostgreSQL 17.5.

## Implemented

- Auth.js credential registration/login and protected dashboard.
- Group creation, active membership, invitations, and invitation acceptance.
- Expense create/edit and soft deletion with revision snapshots and activity events.
- Multiple payers and equal, exact-amount, percentage, and weighted integer-minor-unit splits.
- Pairwise balances, suggested settlements, partial settlement recording, reversal records, and group activity.
- Transactional, idempotent expense and settlement writes.

## Remaining work

- Member leave/removal controls, analytics views, profile/account settings, receipt uploads, rate limiting, invitation email delivery, and development seed data are not implemented.
- Automated integration/browser tests are not included; the full database workflow above was manually verified in the local browser. Current Vitest coverage is six financial-engine tests.
- The local development `DATABASE_URL` uses the confirmed PostgreSQL `postgres` account. Do not reuse this local configuration in a production deployment; configure a least-privilege database role and separate secrets there.

## Phase 1 audit remediation (2026-10-22)

### Baseline and safety

- Confirmed the repository is still on `main`, has no commits, and all project files are untracked. No Git settings, branch, remote, staged content, or commit history were changed. `.env.local` remains ignored and untracked; no secret values were read into logs or documentation.
- Testing used unit tests and mocked action dependencies. `splitmate_dev` and its saved E2E records were not accessed or changed in this phase. No migrations or SQL were run.
- Node.js `v24.11.1`, npm `11.6.2`. Initial `npm ci` reported EUSAGE: the lock contained `@emnapi/wasi-threads@1.2.1` while Tailwind’s optional WASI binding required `^1.2.2`, and the lock lacked a required `@emnapi/core` entry. `npm install --package-lock-only --force --no-audit --no-fund` reconciled the optional entries. A subsequent clean `npm ci --no-audit --no-fund` completed successfully (`added 407 packages in 4m`).

### Findings addressed

| Finding | Root cause and fix | Verification | Remaining risk |
|---|---|---|---|
| SM-001 duplicate signup | Drizzle’s unique constraint exception used to escape the action and include query parameters. Signup now normalizes email and uses `onConflictDoNothing({ target: users.email })`; a duplicate returns inline action state. | `src/app/actions.test.ts` covers a successful insert/redirect followed by a duplicate result for the same email; mocked database. `npm test` passes. | This Phase 1 regression is mocked; no additional live PostgreSQL duplicate-signup test was run. |
| SM-002 sensitive error logging | Form-action DB failures are caught at the action boundary, logged only with a validated error code, then replaced with a generic exception. Credential lookup uses the same sanitized logger. | Regression injects a fake Drizzle-like error containing an email and password-hash sentinel; neither is present in captured `console.error` output. | Server-component database read failures were not exhaustively injected; the credential and submitted-form boundaries are covered, while a global DB logging policy remains future hardening. |
| SM-003 user-facing failures | Expected validation and authorization errors return action state through the shared `ActionForm`; unexpected errors go to a generic `error.tsx`. Added shared `not-found.tsx`. Existing authorization checks remain in place. | Tests cover duplicate signup, non-member expense rejection with no `insert`/transaction, and generic unexpected failure behavior. | Auth login failures continue using Auth.js redirects; no full browser interaction test was run in this phase. |
| SM-004 money overflow | Set the standalone finance parser’s maximum to 2,147,483,647 paise (₹21,474,836.47), matching PostgreSQL `integer`; amount parsing occurs before DB writes. | Finance tests cover maximum, maximum + 1 paise, zero, negative, and oversized input. An action test confirms oversized expense input returns inline validation and makes no writes. | PostgreSQL integer columns remain unchanged by design. |
| SM-008 missing headers | Added production CSP and baseline frame, MIME-sniffing, referrer, and permissions headers. HSTS is included only when production `AUTH_URL` is HTTPS. No `unsafe-eval`; CSP permits inline scripts/styles used by current Next rendering. | Production build passed; a local production GET `/login` returned HTTP 200 with CSP, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy, and Permissions-Policy. HSTS was correctly absent for the local HTTP `AUTH_URL`. | The HTTPS HSTS branch was not exercised over TLS. CSP permits `'unsafe-inline'`; a browser console/CSP violation review remains to confirm the policy against all interactive routes. |
| SM-013 production dependencies | Updated `drizzle-orm` from 0.44.7 to 0.45.4 (fixes GHSA-gpj5-g38j-94v9) and scoped a PostCSS override to 8.5.31. Kept Next on 15.5.28, the current 15.5 maintenance version; no forced Next major upgrade. | `npm audit --omit=dev --json`: 0 vulnerabilities. `npm ci` and all quality checks passed. | Full `npm audit` still reports 12 development-tool advisory entries (5 moderate, 5 high, 2 critical), including Vitest/tinypool, ESLint/fast-glob, and drizzle-kit legacy tooling. Upgrading these safely requires separate toolchain compatibility work. |

### Final Phase 1 verification

- `npm ci --no-audit --no-fund` — passed, 407 packages installed from the repaired lockfile.
- `npm run typecheck` — passed (`tsc --noEmit`).
- `npm run lint` — passed (`eslint .`).
- `npm test` — passed: 2 files, 11 tests.
- `npm run build` — passed on Next.js 15.5.28; routes compiled.
- `npm audit --omit=dev --json` — passed: 0 production vulnerabilities.
- Full `npm audit --json` — reports 12 development-tool advisory entries; see SM-013 remaining risk above.
- Production server smoke — `GET http://localhost:3100/login` returned 200 and the configured security headers; server stopped after verification.

### Not included in this phase

No expense/member lifecycle or settlement features were changed. Rate limiting, JWT session revocation, email verification, and full database integration/action authorization coverage remain outstanding. No live database E2E path was rerun because this phase used isolated mocks to keep `splitmate_dev` untouched.

## Phase 2 — financial integrity and real PostgreSQL (2026-10-22)

### Database isolation and migrations

- PostgreSQL 17.5 answered queries at `localhost:5432`; the Windows Service Control Manager query itself was blocked by the execution sandbox.
- Confirmed the dedicated scratch database did not exist and created `splitmate_phase2_20261022`. Applied only the two checked-in Drizzle migrations to that database. Catalog verification returned 10 public tables, 2 migration records, and 4 amount checks.
- Phase 2 commands explicitly redirected `DATABASE_URL` to the scratch database. `splitmate_dev` and its records were not queried, migrated, or modified. `.env.local` remained ignored (`.gitignore:8`) and was never printed.
- The scratch DB now contains persistent, uniquely named Phase 2 fixture accounts and financial records. Test commands do not delete or truncate them.

### Added repeatable checks

- `npm run db:migrate:test` — passed; the guarded helper invoked Drizzle only against `splitmate_phase2_20261022`.
- `npm run test:db` — passed, 1 file / 15 real PostgreSQL action integration tests. The test harness substitutes Auth.js session and Next.js redirect/cache context; action logic, Drizzle, PostgreSQL transactions, lock behavior, and persisted rows are real.
- `npm run test:auth-http` — HTTP auth smoke passed registration, duplicate signup, login, session lookup, and protected group-route access. Logout cleared its response cookie, but replay of the captured pre-logout JWT still authenticated. Session revocation is a confirmed remaining security issue.
- The auth HTTP test scanned 971 bytes of captured server output without printing it. It found no test password/email, stored bcrypt hash, session-cookie token value, or Drizzle SQL/parameter diagnostics. This scan did not exercise invitation URLs or forced unexpected database errors.
- No real browser automation was run. Database tests verify persistence with a fresh SQL read; PostgreSQL or app process restart persistence was not tested.

### Confirmed financial behavior and pending decisions

- The real database reproduces the SM-009 issue. Alice pays ₹100 split equally with Bob; Bob records a ₹50 payment to Alice. Editing the expense to ₹60 leaves Alice owing Bob ₹20; soft-deleting it leaves Alice owing Bob ₹50. No financial policy change was made.
- Current settlements are group-net and immediately affect balances when entered by the payer; the recipient does not confirm. For B→A ₹50 and A→C ₹50 underlying pairwise obligations, the current group-net recommendation is B→C ₹50. The tests verify the group balances reach zero.
- Recommended rules, alternatives, consequences, and confirmation-required group lifecycle proposals are recorded in [SPLITMATE_AUDIT_REPORT.md](SPLITMATE_AUDIT_REPORT.md), section M. Expense freeze after active settlement and pairwise transfers with recipient confirmation are recommendations only; no corresponding behavior has been implemented.

### Schema consistency and verification

- The existing migrations already created positive expense/settlement and non-negative payer/share constraints. The Drizzle schema now declares those same four named constraints so future generated migrations reflect the live schema; no migration was needed for this metadata alignment.
- Settlement validation reads on a single Drizzle transaction connection are sequential now. This avoids node-postgres's warning about concurrently queueing `client.query()` calls on one transactional client.
- Removed overview links to the absent `/analytics` and `/settings` routes. Moved logout access into a shared authenticated root-layout bar; HTTP verified it renders on the authenticated group-creation route.
- `npm run typecheck` — passed.
- `npm run lint` — passed with no warnings.
- `npm test` — passed, 11 unit tests; the 15 database tests are intentionally skipped unless run through `npm run test:db`.
- `npm run build` — passed on Next.js 15.5.28 after a sandbox-only EPERM creating ignored `.next/types`; the retry with local process permissions compiled and completed page-data/build tracing.
- `npm audit --json` — could not refresh advisories: npm's advisory endpoint failed with `getaddrinfo ENOTFOUND registry.npmjs.org`. Last successful Phase 1 audit remains the available result (0 production advisories; 12 development-tool advisory entries). Dependencies were not changed in Phase 2.
- Added `.github/workflows/ci.yml` to run migration, typecheck, lint, unit and database/HTTP integration tests, and production build on GitHub Actions. It has not yet run on GitHub.

### Remaining gaps

- Phase 3 policy direction is approved, but legacy settlement interpretation is unresolved: read-only inspection found two unreversed group-net settlements in one group with no receipt/dispute state. No Phase 3 migration or implementation has been applied. See `SPLITMATE_AUDIT_REPORT.md` for migration options and recommendation.
- Logout does not revoke JWTs already copied by a client. Member leave/removal/role succession/archive, analytics, receipts, email verification, rate limiting, and seed data remain incomplete.
- No browser automation, invite-token log scan, unexpected DB-error log injection, production deployment test, or GitHub CI run was performed in Phase 2.

## Phase 3 — accounting cutover and group lifecycle (2026-10-23)

### Migration and existing development data

- Created a separate scratch database `splitmate_phase3_20261023` and applied the checked-in migrations. The Phase 3 migration also applied successfully to the separate Phase 2 scratch database. No scratch database was reset or cleared.
- After the Phase 3 PostgreSQL suite passed, applied `npm run db:migrate` to the explicitly configured `splitmate_dev`. It now has 3 migration records. Read-only verification confirmed the affected group remains `legacy`, ledger epoch 0, with its one active expense and two unreversed settlement rows still present and tagged `legacy`; amounts remain ₹120 total expense and ₹60 settlement total. No cutover was accepted in the development database.
- Legacy rows were not converted into confirmed payments. Existing groups remain on legacy mode until an authorized active admin reviews and accepts the per-group snapshot. The affected group's proposed snapshot remains A ₹0 / B ₹0 with no opening obligations, derived from its ₹60 expense and the two old payments of ₹20 and ₹40. This records the current ledger result; it is not evidence that either recipient confirmed receipt.
- `.env.local` was not printed or written into these reports. The app continued to use the existing local PostgreSQL configuration; Git settings were not changed, and there was no commit or push.

### Implemented behavior

- Added immutable per-group cutover snapshots, accepted actor/time, source-history digest/reference, and opening obligations. Admin acceptance locks the group, recomputes and compares the proposed hash, records a single snapshot, and changes the ledger epoch in one transaction. Legacy history is excluded together after acceptance so it cannot be counted alongside opening obligations.
- New pairwise payments are pending until recipient confirmation. Recipients may dispute, payers may cancel pending payments, partial payments are supported, and confirmed payments may be reversed through an audited correction. Pending payments reserve pair capacity; disputed/cancelled/reversed payments do not reduce the obligation. Group-row serialization protects over-settlement and concurrent cutover.
- Expense edits/deletions preserve revisions and are blocked if a proposed change affects obligations with pending or confirmed payments; pre-cutover expense accounting is frozen after acceptance. Group leave/removal preserves historical membership and expense records, former members can settle outstanding pairs, role succession protects the last admin, archived groups reject new expenses/invitations while allowing settlement resolution, and rejoining creates a fresh membership episode.
- Added the group cutover/reconciliation controls and pairwise payment status/lifecycle UI. Financial calculations remain in `src/lib/finance.ts`.

### Verified commands and results

- `npm run db:migrate:phase3-test` — passed on the isolated Phase 3 scratch database.
- `npm run test:phase3-db` — passed, 8 real PostgreSQL tests. Coverage includes zero-opening and non-zero zero-sum cutover, unchanged balances at acceptance, concurrent idempotent acceptance, legacy double-count prevention, pending/confirmed/disputed/cancelled/reversed and partial payments, over-settlement/concurrent reservation, expense edit/deletion guards, former-member settlement, admin succession, archive behavior, deliberate rejoin, and invitation reuse rejection.
- `npm run test:db` — passed, 15 real PostgreSQL action tests on the separate Phase 2 scratch database after its additive migration.
- `npm run test:auth-http` — passed against the Phase 3 scratch DB: signup, duplicate signup, login/session, protected route, logout cookie clearing, and protected-page navigation. Captured logs were scanned without printing them; no test password/email, password hash, token, or SQL parameter diagnostics were found. The test also confirms a copied pre-logout JWT still authenticates after cookie clearing; server-side session revocation remains unresolved.
- `npm test` — passed: 15 unit tests; 23 opt-in database tests skipped in the default run.
- `npm run typecheck` — passed when rerun after the build generated `.next/types`. An initial concurrent typecheck/build race reported missing generated types; it was not a source type error.
- `npm run lint` — passed with no warnings.
- `npm run build` — passed on Next.js 15.5.28, compiled all routes and completed static generation/tracing. One initial parallel build failed with an `.next/static` EPERM; the sequential retry passed.

### Remaining risks and gaps

- The admin must inspect and accept the legacy group's opening snapshot in the application. No data migration or admin decision can establish whether the two historic payments were received; the accepted snapshot carries forward the current net result.
- Copied Auth.js JWTs remain valid after logout until expiry. Add server-side revocation or a short-lived session strategy before treating logout as immediate token invalidation.
- HTTP auth verification does not cover invitation-token flows or injected unexpected database failures. No browser automation, process-restart persistence test, production deployment, npm advisory refresh, or hosted GitHub Actions run was performed in this phase.
- Confirmed-payment reversal currently uses an audited state/event path. Reconciliation of arbitrary external payment disputes and notification/delivery remain operational concerns.

## Phase 3 policy preflight — 2026-10-23

- Read the requested current docs, schema, migrations, actions, financial module, and integration test harness before changes.
- Read-only PostgreSQL inspection: `localhost:5432`, server 17.5, `splitmate_dev`, 10 public tables, 2 migration records; 3 users, 4 groups, 1 active expense, 0 revisions, 2 unreversed settlements in 1 group, 5 membership rows, 0 inactive rows, and 8 activity events. No personal values or secrets were selected or printed.
- The two legacy settlements have payer/recipient fields but no recipient confirmation/dispute state. The database does not establish whether they may be treated as confirmed pairwise transfers. `splitmate_dev` was not modified.
- Added the proposed additive schema, API/UI, lifecycle, expense correction, and backwards-compatibility plan plus migration options to `SPLITMATE_AUDIT_REPORT.md`.
- **Not implemented yet:** settlement state machine, pairwise ledger, expense correction guard, membership episodes/lifecycle, archival, and new tests. No migration was applied to either database in this phase.
- Awaiting choice between per-group reconciliation (recommended), permanent legacy accounting for existing groups, or explicit acceptance of the risky confirmed-pairwise interpretation. Scratch-first schema migration and all Phase 3 checks remain pending that choice.
- Exact affected-group ledger, proposed zero opening snapshot, additive migration/cutover sequence, UI, and forward-only rollback plan are now documented in `SPLITMATE_AUDIT_REPORT.md`. The two legacy transfers move A→B by ₹20 and then ₹40 against an initial A→B ₹60 debt, leaving both member net balances zero. This is a ledger calculation, not proof of receipt.

## Phase 4 — session security and persistence (2026-10-23)

### Session logout revocation

- Replaced cookie-only logout semantics with a database-backed per-user `session_version`. Auth.js reads the current version from PostgreSQL for session validation and fails closed if the database cannot validate it. Logout increments the stored version; a JWT with an old or missing version cannot authenticate. This revokes all sessions for that user, not just the browser that logged out, and adds one user-row read to session validation. Users with pre-migration tokens must sign in again.
- Added migration `0003_session_revocation.sql`; applied the additive migration to `splitmate_dev`. No existing group/expense/settlement records were changed. Read-only verification confirmed the affected group remains `legacy`, ledger epoch 0, with one active expense, two unreversed legacy settlements, and zero accepted cutovers.
- `npm run test:auth-http` passed: signup, duplicate signup, login/session lookup, protected-route access, logout, copied-token replay rejection, and fresh login/protected access all passed. The captured app logs were scanned without printing them; the scan found no test credentials, hashes, tokens, or sensitive SQL parameters.

### Scratch persistence and app restart

- `npm run db:migrate:phase4-test` passed on a newly created, separate `splitmate_phase4_20261023` database and applied all four migrations from clean state.
- `npm run test:phase4-persistence` passed (one real-PostgreSQL fixture test plus real Next.js HTTP checks). It created isolated accounts, accepted an invitation, created and edited an expense, confirmed a partial pairwise payment, accepted a legacy-group opening snapshot, stopped and restarted the application, then verified fresh reads, revision/settlement/activity/membership history, and a single persisted opening snapshot. PostgreSQL was left running. The restart log scan passed without printing captured log content.
- The Phase 4 scratch check verifies restart persistence for its fixtures. It does not verify a PostgreSQL service restart; the user's PostgreSQL service was not restarted.

### Final checks

- `npm run typecheck` — passed.
- `npm run lint` — passed without warnings.
- `npm test` — passed: 15 unit tests; 24 opt-in database tests were skipped in the default run and were exercised separately below.
- `npm run test:db` — passed: 15 real PostgreSQL action integration tests.
- `npm run test:phase3-db` — passed: 8 real PostgreSQL accounting/lifecycle tests, including concurrent cutover and settlement checks.
- `npm run test:auth-http` — passed, including JWT replay rejection and fresh post-logout login.
- `npm run test:phase4-persistence` — passed, including application stop/restart and post-restart reads.
- `npm run build` — passed.
- `git check-ignore .env.local` — confirmed ignored. `.env.local` values were not printed or added to documentation.

### Not verified / remaining gaps

- CUA browser automation could not connect to the local Next.js process (`ERR_CONNECTION_REFUSED` / timeout). Real-browser visual interactions, mobile layout, keyboard navigation, and screen-reader behavior were not verified in this phase. The real Next.js server was exercised over HTTP by the auth and persistence scripts; financial state transitions were exercised through server actions against PostgreSQL.
- PostgreSQL service restart durability was not tested because it would affect a user-managed service and was not necessary to establish application-restart persistence.
- No hosted GitHub Actions run, production deployment, fresh dependency advisory refresh, or injected database-failure log test was performed.
- The development legacy group's cutover remains unaccepted. Its existing financial rows remain unchanged.
- No commit or push was made; Git remote/configuration was not changed.
