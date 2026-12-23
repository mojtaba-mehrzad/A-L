import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { api, db, dbError, errCode, freshWorld, run, s } from "./helpers";
import { tick } from "@/server/tick";
import { verifyEvents, reconcileLedger } from "@/server/integrity";
import { runCtx } from "@/server/core";
import { listCitizens } from "@/server/queries";
import * as tk from "@/server/tick";

const T = (worldId: string, o: Parameters<typeof tick>[1] = {}) => runCtx({ actorType: "architect", actorId: "test" }, () => tick(worldId, o));

describe("seed & determinism", () => {
  it("seeds 3 and 12 citizens with valid hash chain, balanced ledger and reconciled money", async () => {
    for (const n of [3, 12] as const) {
      const w = await freshWorld(n);
      expect(w.citizens).toHaveLength(n);
      expect((await verifyEvents(w.worldId)).ok).toBe(true);
      const r = await reconcileLedger(w.worldId);
      expect(r.ok).toBe(true);
      expect(r.unexplainedMinor).toBe(0);
      expect(r.moneySupplyMinor).toBe(r.genesisIssuedMinor);
    }
  });
  it("same seed reproduces identical roles, wealth and skills (independent of slug)", async () => {
    const a = await freshWorld(12, 4242), b = await freshWorld(12, 4242), c = await freshWorld(12, 999);
    const sig = async (w: typeof a) => (await listCitizens(w.worldId, {})).map((x) => `${x.key}|${x.name}|${x.balanceMinor}|${x.roles.join(",")}`).join("\n");
    expect(await sig(a)).toBe(await sig(b));
    expect(await sig(a)).not.toBe(await sig(c));
  });
  it("seeded citizens are labelled as seed data and endpoints are disabled/unverified", async () => {
    const w = await freshWorld(3);
    const cs = await db.select().from(s.citizens).where(eq(s.citizens.worldId, w.worldId));
    expect(cs.every((c) => c.dataLabel === "seed/simulation")).toBe(true);
    const eps = await db.select().from(s.inferenceEndpoints);
    expect(eps.filter((e) => e.modelId !== "mock-citizen-v1").every((e) => !e.enabled && !e.allowlisted && e.offerType === "unknown")).toBe(true);
    const [wd] = await db.select().from(s.worlds).where(eq(s.worlds.id, w.worldId));
    expect(wd.inferenceEnabled).toBe(false);
  });
});

describe("pause semantics & tick pipeline", () => {
  it("paused world rejects ticks, purchases, and does not advance time", async () => {
    const w = await freshWorld(12);
    const { mutate } = await import("@/server/core");
    await mutate(w.worldId, { allowPaused: true }, (tx, wl) => tk.pauseWorld(tx, wl, "test pause"));
    const before = (await db.select().from(s.worlds).where(eq(s.worlds.id, w.worldId)))[0].simulatedAt;
    expect(await errCode(T(w.worldId))).toBe("WORLD_PAUSED");
    const p = await db.select().from(s.products).where(eq(s.products.worldId, w.worldId)).limit(1);
    const r = await api("POST", "purchases", { world: w.slug, body: { buyerType: "citizen", buyerId: w.citizens[11].id, productId: p[0].id, quantity: 1 } });
    expect(r.status).toBe(409); expect(r.json.error.code).toBe("WORLD_PAUSED");
    expect((await db.select().from(s.worlds).where(eq(s.worlds.id, w.worldId)))[0].simulatedAt).toEqual(before);
    expect((await api("GET", "overview", { world: w.slug })).status).toBe(200); // reads allowed while paused
    await mutate(w.worldId, { allowPaused: true }, (tx, wl) => tk.resumeWorld(tx, wl, "test resume"));
    expect((await T(w.worldId)).tickNo).toBe(1);
  });
  it("tick advances simulated time through ordered phases and emits a summary event", async () => {
    const w = await freshWorld(12);
    const r = await T(w.worldId, { minutes: 120 });
    expect(r.steps.map((x) => x.step)).toEqual(["advance_time", "scheduled_events", "payroll", "rent", "citizen_activity", "observations", "memory_consolidation", "autonomous_execution"]);
    const [wd] = await db.select().from(s.worlds).where(eq(s.worlds.id, w.worldId));
    expect(wd.simulatedAt.toISOString()).toBe("2040-01-02T10:00:00.000Z");
    expect(r.modelCalls).toBe(0);
    expect((await verifyEvents(w.worldId)).ok).toBe(true);
  });
  it("enforces per-tick citizen bound with fair rotation", async () => {
    const w = await freshWorld(12);
    await db.update(s.budgetPolicies).set({ maxCitizensPerTick: 5 }).where(eq(s.budgetPolicies.worldId, w.worldId));
    const r1 = await T(w.worldId); expect(r1.citizensProcessed).toBe(5);
    await T(w.worldId); const r3 = await T(w.worldId);
    expect(r3.citizensProcessed).toBe(5);
    const observed = await db.select().from(s.citizens).where(eq(s.citizens.worldId, w.worldId));
    expect(observed.every((c) => c.lastObservedTick >= 1)).toBe(true);
  });
  it("duplicate tick key replays the original outcome; concurrent ticks never double-process a scheduled event", async () => {
    const w = await freshWorld(12);
    const a = await T(w.worldId, { key: "tick-key-0001" }); const b = await T(w.worldId, { key: "tick-key-0001" });
    expect(b.idempotentReplay).toBe(true); expect(b.tickNo).toBe(a.tickNo);
    expect(await errCode(T(w.worldId, { key: "tick-key-0001", minutes: 30 }))).toBe("IDEMPOTENCY_CONFLICT");
    await run(w.worldId, (tx, wl) => tk.scheduleAnnouncement(tx, wl, { text: "Concurrent announcement", inMinutes: 30 }));
    await Promise.all([T(w.worldId), T(w.worldId), T(w.worldId)]);
    const ann = await db.select().from(s.events).where(sql`${s.events.worldId} = ${w.worldId} and ${s.events.type} = 'world.announcement' and ${s.events.payload}->>'text' = 'Concurrent announcement'`);
    expect(ann).toHaveLength(1);
    const [wd] = await db.select().from(s.worlds).where(eq(s.worlds.id, w.worldId)); expect(wd.tickNo).toBe(4);
    expect((await verifyEvents(w.worldId)).ok).toBe(true);
  });
  it("rejects invalid tick sizes", async () => {
    const w = await freshWorld(3);
    expect(await errCode(T(w.worldId, { minutes: 999999 }))).toBe("INVALID_TICK_MINUTES");
  });
});

