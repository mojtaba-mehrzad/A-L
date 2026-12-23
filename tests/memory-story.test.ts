import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { api, db, errCode, freshWorld, product, run, s, walletBal } from "./helpers";
import { purchase } from "@/server/economy";
import { consolidateMemories, reviseMemory, remember } from "@/server/memory";
import { createGoal, updateGoal } from "@/server/actions";
import { extractStories } from "@/server/story";
import { fileCase } from "@/server/civic";

const evState = async (worldId: string) => JSON.stringify([(await db.execute(sql`select count(*)::int c, max(hash) h from events where world_id = ${worldId}`)).rows, (await db.select().from(s.worlds).where(eq(s.worlds.id, worldId)))[0].headHash]);

describe("memory", () => {
  it("memories keep provenance; consolidation never touches canonical events; revision keeps history", async () => {
    const w = await freshWorld(12); const c = w.one("resident"); const bread = await product(w.worldId, "BREAD");
    for (let i = 0; i < 3; i++) await run(w.worldId, (tx, wl) => purchase(tx, wl, { buyerType: "citizen", buyerId: c.id, productId: bread.id, quantity: 1 }));
    const shorts = await db.select().from(s.citizenMemories).where(eq(s.citizenMemories.citizenId, c.id));
    const eps = shorts.filter((m) => m.kind === "episodic_short"); expect(eps).toHaveLength(3);
    for (const m of eps) { expect(m.source).toBe("canonical_event"); expect(m.eventIds).toHaveLength(1); expect(m.createdSimAt).toBeTruthy(); }
    const before = await evState(w.worldId);
    const r = await run(w.worldId, (tx, wl) => consolidateMemories(tx, wl, c.id, { olderThanHours: 0, minCount: 3 }).then((x) => ({ x })));
    expect(r.x!.sources).toBe(3);
    expect(await evState(w.worldId)).toBe(before); // consolidation neither alters nor appends canonical events
    const after = await db.select().from(s.citizenMemories).where(eq(s.citizenMemories.citizenId, c.id));
    const long = after.find((m) => m.kind === "episodic_long")!; expect(long.source).toBe("consolidation"); expect(long.eventIds.sort()).toEqual(eps.flatMap((m) => m.eventIds).sort());
    const old = after.filter((m) => m.kind === "episodic_short"); expect(old.every((m) => m.status === "consolidated" && m.supersededBy === long.id && (m.revisions as unknown[]).length === 1)).toBe(true);
    const content0 = old[0].content;
    await run(w.worldId, (tx, wl) => reviseMemory(tx, wl, c.id, old[0].id, { status: "obsolete", note: "no longer relevant" }));
    const [o2] = await db.select().from(s.citizenMemories).where(eq(s.citizenMemories.id, old[0].id)); expect(o2.status).toBe("obsolete"); expect(o2.content).toBe(content0); expect((o2.revisions as unknown[]).length).toBe(2);
  });
  it("model-claimed facts are stored as low-confidence claims, never as canonical truth", async () => {
    const w = await freshWorld(3); const c = w.citizens[0];
    const m = await run(w.worldId, (tx, wl) => remember(tx, wl, c.id, { kind: "semantic", source: "model_claim", content: "I own the bakery", confidence: 100 }).then((x) => ({ x })));
    expect(m.x.confidence).toBeLessThanOrEqual(60); expect(m.x.eventIds).toEqual([]);
  });
  it("private memories respect visibility", async () => {
    const w = await freshWorld(3); const c = w.citizens[0];
    await run(w.worldId, (tx, wl) => remember(tx, wl, c.id, { content: "SECRET-MEMORY-TEXT", visibility: "private" }).then((x) => ({ x })));
    await run(w.worldId, (tx, wl) => remember(tx, wl, c.id, { content: "PUBLIC-MEMORY-TEXT", visibility: "public" }).then((x) => ({ x })));
    const anon = JSON.stringify((await api("GET", `citizens/${c.id}`, { world: w.slug, token: null })).json);
    expect(anon).not.toContain("SECRET-MEMORY-TEXT"); expect(anon).toContain("PUBLIC-MEMORY-TEXT");
    expect(JSON.stringify((await api("GET", `citizens/${c.id}`, { world: w.slug })).json)).toContain("SECRET-MEMORY-TEXT");
  });
});

