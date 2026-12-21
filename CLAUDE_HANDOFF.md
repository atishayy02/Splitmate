# SplitMate handoff for Claude

## Mission

Continue the existing SplitMate project in this repository. Do not scaffold a replacement or discard existing work. Begin by reading `README.md`, `BUILD_STATUS.md`, `SPLITMATE_AUDIT_REPORT.md`, `package.json`, `package-lock.json`, current Git status, then inspect the relevant code. The latest Phase 4 section of `BUILD_STATUS.md` and `SPLITMATE_AUDIT_REPORT.md` is authoritative when older phase notes conflict with it. Preserve the current database and all user data. Do not expose secrets, print `.env.local`, reset Git, change the remote, commit, or push.

## Product summary

SplitMate is a group expense-sharing app for friends, trips, and households. It uses INR and integer minor units (paise) for all money. The app supports registration/login, groups and invitations, expenses with multiple payers and configurable splits, pairwise settlements with recipient confirmation, historical revisions and activity, and a special legacy-accounting cutover for old groups.

### Approved accounting rules

- Expenses support equal, exact-amount, percentage, and weighted splits; multiple payers are supported. Keep calculations in the standalone financial engine (`src/lib/finance.ts`), not in UI components. Stored money is integer paise.
- New groups use pairwise accounting. A payment links a specific debtor and creditor. It begins pending; pending and disputed payments do not reduce confirmed balances. Pending payments reserve pair capacity. The recipient can confirm or dispute; the payer can cancel a pending payment. Partial payments are supported. Confirmed payments need an audited reversal/correction. Transaction locks prevent concurrent over-settlement.
- Editing/deleting an expense preserves revisions and is blocked if it would affect accounting involving pending or confirmed settlements. Deletion is soft deletion. Do not silently alter balances or remove historical records.
- Existing groups start in legacy group-net mode. An authorized admin must review and accept an explicit opening-balance snapshot before that group transitions to the new pairwise ledger. Cutover is immutable, auditable, hash-checked, idempotent, and serialized. Legacy rows are retained and excluded together from the new epoch so they are not double-counted. Acceptance does not itself change member net balances.
- Do not infer recipient confirmation for historical group-net settlements. Never reinterpret legacy settlements as pairwise payments automatically.
- Group departure/removal retains membership and financial history. Outstanding balances remain resolvable by former/inactive members. Role changes require authorization and may not remove the last admin; creator succession is required before departure unless using the defined archive flow. Archiving prevents ordinary new expenses/invitations but allows final settlement/reconciliation. Rejoining creates a fresh membership episode without old privileges. Invitations cannot silently restore prior membership/roles.

## Architecture and setup

- Windows repository: `C:\Users\Manis\Desktop\SplitMate`.
- Next.js App Router, React 19, TypeScript, Auth.js credentials, PostgreSQL, Drizzle ORM, Vitest. See `package.json` for exact dependencies/scripts.
- Node 20.9+ and PostgreSQL 14+ are documented requirements. Local development DB is `splitmate_dev` on the user's local PostgreSQL instance at `localhost:5432`. `.env.local` exists, is ignored by Git, and contains sensitive values. Do not print it, include values in diagnostics, or ask the user to paste secrets. Use `.env.example` only to understand required variable names.
- The user's `splitmate_dev` must be preserved. The affected historical group has one active expense, two unreversed legacy settlements, legacy accounting mode, epoch 0, and no accepted cutover. It stays in legacy mode until an authorized admin makes an explicit decision in the app. Do not accept cutover as part of development/testing.
- Use named, dedicated scratch databases for integration and migration testing. Existing helpers target separate Phase 2/3/4 scratch databases. Read the scripts before running them; do not drop/reset/truncate databases. Do not restart PostgreSQL. App-process restarts are safe and already used by the Phase 4 persistence test.
- Drizzle schema is in `src/db/schema.ts`; migrations are under `drizzle/`; connection/config is in `src/db` and `drizzle.config.ts`. Read migration journal and test migration scripts before changing schema.

## Authentication security

