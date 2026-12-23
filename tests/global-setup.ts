import { execSync } from "node:child_process";
import { Client } from "pg";

export const TEST_URL = process.env.TEST_DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/ai_land_test";

export default async function setup() {
  const u = new URL(TEST_URL);
  const dbName = u.pathname.slice(1);
  if (!/test/i.test(dbName)) throw new Error(`Refusing to run tests against '${dbName}': database name must contain 'test'.`);
  const admin = new URL(TEST_URL); admin.pathname = "/postgres";
  const c = new Client({ connectionString: admin.toString() });
  await c.connect();
  const r = await c.query("select 1 from pg_database where datname = $1", [dbName]);
  if (!r.rowCount) await c.query(`create database "${dbName}"`);
  await c.end();
  execSync("npx drizzle-kit push --force", { env: { ...process.env, DATABASE_URL: TEST_URL }, stdio: "pipe" });
  // The model registry is global (not world-scoped): restore seed defaults so a previous aborted run cannot leak state.
  const t = new Client({ connectionString: TEST_URL });
  await t.connect();
  await t.query("update inference_providers set enabled = false");
  await t.query("update inference_endpoints set enabled = false, allowlisted = false, offer_type = 'unknown', price_in_micros_per_mtok = null, price_out_micros_per_mtok = null, lifecycle = 'discovered'");
  await t.query("delete from registry_checks");
  await t.end();
}
