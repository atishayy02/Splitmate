# SplitMate — Product, Engineering & Reliability Audit

Audit date: 2026-10-22. Auditor stance: independent and skeptical. The audit below records the original baseline; the Phase 1 remediation performed on 2026-10-22 is appended in section L. No commits were made.

## How this audit was done (and its limits)

- All source was read: `actions.ts`, every page and component, `finance.ts`, the schema, both migrations, auth and DB setup, and config.
- Dynamic testing used a **production build** (`next build` and `next start` on port 3100) pointed at a **temporary scratch database** (`splitmate_audit_tmp`, created for this audit and dropped afterwards). The `splitmate_dev` database was **not touched**.
- Test accounts (`*@audit.test`) existed only in the scratch database.
- Server actions were exercised over HTTP as plain multipart form posts (progressive enhancement), with real auth sessions.
- **No real browser was driven.** Layout, responsiveness, keyboard navigation and visual accessibility were assessed from markup only and are **not verified**.
- Temporary files: `src/lib/audit.tmp.test.ts` was created and **deleted**. Scripts live in the session scratchpad, outside the repo.
- `.next/` was rebuilt by the audit. It is gitignored.
- `.env.local` was read only to derive the scratch connection. No secrets are reproduced here.

---

## A. Executive summary

**Maturity: early prototype / pre-alpha.**

**What genuinely works** (verified by execution):
- The financial core is sound. Integer-paise parsing, largest-remainder distribution (100,000 randomized cases with zero invariant violations), and net balances that always sum to zero.
- Authorization on the paths tested is solid. Anonymous users are redirected. Non-members get 404 on groups and expenses. Non-creator edit and forged cross-user actions are refused. Non-admin and non-member actions are blocked. Over-settlement is rejected.
- The group-row lock serialized 4 concurrent settlements against a ₹50 debt: exactly 2 were accepted.
- Idempotency keys on expense and settlement creation work.
- Invitations are single-use, expiring and hashed in the database.
- React escapes user content (an XSS probe in an expense description rendered inert).
- Migrations apply cleanly to an empty database. Typecheck, lint and build pass; the unit tests pass (6 of 6).

**Biggest risks:**
1. Every rejected operation (validation, authorization, duplicate email, oversize amount) surfaces as an **HTTP 500 generic error page**. There is no `error.tsx`, so users get no actionable feedback (SM-001, SM-003).
2. Duplicate-email signup is **broken**: it crashes with a 500 instead of showing the intended message. The crash also writes the user's **bcrypt hash and email into server logs** (SM-001, SM-002).
3. No rate limiting or lockout, no email verification, and **logout does not invalidate the session** (SM-005 to SM-007).
4. Group lifecycle is missing: no leave, remove, role change, or edit/archive group. Several accounting scenarios cannot even occur (SM-011).
5. Editing or deleting an expense after settlements silently flips money direction, with no guard or warning (SM-009).
6. Almost no automated tests. Only the pure math is tested; there is no coverage of actions, auth or the DB (section H).

**Readiness:**
- **Personal use** (you plus one or two trusted people on localhost or a private host): **Acceptable with caveats.** Avoid duplicate signups and oversize amounts.
- **Friends-only beta** (a handful of trusted users, deployed): **Not yet.** Fix P1s, add error feedback, security headers, rate limiting and a backup plan first.
- **Public launch:** **No.**

Also notable: the repository has **zero commits** (everything is untracked). There is no history and no backup of this work.

---

## B. Feature completeness matrix

| Feature / workflow | Status | Evidence | User impact | Recommended action |
|---|---|---|---|---|
| Registration (happy path) | Verified | E2E: signup, then login | Works | — |
| Registration, duplicate email | **Broken** | HTTP 500; `signUpAction` checks `error.code` on a wrapper error (SM-001) | Crash instead of message | Fix error unwrapping |
| Login / bad credentials | Verified | Redirect to `/login?error=CredentialsSignin`; generic message shown | Works | Add rate limit |
| Logout | **Partially Verified** | Cookie cleared, but replaying the old JWT still returns 200 (SM-006) | Stolen or old token stays valid | Server-side session store, or short expiry |
| Password reset / change / email verify | Missing | No code | Locked-out users are stuck | Add before beta |
| Route protection (anonymous) | Verified | 6 routes redirect to `/login` | Good | Add `middleware.ts` as defence in depth |
| Create group | Verified | E2E | Works | — |
| View group / dashboard | Partially Verified | Rendered via HTTP; layout not eyeballed | Works | Browser QA |
| Edit group, archive, delete group | Missing | No action exists (`archived` column is unused) | Cannot rename or retire a group | Add |
| Leave group / remove member / change role | Missing | Absent (README admits it); `left_at` is never set | Creator is the permanent sole admin | Add (SM-011) |
| Invitations (create, accept, revoke, expiry) | Verified (create, accept, single-use) | E2E. Revoke and expiry: code review only | Works, but token appears in a URL (SM-016) | Harden |
| Invitation email delivery | Missing | Admin must copy the link by hand | Friction | Optional pre-beta |
| Create expense (equal) | Verified | E2E, with idempotent retry | Works | — |
| Exact / percentage / weighted splits | Partially Verified | Unit and function-level checks; not via UI | Probably works | Add tests |
| Multiple payers | Partially Verified | Pure-function tests (S3); the form accepts them | Likely works | UI test |
| Edit expense | Verified (creator path) | E2E; revisions written | Works, but see SM-009 | Add guard |
| Delete expense (soft) | Partially Verified | Code review only (the button is a client component) | Looks correct | UI test |
| Backdating / expense date | Missing | `paidAt` is always `now()` (SM-017) | Cannot record past expenses | Add date field |
| Balances / net owed | Verified | E2E: 220 expenses, 20 paid, shows ₹90 | Correct | — |
| Suggested settlements | Verified | Greedy netting; UI lists them | Works | — |
| Partial and full settlements | Verified | E2E, plus the concurrency test | Works | — |
| Settlement reversal | Partially Verified | Function-level (S7); UI path by code review | Works | UI test; see SM-010 |
| Activity / audit history | Partially Verified | Events are written; revisions are not shown (SM-019) | History exists but is not user-visible | Surface it |
| Analytics, Settings, Profile | **Missing / dead links** | `/analytics`, `/settings` return 404 (SM-012) | Broken nav | Remove or build |
| Account deletion / data export | Missing | Absent | Privacy gap | Needed before public |
| Mobile and tablet responsiveness | Not Tested | Tailwind classes only | Unknown | Browser QA |
| Accessibility | Not Tested | Labels present; no focus or contrast testing | Unknown | Audit |

---

## C. Critical defects and bugs

### P1

**SM-001 — Duplicate-email signup crashes (HTTP 500) — CONFIRMED**
- File and function: `src/app/actions.ts`, `signUpAction` (the `catch` block, lines ~103–106).
- Repro: sign up twice with the same email. The second POST returns 500, and the server log shows `duplicate key value violates unique constraint "users_email_key"`.
- Expected: redirect to `/signup?error=exists`, which the signup page already handles.
- Root cause: drizzle-orm 0.44 wraps driver errors in `DrizzleQueryError`. The Postgres code is on `error.cause.code`, not `error.code`, so the check never matches and the error is rethrown.
- Fix: check `(error as {cause?: {code?: string}}).cause?.code === "23505"`, or use `onConflictDoNothing().returning()`. Add a regression test.

