import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { loadEnvConfig } = require("@next/env");
loadEnvConfig(root);
const databaseName = "splitmate_phase2_20261022";
if (!process.env.DATABASE_URL) throw new Error("Configure DATABASE_URL before running test migrations.");
const target = new URL(process.env.DATABASE_URL);
target.pathname = `/${databaseName}`;
if (decodeURIComponent(target.pathname.slice(1)) !== databaseName || databaseName === "splitmate_dev") {
  throw new Error("Refusing to migrate a database other than the dedicated Phase 2 scratch database.");
}
const env = { ...process.env, DATABASE_URL: target.toString() };
console.log(`Applying checked-in Drizzle migrations to ${databaseName}.`);
const result = spawnSync(process.execPath, ["node_modules/drizzle-kit/bin.cjs", "migrate"], {
  cwd: root, env, stdio: "inherit", windowsHide: true,
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
