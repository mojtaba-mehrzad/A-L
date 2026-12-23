// Model Gateway: pure zero-cost guard, provider adapters, strict no-fallback invocation, deployment identity & migration.
// A model can only PROPOSE; nothing here mutates world state other than usage telemetry and deployment health.
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { db } from "@/db";
import * as s from "@/db/schema";
import { AppError, ctx, emit, mutate, plain, type Tx, type W } from "./core";

// ───────── pure guard ─────────
export type GuardInput = {
  worldInferenceEnabled: boolean;
  provider: { enabled: boolean; adapter: string; baseUrl: string; keyConfigured: boolean };
  endpoint: { enabled: boolean; allowlisted: boolean; offerType: string; priceIn: number | null; priceOut: number | null; quotaRequestsPerDay: number | null; quotaTokensPerDay: number | null };
  evidence: { verifiedAt: Date; expiresAt: Date | null; offerType: string; accessConfirmed: boolean } | null;
  budget: { paidEnabled: boolean; dailyCostCapMicros: number; maxCallsPerDay: number };
  usage: { callsToday: number; tokensToday: number; costTodayMicros: number };
  estimatedCostMicros: number; estimatedTokens: number; now: Date; env: { allowMock: boolean };
};
export const EVIDENCE_MAX_AGE_DAYS = 30;
export function evaluateGuard(i: GuardInput): { allowed: boolean; reasons: string[] } {
  const r: string[] = [];
  if (!i.worldInferenceEnabled) r.push("world inference is disabled");
  if (!i.provider.enabled) r.push("provider is not enabled");
  if (!i.endpoint.enabled) r.push("endpoint is not enabled");
  if (!i.endpoint.allowlisted) r.push("endpoint is not on the allowlist");
  if (i.usage.callsToday >= i.budget.maxCallsPerDay) r.push("daily call limit reached");
  if (i.endpoint.quotaRequestsPerDay !== null && i.usage.callsToday >= i.endpoint.quotaRequestsPerDay) r.push("endpoint daily request quota reached");
  if (i.endpoint.quotaTokensPerDay !== null && i.usage.tokensToday + i.estimatedTokens > i.endpoint.quotaTokensPerDay) r.push("endpoint daily token quota would be exceeded");
  if (i.provider.adapter === "mock") {
    if (!i.env.allowMock) r.push("mock provider is test-only and is not enabled in this runtime");
    return { allowed: r.length === 0, reasons: r };
  }
  if (!i.provider.baseUrl.startsWith("https://")) r.push("provider URL must be HTTPS");
  if (!i.provider.keyConfigured) r.push("provider API key is not configured");
  if (i.endpoint.priceIn === null || i.endpoint.priceOut === null) r.push("price is unknown");
  if (i.endpoint.offerType === "unknown") r.push("offer type is unknown");
  const free = ["permanent_free", "trial", "temporary_promotion"].includes(i.endpoint.offerType);
  const paidish = i.endpoint.offerType === "paid" || (i.endpoint.priceIn ?? 0) > 0 || (i.endpoint.priceOut ?? 0) > 0 || i.estimatedCostMicros > 0;
  if (free) {
    const e = i.evidence;
    if (!e) r.push("no verification evidence for free offer");
    else {
      const stale = e.expiresAt ? e.expiresAt < i.now : i.now.getTime() - e.verifiedAt.getTime() > EVIDENCE_MAX_AGE_DAYS * 864e5;
      if (stale) r.push("verification evidence is stale or expired");
      if (e.offerType !== i.endpoint.offerType) r.push("evidence offer type does not match endpoint offer type");
      if (!e.accessConfirmed) r.push("live account access has not been confirmed");
    }
  }
  if (paidish) {
    if (!i.budget.paidEnabled) r.push("paid usage is disabled");
    if (i.usage.costTodayMicros + i.estimatedCostMicros > i.budget.dailyCostCapMicros) r.push("daily cost cap would be exceeded");
  }
  if (!free && !paidish && i.endpoint.priceIn === 0 && i.endpoint.priceOut === 0 && i.endpoint.offerType !== "paid") r.push("zero price requires a verified free offer type");
  return { allowed: r.length === 0, reasons: [...new Set(r)] };
}