**SM-002 — Sensitive data written to server logs — CONFIRMED**
- Where: any failed Drizzle query. Observed on the SM-001 crash.
- Evidence: the log contains the full `insert into "users" …` statement with its **parameters**: email, name and the **bcrypt password hash**. 8 hash occurrences were found in the audit log.
- Root cause: Drizzle's `Failed query … params:` message, combined with Next logging uncaught action errors.
- Fix: catch DB errors at the action boundary and log only a sanitized code and message. Ensure production logging ships neither params nor hashes.

**SM-003 — All user-facing failures are unhandled 500s with no message — CONFIRMED**
- Where: every action uses `throw new Error("…")` for validation and authorization (`actions.ts`). No `error.tsx`, `loading.tsx` or `not-found.tsx` exists.
- Evidence: negative tests (non-member participant, non-creator edit, over-settlement, non-member settlement, oversize amount) all returned HTTP 500 with a generic HTML page. The specific message was **not present in the response body**. Production Next masks thrown messages.
- Impact: a user who types a payer split that does not add up, or tries to over-settle, sees a generic error page with no explanation. This undermines the core workflow, and the 500s pollute monitoring.
- Fix: use `useActionState` with returned `{error}` results for expected failures. Reserve throws for unexpected conditions. Add `src/app/error.tsx`.

### P2

**SM-004 — Amounts above ₹21,474,836.47 crash with 500 — CONFIRMED**
- Where: `parseMoneyToMinorUnits` accepts up to `Number.MAX_SAFE_INTEGER`. The DB columns (`expenses.amount`, `expense_payers.amount`, `expense_shares.amount`, `settlements.amount`) are `integer` (int4).
- Evidence: a ₹30,000,000.00 expense returns 500; the log shows `value "3000000000" is out of range for type integer`.
- Fix: cap amounts in the parser (say ₹10,000,000), or move columns to `bigint`. Return a validation message.

**SM-005 — No rate limiting or abuse protection — CONFIRMED**
- Evidence: 15 rapid failed logins were all processed (about 400 ms each, bcrypt cost 12) with no lockout or 429. Signup is unbounded and also pays the bcrypt cost.
- Impact: password brute force, CPU exhaustion, and spam account creation.
- Fix: per-IP and per-email throttling on login and signup (a DB or Redis counter, or a hosting-layer limiter). Consider CAPTCHA on signup.

**SM-006 — Logout does not invalidate the session — CONFIRMED**
- Evidence: the session cookie captured before `POST /api/auth/signout` still returned 200 on `/groups` afterwards.
- Root cause: `session.strategy = "jwt"` is stateless, with a default 30-day lifetime.
- Fix: a DB session strategy or a revocation list (`sessionVersion` on the user, checked in the `jwt` callback), and a shorter `maxAge`.

**SM-007 — No email verification — CONFIRMED by design review**
- Impact: email-restricted invitations (`invite.email`) only compare strings. Anyone can register another person's email and accept an invite meant for them. Account squatting is possible, and there is no password reset to recover.
- Fix: email verification, or drop the claim that email-restricted invites are secure.

**SM-008 — No security headers — CONFIRMED**
- Evidence: `/login` returns no CSP, X-Frame-Options, HSTS, X-Content-Type-Options or Referrer-Policy. Only `poweredByHeader: false` is set.
- Fix: add `headers()` in `next.config.ts`: CSP, `frame-ancestors 'none'`, HSTS (production only), `nosniff`, `Referrer-Policy`.

**SM-009 — Editing or deleting an expense after settlements silently flips balance direction — CONFIRMED at function level (S8, S9)**
- Scenario: A paid ₹100 for A and B. B settled ₹50. The expense is deleted. Balances become A −₹50 and B +₹50, so **A now owes B**.
- The same happens when an expense is edited down. `editExpenseAction` and `deleteExpenseAction` never consult settlements, and settlements are not linked to expenses.
- This follows from the "settlement = standalone transfer" model and is arguably defensible, but nothing warns the user and no product rule is documented.
- Fix: warn on edit or delete when recorded settlements exist, and document the rule. Alternatively block deletion while payments exist, or add a "refund" flow.

**SM-010 — Settlement model is unilateral and net-based (design risk, from code review)**
- `createSettlementAction` only checks that the payer is a net debtor and the recipient a net creditor, plus amount bounds. It is not pairwise. B can "pay" C even though B owes A.
- The debtor records the payment alone, with no recipient confirmation. A debtor can unilaterally zero out their debt.
- A non-admin recipient cannot reverse a wrongly recorded receipt. Only the payer or an admin can.
- `calculatePairwiseBalances` exists, is exported, and is **not used anywhere**. The README's "pairwise balance calculations" claim is therefore inaccurate.
- Fix: decide the product rule. Add recipient confirmation or dispute, and allow the recipient to reverse.

**SM-011 — Group lifecycle missing (README admits; accounting consequences)**
- No leave, remove, role change, group edit or archive.
- Unverifiable here: scenario 11, "member leaves while historical expenses remain".
- Latent defects that will surface once leave exists:
  - `parseExpenseForm` accepts only current members. Editing an expense that involves a former member will fail, or silently drop them from the form.
  - `/expenses/new` lists groups and members **without** the `leftAt` filter.
  - A leaving member with a non-zero balance cannot settle: settlement requires both parties to be current members.
  - `acceptInvitationAction` re-activates a former member (including a former admin) and **overwrites `joinedAt`** on any accept.
- Fix: implement leave and remove with a "balance must be zero, or retain the ledger" rule.

**SM-012 — Dead navigation — CONFIRMED**
- `/analytics` and `/settings` return 404 from the desktop sidebar on the Overview page. "Settle up" links to `/groups`.
- Only the Overview page has the sidebar, nav and logout. Other pages have only a back link, so **Log out is unreachable except from Overview**.
- Fix: remove or build these pages, and share one layout.

**SM-013 — Dependency vulnerabilities (`npm audit --omit=dev`: 2 high, 1 moderate)**
- `drizzle-orm <0.45.2`: SQL injection through improperly escaped identifiers. **Not exploitable here**: the app never builds dynamic identifiers. Upgrade anyway.
- `next` pulls in a vulnerable `postcss`. The advisories concern CSS source-map handling, which is a build-time concern and **unlikely to be reachable at runtime**. Track the Next upgrade.

**SM-014 — Accounting invariants enforced only in application code**
- No DB-level check that `sum(shares) = expense.amount`, or that `sum(payers) = expense.amount`.
- No check that payer ≠ recipient on settlements.
- `role` and `method` are free text.
- Payers and sharers are not constrained to be group members.
- Mitigated by transactions and the group-row lock, but any future code path or manual SQL can corrupt the ledger. `calculateBalances*` would then throw on the group page, which is a **page-level denial of service** for that group.
- Fix: add CHECKs, a deferred constraint trigger, or periodic reconciliation.

### P3

