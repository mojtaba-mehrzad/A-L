import { afterAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { api, db, endpointId, errCode, freshWorld, run, s } from "./helpers";
import { evaluateGuard, GatewayError, callAdapter, invokeForCitizen, migrateDeployment, setMockResponder, type GuardInput } from "@/server/gateway";
import { citizenTurn } from "@/server/actions";
import { runCtx } from "@/server/core";

const base = (): GuardInput => ({
  worldInferenceEnabled: true, provider: { enabled: true, adapter: "openai_compatible", baseUrl: "https://x.example/v1", keyConfigured: true },
  endpoint: { enabled: true, allowlisted: true, offerType: "permanent_free", priceIn: 0, priceOut: 0, quotaRequestsPerDay: null, quotaTokensPerDay: null },
  evidence: { verifiedAt: new Date(), expiresAt: null, offerType: "permanent_free", accessConfirmed: true },
  budget: { paidEnabled: false, dailyCostCapMicros: 0, maxCallsPerDay: 10 }, usage: { callsToday: 0, tokensToday: 0, costTodayMicros: 0 },
  estimatedCostMicros: 0, estimatedTokens: 100, now: new Date(), env: { allowMock: false },
});
const withIt = (f: (g: GuardInput) => void) => { const g = base(); f(g); return evaluateGuard(g); };

describe("pure zero-cost guard", () => {
  it("allows only a fully verified, enabled, allowlisted free route", () => expect(evaluateGuard(base())).toEqual({ allowed: true, reasons: [] }));
  it.each<[string, (g: GuardInput) => void, string]>([
    ["world disabled", (g) => { g.worldInferenceEnabled = false; }, "world inference"],
    ["provider disabled", (g) => { g.provider.enabled = false; }, "provider is not enabled"],
    ["endpoint disabled", (g) => { g.endpoint.enabled = false; }, "endpoint is not enabled"],
    ["not allowlisted", (g) => { g.endpoint.allowlisted = false; }, "allowlist"],
    ["unknown price", (g) => { g.endpoint.priceIn = null; }, "price is unknown"],
    ["unknown offer", (g) => { g.endpoint.offerType = "unknown"; }, "offer type is unknown"],
    ["no evidence", (g) => { g.evidence = null; }, "no verification evidence"],
    ["stale evidence", (g) => { g.evidence!.verifiedAt = new Date(Date.now() - 90 * 864e5); }, "stale"],
    ["expired evidence", (g) => { g.evidence!.expiresAt = new Date(Date.now() - 1000); }, "stale"],
    ["offer mismatch", (g) => { g.evidence!.offerType = "trial"; }, "does not match"],
    ["access unconfirmed", (g) => { g.evidence!.accessConfirmed = false; }, "access"],
    ["http", (g) => { g.provider.baseUrl = "http://x.example"; }, "HTTPS"],
    ["no key", (g) => { g.provider.keyConfigured = false; }, "key"],
    ["quota", (g) => { g.endpoint.quotaRequestsPerDay = 5; g.usage.callsToday = 5; }, "quota"],
    ["daily limit", (g) => { g.usage.callsToday = 10; }, "daily call limit"],
    ["paid offer", (g) => { g.endpoint.offerType = "paid"; g.endpoint.priceIn = 100; g.endpoint.priceOut = 100; g.evidence = null; }, "paid usage is disabled"],
    ["cost cap USD 0", (g) => { g.budget.paidEnabled = true; g.endpoint.offerType = "paid"; g.endpoint.priceIn = 100; g.endpoint.priceOut = 100; g.estimatedCostMicros = 5; }, "cost cap"],
  ])("blocks: %s", (_n, f, frag) => { const r = withIt(f); expect(r.allowed).toBe(false); expect(r.reasons.join("|")).toContain(frag); });
  it("mock provider is test-only", () => {
    const m = base(); m.provider.adapter = "mock"; expect(evaluateGuard(m).allowed).toBe(false);
    m.env.allowMock = true; expect(evaluateGuard(m).allowed).toBe(true);
  });
});

describe("adapters (injected fetch only; no network)", () => {
  const req = (fetchImpl: typeof fetch, adapter = "openai_compatible") => ({ adapter, baseUrl: "https://p.example/v1", apiKey: "k", modelId: "m", system: "s", prompt: "p", maxOutputTokens: 10, timeoutMs: 500, fetchImpl });
  it("classifies failures and bounds Retry-After", async () => {
    const f = (status: number, headers: Record<string, string> = {}) => (async () => new Response("{}", { status, headers })) as unknown as typeof fetch;
    const e1 = await callAdapter(req(f(429, { "retry-after": "9999" }))).catch((e) => e) as GatewayError; expect(e1.errorClass).toBe("rate_limited"); expect(e1.retryAfterSec).toBe(60);
    expect(((await callAdapter(req(f(503))).catch((e) => e)) as GatewayError).errorClass).toBe("server_error");
    expect(((await callAdapter(req(f(401))).catch((e) => e)) as GatewayError).errorClass).toBe("auth_error");
    expect(((await callAdapter(req((async () => { throw new Error("boom"); }) as unknown as typeof fetch)).catch((e) => e)) as GatewayError).errorClass).toBe("network");
  });
  it("parses openai / gemini / cohere shapes", async () => {
    const ok = (j: unknown) => (async () => new Response(JSON.stringify(j), { status: 200 })) as unknown as typeof fetch;
    expect((await callAdapter(req(ok({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } })))).text).toBe("hi");
    expect((await callAdapter(req(ok({ candidates: [{ content: { parts: [{ text: "g" }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }), "gemini"))).text).toBe("g");
    expect((await callAdapter(req(ok({ message: { content: [{ text: "c" }] } }), "cohere"))).text).toBe("c");
  });
});

describe("invocation: identity, no fallback, migration, secrets", () => {
  afterAll(async () => {
    delete process.env.OPENROUTER_API_KEY;
    // The registry is global: restore seed defaults so other suites see an untouched registry.
    await db.update(s.inferenceProviders).set({ enabled: false });
    await db.update(s.inferenceEndpoints).set({ enabled: false, allowlisted: false, offerType: "unknown", priceInputMicrosPerMTok: null, priceOutputMicrosPerMTok: null, lifecycle: "discovered" });
    await db.delete(s.registryChecks);
  });
  const liveSetup = async () => {
    const w = await freshWorld(3); const c = w.citizens[0];
    const [dep] = await db.select().from(s.citizenDeployments).where(eq(s.citizenDeployments.citizenId, c.id));
    return { w, c, dep, epId: dep.endpointId };
  };
  const enableMock = async (w: { worldId: string; slug: string }, c: { id: string }) => {
    await run(w.worldId, (tx, wl) => migrateDeployment(tx, wl, { citizenId: c.id, newEndpointId: endpointId("mock-v1"), reason: "Test migration to mock", actor: "test" }));
    await db.update(s.inferenceProviders).set({ enabled: true }).where(eq(s.inferenceProviders.slug, "mock"));
    await db.update(s.inferenceEndpoints).set({ enabled: true, allowlisted: true }).where(eq(s.inferenceEndpoints.id, endpointId("mock-v1")));
  };
  it("live inference is disabled by default and blocks are recorded; seeded real endpoints are blocked", async () => {
    const { w, c } = await liveSetup();
    const err = await invokeForCitizen(w.worldId, c.id, { system: "s", prompt: "p", fetchImpl: (async () => { throw new Error("must not be called"); }) as unknown as typeof fetch }).catch((e) => e);
    expect(err.code).toBe("INFERENCE_BLOCKED");
    const reasons = (err.details as { reasons: string[] }).reasons.join("|");
    for (const frag of ["world inference is disabled", "provider is not enabled", "endpoint is not enabled", "allowlist", "key is not configured", "price is unknown"]) expect(reasons).toContain(frag);
    const [u] = await db.select().from(s.inferenceUsage).where(eq(s.inferenceUsage.citizenId, c.id)); expect(u.outcome).toBe("blocked");
  });
  it("explicit migration is audited with old/new identity; mock gateway call records exact identity snapshot at zero cost", async () => {
    const { w, c, dep } = await liveSetup();
    expect(await errCode(run(w.worldId, (tx, wl) => migrateDeployment(tx, wl, { citizenId: c.id, newEndpointId: endpointId("mock-v1"), reason: "short", actor: "t" })))).toBe("REASON_REQUIRED");
    await enableMock(w, c);
    const old = (await db.select().from(s.citizenDeployments).where(eq(s.citizenDeployments.id, dep.id)))[0]; expect(old.status).toBe("ended");
    const ev = (await db.select().from(s.events).where(and(eq(s.events.worldId, w.worldId), eq(s.events.type, "deployment.migrated"))))[0];
    const p = ev.payload as { from: { modelId: string }; to: { modelId: string }; reason: string; actor: string };
    expect(p.from.modelId).toContain("llama"); expect(p.to.modelId).toBe("mock-citizen-v1"); expect(p.actor).toBe("test");
    await db.update(s.worlds).set({ inferenceEnabled: true }).where(eq(s.worlds.id, w.worldId));
    const out = await invokeForCitizen(w.worldId, c.id, { system: "s", prompt: "p" });
    expect(out.identity.modelId).toBe("mock-citizen-v1"); expect(out.costMicros).toBe(0);
    const [u] = await db.select().from(s.inferenceUsage).where(and(eq(s.inferenceUsage.citizenId, c.id), eq(s.inferenceUsage.outcome, "ok")));
    expect((u.identity as { providerSlug: string; organization: string }).providerSlug).toBe("mock"); expect(u.costMicros).toBe(0);
  });
  it("model output is only a proposal: a gateway turn creates a pending proposal and changes no world state", async () => {
    const { w, c } = await liveSetup(); await enableMock(w, c);
    await db.update(s.worlds).set({ inferenceEnabled: true }).where(eq(s.worlds.id, w.worldId));
    setMockResponder(() => JSON.stringify({ type: "send_message", kind: "public_post", body: "Hello world, this is my first post." }));
    const before = await db.select().from(s.messages).where(eq(s.messages.worldId, w.worldId));
    const r = await runCtx({ actorType: "system" }, () => citizenTurn(w.worldId, c.id));
    expect(r.status).toBe("pending_review"); expect(r.identity.modelId).toBe("mock-citizen-v1");
    expect(await db.select().from(s.messages).where(eq(s.messages.worldId, w.worldId))).toHaveLength(before.length);
    setMockResponder(() => JSON.stringify({ type: "noop" }));
  });
  it("identity mismatch is rejected; a deployment is never silently re-pointed", async () => {
    const { w, c, epId } = await liveSetup(); await enableMock(w, c);
    await db.update(s.worlds).set({ inferenceEnabled: true }).where(eq(s.worlds.id, w.worldId));
    const [dep] = await db.select().from(s.citizenDeployments).where(and(eq(s.citizenDeployments.citizenId, c.id), eq(s.citizenDeployments.status, "active")));
    await db.update(s.citizenDeployments).set({ endpointId: epId }).where(eq(s.citizenDeployments.id, dep.id));
    expect(await errCode(invokeForCitizen(w.worldId, c.id, { system: "s", prompt: "p" }))).toBe("IDENTITY_MISMATCH");
  });
  it("provider outage pauses the deployment after repeated failures and never falls back to another model", async () => {
    const { w, c } = await liveSetup();
    process.env.OPENROUTER_API_KEY = "secret-key-value-123";
    const epId = endpointId("cand-llama-or");
    await db.update(s.inferenceProviders).set({ enabled: true }).where(eq(s.inferenceProviders.slug, "openrouter"));
    await db.update(s.inferenceEndpoints).set({ enabled: true, allowlisted: true, offerType: "permanent_free", priceInputMicrosPerMTok: 0, priceOutputMicrosPerMTok: 0, lifecycle: "verified" }).where(eq(s.inferenceEndpoints.id, epId));
    await db.insert(s.registryChecks).values({ endpointId: epId, sourceUrl: "https://example.test/pricing", sourceTimestamp: new Date(), verifiedAt: new Date(), offerType: "permanent_free", verifiedBy: "test", accessConfirmed: true });
    await db.update(s.worlds).set({ inferenceEnabled: true }).where(eq(s.worlds.id, w.worldId));
    await db.update(s.budgetPolicies).set({ maxCallsPerDay: 100 }).where(eq(s.budgetPolicies.worldId, w.worldId));
    const urls: string[] = [];
    const down = (async (u: string) => { urls.push(String(u)); return new Response("{}", { status: 503 }); }) as unknown as typeof fetch;
    for (let i = 0; i < 3; i++) expect(await errCode(invokeForCitizen(w.worldId, c.id, { system: "s", prompt: "p", fetchImpl: down, maxAttempts: 1 }))).toBe("PROVIDER_FAILURE");
    expect(urls.every((u) => u.startsWith("https://openrouter.ai/api/v1/chat/completions"))).toBe(true);
    const [dep] = await db.select().from(s.citizenDeployments).where(eq(s.citizenDeployments.citizenId, c.id)); expect(dep.status).toBe("paused");
    const before = urls.length;
    expect(await errCode(invokeForCitizen(w.worldId, c.id, { system: "s", prompt: "p", fetchImpl: down }))).toBe("DEPLOYMENT_UNAVAILABLE");
    expect(urls.length).toBe(before);
    // key masking: configured status only, never the value
    const reg = await api("GET", "registry", { token: null });
    const text = JSON.stringify(reg.json); expect(text).not.toContain("secret-key-value-123"); expect(text).not.toContain("OPENROUTER_API_KEY");
    expect(reg.json.data.providers.find((p: { slug: string }) => p.slug === "openrouter").keyConfigured).toBe(true);
    // a healthy call through the exact pinned route works once resumed
    await api("POST", `deployments/${dep.id}/status`, { world: w.slug, body: { status: "active", reason: "provider recovered" } });
    const okFetch = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"type":"noop"}' } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }), { status: 200 })) as unknown as typeof fetch;
    const out = await invokeForCitizen(w.worldId, c.id, { system: "s", prompt: "p", fetchImpl: okFetch });
    expect(out.identity.providerSlug).toBe("openrouter"); expect(out.identity.isAggregator).toBe(true); expect(out.costMicros).toBe(0);
    await db.update(s.inferenceProviders).set({ enabled: false }).where(eq(s.inferenceProviders.slug, "openrouter"));
    await db.update(s.inferenceEndpoints).set({ enabled: false, allowlisted: false }).where(eq(s.inferenceEndpoints.id, epId));
  });
  it("verification records evidence but never enables an endpoint; enabling an unverified endpoint is refused", async () => {
    const w = await freshWorld(3); const epId = endpointId("cand-gemini-lite");
    expect(await errCode(run(w.worldId, async (tx, wl) => (await import("@/server/gateway")).updateEndpoint(tx, wl, epId, { enabled: true })))).toBe("ENDPOINT_NOT_VERIFIED");
    const r = await api("POST", `registry/endpoints/${epId}/verify`, { world: w.slug, body: { sourceUrl: "https://example.test/pricing", sourceTimestamp: new Date().toISOString(), offerType: "trial", verifiedBy: "tester", accessConfirmed: false } });
    expect(r.status).toBe(200); expect(r.json.data.enabled).toBe(false);
    const [ep] = await db.select().from(s.inferenceEndpoints).where(eq(s.inferenceEndpoints.id, epId));
    expect(ep.enabled).toBe(false); expect(ep.lifecycle).toBe("verified"); expect(ep.priceInputMicrosPerMTok).toBeNull();
    expect((await api("POST", `providers/${(await db.select().from(s.inferenceProviders).where(eq(s.inferenceProviders.slug, "gemini-api")))[0].id}/health-check`, { world: w.slug, body: {} })).json.data.detail.networkCall).toBe(false);
  });
});
