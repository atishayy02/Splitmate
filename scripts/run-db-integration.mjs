import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { loadEnvConfig } = require("@next/env");
loadEnvConfig(root);

const databaseName = "splitmate_phase2_20261022";
if (!process.env.DATABASE_URL) throw new Error("Configure DATABASE_URL in .env.local before running database integration tests.");
const databaseUrl = new URL(process.env.DATABASE_URL);
databaseUrl.pathname = `/${databaseName}`;
if (decodeURIComponent(databaseUrl.pathname.slice(1)) !== databaseName || databaseName === "splitmate_dev") {
  throw new Error("Refusing to run against a database other than the dedicated Phase 2 scratch database.");
}

const { Pool } = require("pg");
const pool = new Pool({ connectionString: databaseUrl.toString(), connectionTimeoutMillis: 5000 });
try {
  const result = await pool.query("select current_database() as name");
  if (result.rows[0].name !== databaseName) throw new Error("PostgreSQL did not connect to the expected scratch database.");
  const migrationRows = await pool.query("select count(*)::int as count from drizzle.__drizzle_migrations");
  if (migrationRows.rows[0].count < 4) throw new Error("Apply all checked-in Drizzle migrations to the scratch database first.");
} finally {
  await pool.end();
}

console.log(`Running real PostgreSQL action integration tests against ${databaseName}.`);
const env = { ...process.env, DATABASE_URL: databaseUrl.toString(), SPLITMATE_TEST_DATABASE: databaseName };
const run = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "src/app/actions.integration.test.ts"], {
  cwd: root, env, stdio: "inherit", windowsHide: true,
});
if (run.error) throw run.error;
process.exit(run.status ?? 1);
