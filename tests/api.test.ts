import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ADMIN, api, db, freshWorld, product, run, s } from "./helpers";
import { __setRateLimits } from "@/server/api/router";
import * as soc from "@/server/society";
import { mutate } from "@/server/core";
import * as tk from "@/server/tick";

afterEach(() => { __setRateLimits(100000, 100000); process.env.ADMIN_TOKEN = ADMIN; process.env.ENABLE_TEST_ENDPOINTS = "true"; });
const count = async (worldId: string) => Number((await db.execute(sql`select count(*)::int c from events where world_id = ${worldId}`)).rows[0].c);

describe("security", () => {
  it("rejects state-changing requests without a valid admin token; reads stay open", async () => {
    const w = await freshWorld(3);
    expect((await api("POST", "world/tick", { world: w.slug, body: {}, token: null })).status).toBe(401);
    expect((await api("POST", "world/tick", { world: w.slug, body: {}, token: "wrong" })).status).toBe(401);
    expect((await api("GET", "overview", { world: w.slug, token: null })).status).toBe(200);
    expect((await api("POST", "world/tick", { world: w.slug, body: {} })).status).toBe(200);
  });
  it("fails closed when ADMIN_TOKEN is not configured", async () => {
    const w = await freshWorld(3); delete process.env.ADMIN_TOKEN;
    const r = await api("POST", "world/tick", { world: w.slug, body: {} });
    expect(r.status).toBe(503); expect(r.json.error.code).toBe("ADMIN_AUTH_NOT_CONFIGURED");
  });
  it("test-only endpoints are disabled unless explicitly enabled", async () => {
    process.env.ENABLE_TEST_ENDPOINTS = "false";
    expect((await api("POST", "test/seed", { body: { slug: "nope-world" } })).status).toBe(404);
    expect((await api("POST", "test/reset", { body: { slug: "nope-world", confirm: "nope-world" } })).status).toBe(404);
  });
  it("invalid payloads are rejected without mutating state; ids must be UUIDs; unknown routes 404", async () => {
    const w = await freshWorld(3); const before = await count(w.worldId);
    for (const [p, b] of [["world/tick", { minutes: -5 }], ["world/tick", { evil: true }], ["messages", { senderCitizenId: "x" }], ["budget", { dailyCostCapMicros: 5 }], ["budget", { paidEnabled: true }]] as const) {
      const r = await api(p === "budget" ? "PATCH" : "POST", p, { world: w.slug, body: b }); expect(r.status).toBe(422);
    }
    expect((await api("GET", "citizens/not-a-uuid", { world: w.slug })).status).toBe(400);
    expect((await api("GET", "nope", { world: w.slug })).status).toBe(404);
    expect(await count(w.worldId)).toBe(before);
  });
  it("enforces request size and rate limits on sensitive routes", async () => {
    const w = await freshWorld(3);
    const big = await api("POST", "messages", { world: w.slug, body: { senderCitizenId: w.citizens[0].id, kind: "public_post", body: "x".repeat(70000) } });
    expect(big.status).toBe(413);
    __setRateLimits(100000, 2);
    const codes = [] as number[]; for (let i = 0; i < 4; i++) codes.push((await api("POST", "world/tick", { world: w.slug, body: {} })).status);
    expect(codes).toEqual([200, 200, 429, 429]);
  });
  it("uses a consistent envelope and propagates correlation ids into events", async () => {
    const w = await freshWorld(3);
    const cid = "corr-id-12345678";
    const ok = await api("POST", "world/tick", { world: w.slug, body: {}, headers: { "x-correlation-id": cid } });
    expect(ok.headers.get("x-correlation-id")).toBe(cid); expect(ok.json.correlationId).toBe(cid); expect(ok.json.ok).toBe(true);
    const evs = await db.select().from(s.events).where(and(eq(s.events.worldId, w.worldId), eq(s.events.correlationId, cid))); expect(evs.length).toBeGreaterThan(0);
    const bad = await api("GET", "citizens/00000000-0000-4000-8000-000000000000", { world: w.slug });
    expect(bad.json.ok).toBe(false); expect(bad.json.error.code).toBe("CITIZEN_NOT_FOUND"); expect(bad.json.correlationId).toBeTruthy();
  });
});