// ───────── adapters ─────────
export class GatewayError extends Error {
  constructor(public errorClass: "timeout" | "rate_limited" | "server_error" | "auth_error" | "bad_response" | "network", message: string, public retryAfterSec?: number) { super(message); }
}
type Fetch = typeof fetch;
export type AdapterReq = { adapter: string; baseUrl: string; apiKey: string; modelId: string; system: string; prompt: string; maxOutputTokens: number; timeoutMs: number; fetchImpl: Fetch };
export type AdapterRes = { text: string; inputTokens: number; outputTokens: number };
let mockResponder: (prompt: string) => string = () => JSON.stringify({ type: "noop", reason: "mock response" });
export const setMockResponder = (f: (p: string) => string) => { mockResponder = f; };

function build(r: AdapterReq): { url: string; init: RequestInit; parse: (j: any) => AdapterRes } {  
  const json = (h: Record<string, string>, body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", ...h }, body: JSON.stringify(body) });
  switch (r.adapter) {
    case "gemini":
      return { url: `${r.baseUrl}/models/${r.modelId}:generateContent`, init: json({ "x-goog-api-key": r.apiKey }, { systemInstruction: { parts: [{ text: r.system }] }, contents: [{ role: "user", parts: [{ text: r.prompt }] }], generationConfig: { maxOutputTokens: r.maxOutputTokens, temperature: 0 } }),
        parse: (j) => ({ text: (j.candidates?.[0]?.content?.parts ?? []).map((p: { text?: string }) => p.text ?? "").join(""), inputTokens: j.usageMetadata?.promptTokenCount ?? 0, outputTokens: j.usageMetadata?.candidatesTokenCount ?? 0 }) };
    case "cohere":
      return { url: `${r.baseUrl}/chat`, init: json({ authorization: `Bearer ${r.apiKey}` }, { model: r.modelId, messages: [{ role: "system", content: r.system }, { role: "user", content: r.prompt }], max_tokens: r.maxOutputTokens, temperature: 0 }),
        parse: (j) => ({ text: j.message?.content?.[0]?.text ?? "", inputTokens: j.usage?.tokens?.input_tokens ?? 0, outputTokens: j.usage?.tokens?.output_tokens ?? 0 }) };
    case "cloudflare":
      return { url: `${r.baseUrl}/${r.modelId}`, init: json({ authorization: `Bearer ${r.apiKey}` }, { messages: [{ role: "system", content: r.system }, { role: "user", content: r.prompt }], max_tokens: r.maxOutputTokens }),
        parse: (j) => ({ text: j.result?.response ?? "", inputTokens: j.result?.usage?.prompt_tokens ?? 0, outputTokens: j.result?.usage?.completion_tokens ?? 0 }) };
    default:
      return { url: `${r.baseUrl}/chat/completions`, init: json({ authorization: `Bearer ${r.apiKey}` }, { model: r.modelId, messages: [{ role: "system", content: r.system }, { role: "user", content: r.prompt }], max_tokens: r.maxOutputTokens, temperature: 0 }),
        parse: (j) => ({ text: j.choices?.[0]?.message?.content ?? "", inputTokens: j.usage?.prompt_tokens ?? 0, outputTokens: j.usage?.completion_tokens ?? 0 }) };
  }
}
export async function callAdapter(r: AdapterReq): Promise<AdapterRes> {
  if (r.adapter === "mock") { const t = mockResponder(r.prompt); return { text: t, inputTokens: Math.ceil(r.prompt.length / 4), outputTokens: Math.ceil(t.length / 4) }; }
  const b = build(r);
  const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), r.timeoutMs);
  try {
    const res = await r.fetchImpl(b.url, { ...b.init, signal: ac.signal });
    if (res.status === 429) throw new GatewayError("rate_limited", "provider rate limited", Math.min(Number(res.headers.get("retry-after") ?? 1) || 1, 60));
    if (res.status === 401 || res.status === 403) throw new GatewayError("auth_error", `provider rejected credentials (${res.status})`);
    if (res.status >= 500) throw new GatewayError("server_error", `provider error ${res.status}`);
    if (!res.ok) throw new GatewayError("bad_response", `unexpected status ${res.status}`);
    const out = b.parse(await res.json());
    if (!out.text) throw new GatewayError("bad_response", "empty model output");
    return out;
  } catch (e) {
    if (e instanceof GatewayError) throw e;
    if ((e as Error).name === "AbortError") throw new GatewayError("timeout", "provider call timed out");
    throw new GatewayError("network", "network error calling provider");
  } finally { clearTimeout(timer); }
}