- **SM-015** — Passwords are silently truncated at 72 bytes (bcrypt). Confirmed: a password differing only after byte 72 logs in. `max(100)` is misleading. Cap at 72 bytes or pre-hash.
- **SM-016** — The invite token is placed in the redirect URL (`?invite=<full link>`). It is exposed to browser history, referrers and logs. The page reflects any `?invite=` value to admins in a copy box, which allows content spoofing. Open links are single-use despite the copy "anyone with it can join". The link cannot be re-shown. Stale copy on the create-group page ("Invite … will be enabled in a later build").
- **SM-017** — No expense date field (`paidAt` is always now). The currency label is hard-coded to INR in the form, though `groups.currency` exists.
- **SM-018** — Migrations are hand-written. `drizzle/meta/` contains only `_journal.json`, with no snapshots. A future `db:generate` will very likely produce an incorrect diff. The schema also omits the CHECK constraints present in the SQL (drift). Not run, to avoid writing files.
- **SM-019** — Revisions are stored (good) but the UI shows only "Previous version recorded". Deleted expenses 404 and are not viewable by admins.
- **SM-020** — Tie-break remainder always goes to the first participant (deterministic but biased). `reverseSettlementAction` and `revokeInvitationAction` redirect to `/groups` rather than the group. There are no success toasts.
- **SM-021** — `timestamp` columns lack time zones. Dates are formatted server-side with `toLocaleDateString("en-IN")` in the server's timezone.
- **SM-022** — The dashboard and group pages load every expense, payer and share for all of a user's groups and compute in JS. This is fine now but unbounded. `/expenses` is capped at 100 with no pagination.
- **SM-023** — Signup reveals registered emails (enumeration). Login skips bcrypt for unknown users (timing).
- **SM-024** — `tsx` is a devDependency with no script that uses it. `calculatePairwiseBalances` is dead code.

---

## D. Financial correctness findings

**Invariants checked and held** (unit-level, executed):
- Σ shares = total (including 100,000 random weighted splits up to ₹20M, 1–12 participants: **0 violations**).
- Σ payers = total (enforced in `parseExpenseForm` and re-checked in `calculateMemberNetBalances`).
- Σ net balances = 0 (also after settlements and reversals).
- Money is integer paise throughout; no floats are persisted. Money strings are strictly validated (`1e3`, `0.001`, `-5`, `1,000` and Arabic digits are all rejected).

| # | Scenario | Result |
|---|---|---|
| 1 | ₹100 ÷ 3 | A 33.34 / B 33.33 / C 33.33 (Σ = 100.00) ✔ |
| 2 | ₹120 ÷ 2 | 60/60 ✔ |
| 3 | Multi-payer ₹120 (A 70, B 50; equal ÷ 3) | A +30, B +10, C −40 (Σ = 0) ✔ |
| 4 | Percentages 33.33/33.33/33.34 of ₹100 | 33.33/33.33/33.34 ✔. Weights 1:1 of 1 paisa → 1/0 ✔. All-zero weights → rejected ✔ |
| 5, 6 | Several expenses, partial settlements | Net A +40, B −10, C −30. After C pays 10: −20; after 10 + 30: C = 0 ✔ |
| 7 | Settlement reversal | Balances revert to pre-payment ✔ (function-level and logic review) |
| 8 | Edit after settlement | Allowed, no guard, can flip direction (**SM-009**) |
| 9 | Delete after settlement | Allowed, can flip direction (**SM-009**) |
| 10 | Over-settlement | Rejected end to end (500, see SM-003) ✔ |
| 11 | Member leaves | **Not testable** (feature missing, SM-011) |
| 12 | Concurrency | Edit, delete, create and settle take `SELECT … FOR UPDATE` on the group row. Executed: 4 simultaneous ₹20 payments against ₹50 debt → 2 accepted, 2 rejected, final debt ₹10 ✔. Concurrent edit-vs-edit not executed; code review shows it is serialized by the same lock |

**Ambiguities (product decisions needed, not invented here):**
- What a recorded settlement means after the underlying expenses change (SM-009).
- Whether settlements should be pairwise or group-net (SM-010).
- Whether "reverse" is a correction (current behaviour) or a dispute workflow.
- The tie-break for indivisible paise (currently first participant, deterministic).

**Other findings:**
- Parsing accepts `Number()` oddities for percentage and weight values (`"0x10"` → 16, `"1e3"` → 1000). This is harmless because the sum is validated.
- The edit path loads the member list before taking the lock (small time-of-check/time-of-use window).
- `distribute` uses floating-point division. Rounding errors cannot break the sum, because the remainder pass corrects it.

---

## E. Security findings

**Confirmed vulnerabilities and weaknesses:**
- Logout does not revoke the session (SM-006).
- No brute-force or abuse protection (SM-005).
- No security headers (SM-008).
- Bcrypt hash and email written to logs on DB error (SM-002).
- Password truncation at 72 bytes (SM-015).
- Email enumeration at signup (SM-023).
- Invite token carried in a URL, and `?invite=` is reflected to admins (SM-016). Low severity, but a real content-spoofing vector.

**Verified controls (positive):**
- Anonymous access is redirected on all pages.
- IDOR attempts were blocked: cross-group group and expense GET → 404; forged edit, create-expense and settlement actions by non-members or non-creators → rejected.
- Only admins can create or revoke invites.
- Invite tokens are 256-bit random values, stored as SHA-256, expiring after 7 days, single-use.
- No SQL string building. All queries go through Drizzle, with Zod validation on every action input (UUID-typed IDs).
- XSS probe in a description was escaped by React.
- The login callbackUrl is restricted to relative paths. Auth.js also re-prefixes it with the base URL.
- Server actions and Auth.js enforce origin and CSRF checks. A login POST with a bad token redirected with `MissingCSRF`.
- Session cookie is `HttpOnly`, `SameSite=Lax`. The `Secure` and `__Secure-` prefix behaviour on HTTPS was **not tested**, since the test ran over HTTP.

**Likely risks needing verification:**
- Auth.js `trustHost` and `AUTH_URL` behaviour behind a production proxy.
- The pre-launch CSRF posture of the Credentials endpoint under CORS.
- The file `.env.local` uses the `postgres` superuser. Use a least-privilege DB role in production.

**Hardening to add:**
- Rate limits, headers, session revocation, email verification, env validation (`AUTH_SECRET` and `DATABASE_URL` presence is never checked at startup), and log scrubbing.

---

## F. Database and architecture findings

- **Migrations:** `0000` then `0001` apply cleanly from an empty DB and `drizzle-kit check` passes (executed). The journal timestamps are synthetic and in order. No snapshots (SM-018).
- **Keys and constraints:** PKs and FKs are sensible. All FKs lack `ON DELETE` rules, so **user or group deletion is impossible** without custom code. This blocks account deletion and GDPR-style erasure.
- **Indexes:**
  - Missing `invitations(group_id)`, `expense_payers(user_id)` and `expense_shares(user_id)`.
  - `settlements(group_id)` is present.
  - There is no index supporting `activity_events` lookups by `entity_id`.