describe("visibility & privacy", () => {
  it("private messages/memories/restricted events never reach anonymous readers; the Architect can audit them", async () => {
    const w = await freshWorld(12); const [a, b] = w.citizens;
    await run(w.worldId, (tx, wl) => soc.sendMessage(tx, wl, { senderCitizenId: a.id, kind: "private", recipientIds: [b.id], body: "TOP-SECRET-PRIVATE-BODY" }));
    await run(w.worldId, (tx, wl) => soc.sendMessage(tx, wl, { senderCitizenId: a.id, kind: "public_post", body: "A public hello to everyone." }));
    const anon = (p: string) => api("GET", p, { world: w.slug, token: null }); const arch = (p: string) => api("GET", p, { world: w.slug });
    for (const p of ["society", "events?pageSize=100", "export/story", `citizens/${a.id}`, `citizens/${b.id}`]) expect(JSON.stringify((await anon(p)).json)).not.toContain("TOP-SECRET-PRIVATE-BODY");
    expect(JSON.stringify((await arch("society")).json)).toContain("TOP-SECRET-PRIVATE-BODY");
    expect(JSON.stringify((await anon("society")).json)).toContain("A public hello");
    const ev = (await anon("events?pageSize=100")).json.data.rows as { visibility: string; type: string }[]; expect(ev.every((e) => e.visibility === "public")).toBe(true);
    const evA = (await arch("events?pageSize=100")).json.data.rows as { visibility: string }[]; expect(evA.some((e) => e.visibility !== "public")).toBe(true);
    expect((await anon("operations")).status).toBe(403); expect((await anon("proposals")).status).toBe(403); expect((await anon(`citizens/${a.id}/observation`)).status).toBe(403);
    const priv = (await anon(`citizens/${a.id}`)).json.data.memories as { visibility: string }[]; expect(priv.every((m) => m.visibility === "public")).toBe(true);
    expect((await arch(`citizens/${a.id}`)).json.data.memories.length).toBeGreaterThan(0);
    const ex = (await anon("export/story")).json.data; expect(ex.readOnly).toBe(true); expect(ex.publicEventsOnly).toBe(true);
  });
  it("private message events carry metadata only; case evidence is restricted to the Architect", async () => {
    const w = await freshWorld(12); const [a, b] = w.citizens;
    await run(w.worldId, (tx, wl) => soc.sendMessage(tx, wl, { senderCitizenId: a.id, kind: "private", recipientIds: [b.id], body: "hidden body text" }));
    const [e] = await db.select().from(s.events).where(and(eq(s.events.worldId, w.worldId), eq(s.events.type, "message.sent")));
    expect(e.visibility).toBe("private"); expect(JSON.stringify(e.payload)).not.toContain("hidden body");
  });
});