// ───────── identity ─────────
export type Identity = { organization: string; organizationSlug: string; family: string; version: string; versionId: string; artifactHash: string | null; providerSlug: string; providerName: string; isAggregator: boolean; modelId: string; route: string; endpointId: string };
export async function endpointIdentity(tx: Tx | typeof db, endpointId: string) {
  const [r] = await tx.select({ ep: s.inferenceEndpoints, p: s.inferenceProviders, v: s.modelVersions, f: s.modelFamilies, o: s.organizations })
    .from(s.inferenceEndpoints).innerJoin(s.inferenceProviders, eq(s.inferenceProviders.id, s.inferenceEndpoints.providerId))
    .innerJoin(s.modelVersions, eq(s.modelVersions.id, s.inferenceEndpoints.versionId)).innerJoin(s.modelFamilies, eq(s.modelFamilies.id, s.modelVersions.familyId))
    .innerJoin(s.organizations, eq(s.organizations.id, s.modelFamilies.organizationId)).where(eq(s.inferenceEndpoints.id, endpointId));
  if (!r) throw new AppError("ENDPOINT_NOT_FOUND", "Inference endpoint not found", 404);
  const identity: Identity = { organization: r.o.name, organizationSlug: r.o.slug, family: r.f.name, version: r.v.version, versionId: r.v.id, artifactHash: r.v.artifactHash, providerSlug: r.p.slug, providerName: r.p.name, isAggregator: r.p.isAggregator, modelId: r.ep.modelId, route: r.ep.route, endpointId: r.ep.id };
  return { ...r, identity };
}