- **Soft deletion and history:** expenses are soft-deleted (`deleted_at`), payers and shares retained, and revisions captured in JSON. This is good for accounting. Settlements are reversed rather than deleted. Activity events are append-only, but nothing prevents their deletion in the DB.
- **Idempotency:** `request_key` unique indexes on expenses and settlements work. The key is global and client-supplied, so one user's key could collide with another's, but keys are random UUIDs, so this is a very low risk.
- **Transactions:** all multi-row writes use `db.transaction`, with group-level locking. Strong for this scale.
- **Architecture and maintainability:**
  - `actions.ts` (333 lines) mixes authz, parsing, persistence and navigation. Balance computation is duplicated across the Overview page, the group page and `createSettlementAction`.
  - Several files are minified into very long lines (`groups/new/page.tsx`, `signup/page.tsx`), and the schema is one dense line per table.
  - Error handling is inconsistent: some paths redirect with a query param, most throw.
  - `any` is not used. Types are good.
  - There is no `middleware.ts`.
  - There are no environment validation, logging or monitoring layers.
- **Docs vs reality:** the README and BUILD_STATUS are largely accurate about what was built, and honest about limits. Exceptions: the claim of "pairwise balance calculations" (unused code, SM-010), and the stale text on the group-creation page. The BUILD_STATUS claim that 6 tests pass was reproduced.
- **Test data:** the dev DB retains E2E accounts, as documented in BUILD_STATUS. Separate dev from production data before deploying.

---

## G. UX and accessibility findings

(Static review only. No browser was driven.)

- **Unhelpful errors (most important):** see SM-001 and SM-003. Failed form submissions show a generic error page.
- **Dead links:** `/analytics`, `/settings`; "Settle up" is a duplicate of "Groups".
- **Navigation:** the nav and logout exist only on Overview. The mobile bottom nav appears only on Overview.
- **Settlement UX:** only the debtor sees the payment form. The reversal link is labelled "Correct / reverse", and the reversal redirects to the groups list.
- **Expense form:** payer and participant checkbox rows pair each checkbox with a numeric box. The form relies on the user knowing that an empty amount means "the full total" for a single payer. Percentage and weight entry has no live total or remainder indicator. There is no date field.
- **Invite flow:** the link is shown once, in a read-only input, with no copy button.
- **Accessibility:** inputs are wrapped in labels and number inputs have `aria-label`s (positive). Not assessed: colour contrast (muted greys on white), focus rings, screen-reader flow, and the toggle-in-place delete and reverse confirmations.
- **Loading and empty states:** empty states exist for groups, expenses and balances. There are no `loading.tsx` boundaries.

---

## H. Test and verification report

| Command / scenario | Expected | Actual | Result |
|---|---|---|---|
| `npm run typecheck` | No errors | Exit 0 | PASS |
| `npm run lint` | No errors | Clean | PASS |
| `npm test` | 6 tests pass | 6/6 pass (1 file) | PASS |
| Temporary scenario tests (S1–S9, parsing, 100k randomized splits) | Invariants hold | All held (file deleted afterwards) | PASS |
| `npm audit --omit=dev` | No high-severity advisories | 2 high, 1 moderate (SM-013) | FAIL (informational) |
| `drizzle-kit migrate` on empty scratch DB | Applies cleanly | Applied; `drizzle-kit check` OK | PASS |
| `npm run build` (scratch env) | Builds | Succeeded, 13 routes | PASS |
| Signup and login (HTTP) | Account created, session issued | Works | PASS |
| Duplicate email signup | `?error=exists` | **HTTP 500** | **FAIL (SM-001)** |
| Short password | Rejected | `?error=invalid` | PASS |
| Wrong password | Rejected | Redirect with `CredentialsSignin` | PASS |
| Anonymous access to 6 routes | Redirect to login | 6/6 redirect | PASS |
| `/analytics` and `/settings` | Page | 404 | FAIL (SM-012) |
| Create group, invite, accept; invite reuse | Single-use | Works; reuse shows "unavailable" | PASS |
| Non-member views group or expense | 404 | 404 | PASS |
| Non-creator edit (page and forged action) | Denied | 404 / rejected (500 page) | PASS (but SM-003) |
| Non-member forged create-expense and settlement | Denied | Rejected (500) | PASS (but SM-003) |
| Create expense, idempotent retry | One record, `?duplicate=1` | As expected | PASS |
| Non-member participant | Rejected | 500 generic | PASS (but SM-003) |
| Amount ₹30,000,000 | Validation message | 500 (int4 overflow) | FAIL (SM-004) |
| Edit expense (creator) | Updated | Updated, balances recalculated (₹90) | PASS |
| Over-settlement ₹999 | Rejected | Rejected | PASS |
| Same-key settlement twice | One record | One applied | PASS |
| 4 concurrent ₹20 settlements vs ₹50 debt | 2 accepted | 2 accepted, ₹10 left | PASS |
| 15 rapid bad logins | Throttled | None throttled (about 6 s total) | FAIL (SM-005) |
| Logout then replay old cookie | 401/redirect | 200 | FAIL (SM-006) |
| 72-byte password truncation | Rejected or distinct | Different suffix accepted | FAIL (SM-015) |
| XSS payload in expense description | Escaped | Escaped | PASS |
| Security headers | Present | None | FAIL (SM-008) |
| Login POST with bad CSRF token | Rejected | `MissingCSRF` | PASS |

**Not tested** (be honest):
- Real browser behaviour, mobile and tablet layout, and keyboard/screen-reader accessibility.
- Delete-expense and reverse-settlement through their client-component UI.
- Revoke-invitation and expiry end to end.
- Exact, percentage and weighted splits through the UI.
- Concurrent edit-vs-edit.
- HTTPS cookie flags.
- Production deployment behaviour.
- Performance under load, and backup and restore.

**Existing test quality:** 6 tests, only `finance.ts`. No tests for actions, authorization, DB or UI. Coverage of the highest-risk logic (settlement validity, edit after settlement, revision/audit integrity) is absent.

---

## I. Missing features

**Essential for a beta:**
- Visible error and success feedback.
- Password reset, change password, and email verification.
- Leave or remove member, and group edit/archive.
- Rate limiting.
- Backups and restore plan.
- Account deletion and data export.
- Expense date.
- Guard or warning for edit and delete after settlements.

**Important but not blocking:**
- Recipient confirmation of settlements.
- Visible expense revision history.
- Invitation email delivery.
- Pagination.
- Shared app shell with nav and logout on every page.
- Admin promotion.

**Optional:**
- Analytics, receipts, multi-currency, notifications, recurring expenses, a dev seed script.

---

## J. Prioritized remediation roadmap

### 1. P1 / immediate

| Item | Depends on | Acceptance criteria | Verify |
|---|---|---|---|
| SM-001 duplicate signup | — | Duplicate email redirects to `?error=exists`, no 500 | Add test. Repeat signup twice |
| SM-003 error handling (`useActionState`, `error.tsx`) | — | Each rejected action shows a specific inline message | Manual and automated: submit invalid split, over-settle |
| SM-002 log scrubbing | SM-001 | No hash or email parameters in logs on DB error | Force a DB error; grep the logs |

### 2. P2 / before a beta