describe("event ledger integrity", () => {
  it("append-only triggers block UPDATE/DELETE/TRUNCATE on events and ledger", async () => {
    const w = await freshWorld(3);
    expect(await dbError(db.execute(sql`update events set type = 'x' where world_id = ${w.worldId}`))).toMatch(/AI_LAND_APPEND_ONLY/);
    expect(await dbError(db.execute(sql`delete from events where world_id = ${w.worldId}`))).toMatch(/AI_LAND_APPEND_ONLY/);
    expect(await dbError(db.execute(sql`truncate events cascade`))).toMatch(/AI_LAND_APPEND_ONLY/);
    expect(await dbError(db.execute(sql`delete from ledger_entries where world_id = ${w.worldId}`))).toMatch(/AI_LAND_APPEND_ONLY/);
  });
  it("verification detects alteration, deletion and reordering (when triggers are bypassed by a privileged actor)", async () => {
    const w = await freshWorld(3);
    expect((await verifyEvents(w.worldId)).ok).toBe(true);
    await db.execute(sql`alter table events disable trigger user`);
    try {
      await db.execute(sql`update events set payload = '{"tampered":true}'::jsonb where world_id = ${w.worldId} and seq = 3`);
      let v = await verifyEvents(w.worldId);
      expect(v.ok).toBe(false); expect(v.problems.some((p) => p.problem.includes("hash mismatch"))).toBe(true);
      await db.execute(sql`delete from events where world_id = ${w.worldId} and seq = 5`);
      v = await verifyEvents(w.worldId);
      expect(v.problems.some((p) => p.problem.includes("sequence gap"))).toBe(true);
      await db.execute(sql`update events set seq = seq + 1000 where world_id = ${w.worldId} and seq = 6`);
      v = await verifyEvents(w.worldId);
      expect(v.ok).toBe(false);
    } finally { await db.execute(sql`alter table events enable trigger user`); }
  });
  it("event sequence is gap-free and 1-based under concurrent writers", async () => {
    const w = await freshWorld(3);
    await Promise.all([1, 2, 3, 4].map((i) => run(w.worldId, (tx, wl) => tk.scheduleAnnouncement(tx, wl, { text: `a${i}`, inMinutes: 5 + i }))));
    await Promise.all([T(w.worldId, { minutes: 60 }), T(w.worldId, { minutes: 60 })]);
    const rows = await db.select({ seq: s.events.seq }).from(s.events).where(eq(s.events.worldId, w.worldId)).orderBy(s.events.seq);
    expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
  });
  it("test reset deletes a world through the guarded path only", async () => {
    const w = await freshWorld(3);
    const r = await api("POST", "test/reset", { body: { slug: w.slug, confirm: w.slug } });
    expect(r.status).toBe(200);
    expect((await db.select().from(s.worlds).where(eq(s.worlds.slug, w.slug)))).toHaveLength(0);
  });
});