// ───────── deployments (explicit, audited) ─────────
export async function createDeployment(tx: Tx, w: W, i: { citizenId: string; endpointId: string; reason: string; previousDeploymentId?: string }) {
  const [c] = await tx.select().from(s.citizens).where(and(eq(s.citizens.id, i.citizenId), eq(s.citizens.worldId, w.id)));
  if (!c) throw new AppError("CITIZEN_NOT_FOUND", "Citizen not found", 404);
  const ep = await endpointIdentity(tx, i.endpointId);
  if (ep.v.eligibilityClass === "D" || ["retired", "archived", "rejected"].includes(ep.ep.lifecycle) || ["retired", "archived", "rejected"].includes(ep.v.lifecycle))
    throw new AppError("MODEL_NOT_ELIGIBLE", "Model version/endpoint is not eligible (class D / retired / archived / rejected)", 422);
  if (ep.v.eligibilityClass === "B") throw new AppError("MODEL_NOT_ELIGIBLE", "Class B specialist models cannot be general citizens in v0.2", 422);
  const [live] = await tx.select().from(s.citizenDeployments).where(and(eq(s.citizenDeployments.citizenId, c.id), inArray(s.citizenDeployments.status, ["active", "paused"])));
  if (live) throw new AppError("DEPLOYMENT_EXISTS", "Citizen already has a live deployment; use an explicit migration", 409);
  const [d] = await tx.insert(s.citizenDeployments).values({ worldId: w.id, citizenId: c.id, endpointId: ep.ep.id, identity: ep.identity, reason: i.reason, startedAt: w.simulatedAt, previousDeploymentId: i.previousDeploymentId }).returning();
  const ev = await emit(tx, w, { type: "deployment.created", payload: { deploymentId: d.id, citizenId: c.id, identity: ep.identity, reason: i.reason } });
  return { deploymentId: d.id, identity: ep.identity, eventId: ev.id };
}
export async function migrateDeployment(tx: Tx, w: W, i: { citizenId: string; newEndpointId: string; reason: string; actor: string }) {
  if (i.reason.trim().length < 10) throw new AppError("REASON_REQUIRED", "Migration requires a reason of at least 10 characters", 422);
  const [old] = await tx.select().from(s.citizenDeployments).where(and(eq(s.citizenDeployments.citizenId, i.citizenId), eq(s.citizenDeployments.worldId, w.id), inArray(s.citizenDeployments.status, ["active", "paused"]))).for("update");
  if (!old) throw new AppError("NO_DEPLOYMENT", "Citizen has no live deployment to migrate", 409);
  if (old.endpointId === i.newEndpointId) throw new AppError("SAME_ENDPOINT", "New endpoint equals current endpoint", 422);
  await tx.update(s.citizenDeployments).set({ status: "ended", endedAt: w.simulatedAt }).where(eq(s.citizenDeployments.id, old.id));
  const created = await createDeployment(tx, w, { citizenId: i.citizenId, endpointId: i.newEndpointId, reason: i.reason, previousDeploymentId: old.id });
  const ev = await emit(tx, w, { type: "deployment.migrated", causation: created.eventId, payload: { citizenId: i.citizenId, from: old.identity, to: created.identity, reason: i.reason, actor: i.actor, previousDeploymentId: old.id, newDeploymentId: created.deploymentId, note: "Assets, status and memory do not transfer automatically; citizen identity persists." } });
  return { newDeploymentId: created.deploymentId, previousDeploymentId: old.id, eventId: ev.id };
}
export async function setDeploymentStatus(tx: Tx, w: W, deploymentId: string, status: "active" | "paused", reason: string) {
  const [d] = await tx.select().from(s.citizenDeployments).where(and(eq(s.citizenDeployments.id, deploymentId), eq(s.citizenDeployments.worldId, w.id))).for("update");
  if (!d || d.status === "ended") throw new AppError("DEPLOYMENT_NOT_FOUND", "Live deployment not found", 404);
  await tx.update(s.citizenDeployments).set({ status, pausedReason: status === "paused" ? reason : null, consecutiveFailures: status === "active" ? 0 : d.consecutiveFailures }).where(eq(s.citizenDeployments.id, d.id));
  const ev = await emit(tx, w, { type: status === "paused" ? "deployment.paused" : "deployment.resumed", payload: { deploymentId: d.id, citizenId: d.citizenId, reason } });
  return { deploymentId: d.id, status, eventId: ev.id };
}