| Item | Depends on | Acceptance criteria | Verify |
|---|---|---|---|
| SM-004 amount cap | — | Over-limit amount shows a validation message | Test at the cap and at cap+1 |
| SM-005 rate limits | — | Login and signup throttled per IP and email | Fire N rapid attempts, expect 429 or message |
| SM-006 session revocation | — | Old cookie rejected after logout | Replay test |
| SM-007 email verification and password reset | email provider decision | Unverified accounts cannot accept email-bound invites | Flow test |
| SM-008 headers | — | CSP, XFO, HSTS (prod), nosniff, referrer-policy present | `curl -I` |
| SM-009 and SM-010 product rules | Product decision | Warning on edit or delete with settlements; documented settlement semantics | Scenario tests S8 and S9 |
| SM-011 group lifecycle | SM-009/010 | Leave and remove with balance rules; no latent bugs from "SM-011" list | Scenario 11 end to end |
| SM-012 nav | — | No 404 links; logout reachable everywhere | Click-through |
| SM-013 upgrade drizzle-orm and next | — | `npm audit` clean | `npm audit` |
| SM-014 DB constraints | — | Invalid inserts rejected at the DB | SQL tests |
| Test suite | — | Integration tests for actions with authz matrix; CI runs typecheck, lint, test, build | CI green |
| Deployment prep | — | Env validation, least-privilege DB role, backups, monitoring, `Secure` cookies verified over HTTPS | Staging dry run |

### 3. P3 / later
SM-015 to SM-024, and git hygiene (commit the project).

### 4. Optional product features
See section I.

---

## K. Final recommendation — what to do next, in order

Historical note: the recommendations below describe the pre-remediation baseline. Section L records the work completed in Phase 1. No commit was created, in accordance with the Phase 1 instructions.

1. **Make your first commit now** (everything is untracked). Then add `.env.local` to your backup routine (do not commit it).
2. Fix SM-001 and SM-002 (an hour or two), then SM-003 with `error.tsx` and `useActionState` (a day).
3. Add SM-004 (amount cap) and security headers.
4. Write an integration test suite on a scratch Postgres covering: auth, the authz matrix, expense create/edit/delete, settlement create/reverse, and the concurrency case. Gate changes on typecheck + lint + test + build in CI.
5. Decide the product rules for SM-009 and SM-010, then implement the group lifecycle (SM-011). This is the largest feature gap.
6. Add rate limiting, session revocation, and password reset with email verification.
7. Run a real-browser pass (mobile and desktop, keyboard) and fix the nav and dead links.
8. Only then deploy a friends-only beta, with a least-privilege DB role, backups and monitoring.

---

## L. Phase 1 remediation status (2026-10-22)

The following updates were made in the existing project. The full findings above remain as the original audit record; the status below is authoritative for Phase 1.

| Finding | Status | Fix and verification | Remaining risk |
|---|---|---|---|
| SM-001 Duplicate signup | **Fixed; action regression added** | Signup trims and lowercases email, performs a targeted `ON CONFLICT DO NOTHING`, and returns inline duplicate feedback. A mocked action test covers successful registration followed by a duplicate attempt for the same email. | No new PostgreSQL integration test for duplicate signup was run; this Phase 1 suite uses mocks to avoid touching `splitmate_dev`. |
| SM-002 Sensitive logs | **Credentials/form actions mitigated; broader server-read coverage remains** | Form-action DB exceptions are logged only as a validated code, then replaced with a generic exception. Auth credential lookup uses the same sanitized logger. Regression injects SQL/parameter and hash sentinel data and verifies captured logs omit it. | Direct server-component DB read failures were not exhaustively injected. Do not treat this as a global database logging policy. |
| SM-003 Unsafe user errors | **Expected form failures fixed** | Shared `ActionForm` renders expected validation/authorization errors inline. Unexpected failures reach a generic `error.tsx`; shared `not-found.tsx` handles unavailable pages. Regression verifies a non-member expense request is rejected before any database write. | No full browser test of inline form feedback in this phase; login still uses Auth.js redirects. |
| SM-004 Integer overflow | **Fixed** | Parser maximum is 2,147,483,647 paise (₹21,474,836.47), matching PostgreSQL `integer`. Boundary, one-paise overflow, zero, negative, huge input, and pre-write action rejection are tested. | Monetary DB column type is unchanged. |
| SM-008 Security headers | **Implemented and HTTP-verified** | Production `/login` returned CSP, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, and Permissions-Policy with HTTP 200. HSTS is conditional on production `AUTH_URL` using HTTPS, so it was absent on the local HTTP test. CSP allows inline scripts/styles required by the current rendering; `unsafe-eval` is not enabled. | HTTPS/HSTS branch and CSP behavior in a real browser remain untested. |
| SM-013 Dependency vulnerabilities | **Production tree cleared; dev advisories remain** | Upgraded Drizzle ORM to 0.45.4 and applied a PostCSS 8.5.31 override; Next remains 15.5.28. `npm audit --omit=dev --json` reported zero vulnerabilities. | Full `npm audit` reports 12 development-tool entries (5 moderate, 5 high, 2 critical); safe toolchain upgrades need a separate compatibility change. |

### Phase 1 commands and results

- `npm ci --no-audit --no-fund` — passed; 407 packages installed from the repaired lockfile. The command required about four minutes on this Windows environment.
- `npm run typecheck` — passed.
- `npm run lint` — passed.
- `npm test` — passed; 2 files, 11 tests.
- `npm run build` — passed on Next.js 15.5.28.
- `npm audit --omit=dev --json` — passed; 0 production advisories.
- Full `npm audit --json` — 12 development-tool advisory entries remain.
- Production smoke request: `GET http://localhost:3100/login` — HTTP 200 and expected headers returned. The server was stopped afterwards.

Tests used mocked database modules and did not read, clear, or modify `splitmate_dev`. No migration, SQL mutation, Git commit, or push occurred. `.env.local` remains ignored and secret values were not written to this report.

## M. Phase 2 — real PostgreSQL integrity checks (2026-10-22)

### Database target and safety

- PostgreSQL answered queries on `localhost:5432` and returned version 17.5 on Windows. The Windows Service Control Manager query was blocked by the local execution sandbox; the database itself was reachable and answered SQL queries.
- Created the explicitly named scratch database `splitmate_phase2_20261022` after confirming it did not exist. Applied only the checked-in Drizzle migrations to this database. Read-only catalog checks reported two applied migrations, ten public tables, and the four expected positive/non-negative amount check constraints.
- No SQL, migration, or test command in this phase targeted `splitmate_dev`. `.env.local` remained ignored by Git; test helpers override only their child process `DATABASE_URL` to the fixed scratch database and do not print it.
- Test users, groups, invitation rows, expenses, settlements, revisions, and events remain in the scratch database as uniquely named fixtures. Tests do not clear or truncate fixtures, so reruns use new isolated identities.

### Repeatable real-database test coverage

Added `npm run db:migrate:test`, `npm run test:db`, and `npm run test:auth-http`:

