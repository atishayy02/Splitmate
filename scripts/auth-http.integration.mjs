import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { loadEnvConfig } = require("@next/env");
loadEnvConfig(root);
const databaseName = "splitmate_phase3_20261023";
assert.ok(process.env.DATABASE_URL, "Configure DATABASE_URL in .env.local before running auth HTTP integration tests.");
const dbUrl = new URL(process.env.DATABASE_URL);
assert.ok(new Set(["localhost", "127.0.0.1", "::1"]).has(dbUrl.hostname) && dbUrl.port === "5432", "Auth HTTP integration must use the local PostgreSQL instance.");
assert.equal(decodeURIComponent(dbUrl.pathname.slice(1)), "splitmate_dev", "Configured source URL must be splitmate_dev before scratch redirection.");
dbUrl.pathname = `/${databaseName}`;
assert.equal(decodeURIComponent(dbUrl.pathname.slice(1)), databaseName);
const { Pool } = require("pg");
const pool = new Pool({ connectionString: dbUrl.toString(), connectionTimeoutMillis: 5000 });
assert.equal((await pool.query("select current_database() as name")).rows[0].name, databaseName);
assert.ok((await pool.query("select count(*)::int as count from drizzle.__drizzle_migrations")).rows[0].count >= 4, "Apply all migrations to the Phase 3 scratch database first");
const email = `phase3-auth-${Date.now()}@example.test`;
const password = "SplitMate-HTTP-Only-Secret-2026";
const port = 3129;
const baseUrl = `http://127.0.0.1:${port}`;
const portServer = net.createServer();
await new Promise((resolve, reject) => portServer.once("error", reject).listen(port, "127.0.0.1", resolve));
await new Promise((resolve, reject) => portServer.close((error) => error ? reject(error) : resolve()));