Auth.js currently uses JWT sessions plus DB-backed per-user `session_version`. JWT/session validation compares the signed token version against the current database value; logout increments the DB version and invalidates copied tokens and every other active session for that user. A missing/stale version must fail closed. DB errors must not authenticate. This adds a DB read to session validation and means logout on one device signs the user's other devices out too. Keep tokens, password hashes and SQL params out of logs.

Regression coverage in `scripts/auth-http.integration.mjs` verifies copied pre-logout token replay is rejected, fresh login works, and a protected route is accessible with the fresh session.

## Verified state (latest Phase 4 results)

The latest documented verification says these passed:

```text
npm run typecheck
npm run lint
npm test                         # 15 passed; 24 DB-opt-in tests skipped
npm run test:db                  # 15 real PostgreSQL action tests
npm run test:phase3-db           # 8 real PostgreSQL accounting/lifecycle tests
npm run test:auth-http            # JWT replay after logout rejected; fresh login passed
npm run test:phase4-persistence  # real PostgreSQL and app stop/restart persistence
npm run build
```

Also recorded as passed: `npm run db:migrate:phase4-test` applied four migrations in order on a fresh separate Phase 4 scratch DB. The Phase 4 persistence fixture included account/session, group/invitation acceptance, expense create/edit, partial confirmed pairwise payment, legacy snapshot acceptance, app restart, fresh reads, audit/revision history, and one persisted snapshot. The PostgreSQL service was not restarted.

`splitmate_dev` received additive migrations; read-only verification showed its financial rows intact and the legacy group uncutover. `.env.local` was confirmed Git-ignored. No commits or pushes were made.

### Verification limits

- CUA/browser automation could not connect to the local Next server (connection refused/timeout). Visual browser behavior, mobile layout, keyboard and screen-reader flows remain unverified. Auth/persistence used real HTTP against Next; finance/lifecycle integration tests used real PostgreSQL and actual server actions.
- PostgreSQL service restart durability was not tested. Do not restart it without explicit permission.
- No hosted GitHub Actions run, production deployment, fresh dependency advisory lookup, or injected database-failure logging test is verified.
- Default `npm test` intentionally skips DB-opt-in tests; run the separate commands above to exercise them.

## Current known product gaps

README currently lists analytics views, account/profile settings, receipt uploads, rate limiting, invitation email delivery, seed data/demo accounts as not implemented. Activity is recorded, but its view is group-level. Browser usability remains unverified. Reassess these against actual code before claiming status.

## Repository caution

The most recent `git status --short` showed the project files (including docs, source, package files, migrations and scripts) as untracked (`??`) rather than tracked modifications. This is a repository-state anomaly and must be investigated before any Git operation. Do not stage or commit as a cleanup step; preserve `.git`, branch, remote, and files. Confirm status safely and ask the user before any action that would change tracking/history.

## Suggested next steps

1. Inspect current files and Git metadata/status; reconcile stale historic documentation with the latest Phase 4 records without deleting historical audit context.
2. Review auth/session implementation and test harness, settlement and cutover transactions, authorization checks, schema/migration consistency, and current UI. Fix bugs found while preserving approved accounting rules.
3. If continuing implementation, prioritize browser QA when an accessible local browser/server path is available, test unauthorized state transitions systematically, and improve activity/analytics polish only after regression tests. Use scratch DBs, isolated accounts, and freshly reviewed migration scripts.
4. Re-run all relevant checks and update status with exact commands/results, distinguishing verified facts from gaps. Never claim a browser, security, database, concurrency, or persistence test unless actually run.

## File map

- `src/auth.ts`: Auth.js config and session revocation.
- `src/db/schema.ts`, `drizzle/`: Drizzle schema and SQL migration history.
- `src/app/actions.ts`: server actions and authorization/transactions.
- `src/lib/finance.ts`: standalone financial algorithms.
- `src/app/*.test.ts`: mocked unit/action and opt-in database integration tests.
- `scripts/`: scratch DB migration, PostgreSQL integration, auth HTTP, and persistence restart harnesses.
- `README.md`: developer setup and product summary.
- `BUILD_STATUS.md`: phase-by-phase verified status (latest Phase 4 addendum is current).
- `SPLITMATE_AUDIT_REPORT.md`: detailed audit and historical findings (Phase 4 addendum supersedes old statuses).