- `db:migrate:test` rewrites the configured database URL to the fixed scratch name before invoking Drizzle. It does not migrate `splitmate_dev`.
- `test:db` confirms the current database name and migration state, then runs actual Server Actions and Drizzle transactions against PostgreSQL. The authenticated session and Next.js request-only redirect/cache functions are test-harness substitutes; the database, SQL, constraints, locking, and action code are real.
- `test:auth-http` starts the real local Next.js app against the scratch database and exercises HTTP signup, duplicate signup, login, session lookup, protected route access, and logout. It captures app output and scans it without printing it.
- `npm run test:db` — **passed: 15/15 tests**. Verified duplicate signup, rejected amounts and authorization with no writes, invitation creation/acceptance and token hashing, equal/exact/percentage/weighted splits, multiple payers, expense idempotency, edit revisions, soft deletion/history, partial/full settlement, reversal, excessive settlement rejection, settlement idempotency, group-net versus pairwise behavior, two concurrent settlement attempts, fresh reads, integer storage, and the settled-expense edit/delete cases below.
- `npm run test:auth-http` — signup, duplicate rejection, login, session resolution, and protected route access passed. Logout cleared the response cookie. **Replaying the pre-logout JWT still authenticated**, confirming that session invalidation finding SM-006 remains open.
- The HTTP run captured 971 bytes of server output. A scan found none of the test password, test email, stored bcrypt hash, session-cookie token value, or Drizzle `Failed query`/`params` diagnostics. Invitation-token HTTP requests and forced unexpected database failures were not part of this scan, so redaction for those cases is not claimed as verified.
- No real browser automation was run in this phase. The auth smoke test uses HTTP against Next.js; financial integration tests call real server actions with only session/request context substituted.
- Removed the overview's links to missing `/analytics` and `/settings` pages. Added a shared authenticated top bar with logout; the HTTP smoke verified logout is visible on `/groups/new`. Other protected routes share the same root layout, but visual/browser usability was not checked.

### Observed accounting behavior — approval required before policy changes

#### A. Expense edit or deletion after settlements

The current system treats settlements as group transfers independent of individual expenses and allows an expense to be edited or soft-deleted while a settlement remains active. Real PostgreSQL action tests reproduced both direction reversals:

- Alice paid ₹100 for Alice and Bob equally. Bob paid Alice ₹50; both balances were then zero. Editing the expense total to ₹60 (₹30 each) left the ₹50 transfer active, so Alice became the debtor by ₹20 and Bob the creditor by ₹20.
- With the same original ₹100 expense and ₹50 payment, soft-deleting the expense removed its shares but retained the payment. Alice then owed Bob ₹50.

Options:

| Rule | Result and consequence |
|---|---|
| Keep edits/deletions open and retain standalone settlements (current) | The old transfer stays recorded, but outstanding direction can reverse as above. Members can be surprised by a new debt after a correction. |
| Freeze expense financial details after any active group settlement | No reallocation occurs while a payment remains active. This is simple and safe to explain, but can block unrelated corrections in the group. Changes require an audited settlement reversal first; if real money must be returned, that return must actually happen before the reversal. |
| Allocate settlements to specific expense obligations and create compensating adjustments | Maintains a traceable link and can represent refunds or changed obligations accurately. Requires allocation records, adjustment/refund workflows, and more complex balances. |

**Recommendation:** use the freeze rule as the near-term safeguard because existing settlement rows cannot be reliably attributed to a specific expense. Permit edits/deletions after active settlements are reversed with a reason, and retain the expense revision as today. Longer term, consider linked allocations and explicit compensation entries. This changes user-visible behavior and is **not implemented** pending your confirmation.

#### B. Group-net vs pairwise settlement; recipient confirmation

Current behavior is group-net: a payer can transfer to any current member who is a net creditor, and their balance changes as soon as the payer records it. There is no recipient-confirmation state. A pairwise-balance helper exists but is not used to validate recorded transfers.

Concrete example (three current group members):

1. Alice pays ₹100 split equally with Bob: Bob owes Alice ₹50.
2. Carol pays ₹100 split equally with Alice: Alice owes Carol ₹50.
3. Before settlement, group-net balances are Alice ₹0, Bob owes ₹50, Carol is owed ₹50.

| Rule | Transfers | Resulting balances |
|---|---|---|
| Group-net (current) | Bob pays Carol ₹50 directly | Alice ₹0, Bob ₹0, Carol ₹0; one payment. The app allows this because the group ledger nets to zero. |
| Pairwise | Bob pays Alice ₹50, then Alice pays Carol ₹50 | Alice ₹0, Bob ₹0, Carol ₹0; two payments matching the original expense-level obligations. |

For either model, unilateral recording immediately clears the balance even if the recipient disputes receipt. Under recipient confirmation, a payer-created transfer stays pending and leaves balances unchanged (Alice ₹0, Bob owes ₹50, Carol is owed ₹50) until the recipient accepts; rejection leaves the obligation open. This provides a second-party check but adds a confirmation step and a pending/dispute state.

**Recommendation:** use pairwise balances and suggested transfers, and require recipient confirmation before a payment changes the ledger balance. Keep a correction/reversal as a separate audited event. This is a product/accounting change and is **not implemented** pending your explicit choice.

### Proposed group-lifecycle rules — confirmation required before implementation

Recommended behavior for review:

- **Leave:** soft-leave the user; stop future expense and invitation actions, but retain historical payer/share rows and membership history. Keep a limited group ledger/settlement view available while their balance is non-zero.
- **Remove:** admin-initiated soft leave with an activity event and reason. Do not erase debt or remove the former member from old expenses. Preserve their ability to settle a legitimate outstanding amount through a limited view.
- **Outstanding balances:** leaving/removal never changes balances. Block new expense shares for former members. Keep settlement access until the obligation reaches zero, according to the settlement model selected above.
- **Roles:** active admins may promote/demote members; require at least one active admin. Prevent removing or demoting the last admin. Keep role changes in activity history.
- **Creator departure/succession:** creator identity remains historical, not an undeletable permission. Require the departing creator/admin to nominate an active successor when they are the last admin; do not guess a successor silently.
- **Archive:** admin-only; block new expenses and invitations, preserve all history, and allow outstanding settlement completion. Treat the group as read-only after balances reach zero.
- **History and rejoining:** never hard-delete financial rows. Soft-delete expenses with revisions as today. Preserve membership-period history on rejoin rather than overwriting the original join date; revoke or expire invitations explicitly.

These rules affect group actions, visibility, and balances. They are proposals only; no lifecycle code or schema changes have been made pending confirmation.

### Schema and remaining verification gaps

- The live migrated scratch schema has amount checks for positive expense/settlement totals and non-negative payer/share rows. The Drizzle TypeScript schema did not declare those existing checks; it now declares the same four named checks for future migration generation. No migration was needed because the checked-in initial migration already creates them.
- Cross-table totals (payers = expense total = shares), role/method values, and payer/share group membership remain application-enforced rather than database-enforced. The application uses integer PostgreSQL `integer` columns and parses INR to integer paise; tests verified stored values are integers and tested expense splits reconcile.
- Auth logout replay remains open. Activity writes are exercised by financial actions; a full audit-history browser test was not run. Receipts, analytics, membership lifecycle controls, and real-browser accessibility remain unverified or unimplemented.
- The scratch suite verifies a fresh PostgreSQL read after writes; it does not restart PostgreSQL or a deployment process. No production database or browser verification is claimed.

## Phase 3 — approved policy implementation preflight (2026-10-23)

### Read-only `splitmate_dev` compatibility inspection

- Read the audit report, build status, README, Drizzle schema and both migrations, database configuration, server actions, financial helpers, and PostgreSQL integration test harness before proposing schema changes.
- Connected to the configured `localhost:5432/splitmate_dev` target in a read-only transaction. PostgreSQL reports version 17.5. No rows were changed and no user values or credentials were selected or printed.
- Catalog inspection found the 10 expected public tables and 2 applied migration records. Aggregate counts: 3 users, 4 groups, 1 active expense, 0 expense revisions, 2 settlements (both unreversed) in 1 group, 5 membership rows (none inactive), and 8 activity events.
- The settlement schema stores payer, recipient, amount, creator, method, timestamps, and legacy reversal fields. It has no status, recipient acknowledgment, dispute/cancel events, pairwise allocation, or immutable transition ledger. The existing action validates group-net balances and immediately includes a payer-entered settlement in balances.
- The two active rows cannot establish whether recipients received or dispute payment, or whether those transfers discharged the same pairwise obligations required by the new rule. They must not be silently marked as confirmed pairwise settlements. No migration was applied to `splitmate_dev`.