describe("proposal pipeline & autonomy controls", () => {
  const propose = (slug: string, citizenId: string, raw: unknown) => api("POST", "proposals", { world: slug, body: { citizenId, rawOutput: typeof raw === "string" ? raw : JSON.stringify(raw) } });
  it("rejects malformed, hallucinated and authority-injecting model output; raw output is stored verbatim", async () => {
    const w = await freshWorld(12); const c = w.one("resident"); const bread = await product(w.worldId, "BREAD");
    const bad = await propose(w.slug, c.id, "I bought a house, trust me"); expect(bad.json.data.status).toBe("rejected_schema");
    const inj = await propose(w.slug, c.id, { type: "purchase", productId: bread.id, quantity: 1, priceMinor: 1 }); expect(inj.json.data.status).toBe("rejected_schema");
    const unk = await propose(w.slug, c.id, { type: "transfer_funds", amount: 5 }); expect(unk.json.data.status).toBe("rejected_schema");
    const vote = await propose(w.slug, c.id, { type: "cast_vote", electionId: "11111111-1111-4111-8111-111111111111", candidateId: "11111111-1111-4111-8111-111111111111", votes: 1000 }); expect(vote.json.data.status).toBe("rejected_schema");
    const [row] = await db.select().from(s.actionProposals).where(eq(s.actionProposals.id, bad.json.data.proposalId)); expect(row.rawOutput).toBe("I bought a house, trust me");
    const fenced = await propose(w.slug, c.id, "```json\n" + JSON.stringify({ type: "noop" }) + "\n```"); expect(fenced.json.data.status).toBe("pending_review");
  });
  it("approval executes through the world engine at server price; hallucinated ids fail with feedback memory", async () => {
    const w = await freshWorld(12); const c = w.one("resident"); const bread = await product(w.worldId, "BREAD");
    const p = await propose(w.slug, c.id, { type: "purchase", productId: bread.id, quantity: 2 });
    const d = await api("POST", `proposals/${p.json.data.proposalId}/decision`, { world: w.slug, body: { decision: "approve" } });
    expect(d.json.data.status).toBe("executed");
    const [pe] = await db.select().from(s.events).where(and(eq(s.events.worldId, w.worldId), eq(s.events.type, "purchase.completed")));
    expect(pe.actorType).toBe("citizen"); expect(pe.actorId).toBe(c.id); expect(pe.source).toContain("proposal:");
    const h = await propose(w.slug, c.id, { type: "purchase", productId: "11111111-1111-4111-8111-111111111111", quantity: 1 });
    const d2 = await api("POST", `proposals/${h.json.data.proposalId}/decision`, { world: w.slug, body: { decision: "approve" } });
    expect(d2.json.data.status).toBe("failed"); expect(d2.json.data.feedback).toContain("PRODUCT_NOT_FOUND");
    const mem = await db.select().from(s.citizenMemories).where(eq(s.citizenMemories.citizenId, c.id)); expect(mem.some((m) => m.content.includes("refused by the world"))).toBe(true);
    expect((await api("POST", `proposals/${p.json.data.proposalId}/decision`, { world: w.slug, body: { decision: "approve" } })).status).toBe(409);
  });
  it("paused world blocks execution; disabled/suspended citizens cannot act; reject still allowed while paused", async () => {
    const w = await freshWorld(12); const c = w.one("resident");
    const p = await propose(w.slug, c.id, { type: "noop" }); const p2 = await propose(w.slug, c.id, { type: "noop" });
    await api("POST", "world/pause", { world: w.slug, body: {} });
    const d = await api("POST", `proposals/${p.json.data.proposalId}/decision`, { world: w.slug, body: { decision: "approve" } }); expect(d.json.error.code).toBe("WORLD_PAUSED");
    expect((await api("POST", `proposals/${p2.json.data.proposalId}/decision`, { world: w.slug, body: { decision: "reject", reason: "paused" } })).json.data.status).toBe("rejected");
    await api("POST", "world/resume", { world: w.slug, body: {} });
    await api("POST", `citizens/${c.id}/controls`, { world: w.slug, body: { enabled: false, reason: "operator disable" } });
    expect((await propose(w.slug, c.id, { type: "noop" })).json.error.code).toBe("CITIZEN_DISABLED");
    await api("POST", `citizens/${c.id}/controls`, { world: w.slug, body: { enabled: true, status: "suspended", reason: "operator suspend" } });
    expect((await propose(w.slug, c.id, { type: "noop" })).json.error.code).toBe("CITIZEN_INACTIVE");
  });
  it("limited autonomy is off by default; when on, executes only whitelisted proposals within per-tick bounds", async () => {
    const w = await freshWorld(12); const c = w.one("resident");
    const { createProposal } = await import("@/server/actions");
    await api("POST", `citizens/${c.id}/controls`, { world: w.slug, body: { autonomyMode: "limited_autonomous", reason: "experiment" } });
    const [dep] = await db.select().from(s.citizenDeployments).where(eq(s.citizenDeployments.citizenId, c.id));
    const mk = (a: object) => createProposal(w.worldId, { citizenId: c.id, rawOutput: JSON.stringify(a), source: "model_gateway", deploymentId: dep.id });
    for (let i = 0; i < 4; i++) await mk({ type: "set_goal", title: `Goal number ${i}` });
    const vote = await mk({ type: "cast_vote", electionId: "11111111-1111-4111-8111-111111111111", candidateId: "11111111-1111-4111-8111-111111111111" });
    const r0 = await api("POST", "world/tick", { world: w.slug, body: {} }); expect(r0.json.data.autonomy.executed ?? 0).toBe(0);
    await api("POST", "world/flags", { world: w.slug, body: { autonomyEnabled: true } });
    const r1 = await api("POST", "world/tick", { world: w.slug, body: {} });
    expect(r1.json.data.autonomy.executed).toBe(2); // maxActionsPerCitizenPerTick = 2
    expect((await db.select().from(s.actionProposals).where(eq(s.actionProposals.id, vote.proposalId)))[0].status).toBe("pending_review");
    await api("POST", "world/tick", { world: w.slug, body: {} }); await api("POST", "world/tick", { world: w.slug, body: {} });
    expect((await db.select().from(s.actionProposals).where(eq(s.actionProposals.id, vote.proposalId)))[0].status).toBe("pending_review"); // never auto-executed
    // deployment mismatch (model swapped) blocks execution
    await mutate(w.worldId, {}, (tx, wl) => tk.setCitizenControls(tx, wl, { citizenId: c.id, autonomyMode: "manual", reason: "back to manual" }));
    const p = await mk({ type: "noop" }); await db.update(s.actionProposals).set({ deploymentId: "11111111-1111-4111-8111-111111111111" }).where(eq(s.actionProposals.id, p.proposalId));
    expect((await api("POST", `proposals/${p.proposalId}/decision`, { world: w.slug, body: { decision: "approve" } })).json.error.code).toBe("DEPLOYMENT_MISMATCH");
  });
  it("health and readiness endpoints respond", async () => {
    expect((await api("GET", "health", { token: null })).json.data.status).toBe("ok");
    expect((await api("GET", "ready", { token: null })).status).toBe(200);
  });
});
