import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
require("@next/env").loadEnvConfig(root);
const databaseName = "splitmate_phase4_20261023";
if (!process.env.DATABASE_URL) throw new Error("Configure DATABASE_URL in .env.local before running persistence checks.");
const databaseUrl = new URL(process.env.DATABASE_URL);
if (!new Set(["localhost", "127.0.0.1", "::1"]).has(databaseUrl.hostname) || databaseUrl.port !== "5432" || decodeURIComponent(databaseUrl.pathname.slice(1)) !== "splitmate_dev") {
  throw new Error("Refusing to use an unexpected source URL; configure localhost:5432/splitmate_dev before using the Phase 4 scratch test.");
}
databaseUrl.pathname = `/${databaseName}`;
const { Pool } = require("pg");
const pool = new Pool({ connectionString: databaseUrl.toString(), connectionTimeoutMillis: 5000 });
try {
  if ((await pool.query("select current_database() as name")).rows[0].name !== databaseName) throw new Error("PostgreSQL did not connect to the expected Phase 4 scratch database.");
  if ((await pool.query("select count(*)::int as count from drizzle.__drizzle_migrations")).rows[0].count !== 4) throw new Error("Phase 4 scratch DB must have all four checked-in migrations.");
} finally { await pool.end(); }

const runId = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const env = { ...process.env, DATABASE_URL: databaseUrl.toString(), SPLITMATE_PERSISTENCE_DATABASE: databaseName, SPLITMATE_PERSISTENCE_RUN_ID: runId };
console.log(`Creating Phase 4 persistence fixtures in ${databaseName}.`);
let result = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "src/app/phase4.persistence.test.ts"], { cwd: root, env, stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
result = spawnSync(process.execPath, ["scripts/persistence-restart-http.mjs"], { cwd: root, env, stdio: "inherit", windowsHide: true });
if (result.error) throw result.error;
process.exit(result.status ?? 1);