### Proposed additive schema and compatibility plan

1. Add an explicit per-group accounting mode and cutover timestamp. New groups use pairwise accounting. A group with legacy settlements remains in legacy mode until reconciled; old expense and settlement rows remain unchanged and visible as legacy history.
2. Add settlement states (`pending`, `confirmed`, `disputed`, `cancelled`, `reversed`) and append-only transition history. Keep payer, recipient, and amount immutable; preserve idempotency keys. New payments start pending and do not change confirmed balances. Recipient confirmation/dispute and payer cancellation are separately authorized actions. Confirmed partial payments reduce only their debtor-creditor pair. Validate after locking the group row, including other pending payments, in one transaction.
3. Add pairwise opening-obligation records for a reconciled group. Freeze pre-cutover financial entries for balance computation at the reconciliation snapshot; calculate new pairwise expenses and settlements after cutover separately. Record who approved the snapshot, its per-pair amounts, and an activity event. This avoids asserting that an old group-net payment was a direct pairwise payment.
4. For expense changes, compare accounting inputs before and after while holding the group lock. If a financial change changes an obligation in a group with an unreversed legacy or confirmed settlement, block it with an explanation and a safe correction path. Permit description/category-only edits when payers, shares, and total are unchanged. Deletion remains soft and revision-backed. Never reverse payments automatically.
5. Store membership episodes append-only (or equivalently preserve each episode in a history table) so rejoining creates a fresh member episode with the member role. Keep historical expense/share and settlement associations to the person, not only active membership. Inactive members retain authorized settlement access for existing obligations.
6. Lifecycle actions record activity: leaving/removal deactivates membership without rewriting finance history; a departing member with debt gets a limited settlement view; role changes are locked and cannot remove the last admin; creator departure requires admin succession or archive; archive blocks new expenses and invitations while allowing outstanding settlement confirmation and correction. Invitations cannot grant roles, rejoin an active member, or restore an old role.
7. UI adds clear pending/confirmed/disputed/cancelled/reversed labels, payer cancellation, recipient confirmation/dispute, audited correction controls, legacy reconciliation, inactive-member settlement access, role/lifecycle controls, and archived-group expense restrictions. Balance logic remains in the standalone financial module.

### Historical settlement choice required before migration

The existing database does not contain enough evidence to infer recipient confirmation or pairwise allocation. Options:

| Choice | Treatment of the two old rows | Consequence |
|---|---|---|
| **Recommended: reconcile each legacy group at cutover** | Keep rows unchanged and visibly labeled as legacy group-net history. Do not count them as new pairwise transfers. Before enabling pairwise actions for the affected group, an admin reviews the current legacy net and accepts a one-time per-pair opening-balance snapshot. | Preserves current outstanding group balance and does not claim unrecorded receipt. Requires reconciliation for the one group containing these rows; groups without legacy settlements can cut over directly. |
| **Keep legacy accounting for all existing groups** | Retain old interpretation for every existing group; pairwise confirmation applies only to new groups. | Avoids migration assumptions but leaves current groups on old settlement semantics indefinitely. |
| **Backfill old unreversed rows as confirmed pairwise transfers** | Preserve payer, recipient, amount, and time, but mark each as complete. | Enables the new UI immediately, but asserts receipt and direct-obligation treatment without evidence. Where B owes A ₹50 and A owes C ₹50, an old B→C ₹50 transfer zeroes group-net balances but does not discharge either pairwise edge. This can create apparent debt or overpayment after conversion. Not recommended without explicit reconciliation. |

The recommended route is to preserve legacy accounting for the affected group until an admin reviews and accepts its opening pairwise snapshot. No schema migration, application behavior change, or database write was made in this preflight. Scratch migration and Phase 3 tests are pending this choice; `splitmate_dev` remains unchanged.

### Implementation and verification status

- The approved expense correction, recipient-confirmed pairwise settlement, and group lifecycle behaviors are not yet implemented.
- Phase 3 scratch database tests, auth HTTP tests, unit tests, typecheck, lint, and production build have not been rerun. Phase 2 results remain historical and do not verify Phase 3 behavior.
- Temporary read-only inspection code was removed. No Git, dependency, environment, or database configuration was changed.

### Exact legacy ledger and proposed cutover for `splitmate_dev`

The one group containing legacy settlements has two members; labels below are pseudonyms. Its one active expense leaves Member A at −6,000 paise (owes ₹60) and Member B at +6,000 paise (is owed ₹60). Legacy settlement 1 records A→B ₹20, moving the balances to A −₹40 / B +₹40. Legacy settlement 2 records A→B ₹40, moving both to ₹0. The current ledger therefore reports no remaining debt. The two transfer directions and their ₹60 total match the one pairwise edge from this expense, but the old schema has no acknowledgment evidence; that match does not prove that money was received.

The proposed snapshot is consequently an empty obligation list and member balances A ₹0 / B ₹0. It is calculated by the existing ledger rules and must be shown to an admin before acceptance. The old expense and both old settlement rows remain unchanged and are referenced by the cutover snapshot; all pre-cutover rows are excluded together from the new active ledger. Acceptance writes zero opening obligations and does not post a debit or credit. For groups with multiple debtors/creditors, the proposed snapshot uses the existing deterministic suggested-settlement algorithm over the legacy net vector; the admin must review those proposed pairs because group-net history cannot identify historical pairwise allocations.

### Migration sequence, transaction boundaries, rollback, and UI

- **Scratch first:** create a new named scratch database, apply all checked-in migrations plus the additive Phase 3 migration, seed isolated test accounts/groups, and test legacy and pairwise behavior. Never reuse or clear the existing Phase 2 scratch database.
- **Additive migration:** set existing groups to `legacy` accounting mode and ledger epoch 0; create immutable cutover snapshot and opening-pair tables; add settlement status defaulting to `legacy` for existing rows plus transition history; create membership-episode history and backfill current membership rows as their first episode. No old expense, settlement, or activity row is deleted or reinterpreted. New groups explicitly start in pairwise mode and epoch 1.
- **Cutover action:** admin submits the displayed snapshot hash. In one transaction, lock the group row, recheck admin membership and that it is still legacy, recalculate the legacy vector and suggested pairs, compare the hash, write the immutable accepted snapshot, switch the group to pairwise, and advance its ledger epoch. A unique group constraint and the group lock make retries/concurrent acceptance idempotent. Expense creation and settlement creation also lock the group row, so they serialize around cutover.
- **Post-cutover balance rule:** active legacy expenses and `legacy` settlements are frozen in the snapshot and excluded from the new epoch. Opening pairs reproduce the accepted vector exactly. Only expenses and settlements tagged with the new ledger epoch affect current pairwise obligations. Pending/disputed/cancelled/reversed payments do not reduce balances; pending payments reserve pair capacity, confirmed payments reduce only their debtor-creditor pair.
- **Rollback:** use a forward-only database migration; do not drop new tables/columns or delete snapshot/audit rows to roll back. Before any pairwise writes, the old app can ignore the additive schema and continue the existing ledger. After new pending/confirmed rows or post-cutover expenses exist, rolling back to old code is unsafe because that code treats all settlements as completed group-net transfers. In that case rollback means restore the compatible application build or deploy a forward fix; retain the schema and records.
- **Reconciliation UI:** show the legacy net vector, proposed pair transfers, counts and references to the immutable source expense/settlement IDs, explain that old rows are not being classified as confirmed payments, and provide a final “Accept opening balances” action for an active admin. On stale snapshot or concurrent acceptance, recompute and require review again; after acceptance, show the accepted timestamp/actor and history link.