// ───────── registry operations (all logged as events) ─────────
export type VerifyInput = { endpointId: string; sourceUrl: string; sourceTimestamp: Date; verifiedAt?: Date; expiresAt?: Date | null; offerType: string; priceNote?: string; quotaNote?: string; regionEligibility?: string; cardRequired?: boolean; retentionTerms?: string; verifiedBy: string; note?: string; accessConfirmed?: boolean; priceInMicrosPerMTok?: number; priceOutMicrosPerMTok?: number };
export async function verifyEndpoint(tx: Tx, w: W, i: VerifyInput) {
  const ep = await endpointIdentity(tx, i.endpointId);
  await tx.insert(s.registryChecks).values({ endpointId: i.endpointId, sourceUrl: i.sourceUrl, sourceTimestamp: i.sourceTimestamp, verifiedAt: i.verifiedAt ?? new Date(), expiresAt: i.expiresAt ?? null, offerType: i.offerType, priceNote: i.priceNote, quotaNote: i.quotaNote, regionEligibility: i.regionEligibility, cardRequired: i.cardRequired, retentionTerms: i.retentionTerms, verifiedBy: i.verifiedBy, note: i.note, accessConfirmed: i.accessConfirmed ?? false });
  // Verification records evidence and facts; it NEVER enables the endpoint.
  await tx.update(s.inferenceEndpoints).set({ offerType: i.offerType, lifecycle: ep.ep.lifecycle === "discovered" || ep.ep.lifecycle === "metadata_pending" ? "verified" : ep.ep.lifecycle,
    ...(i.priceInMicrosPerMTok !== undefined ? { priceInputMicrosPerMTok: i.priceInMicrosPerMTok } : {}), ...(i.priceOutMicrosPerMTok !== undefined ? { priceOutputMicrosPerMTok: i.priceOutMicrosPerMTok } : {}) }).where(eq(s.inferenceEndpoints.id, i.endpointId));
  const evn = await emit(tx, w, { type: "registry.endpoint_verified", visibility: "restricted", payload: { endpointId: i.endpointId, modelId: ep.ep.modelId, provider: ep.p.slug, offerType: i.offerType, sourceUrl: i.sourceUrl, verifiedBy: i.verifiedBy, accessConfirmed: i.accessConfirmed ?? false, enabled: false } });
  return { endpointId: i.endpointId, enabled: ep.ep.enabled, eventId: evn.id };
}
export async function updateEndpoint(tx: Tx, w: W, id: string, p: { enabled?: boolean; allowlisted?: boolean; lifecycle?: string; quotaRequestsPerDay?: number | null; quotaTokensPerDay?: number | null }) {
  const ep = await endpointIdentity(tx, id);
  if (p.enabled && ep.p.adapter !== "mock" && !["verified", "eligible", "active"].includes(p.lifecycle ?? ep.ep.lifecycle))
    throw new AppError("ENDPOINT_NOT_VERIFIED", "Endpoint must be verified before it can be enabled", 409);
  await tx.update(s.inferenceEndpoints).set(p).where(eq(s.inferenceEndpoints.id, id));
  const ev = await emit(tx, w, { type: "registry.endpoint_updated", visibility: "restricted", payload: { endpointId: id, change: p } });
  return { endpointId: id, eventId: ev.id };
}
export async function updateProvider(tx: Tx, w: W, id: string, p: { enabled: boolean }) {
  const [pr] = await tx.update(s.inferenceProviders).set(p).where(eq(s.inferenceProviders.id, id)).returning();
  if (!pr) throw new AppError("PROVIDER_NOT_FOUND", "Provider not found", 404);
  const ev = await emit(tx, w, { type: "registry.provider_updated", visibility: "restricted", payload: { providerId: id, slug: pr.slug, enabled: p.enabled } });
  return { providerId: id, eventId: ev.id };
}
export const keyConfigured = (envName: string | null) => !!envName && !!process.env[envName] && process.env[envName]!.length > 0;
export async function providerHealthCheck(tx: Tx, w: W, id: string) {
  const [pr] = await tx.select().from(s.inferenceProviders).where(eq(s.inferenceProviders.id, id));
  if (!pr) throw new AppError("PROVIDER_NOT_FOUND", "Provider not found", 404);
  // Configuration-only check: performs NO network call.
  const detail = { https: pr.baseUrl.startsWith("https://") || pr.adapter === "mock", keyConfigured: pr.adapter === "mock" ? true : keyConfigured(pr.apiKeyEnv), enabled: pr.enabled, networkCall: false };
  const ok = detail.https && detail.keyConfigured;
  await tx.insert(s.providerHealthChecks).values({ providerId: id, kind: "configuration", ok, detail });
  return { ok, detail };
}

