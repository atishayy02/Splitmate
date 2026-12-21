import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
require("@next/env").loadEnvConfig(root);
const databaseName = "splitmate_phase4_20261023";
const runId = process.env.SPLITMATE_PERSISTENCE_RUN_ID;
assert.ok(runId, "Missing isolated persistence run id.");
const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
assert.equal(decodeURIComponent(databaseUrl.pathname.slice(1)), databaseName, "Persistence test must use the Phase 4 scratch database.");
const { Pool } = require("pg");
const pool = new Pool({ connectionString: databaseUrl.toString(), connectionTimeoutMillis: 5000 });
assert.equal((await pool.query("select current_database() as name")).rows[0].name, databaseName);

const email = `phase4-persist-${runId}-owner@example.test`;
const password = "SplitMate-Phase4-Persistence-Test-Only";
const port = 3132;
const baseUrl = `http://127.0.0.1:${port}`;
const serverProbe = net.createServer();
await new Promise((resolve, reject) => {
  serverProbe.once("error", () => reject(new Error(`Port ${port} is busy; refusing to take it over.`)));
  serverProbe.listen(port, "127.0.0.1", () => serverProbe.close((error) => error ? reject(error) : resolve()));
});

let app;
let output = "";
let sessionCookie = "";
let passwordHash = "";
function collect(stream) { stream.setEncoding("utf8"); stream.on("data", (chunk) => { output += chunk; }); }
function decodeHtml(value) { return value.replaceAll("&quot;", '"').replaceAll("&#x27;", "'").replaceAll("&amp;", "&"); }
function hiddenInputValues(html, fieldName) {
  const form = [...html.matchAll(/<form\b[^>]*>([\s\S]*?)<\/form>/g)].find((match) => match[1].includes(`name="${fieldName}"`));
  assert.ok(form, `Expected a form containing ${fieldName}`);
  const values = new FormData();
  for (const match of form[1].matchAll(/<input\b[^>]*>/g)) {
    const tag = match[0];
    const name = tag.match(/name="([^"]*)"/)?.[1];
    const value = tag.match(/value="([^"]*)"/)?.[1] ?? "";
    if (name && tag.match(/type="([^"]*)"/)?.[1] === "hidden") values.append(name, decodeHtml(value));
  }
  return values;
}
function cookies(response) { return (response.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).filter(Boolean).join("; "); }
async function isPortFree() {
  const probe = net.createServer();
  return new Promise((resolve) => {
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}
async function startApp() {
  assert.ok(await isPortFree(), `Port ${port} is already in use; refusing to start a second test server.`);
  app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: root,
    env: { ...process.env, DATABASE_URL: databaseUrl.toString(), AUTH_URL: baseUrl, AUTH_TRUST_HOST: "true" },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  collect(app.stdout); collect(app.stderr);
  for (let i = 0; i < 90; i++) {
    if (app.exitCode !== null) throw new Error(`Next.js exited before becoming ready (${app.exitCode}).`);
    try { const response = await fetch(`${baseUrl}/login`); if (response.status === 200) { await response.arrayBuffer(); return; } } catch {}
    await delay(1000);
  }
  throw new Error("Next.js did not become ready for the persistence check.");
}
async function stopApp() {
  if (!app || app.exitCode !== null) return;
  const stopping = app;
  stopping.kill("SIGTERM");
  await Promise.race([new Promise((resolve) => stopping.once("exit", resolve)), delay(2000)]);
  if (stopping.exitCode === null) {
    stopping.kill("SIGKILL");
    await Promise.race([new Promise((resolve) => stopping.once("exit", resolve)), delay(5000)]);
  }
  if (stopping.exitCode === null) {
    if (await isPortFree()) { app = null; return; }
    const result = spawnSync("taskkill.exe", ["/PID", String(stopping.pid), "/T", "/F"], { encoding: "utf8", windowsHide: true });
    await Promise.race([new Promise((resolve) => stopping.once("exit", resolve)), delay(3000)]);
    if (stopping.exitCode === null && !await isPortFree()) throw new Error(`Next.js did not stop (taskkill status ${result.status ?? "error"}); refusing to start a second app process.`);
  }
  app = null;
}
async function signIn() {
  const loginPage = await fetch(`${baseUrl}/login`).then((result) => result.text());
  const response = await fetch(`${baseUrl}/login`, {
    method: "POST", body: (() => { const data = hiddenInputValues(loginPage, "email"); data.append("email", email); data.append("password", password); return data; })(),
    redirect: "manual", headers: { accept: "text/x-component", origin: baseUrl },
  });
  assert.ok([303, 307, 308].includes(response.status), `Login returned HTTP ${response.status}.`);
  sessionCookie = cookies(response);
  assert.ok(sessionCookie, "Login did not set the session cookie.");
}
async function verifyPages(label) {
  const session = await fetch(`${baseUrl}/api/auth/session`, { headers: { cookie: sessionCookie } }).then((result) => result.json());
  assert.equal(session.user?.email, email, `${label}: session did not survive app restart.`);
  const [groups] = await Promise.all([
    pool.query("select id,name,accounting_mode,ledger_epoch from groups where created_by=$1 and name like $2 order by name", [(await pool.query("select id from users where email=$1", [email])).rows[0].id, `%${runId}%`]),
  ]);
  const persistedGroup = groups.rows.find((row) => row.name.startsWith("Restart Group "));
  const persistedCutoverGroup = groups.rows.find((row) => row.name.startsWith("Cutover Group "));
  assert.ok(persistedGroup && persistedCutoverGroup, `${label}: both group records must remain in PostgreSQL.`);
  const groupResponse = await fetch(`${baseUrl}/groups/${persistedGroup.id}`, { headers: { cookie: sessionCookie }, redirect: "manual" });
  assert.equal(groupResponse.status, 200, `${label}: persisted group route did not render.`);
  const groupHtml = await groupResponse.text();
  assert.match(groupHtml, new RegExp(`Restart Group ${runId}`));
  assert.match(groupHtml, new RegExp(`Edited expense ${runId}`));
  assert.match(groupHtml, /Confirmed/);
  assert.match(groupHtml, /Pairwise accounting/);
  const cutoverResponse = await fetch(`${baseUrl}/groups/${persistedCutoverGroup.id}`, { headers: { cookie: sessionCookie }, redirect: "manual" });
  assert.equal(cutoverResponse.status, 200, `${label}: reconciled group route did not render.`);
  const cutoverHtml = await cutoverResponse.text();
  assert.match(cutoverHtml, new RegExp(`Cutover Group ${runId}`));
  assert.match(cutoverHtml, /Pairwise accounting began/);
  assert.equal(persistedCutoverGroup.accounting_mode, "pairwise");

  const primaryId = persistedGroup.id;
  const counts = await pool.query(`
    select
      (select count(*)::int from expenses where group_id=$1 and deleted_at is null) as expenses,
      (select count(*)::int from expense_revisions r join expenses e on e.id=r.expense_id where e.group_id=$1) as revisions,
      (select count(*)::int from settlements where group_id=$1 and status='confirmed') as confirmed,
      (select count(*)::int from settlement_events s join settlements t on t.id=s.settlement_id where t.group_id=$1) as settlement_events,
      (select count(*)::int from activity_events where group_id=$1) as activity,
      (select count(*)::int from membership_episodes where group_id=$1) as membership_episodes`, [primaryId]);
  assert.deepEqual(counts.rows[0], { expenses: 1, revisions: 1, confirmed: 1, settlement_events: 2, activity: 7, membership_episodes: 2 });
  const cutoverState = await pool.query("select count(*)::int as snapshots from group_accounting_cutovers where group_id=$1", [persistedCutoverGroup.id]);
  assert.equal(cutoverState.rows[0].snapshots, 1, `${label}: accepted legacy snapshot must persist exactly once.`);
  return { primaryId, cutoverGroupId: persistedCutoverGroup.id };
}

try {
  await startApp();
  await signIn();
  const ids = await verifyPages("initial app start");
  const account = (await pool.query("select password_hash from users where email=$1", [email])).rows[0];
  passwordHash = account.password_hash;
  await stopApp();
  console.log("Stopped and restarted the Next.js app; PostgreSQL was left running.");
  await startApp();
  await verifyPages("after app restart");
  console.log(JSON.stringify({ applicationRestart: "passed", sessionAfterRestart: "passed", editedExpenseAndRevisionPersisted: true, confirmedSettlementAndAuditPersisted: true, legacySnapshotAndHistoryRemainPersisted: true, savedFixtureGroupIds: 2 }));
  assert.ok(ids.primaryId && ids.cutoverGroupId);
} finally {
  try { await stopApp(); } finally { await pool.end(); }
}

const privateMarkers = [
  ["test password", output.includes(password)], ["test email", output.includes(email)],
  ["bcrypt hash", passwordHash ? output.includes(passwordHash) : /\$2[aby]\$\d\d\$/.test(output)],
  ["authorization token", sessionCookie && output.includes(sessionCookie.split("=").slice(1).join("="))],
  ["SQL parameter diagnostics", /Failed query:|params:/i.test(output)],
];
const leaked = privateMarkers.filter(([, found]) => found).map(([name]) => name);
assert.deepEqual(leaked, [], `Restarted application logs exposed private markers: ${leaked.join(", ")}`);
console.log(`Restarted app log scan passed (${Buffer.byteLength(output)} bytes captured; contents not printed).`);