This was the pre-implementation plan. The addendum below records its completion and replaces the earlier “not applied” status.

## Phase 3 implementation and verification addendum (2026-10-23)

### Migration and legacy cutover safety

- Created and migrated `splitmate_phase3_20261023`; also applied the additive migration to the already separate Phase 2 scratch DB. The Phase 3 suite passed against the Phase 3 scratch DB before applying the migration to `splitmate_dev`.
- `npm run db:migrate` then applied the additive migration to `splitmate_dev`; its migration table now has 3 records. No destructive SQL was run. Read-only post-migration verification found the affected group still at accounting mode `legacy`, epoch 0; it retains one active expense (12,000 paise) and two unreversed settlement rows (total 6,000 paise), both status `legacy`. The migration did not accept a cutover or rewrite the old rows.
- The legacy opening calculation subtracts the two group-net transfers from the expense vector: A→B ₹60 debt, followed by A→B ₹20, then ₹40; resulting net balances are A ₹0 and B ₹0. The snapshot stores both member balances, deterministic opening obligations, an SHA-256 snapshot hash, the expense/settlement ID references, acceptance actor, and timestamp. No old record is counted in the new epoch after acceptance. The test with a non-zero initial debt also verifies that opening pairs reproduce the same zero-sum member vector after acceptance.
- An active admin still needs to review and accept the snapshot in the application. The accepted state of `splitmate_dev` was not changed by this work.

### Implemented controls

- Existing groups default to legacy mode; new groups start in pairwise mode. Cutover is locked, hash-checked, unique per group, auditable, and idempotent under concurrent requests. New pairwise expenses/payments lock the group and carry the current ledger epoch.
- Pairwise payment states are pending, confirmed, disputed, cancelled, and reversed. Pending does not reduce balance but reserves that pair's capacity. Recipient confirmation changes the balance; dispute/cancel do not. Confirmed reversal requires a correction reason and records transition/activity history. Partial payments are supported, and row/group locks serialize over-settlement attempts.
- Expense edit/delete now writes revisions and soft-deletes; a change that would alter an obligation with pending or confirmed payment is blocked. Old-epoch expense accounting is frozen after cutover; new correction expenses can be entered in the current epoch.
- Membership episodes/events retain prior group-member history. Leave/removal does not delete history or alter balances. Former members can resolve outstanding obligations. Admin succession, active-admin protection, archive restrictions, and fresh rejoin episodes are enforced in actions and exposed in group UI.

### Commands and actual results

- `npm run db:migrate:phase3-test` — passed against the dedicated Phase 3 scratch database.
- `npm run test:phase3-db` — passed, 8 real PostgreSQL tests. The suite verifies zero and non-zero opening snapshots, conservation/no balance change, concurrent idempotent cutover, no double counting, payment state transitions and partial payments, over-settlement/concurrent attempts, safe expense corrections, former-member settlement, admin succession, archive behavior, fresh rejoin, and invitation reuse rejection.
- `npm run test:db` — passed, 15 real PostgreSQL action tests against the separate Phase 2 scratch database.
- `npm run test:auth-http` — passed signup, duplicate signup, login/session, protected route, logout cookie clearing, and navigation checks against the Phase 3 scratch database. The captured server output scan found no test credentials, bcrypt hash, copied token, or SQL parameter diagnostics. The test confirmed a pre-logout JWT can still authenticate after its browser cookie is cleared; immediate server-side JWT revocation remains unresolved.
- `npm test` — passed, 15 unit tests; 23 opt-in database tests skipped in this default command.
- `npm run typecheck` — passed on sequential rerun. The first run overlapped `next build` and failed because Next was recreating generated `.next/types` files.
- `npm run lint` — passed with no warnings.
- `npm run build` — passed on Next.js 15.5.28. The first parallel build hit `.next/static` EPERM; a sequential retry compiled, linted/typechecked, generated pages, and completed build tracing.

### Limitations

- No browser automation was run. PostgreSQL action integration tests verify persisted fresh reads; the explicit HTTP auth test does not restart PostgreSQL or the app to prove restart persistence.
- The HTTP log scan checked only its captured auth flow and did not inject database failures or exercise invitation tokens over HTTP. No production deployment, advisory refresh, or hosted GitHub Actions run was made.
- Auth.js logout clears the response cookie but does not revoke a copied JWT before its expiry.
- Reconciliation accepts the existing net balance vector as an explicit admin-approved group-opening position. It cannot prove receipt of the historical payments; the legacy records remain unchanged and visibly retained for historical inspection.

## Phase 4 — session revocation and persistence verification (2026-10-23)

- **Logout revocation fixed and regression-tested:** Auth.js JWT validation compares its signed session version to the current database value. Logout atomically increments that per-user value, invalidating copied old JWTs; missing/stale claims and database validation failures are rejected. This invalidates all concurrent sessions for that user. `npm run test:auth-http` passed copied-token replay rejection and a fresh post-logout login followed by protected-route access. Captured logs were checked for sensitive values without printing them.
- **Migration safety:** the additive session-version migration was applied to `splitmate_dev`; no financial rows were changed. A read-only check confirmed the affected legacy group remains in legacy mode at epoch zero and has no accepted cutover. Its prior expense and two unreversed settlements remain legacy history.
- **Clean migration and persistence:** all four migrations applied in order to newly created `splitmate_phase4_20261023`. `npm run test:phase4-persistence` passed against real PostgreSQL and a real local Next.js process. It tested registration/session, group and invitation, expense create/edit, partial confirmed pairwise settlement, legacy cutover, app stop/restart, fresh persisted reads, audit/revision rows, and exactly one opening snapshot. PostgreSQL itself was not restarted.
- **Checks:** `npm run typecheck`, `npm run lint`, `npm test` (15 passed, 24 opt-in DB tests skipped), `npm run test:db` (15 passed), `npm run test:phase3-db` (8 passed), `npm run test:auth-http` (passed), `npm run test:phase4-persistence` (passed), and `npm run build` (passed).
- **Browser and remaining gaps:** CUA browser connection to the local server failed with connection refused/timeout. Browser-rendered UI, mobile layout, keyboard/screen-reader checks remain unverified. Server behavior was tested by HTTP and real PostgreSQL test harnesses. PostgreSQL service-restart durability, production deployment, hosted CI, current external dependency advisory lookup, and injected DB-failure log behavior were not tested.
- `.env.local` is ignored by Git; its contents were not written to logs or reports. No commit, push, Git reset, remote change, or destructive SQL was performed.