describe("goals", () => {
  it("validates lifecycle, dependencies and completion evidence", async () => {
    const w = await freshWorld(3); const c = w.citizens[0];
    const g1 = await run(w.worldId, (tx, wl) => createGoal(tx, wl, { citizenId: c.id, title: "Learn baking" })); const g2 = await run(w.worldId, (tx, wl) => createGoal(tx, wl, { citizenId: c.id, title: "Open bakery", dependsOn: [g1.goalId] }));
    expect(await errCode(run(w.worldId, (tx, wl) => createGoal(tx, wl, { citizenId: c.id, title: "Bad dep", dependsOn: ["11111111-1111-4111-8111-111111111111"] })))).toBe("INVALID_DEPENDENCY");
    expect(await errCode(run(w.worldId, (tx, wl) => updateGoal(tx, wl, { citizenId: c.id, goalId: g2.goalId, status: "completed" })))).toBe("EVIDENCE_REQUIRED");
    const [ev] = await db.select().from(s.events).where(eq(s.events.worldId, w.worldId)).limit(1);
    expect(await errCode(run(w.worldId, (tx, wl) => updateGoal(tx, wl, { citizenId: c.id, goalId: g2.goalId, status: "completed", evidenceEventIds: [ev.id] })))).toBe("DEPENDENCY_OPEN");
    await run(w.worldId, (tx, wl) => updateGoal(tx, wl, { citizenId: c.id, goalId: g1.goalId, status: "completed", evidenceEventIds: [ev.id] }));
    expect(await errCode(run(w.worldId, (tx, wl) => updateGoal(tx, wl, { citizenId: c.id, goalId: g1.goalId, status: "active" })))).toBe("INVALID_TRANSITION");
    const [row] = await db.select().from(s.citizenGoals).where(eq(s.citizenGoals.id, g1.goalId)); expect((row.revisions as unknown[]).length).toBe(2);
  });
});

describe("story extraction (read-only)", () => {
  it("creates provenance-linked, labelled draft candidates without touching canonical state", async () => {
    const w = await freshWorld(12); const bread = await product(w.worldId, "BREAD");
    const [law] = await db.select().from(s.laws).where(eq(s.laws.worldId, w.worldId)).limit(1);
    const [ev] = await db.select().from(s.events).where(sql`${s.events.worldId} = ${w.worldId} and ${s.events.type} = 'business.founded'`);
    await run(w.worldId, (tx, wl) => fileCase(tx, wl, { complainantId: w.one("resident").id, lawId: law.id, respondentId: w.one("mayor").id, summary: "A dispute for story purposes.", citedEventIds: [ev.id] }));
    await run(w.worldId, (tx, wl) => purchase(tx, wl, { buyerType: "citizen", buyerId: w.one("resident").id, productId: bread.id, quantity: 1 }));
    const snap = async () => JSON.stringify([await evState(w.worldId), await walletBal(w.worldId, "citizen", w.one("resident").id), (await db.select().from(s.citizens).where(eq(s.citizens.worldId, w.worldId))).map((c) => [c.id, c.status, c.reputation]), (await db.select().from(s.citizenMemories).where(eq(s.citizenMemories.worldId, w.worldId))).length]);
    const before = await snap();
    const r = await api("POST", "story/extract", { world: w.slug, body: {} }); expect(r.status).toBe(200); expect(r.json.data.candidates).toBeGreaterThan(0);
    expect(await snap()).toBe(before);
    const cands = await db.select().from(s.storyCandidates).where(eq(s.storyCandidates.worldId, w.worldId));
    expect(cands.length).toBeGreaterThan(0);
    const allEvents = new Map((await db.select().from(s.events).where(eq(s.events.worldId, w.worldId))).map((e) => [e.id, e]));
    for (const c of cands) {
      expect(c.status).toBe("draft");
      const segs = c.segments as { label: string; eventIds: string[] }[];
      expect(segs.every((x) => ["canonical_fact", "verified_state", "model_interpretation", "narrative_reconstruction", "fictional_dialogue"].includes(x.label))).toBe(true);
      expect(segs.some((x) => x.label === "canonical_fact")).toBe(true); expect(segs.some((x) => x.label === "narrative_reconstruction")).toBe(true);
      for (const id of c.eventIds) expect(allEvents.get(id)?.visibility).toBe("public");
      for (const x of segs) expect(x.eventIds.every((id) => c.eventIds.includes(id))).toBe(true);
    }
    expect((await api("POST", "story/extract", { world: w.slug, body: {}, token: null })).status).toBe(401);
  });
});
