import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { loadEnvConfig } = require("@next/env");
loadEnvConfig(root);

const databaseName = "splitmate_phase3_20261023";
if (!process.env.DATABASE_URL) throw new Error("Configure DATABASE_URL in .env.local before running database integration tests.");
const databaseUrl = new URL(process.env.DATABASE_URL);
if (!new Set(["localhost", "127.0.0.1", "::1"]).has(databaseUrl.hostname) || databaseUrl.port !== "5432" || decodeURIComponent(databaseUrl.pathname.slice(1)) !== "splitmate_dev") {
  throw new Error("Refusing to use an unexpected source URL; the configured source must be localhost:5432/splitmate_dev.");
}
databaseUrl.pathname = `/${databaseName}`;
if (decodeURIComponent(databaseUrl.pathname.slice(1)) !== databaseName || databaseName === "splitmate_dev") throw new Error("Refusing to migrate any database other than the Phase 3 scratch database.");

const { Pool } = require("pg");
const pool = new Pool({ connectionString: databaseUrl.toString(), connectionTimeoutMillis: 5000 });
try {
  const result = await pool.query("select current_database() as name");
  if (result.rows[0].name !== databaseName) throw new Error("PostgreSQL did not connect to the expected Phase 3 scratch database.");
} finally {
  await pool.end();
}

console.log(`Applying checked-in migrations to ${databaseName}.`);
const result = spawnSync(process.execPath, ["node_modules/drizzle-kit/bin.cjs", "migrate"], {
  cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl.toString() }, stdio: "inherit", windowsHide: true,
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
