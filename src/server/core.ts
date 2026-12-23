// World Core: errors, request context, deterministic ids, event ledger, idempotent world-locked mutations.
// Invariant: every state-changing operation takes the world row lock FIRST (lockWorld), which serializes
// mutations per world, makes event sequence allocation gap-free, and rules out lock-order deadlocks.
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, asc, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import * as s from "@/db/schema";

export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400, public details?: unknown) {
    super(message);
  }
}
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export type W = {
  id: string; slug: string; status: string; simulatedAt: Date; tickNo: number;
  config: Record<string, unknown>; inferenceEnabled: boolean; autonomyEnabled: boolean;
};

// ───────── request context (correlation id, actor) ─────────
export type Ctx = { correlationId: string; actorType: string; actorId: string | null; source: string };
const als = new AsyncLocalStorage<Ctx>();
const defCtx = (): Ctx => ({ correlationId: randomUUID(), actorType: "system", actorId: null, source: "engine" });
export const runCtx = <T>(c: Partial<Ctx>, fn: () => T): T => als.run({ ...defCtx(), ...c }, fn);
export const ctx = (): Ctx => als.getStore() ?? defCtx();

// ───────── deterministic helpers ─────────
export const sha256 = (x: string) => createHash("sha256").update(x).digest("hex");
export function detId(seed: number | string, key: string): string {
  const h = createHash("sha256").update(`${seed}:${key}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}
export function mulberry32(a: number) {
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  const o = v as Record<string, unknown>;
  return "{" + Object.keys(o).filter((k) => o[k] !== undefined).sort()
    .map((k) => JSON.stringify(k) + ":" + canonical(o[k])).join(",") + "}";
}
export const addMinutes = (d: Date, m: number) => new Date(d.getTime() + m * 60000);
export const addDays = (d: Date, n: number) => addMinutes(d, n * 1440);
export const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x ?? null));

// ───────── event ledger ─────────
export const HASH_VERSION = 1;
type HashInput = {
  worldId: string; seq: number; type: string; schemaVersion: number; simulatedAt: Date; actorType: string;
  actorId: string | null; source: string; correlationId: string; causationEventId: string | null;
  visibility: string; payload: unknown; prevHash: string;
};
export const eventHash = (e: HashInput) =>
  sha256(canonical({ v: HASH_VERSION, ...e, simulatedAt: e.simulatedAt.toISOString() }));

export type EmitInput = {
  type: string; actorType?: string; actorId?: string | null; source?: string; visibility?: "public" | "restricted" | "private";
  payload?: Record<string, unknown>; causation?: string | null; schemaVersion?: number;
};
export async function emit(tx: Tx, w: W, e: EmitInput): Promise<{ id: string; seq: number; hash: string }> {
  const c = ctx();
  const [row] = await tx.update(s.worlds).set({ eventSeq: sql`${s.worlds.eventSeq} + 1` })
    .where(eq(s.worlds.id, w.id)).returning({ seq: s.worlds.eventSeq, head: s.worlds.headHash });
  const payload = plain(e.payload ?? {});
  const rec = {
    worldId: w.id, seq: row.seq, type: e.type, schemaVersion: e.schemaVersion ?? 1, simulatedAt: w.simulatedAt,
    actorType: e.actorType ?? c.actorType, actorId: e.actorId === undefined ? c.actorId : e.actorId,
    source: e.source ?? c.source, correlationId: c.correlationId, causationEventId: e.causation ?? null,
    visibility: e.visibility ?? "public", payload, prevHash: row.head,
  };
  const hash = eventHash(rec);
  const id = randomUUID();
  await tx.insert(s.events).values({ id, ...rec, hash });
  await tx.update(s.worlds).set({ headHash: hash }).where(eq(s.worlds.id, w.id));
  return { id, seq: row.seq, hash };
}

// ───────── world locking / idempotent mutations ─────────
export async function lockWorld(tx: Tx, worldId: string): Promise<W> {
  const [r] = await tx.select().from(s.worlds).where(eq(s.worlds.id, worldId)).for("update");
  if (!r) throw new AppError("WORLD_NOT_FOUND", "World not found", 404);
  return { id: r.id, slug: r.slug, status: r.status, simulatedAt: r.simulatedAt, tickNo: r.tickNo,
    config: r.config as Record<string, unknown>, inferenceEnabled: r.inferenceEnabled, autonomyEnabled: r.autonomyEnabled };
}
export async function resolveWorldId(slug: string): Promise<string> {
  await ensureGuards();
  const [r] = await db.select({ id: s.worlds.id }).from(s.worlds).where(eq(s.worlds.slug, slug));
  if (!r) throw new AppError("WORLD_NOT_FOUND", `World '${slug}' not found. Initialize it first.`, 404);
  return r.id;
}
export type MutateOpts = { key?: string; scope?: string; request?: unknown; allowPaused?: boolean };
export async function mutate<T extends object>(
  worldId: string, opts: MutateOpts, fn: (tx: Tx, w: W) => Promise<T>,
): Promise<T & { idempotentReplay?: boolean }> {
  await ensureGuards();
  return db.transaction(async (tx) => {
    const w = await lockWorld(tx, worldId);
    const scope = opts.scope ?? "op";
    const fp = sha256(canonical(opts.request ?? null));
    if (opts.key) {
      const [row] = await tx.select().from(s.idempotencyKeys)
        .where(and(eq(s.idempotencyKeys.worldId, worldId), eq(s.idempotencyKeys.key, opts.key)));
      if (row) {
        if (row.fingerprint !== fp || row.scope !== scope)
          throw new AppError("IDEMPOTENCY_CONFLICT", "Idempotency key was already used with a different request", 409);
        return { ...(row.response as T), idempotentReplay: true };
      }
    }
    if (w.status !== "running" && !opts.allowPaused)
      throw new AppError("WORLD_PAUSED", "World is paused; simulation mutations are rejected", 409);
    const out = await fn(tx, w);
    if (opts.key) {
      await tx.insert(s.idempotencyKeys).values({ worldId, key: opts.key, scope, fingerprint: fp, response: plain(out) });
    }
    return out;
  });
}

// ───────── shared lookups ─────────
export async function requireCitizen(tx: Tx, worldId: string, id: string, opts: { active?: boolean } = {}) {
  const [c] = await tx.select().from(s.citizens).where(and(eq(s.citizens.id, id), eq(s.citizens.worldId, worldId)));
  if (!c) throw new AppError("CITIZEN_NOT_FOUND", "Citizen not found in this world", 404);
  if (opts.active !== false && c.status !== "active")
    throw new AppError("CITIZEN_INACTIVE", `Citizen '${c.name}' is ${c.status} and cannot act`, 409);
  return c;
}
export async function requireBusiness(tx: Tx, worldId: string, id: string) {
  const [b] = await tx.select().from(s.businesses).where(and(eq(s.businesses.id, id), eq(s.businesses.worldId, worldId)));
  if (!b) throw new AppError("BUSINESS_NOT_FOUND", "Business not found", 404);
  return b;
}
export function page(q: URLSearchParams) {
  const p = Math.max(1, Number(q.get("page") ?? 1) || 1);
  const size = Math.min(100, Math.max(1, Number(q.get("pageSize") ?? 25) || 25));
  return { page: p, pageSize: size, offset: (p - 1) * size };
}
export const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const orderSeq = asc(s.events.seq);

// ───────── database integrity guards (idempotent; applied lazily and by tests) ─────────
const GUARD_TABLES = ["events", "ledger_transactions", "ledger_entries", "evidence_custody", "ballots"];
const guardSql = () => `
CREATE OR REPLACE FUNCTION ai_land_block_mutation() RETURNS trigger AS $$
BEGIN
  IF current_setting('ai_land.allow_reset', true) = 'on' THEN
    IF TG_LEVEL = 'STATEMENT' THEN RETURN NULL; END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'AI_LAND_APPEND_ONLY: % on % is not permitted', TG_OP, TG_TABLE_NAME USING ERRCODE = '23000';
END; $$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION ai_land_check_balanced() RETURNS trigger AS $$
DECLARE total bigint;
BEGIN
  SELECT COALESCE(SUM(amount_minor), 0) INTO total FROM ledger_entries WHERE transaction_id = NEW.transaction_id;
  IF total <> 0 THEN
    RAISE EXCEPTION 'AI_LAND_UNBALANCED_LEDGER: transaction % sums to %', NEW.transaction_id, total USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END; $$ LANGUAGE plpgsql;
${GUARD_TABLES.map((t) => `
DROP TRIGGER IF EXISTS ai_land_${t}_rowguard ON ${t};
CREATE TRIGGER ai_land_${t}_rowguard BEFORE UPDATE OR DELETE ON ${t} FOR EACH ROW EXECUTE FUNCTION ai_land_block_mutation();
DROP TRIGGER IF EXISTS ai_land_${t}_truncguard ON ${t};
CREATE TRIGGER ai_land_${t}_truncguard BEFORE TRUNCATE ON ${t} FOR EACH STATEMENT EXECUTE FUNCTION ai_land_block_mutation();`).join("\n")}
DROP TRIGGER IF EXISTS ai_land_ledger_balanced ON ledger_entries;
CREATE CONSTRAINT TRIGGER ai_land_ledger_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ai_land_check_balanced();
`;
let guardsReady: Promise<void> | null = null;
export function ensureGuards(): Promise<void> {
  if (!guardsReady) {
    guardsReady = (async () => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT pg_advisory_xact_lock(727274)");
        await c.query(guardSql());
        await c.query("COMMIT");
      } catch (e) {
        await c.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally { c.release(); }
    })().catch((e) => { guardsReady = null; throw e; });
  }
  return guardsReady;
}
/** Test/maintenance-only: delete a world and all its rows, bypassing append-only guards for this transaction. */
export async function deleteWorldUnsafe(slug: string) {
  await ensureGuards();
  await db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('ai_land.allow_reset', 'on', true)`);
    await tx.delete(s.worlds).where(eq(s.worlds.slug, slug));
  });
}
