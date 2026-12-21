import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { loadEnvConfig } = require("@next/env");
loadEnvConfig(root);
const databaseName = "splitmate_phase4_20261023";
if (!process.env.DATABASE_URL) throw new Error("Configure the local development DATABASE_URL first.");
const sourceUrl = new URL(process.env.DATABASE_URL);
if (!new Set(["localhost", "127.0.0.1", "::1"]).has(sourceUrl.hostname) || sourceUrl.port !== "5432" || decodeURIComponent(sourceUrl.pathname.slice(1)) !== "splitmate_dev") {
  throw new Error("Refusing to create the Phase 4 scratch database unless the configured source is localhost:5432/splitmate_dev.");
}

const adminUrl = new URL(sourceUrl);
adminUrl.pathname = "/postgres";
const { Pool } = require("pg");
const pool = new Pool({ connectionString: adminUrl.toString(), connectionTimeoutMillis: 5000 });
try {
  const existing = await pool.query("select 1 from pg_database where datname = $1", [databaseName]);
  if (existing.rowCount) throw new Error(`${databaseName} already exists; refusing to reuse or reset it.`);
  await pool.query(`CREATE DATABASE "${databaseName}"`);
} finally {
  await pool.end();
}

const databaseUrl = new URL(sourceUrl);
databaseUrl.pathname = `/${databaseName}`;
console.log(`Created isolated scratch database ${databaseName}; applying all checked-in migrations.`);
const result = spawnSync(process.execPath, ["node_modules/drizzle-kit/bin.cjs", "migrate"], {
  cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl.toString() }, stdio: "inherit", windowsHide: true,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);

const verifyPool = new Pool({ connectionString: databaseUrl.toString(), connectionTimeoutMillis: 5000 });
try {
  const [database] = (await verifyPool.query("select current_database() as name")).rows;
  const [migration] = (await verifyPool.query("select count(*)::int as count from drizzle.__drizzle_migrations")).rows;
  const [column] = (await verifyPool.query("select count(*)::int as count from information_schema.columns where table_schema='public' and table_name='users' and column_name='session_version'")).rows;
  if (database.name !== databaseName || migration.count !== 4 || column.count !== 1) throw new Error("Scratch migration verification did not match the expected database, migration count, or session schema.");
  console.log(`Verified ${database.name} has ${migration.count} migrations and the session-version column.`);
} finally {
  await verifyPool.end();
}