// ───────── invocation ─────────
const dayStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
export async function usageToday(worldId: string) {
  const [u] = await db.select({ calls: sql<number>`count(*) filter (where ${s.inferenceUsage.outcome} in ('ok','error'))::int`, tokens: sql<number>`coalesce(sum(${s.inferenceUsage.inputTokens}+${s.inferenceUsage.outputTokens}),0)::int`, cost: sql<number>`coalesce(sum(${s.inferenceUsage.costMicros}),0)::bigint` })
    .from(s.inferenceUsage).where(and(eq(s.inferenceUsage.worldId, worldId), gte(s.inferenceUsage.createdAt, dayStart(new Date()))));
  return { callsToday: Number(u.calls), tokensToday: Number(u.tokens), costTodayMicros: Number(u.cost) };
}
export type InvokeOpts = { system: string; prompt: string; maxOutputTokens?: number; timeoutMs?: number; fetchImpl?: Fetch; maxAttempts?: number };
export async function invokeForCitizen(worldId: string, citizenId: string, o: InvokeOpts) {
  const [world] = await db.select().from(s.worlds).where(eq(s.worlds.id, worldId));
  const [dep] = await db.select().from(s.citizenDeployments).where(and(eq(s.citizenDeployments.citizenId, citizenId), eq(s.citizenDeployments.worldId, worldId), inArray(s.citizenDeployments.status, ["active", "paused"])));
  const log = (row: Partial<typeof s.inferenceUsage.$inferInsert>) => db.insert(s.inferenceUsage).values({ worldId, citizenId, deploymentId: dep?.id, correlationId: ctx().correlationId, outcome: "blocked", ...row });
  if (!dep) { await log({ blockReasons: ["no live deployment"] }); throw new AppError("DEPLOYMENT_UNAVAILABLE", "Citizen has no live deployment (no fallback model is ever substituted)", 409); }
  if (dep.status !== "active") { await log({ identity: dep.identity, blockReasons: [`deployment paused: ${dep.pausedReason}`] }); throw new AppError("DEPLOYMENT_UNAVAILABLE", "Deployment is paused; no fallback is attempted", 409); }
  const e = await endpointIdentity(db, dep.endpointId);
  const pinned = dep.identity as Identity;
  if (pinned.modelId !== e.ep.modelId || pinned.providerSlug !== e.p.slug || pinned.endpointId !== e.ep.id || pinned.route !== e.ep.route) {
    await log({ identity: pinned, blockReasons: ["identity mismatch between pinned deployment and endpoint"] });
    throw new AppError("IDENTITY_MISMATCH", "Pinned deployment identity does not match the endpoint", 409);
  }
  const [ev] = await db.select().from(s.registryChecks).where(eq(s.registryChecks.endpointId, e.ep.id)).orderBy(desc(s.registryChecks.verifiedAt)).limit(1);
  const [bud] = await db.select().from(s.budgetPolicies).where(eq(s.budgetPolicies.worldId, worldId));
  const maxOut = o.maxOutputTokens ?? 400;
  const estTok = Math.ceil((o.system.length + o.prompt.length) / 4) + maxOut;
  const estCost = Math.ceil((Math.ceil((o.system.length + o.prompt.length) / 4) * (e.ep.priceInputMicrosPerMTok ?? 0) + maxOut * (e.ep.priceOutputMicrosPerMTok ?? 0)) / 1e6);
  const guard = evaluateGuard({
    worldInferenceEnabled: world.inferenceEnabled,
    provider: { enabled: e.p.enabled, adapter: e.p.adapter, baseUrl: e.p.baseUrl, keyConfigured: e.p.adapter === "mock" ? true : keyConfigured(e.p.apiKeyEnv) },
    endpoint: { enabled: e.ep.enabled, allowlisted: e.ep.allowlisted, offerType: e.ep.offerType, priceIn: e.ep.priceInputMicrosPerMTok, priceOut: e.ep.priceOutputMicrosPerMTok, quotaRequestsPerDay: e.ep.quotaRequestsPerDay, quotaTokensPerDay: e.ep.quotaTokensPerDay },
    evidence: ev ? { verifiedAt: ev.verifiedAt, expiresAt: ev.expiresAt, offerType: ev.offerType, accessConfirmed: ev.accessConfirmed } : null,
    budget: { paidEnabled: bud?.paidEnabled ?? false, dailyCostCapMicros: bud?.dailyCostCapMicros ?? 0, maxCallsPerDay: bud?.maxCallsPerDay ?? 0 },
    usage: await usageToday(worldId), estimatedCostMicros: estCost, estimatedTokens: estTok, now: new Date(),
    env: { allowMock: process.env.ALLOW_MOCK_PROVIDER === "true" || process.env.NODE_ENV === "test" },
  });
  if (!guard.allowed) { await log({ identity: pinned, blockReasons: guard.reasons }); throw new AppError("INFERENCE_BLOCKED", `Inference blocked by zero-cost guard: ${guard.reasons.join("; ")}`, 403, { reasons: guard.reasons }); }
  const apiKey = e.p.apiKeyEnv ? process.env[e.p.apiKeyEnv] ?? "" : "";
  const attempts = Math.max(1, Math.min(o.maxAttempts ?? 2, 3));
  const started = Date.now();
  let lastErr: GatewayError | null = null;
  for (let n = 1; n <= attempts; n++) {
    try {
      const out = await callAdapter({ adapter: e.p.adapter, baseUrl: e.p.baseUrl, apiKey, modelId: e.ep.modelId, system: o.system, prompt: o.prompt, maxOutputTokens: maxOut, timeoutMs: o.timeoutMs ?? 20000, fetchImpl: o.fetchImpl ?? fetch });
      const cost = Math.ceil((out.inputTokens * (e.ep.priceInputMicrosPerMTok ?? 0) + out.outputTokens * (e.ep.priceOutputMicrosPerMTok ?? 0)) / 1e6);
      await log({ identity: pinned, outcome: "ok", inputTokens: out.inputTokens, outputTokens: out.outputTokens, costMicros: cost, latencyMs: Date.now() - started });
      await db.update(s.citizenDeployments).set({ consecutiveFailures: 0 }).where(eq(s.citizenDeployments.id, dep.id));
      return { text: out.text, deploymentId: dep.id, identity: pinned, inputTokens: out.inputTokens, outputTokens: out.outputTokens, costMicros: cost };
    } catch (err) {
      lastErr = err instanceof GatewayError ? err : new GatewayError("network", "unexpected adapter failure");
      const retryable = ["rate_limited", "server_error", "timeout", "network"].includes(lastErr.errorClass);
      if (retryable && n < attempts) { await new Promise((r) => setTimeout(r, Math.min((lastErr!.retryAfterSec ?? 0.25) * 1000, 2000))); continue; }
      break;
    }
  }
  await log({ identity: pinned, outcome: "error", errorClass: lastErr!.errorClass, latencyMs: Date.now() - started });
  const failures = dep.consecutiveFailures + 1;
  await db.update(s.citizenDeployments).set({ consecutiveFailures: failures }).where(eq(s.citizenDeployments.id, dep.id));
  if (failures >= 3) // Outage policy: pause/leave unserved. Never substitute another model.
    await mutate(worldId, { allowPaused: true }, (tx, w) => setDeploymentStatus(tx, w, dep.id, "paused", `auto-paused after ${failures} consecutive failures (${lastErr!.errorClass})`)).catch(() => undefined);
  throw new AppError("PROVIDER_FAILURE", `Provider call failed (${lastErr!.errorClass}); no fallback attempted`, 502, { errorClass: lastErr!.errorClass });
}
export { plain, inArray };