let output = "";
let app;
let sessionCookie = "";
let passwordHash = "";
function collect(stream) { stream.setEncoding("utf8"); stream.on("data", (chunk) => { output += chunk; }); }
function decodeHtml(value) { return value.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&"); }
function hiddenInputValues(html, formName) {
  const candidate = [...html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)].find((match) => match[1].includes(`name="${formName}"`));
  assert.ok(candidate, `Missing ${formName} form`);
  const result = new FormData();
  for (const match of candidate[1].matchAll(/<input\b[^>]*>/g)) {
    const tag = match[0];
    const name = tag.match(/name="([^"]*)"/)?.[1];
    const value = tag.match(/value="([^"]*)"/)?.[1] ?? "";
    const type = tag.match(/type="([^"]*)"/)?.[1];
    if (name && type === "hidden") result.append(name, decodeHtml(value));
  }
  return result;
}
function setCookies(response) { return (response.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).filter(Boolean).join("; "); }
async function postAction(pathname, payload, values, cookie = "") {
  for (const [key, value] of values) payload.append(key, String(value));
  return fetch(`${baseUrl}${pathname}`, { method: "POST", body: payload, redirect: "manual", headers: {
    accept: "text/x-component", origin: baseUrl, ...(cookie ? { cookie } : {}),
  } });
}
try {
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: dbUrl.toString(), AUTH_URL: baseUrl, AUTH_TRUST_HOST: "true" },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  collect(app.stdout); collect(app.stderr);
  let ready = false;
  for (let i = 0; i < 90; i++) {
    if (app.exitCode !== null) throw new Error(`Next.js exited before becoming ready (${app.exitCode})`);
    try { const response = await fetch(`${baseUrl}/signup`); if (response.status === 200) { await response.arrayBuffer(); ready = true; break; } } catch {}
    await delay(1000);
  }
  assert.ok(ready, "Local Next.js server did not become ready");

  let response = await fetch(`${baseUrl}/signup`);
  let html = await response.text();
  assert.equal(response.status, 200);
  response = await postAction("/signup", hiddenInputValues(html, "email"), [["name", "Phase 2 Auth Test"], ["email", email], ["password", password]]);
  assert.equal(response.status, 303, "Database-backed signup should redirect after inserting the user");
  const duplicatePage = await fetch(`${baseUrl}/signup`).then((result) => result.text());
  response = await postAction("/signup", hiddenInputValues(duplicatePage, "email"), [["name", "Phase 2 Auth Duplicate"], ["email", email.toUpperCase()], ["password", password]]);
  const duplicateBody = await response.text();
  assert.equal(response.status, 200);
  assert.match(duplicateBody, /An account already uses that email/);

  html = await fetch(`${baseUrl}/login`).then((result) => result.text());
  response = await postAction("/login", hiddenInputValues(html, "email"), [["email", email], ["password", password]]);
  assert.ok([303, 307, 308].includes(response.status), `Login returned HTTP ${response.status}`);
  sessionCookie = setCookies(response);
  assert.ok(sessionCookie, "Login did not set a session cookie");
  const session = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: sessionCookie } }).then((result) => result.json());
  assert.equal(session.user?.email, email, "Session endpoint did not resolve the logged-in user");
  const protectedPage = await fetch(`${baseUrl}/groups/new`, { headers: { cookie: sessionCookie }, redirect: "manual" });
  assert.equal(protectedPage.status, 200, "Authenticated session should open protected group route");
  assert.match(await protectedPage.text(), /Log out/, "Authenticated group creation page should expose logout");
  const overview = await fetch(`${baseUrl}/`, { headers: { cookie: sessionCookie } }).then((result) => result.text());
  assert.doesNotMatch(overview, /href="\/(?:analytics|settings)"/, "Overview should not link to missing Analytics or Settings routes");

  const csrfResponse = await fetch(`${baseUrl}/api/auth/csrf`, { headers: { cookie: sessionCookie } });
  const csrf = await csrfResponse.json();
  const csrfCookie = setCookies(csrfResponse);
  const logoutResponse = await fetch(`${baseUrl}/api/auth/signout`, {
    method: "POST", headers: { cookie: [sessionCookie, csrfCookie].filter(Boolean).join("; "), origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrfToken: csrf.csrfToken }), redirect: "manual",
  });
  assert.ok([200, 303, 302].includes(logoutResponse.status), `Logout returned HTTP ${logoutResponse.status}`);
  const afterLogout = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: setCookies(logoutResponse) } }).then((result) => result.json());
  const replay = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: sessionCookie } }).then((result) => result.json());
  const replayedProtectedRoute = await fetch(`${baseUrl}/groups/new`, { headers: { cookie: sessionCookie }, redirect: "manual" });
  assert.equal(replay.user?.id, undefined, "A copied pre-logout token must no longer resolve an authenticated session");
  assert.ok([302, 303, 307, 308].includes(replayedProtectedRoute.status), "A copied pre-logout token must be redirected away from protected routes");

  html = await fetch(`${baseUrl}/login`).then((result) => result.text());
  const freshLogin = await postAction("/login", hiddenInputValues(html, "email"), [["email", email], ["password", password]]);
  assert.ok([303, 307, 308].includes(freshLogin.status), `Login after logout returned HTTP ${freshLogin.status}`);
  const freshSessionCookie = setCookies(freshLogin);
  assert.ok(freshSessionCookie, "Login after logout did not issue a new session cookie");
  const freshSession = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: freshSessionCookie } }).then((result) => result.json());
  assert.equal(freshSession.user?.email, email, "A newly issued session after logout must work");
  const freshProtectedRoute = await fetch(`${baseUrl}/groups/new`, { headers: { cookie: freshSessionCookie }, redirect: "manual" });
  assert.equal(freshProtectedRoute.status, 200, "A newly issued session should access protected routes");
  const [account] = (await pool.query("select password_hash from users where email=$1", [email])).rows;
  passwordHash = account.password_hash;

  console.log(JSON.stringify({
    signup: "passed", duplicateSignup: "passed", login: "passed", authenticatedSession: "passed", protectedRoute: "passed",
    logoutVisibleOnProtectedGroupPage: true,
    deadOverviewLinksAbsent: true,
    logoutClearedResponseCookie: !afterLogout?.user,
    replayedPreLogoutJwtRejected: !replay.user?.id && replayedProtectedRoute.status !== 200,
    freshPostLogoutLoginWorks: freshSession.user?.email === email && freshProtectedRoute.status === 200,
  }));
} finally {
  if (app && app.exitCode === null) {
    app.kill("SIGTERM");
    await Promise.race([new Promise((resolve) => app.once("exit", resolve)), delay(10000)]);
  }
  await pool.end();
}

const privateMarkers = [
  ["test password", output.includes(password)], ["test email", output.includes(email)], ["bcrypt hash", passwordHash ? output.includes(passwordHash) : /\$2[aby]\$\d\d\$/.test(output)],
  ["SQL with parameters", /Failed query:|params:/i.test(output)], ["authorization token/cookie", sessionCookie && output.includes(sessionCookie.split("=").slice(1).join("="))],
];
const found = privateMarkers.filter(([, present]) => present).map(([label]) => label);
assert.deepEqual(found, [], `Captured application logs contain sensitive diagnostic data: ${found.join(", ")}`);
console.log(`Application log scan passed (${Buffer.byteLength(output)} bytes captured; contents not printed).`);
