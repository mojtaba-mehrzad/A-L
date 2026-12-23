// Thin HTTP adapter. All domain logic lives in src/server/*.ts. Envelope: {ok, data|error, correlationId}.
import { randomUUID, timingSafeEqual } from "node:crypto";
import { z, ZodError } from "zod";
import { AppError, mutate, page, resolveWorldId, runCtx, uuidRe, type Tx, type W } from "../core";
import * as Q from "../queries";
import { verifyEvents, reconcileLedger } from "../integrity";
import * as econ from "../economy";
import * as emp from "../employment";
import * as civ from "../civic";
import * as soc from "../society";
import * as gw from "../gateway";
import * as act from "../actions";
import * as tk from "../tick";
import { extractStories } from "../story";
import { consolidateMemories, reviseMemory } from "../memory";
import { deleteWorldUnsafe } from "../core";
import { seedWorld } from "../seed";

const MAX_BODY = 64 * 1024;
const limits = { write: { max: 120, windowMs: 60_000 }, sensitive: { max: 20, windowMs: 60_000 } };
export const __setRateLimits = (w: number, s: number) => { limits.write.max = w; limits.sensitive.max = s; hits.clear(); };
const hits = new Map<string, number[]>();
function rateLimit(key: string, cls: "write" | "sensitive") {
  const { max, windowMs } = limits[cls]; const now = Date.now();
  const arr = (hits.get(`${cls}:${key}`) ?? []).filter((t) => now - t < windowMs);
  if (arr.length >= max) throw new AppError("RATE_LIMITED", "Too many requests", 429);
  arr.push(now); hits.set(`${cls}:${key}`, arr);
}

type Args = { worldId: string; scope: Q.Scope; q: URLSearchParams; params: Record<string, string>; body: any; operator: string };  
type Handler = (a: Args) => Promise<unknown>;
type Route = { method: string; segs: string[]; h: Handler; sensitive?: boolean; noWorld?: boolean; testOnly?: boolean; schema?: z.ZodTypeAny; admin?: boolean };
const routes: Route[] = [];
const seg = (p: string) => p.split("/").filter(Boolean);

const get = (p: string, h: Handler, o: Partial<Route> = {}) => routes.push({ method: "GET", segs: seg(p), h, ...o });
const id = z.string().uuid();
const S = <T extends z.ZodRawShape>(shape: T) => z.strictObject({ idempotencyKey: z.string().min(8).max(100).optional(), ...shape });
function op<T extends z.ZodTypeAny>(method: "POST" | "PATCH", p: string, schema: T, fn: (tx: Tx, w: W, b: z.infer<T>, a: Args) => Promise<object>, o: { allowPaused?: boolean; sensitive?: boolean } = {}) {
  routes.push({ method, segs: seg(p), schema, sensitive: o.sensitive, admin: true, h: (a) => mutate(a.worldId, { key: a.body?.idempotencyKey, scope: `${method} ${p}`, request: { ...a.body, idempotencyKey: undefined, params: a.params }, allowPaused: o.allowPaused }, (tx, w) => fn(tx, w, a.body, a)) });
}

// ───── reads ─────
get("overview", (a) => Q.overview(a.worldId, a.scope));
get("integrity", async (a) => ({ events: await verifyEvents(a.worldId), ledger: await reconcileLedger(a.worldId) }));
get("events/verify", (a) => verifyEvents(a.worldId));
get("citizens", (a) => Q.listCitizens(a.worldId, { q: a.q.get("q") ?? undefined, status: a.q.get("status") ?? undefined }));
get("citizens/:id", (a) => Q.citizenDetail(a.worldId, a.params.id, a.scope));
get("citizens/:id/observation", async (a) => { if (a.scope !== "architect") throw new AppError("FORBIDDEN", "Architect authorization required", 403); return act.buildObservation((await import("@/db")).db, a.worldId, a.params.id); });
get("registry", () => Q.registry(), { noWorld: true });
get("proposals", (a) => (a.scope === "architect" ? Q.proposals(a.worldId, a.q.get("status") ?? undefined) : Promise.reject(new AppError("FORBIDDEN", "Architect authorization required", 403))));
get("economy", (a) => Q.economy(a.worldId));
get("work", (a) => Q.work(a.worldId));
get("civic", (a) => Q.civic(a.worldId, a.scope));
get("cases/:id", (a) => Q.caseDetail(a.worldId, a.params.id, a.scope));
get("society", (a) => Q.society(a.worldId, a.scope));
get("events", (a) => { const p = page(a.q); return Q.listEvents(a.worldId, a.scope, a.q, p).then((r) => ({ ...r, page: p.page, pageSize: p.pageSize })); });
get("operations", (a) => (a.scope === "architect" ? Q.operations(a.worldId) : Promise.reject(new AppError("FORBIDDEN", "Architect authorization required", 403))));
get("stories", (a) => Q.stories(a.worldId));
get("export/story", (a) => Q.storyExport(a.worldId, page(a.q)));
get("market", async (a) => econ.marketView(a.worldId));

// ───── world & operations ─────
routes.push({ method: "POST", segs: seg("world/init"), noWorld: true, admin: true, sensitive: true, schema: z.strictObject({ slug: z.string().regex(/^[a-z0-9-]{3,40}$/).optional(), population: z.union([z.literal(3), z.literal(12)]).optional(), seed: z.number().int().optional(), name: z.string().max(80).optional() }),
  h: (a) => seedWorld(a.body) });
op("POST", "world/pause", S({ reason: z.string().min(3).max(200).default("architect pause") }), (tx, w, b) => tk.pauseWorld(tx, w, b.reason), { allowPaused: true });
op("POST", "world/resume", S({ reason: z.string().min(3).max(200).default("architect resume") }), (tx, w, b) => tk.resumeWorld(tx, w, b.reason), { allowPaused: true });
routes.push({ method: "POST", segs: seg("world/tick"), admin: true, sensitive: true, schema: S({ minutes: z.number().int().min(1).max(tk.MAX_TICK_MINUTES).optional(), runTurns: z.boolean().optional() }),
  h: (a) => tk.tick(a.worldId, { minutes: a.body.minutes, key: a.body.idempotencyKey, runTurns: a.body.runTurns }) });
op("POST", "world/flags", S({ inferenceEnabled: z.boolean().optional(), autonomyEnabled: z.boolean().optional() }), (tx, w, b) => tk.setWorldFlags(tx, w, { inferenceEnabled: b.inferenceEnabled, autonomyEnabled: b.autonomyEnabled }), { allowPaused: true, sensitive: true });
op("POST", "world/announcements", S({ text: z.string().min(3).max(300), inMinutes: z.number().int().min(1).max(100000) }), (tx, w, b) => tk.scheduleAnnouncement(tx, w, b));
op("PATCH", "budget", S({ paidEnabled: z.literal(false).optional(), dailyCostCapMicros: z.literal(0).optional(), maxCallsPerTick: z.number().int().min(0).max(50).optional(), maxCallsPerDay: z.number().int().min(0).max(1000).optional(), maxActionsPerTick: z.number().int().min(0).max(200).optional(), maxCitizensPerTick: z.number().int().min(1).max(500).optional(), maxActionsPerCitizenPerTick: z.number().int().min(0).max(10).optional(), tickTimeBudgetMs: z.number().int().min(100).max(60000).optional() }),
  (tx, w, b) => { const { idempotencyKey: _k, ...p } = b; void _k; return tk.patchBudget(tx, w, p); }, { allowPaused: true, sensitive: true });
op("POST", "citizens/:id/controls", S({ status: z.enum(["active", "suspended", "inactive"]).optional(), enabled: z.boolean().optional(), autonomyMode: z.enum(["manual", "operator_approved", "limited_autonomous"]).optional(), reason: z.string().min(3).max(200) }), (tx, w, b, a) => tk.setCitizenControls(tx, w, { citizenId: a.params.id, ...b }), { allowPaused: true });
op("POST", "citizens/:id/memories/consolidate", S({}), async (tx, w, _b, a) => ({ result: await consolidateMemories(tx, w, a.params.id, { olderThanHours: 1, minCount: 2 }) }));
op("POST", "memories/:id/revise", S({ citizenId: id, status: z.enum(["obsolete", "active"]), note: z.string().min(3).max(300) }), (tx, w, b, a) => reviseMemory(tx, w, b.citizenId, a.params.id, b));

// ───── proposals / citizen runtime ─────
routes.push({ method: "POST", segs: seg("proposals"), admin: true, schema: S({ citizenId: id, rawOutput: z.string().min(1).max(20000) }), h: (a) => act.createProposal(a.worldId, { citizenId: a.body.citizenId, rawOutput: a.body.rawOutput, source: "operator_manual" }) });
op("POST", "proposals/:id/decision", S({ decision: z.enum(["approve", "reject"]), reason: z.string().max(300).optional() }), (tx, w, b, a) => act.decideProposal(tx, w, { proposalId: a.params.id, decision: b.decision, decidedBy: `architect:${a.operator}`, reason: b.reason }), { allowPaused: true });
routes.push({ method: "POST", segs: seg("citizens/:id/turn"), admin: true, sensitive: true, schema: S({}), h: (a) => act.citizenTurn(a.worldId, a.params.id) });

// ───── registry / deployments ─────
op("POST", "registry/endpoints/:id/verify", S({ sourceUrl: z.string().url(), sourceTimestamp: z.coerce.date(), verifiedAt: z.coerce.date().optional(), expiresAt: z.coerce.date().nullable().optional(), offerType: z.enum(["permanent_free", "trial", "temporary_promotion", "paid", "unknown"]), priceNote: z.string().max(300).optional(), quotaNote: z.string().max(300).optional(), regionEligibility: z.string().max(200).optional(), cardRequired: z.boolean().optional(), retentionTerms: z.string().max(300).optional(), verifiedBy: z.string().min(2).max(80), note: z.string().max(300).optional(), accessConfirmed: z.boolean().optional(), priceInMicrosPerMTok: z.number().int().min(0).optional(), priceOutMicrosPerMTok: z.number().int().min(0).optional() }),
  (tx, w, b, a) => gw.verifyEndpoint(tx, w, { ...b, endpointId: a.params.id }), { allowPaused: true, sensitive: true });
op("PATCH", "registry/endpoints/:id", S({ enabled: z.boolean().optional(), allowlisted: z.boolean().optional(), lifecycle: z.enum(["discovered", "metadata_pending", "verified", "access_test_pending", "eligible", "active", "deprecated", "retired", "temporarily_unavailable", "archived", "rejected"]).optional(), quotaRequestsPerDay: z.number().int().min(0).nullable().optional(), quotaTokensPerDay: z.number().int().min(0).nullable().optional() }),
  (tx, w, b, a) => { const { idempotencyKey: _k, ...p } = b; void _k; return gw.updateEndpoint(tx, w, a.params.id, p); }, { allowPaused: true, sensitive: true });
op("PATCH", "providers/:id", S({ enabled: z.boolean() }), (tx, w, b, a) => gw.updateProvider(tx, w, a.params.id, { enabled: b.enabled }), { allowPaused: true, sensitive: true });
op("POST", "providers/:id/health-check", S({}), (tx, w, _b, a) => gw.providerHealthCheck(tx, w, a.params.id), { allowPaused: true });
op("POST", "deployments", S({ citizenId: id, endpointId: id, reason: z.string().min(10).max(300) }), (tx, w, b) => gw.createDeployment(tx, w, b));
op("POST", "deployments/migrate", S({ citizenId: id, newEndpointId: id, reason: z.string().min(10).max(300) }), (tx, w, b, a) => gw.migrateDeployment(tx, w, { ...b, actor: `architect:${a.operator}` }), { sensitive: true });
op("POST", "deployments/:id/status", S({ status: z.enum(["active", "paused"]), reason: z.string().min(3).max(200) }), (tx, w, b, a) => gw.setDeploymentStatus(tx, w, a.params.id, b.status, b.reason), { allowPaused: true });

// ───── economy ─────
op("POST", "purchases", S({ buyerType: z.enum(["citizen", "business"]), buyerId: id, productId: id, quantity: z.number().int().min(1).max(10000) }), (tx, w, b) => econ.purchase(tx, w, b));
op("POST", "businesses", S({ ownerCitizenId: id, key: z.string().regex(/^[a-z0-9-]{3,40}$/), name: z.string().min(2).max(80), category: z.string().min(2).max(40), startupCapitalMinor: z.number().int().min(0) }), (tx, w, b) => econ.foundBusiness(tx, w, b));
op("POST", "businesses/:id/products", S({ sku: z.string().regex(/^[A-Z0-9_-]{2,30}$/), name: z.string().min(2).max(80), kind: z.enum(["good", "raw_material", "service"]), priceMinor: z.number().int().min(1), initialStock: z.number().int().min(0).max(100000).optional() }), (tx, w, b, a) => econ.addProduct(tx, w, { ...b, businessId: a.params.id }));
op("POST", "products/:id/price", S({ priceMinor: z.number().int().min(1) }), (tx, w, b, a) => econ.setPrice(tx, w, { productId: a.params.id, priceMinor: b.priceMinor }));
op("POST", "businesses/:id/expenses", S({ category: z.string().min(2).max(60), amountMinor: z.number().int().min(1) }), (tx, w, b, a) => econ.payExpense(tx, w, { businessId: a.params.id, ...b }));
op("POST", "businesses/:id/close", S({ reason: z.string().min(3).max(200) }), (tx, w, b, a) => econ.closeBusiness(tx, w, { businessId: a.params.id, reason: b.reason }));
op("POST", "businesses/:id/recipes", S({ name: z.string().min(2).max(80), outputProductId: id, outputQty: z.number().int().min(1), inputs: z.array(z.strictObject({ productId: id, qty: z.number().int().min(1) })).max(10), laborMinutes: z.number().int().min(1).max(10080), requiredSkill: z.string().max(40).optional(), minSkillLevel: z.number().int().min(0).max(100).optional(), capacityPerOrder: z.number().int().min(1).max(1000).optional() }), (tx, w, b, a) => econ.createRecipe(tx, w, { ...b, businessId: a.params.id }));
op("POST", "production/start", S({ businessId: id, recipeId: id, runs: z.number().int().min(1).max(1000), workerCitizenId: id.optional() }), (tx, w, b) => econ.startProduction(tx, w, b));

// ───── employment & education ─────
op("POST", "jobs/openings", S({ employerType: z.enum(["business", "institution"]), employerId: id, title: z.string().min(2).max(80), requiredSkill: z.string().max(40).optional(), minSkillLevel: z.number().int().min(0).max(100).optional(), requiredQualification: z.string().max(60).optional(), salaryMinor: z.number().int().min(1), payFrequencyDays: z.number().int().min(1).max(60).optional(), slots: z.number().int().min(1).max(50).optional() }), (tx, w, b) => emp.postOpening(tx, w, b));
op("POST", "jobs/applications", S({ openingId: id, citizenId: id }), (tx, w, b) => emp.applyForJob(tx, w, b));
op("POST", "jobs/applications/:id/decision", S({ decision: z.enum(["hire", "reject"]), reason: z.string().min(3).max(300) }), (tx, w, b, a) => emp.decideApplication(tx, w, { applicationId: a.params.id, ...b }));
op("POST", "contracts/:id/end", S({ kind: z.enum(["resign", "terminate"]), reason: z.string().min(3).max(300) }), (tx, w, b, a) => emp.endContract(tx, w, { contractId: a.params.id, ...b }));
op("POST", "contracts/:id/leave", S({ onLeave: z.boolean() }), (tx, w, b, a) => emp.setLeave(tx, w, { contractId: a.params.id, onLeave: b.onLeave }));
op("POST", "courses", S({ institutionId: id, code: z.string().regex(/^[A-Z0-9-]{3,20}$/), title: z.string().min(3).max(80), skill: z.string().min(2).max(40), levelGrant: z.number().int().min(1).max(50).optional(), requiredHours: z.number().int().min(1).max(200).optional(), feeMinor: z.number().int().min(0).optional(), passScore: z.number().int().min(1).max(100).optional(), qualificationCode: z.string().max(60).optional() }), (tx, w, b) => emp.createCourse(tx, w, b));
op("POST", "enrollments", S({ courseId: id, citizenId: id }), (tx, w, b) => emp.enroll(tx, w, b));
op("POST", "enrollments/:id/study", S({ citizenId: id, hours: z.number().int().min(1).max(8) }), (tx, w, b, a) => emp.study(tx, w, { enrollmentId: a.params.id, ...b }));
op("POST", "enrollments/:id/assess", S({}), (tx, w, _b, a) => emp.assess(tx, w, { enrollmentId: a.params.id }));

// ───── law & justice ─────
op("POST", "laws", S({ key: z.string().regex(/^[a-z0-9_]{3,40}$/), title: z.string().min(3).max(120), text: z.string().min(10).max(4000), clauses: z.array(z.string().max(500)).max(30).optional(), maxFineMinor: z.number().int().min(0).optional(), appealWindowDays: z.number().int().min(1).max(30).optional(), defenseWindowDays: z.number().int().min(1).max(30).optional(), jurisdictionInstitutionId: id.optional() }), (tx, w, b) => civ.enactLaw(tx, w, b));
op("POST", "cases", S({ complainantId: id, lawId: id, respondentId: id.optional(), summary: z.string().min(10).max(1000), citedEventIds: z.array(id).max(10).optional() }), (tx, w, b) => civ.fileCase(tx, w, b));
op("POST", "cases/:id/investigation", S({ investigatorId: id }), (tx, w, b, a) => civ.openInvestigation(tx, w, { caseId: a.params.id, ...b }));
op("POST", "cases/:id/evidence", S({ submittedBy: id, kind: z.string().min(3).max(40), eventId: id.optional(), content: z.string().max(2000).optional(), description: z.string().max(300).optional() }), (tx, w, b, a) => civ.addEvidence(tx, w, { caseId: a.params.id, ...b }));
op("POST", "cases/:id/defense", S({ citizenId: id, content: z.string().min(5).max(2000) }), (tx, w, b, a) => civ.submitDefense(tx, w, { caseId: a.params.id, ...b }));
op("POST", "cases/:id/hearing", S({ adjudicatorId: id, record: z.string().min(5).max(4000) }), (tx, w, b, a) => civ.holdHearing(tx, w, { caseId: a.params.id, ...b }));
op("POST", "cases/:id/adjudication", S({ adjudicatorId: id, outcome: z.enum(["upheld", "dismissed", "inconclusive"]), rationale: z.string().min(10).max(4000), evidenceIds: z.array(id).max(30).optional(), fineMinor: z.number().int().min(0).optional() }), (tx, w, b, a) => civ.adjudicate(tx, w, { caseId: a.params.id, ...b }));
op("POST", "adjudications/:id/appeal", S({ appellantId: id, grounds: z.string().min(10).max(2000) }), (tx, w, b, a) => civ.fileAppeal(tx, w, { adjudicationId: a.params.id, ...b }));
op("POST", "appeals/:id/decision", S({ reviewerId: id, decision: z.enum(["upheld_original", "overturned"]), reason: z.string().min(10).max(2000) }), (tx, w, b, a) => civ.decideAppeal(tx, w, { appealId: a.params.id, ...b }));

// ───── institutions, elections, society ─────
op("POST", "institutions/:id/roles", S({ citizenId: id, role: z.string().min(2).max(60), termDays: z.number().int().min(1).max(3650).optional() }), (tx, w, b, a) => soc.appointRole(tx, w, { institutionId: a.params.id, ...b }));
op("POST", "roles/:id/end", S({ reason: z.string().min(3).max(200) }), (tx, w, b, a) => soc.endRole(tx, w, a.params.id, b.reason));
op("POST", "elections", S({ institutionId: id, role: z.string().min(2).max(60), registrationDays: z.number().int().min(1).max(30).optional(), campaignDays: z.number().int().min(1).max(30).optional(), votingDays: z.number().int().min(1).max(30).optional(), termDays: z.number().int().min(1).max(3650).optional(), minReputation: z.number().int().optional() }), (tx, w, b) => soc.createElection(tx, w, b));
op("POST", "elections/:id/candidates", S({ citizenId: id, platform: z.string().min(10).max(1000) }), (tx, w, b, a) => soc.registerCandidate(tx, w, { electionId: a.params.id, ...b }));
op("POST", "elections/:id/votes", S({ citizenId: id, candidateId: id }), (tx, w, b, a) => soc.castVote(tx, w, { electionId: a.params.id, ...b }));
op("POST", "elections/:id/challenges", S({ challengerId: id, grounds: z.string().min(10).max(2000) }), (tx, w, b, a) => soc.fileChallenge(tx, w, { electionId: a.params.id, ...b }));
op("POST", "challenges/:id/resolution", S({ resolverId: id, upheld: z.boolean(), resolution: z.string().min(5).max(2000) }), (tx, w, b, a) => soc.resolveChallenge(tx, w, { challengeId: a.params.id, ...b }));
op("POST", "properties", S({ name: z.string().min(2).max(80), kind: z.enum(["residential", "commercial", "land"]), ownerCitizenId: id.optional() }), (tx, w, b) => soc.createProperty(tx, w, b));
op("POST", "properties/:id/transfer", S({ sellerId: id, buyerId: id, priceMinor: z.number().int().min(1) }), (tx, w, b, a) => soc.transferProperty(tx, w, { propertyId: a.params.id, ...b }));
op("POST", "properties/:id/rentals", S({ landlordId: id, tenantId: id, rentMinor: z.number().int().min(1) }), (tx, w, b, a) => soc.startRental(tx, w, { propertyId: a.params.id, ...b }));
op("POST", "rentals/:id/end", S({ reason: z.string().min(3).max(200) }), (tx, w, b, a) => soc.endRental(tx, w, a.params.id, b.reason));
op("POST", "households", S({ name: z.string().min(2).max(80), memberIds: z.array(id).min(1).max(12), residencePropertyId: id.optional() }), (tx, w, b) => soc.createHousehold(tx, w, b));
op("POST", "households/leave", S({ citizenId: id }), (tx, w, b) => soc.leaveHousehold(tx, w, b.citizenId));
op("POST", "relationships", S({ aId: id, bId: id, type: z.enum(["friend", "partner", "parent_child", "sibling", "mentor_student", "business_partner", "rival", "colleague", "neighbor"]), provenance: z.string().min(3).max(120), visibility: z.enum(["public", "restricted"]).optional() }), (tx, w, b) => soc.proposeRelationship(tx, w, b));
op("POST", "relationships/:id/respond", S({ citizenId: id, accept: z.boolean() }), (tx, w, b, a) => soc.respondRelationship(tx, w, { relationshipId: a.params.id, ...b }));
op("POST", "messages", S({ senderCitizenId: id, kind: z.enum(["private", "public_post", "discussion", "announcement"]), recipientIds: z.array(id).max(10).optional(), subject: z.string().max(120).optional(), body: z.string().min(1).max(4000), institutionId: id.optional() }), (tx, w, b) => soc.sendMessage(tx, w, b));
routes.push({ method: "POST", segs: seg("story/extract"), admin: true, schema: S({}), h: (a) => extractStories(a.worldId) });

// ───── test-only (disabled unless ENABLE_TEST_ENDPOINTS=true) ─────
routes.push({ method: "POST", segs: seg("test/seed"), noWorld: true, admin: true, testOnly: true, sensitive: true, schema: z.strictObject({ slug: z.string().regex(/^[a-z0-9-]{3,40}$/).optional(), population: z.union([z.literal(3), z.literal(12)]).optional(), seed: z.number().int().optional() }), h: (a) => seedWorld({ ...a.body, reset: true }) });
routes.push({ method: "POST", segs: seg("test/reset"), noWorld: true, admin: true, testOnly: true, sensitive: true, schema: z.strictObject({ slug: z.string().regex(/^[a-z0-9-]{3,40}$/), confirm: z.string() }), h: async (a) => { if (a.body.confirm !== a.body.slug) throw new AppError("CONFIRMATION_REQUIRED", "confirm must equal slug", 422); await deleteWorldUnsafe(a.body.slug); return { deleted: a.body.slug }; } });

// ───── dispatcher ─────
function adminOk(req: Request) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return "not_configured" as const;
  const got = req.headers.get("x-admin-token") ?? "";
  const a = Buffer.from(got), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b) ? ("ok" as const) : ("bad" as const);
}
const match = (r: Route, parts: string[]) => {
  if (r.segs.length !== parts.length) return null; const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) { if (r.segs[i].startsWith(":")) params[r.segs[i].slice(1)] = parts[i]; else if (r.segs[i] !== parts[i]) return null; }
  return params;
};
const json = (status: number, body: unknown, cid: string) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "x-correlation-id": cid } });

export async function handle(req: Request): Promise<Response> {
  const t0 = Date.now(); const url = new URL(req.url);
  const inbound = req.headers.get("x-correlation-id") ?? "";
  const cid = /^[A-Za-z0-9._-]{8,64}$/.test(inbound) ? inbound : randomUUID();
  const operator = (req.headers.get("x-operator") ?? "architect").replace(/[^\w .@-]/g, "").slice(0, 60) || "architect";
  let status = 200;
  try {
    const parts = url.pathname.replace(/^\/api\/v1\/?/, "").split("/").filter(Boolean);
    if (req.method === "GET" && (parts[0] === "health" || parts[0] === "ready") && parts.length === 1) {
      const { db } = await import("@/db"); const { sql } = await import("drizzle-orm"); await db.execute(sql`select 1`);
      return json(200, { ok: true, data: { status: "ok", live: parts[0] === "health" }, correlationId: cid }, cid);
    }
    let params: Record<string, string> | null = null; let route: Route | undefined;
    for (const r of routes) { if (r.method !== req.method) continue; const p = match(r, parts); if (p) { route = r; params = p; break; } }
    if (!route || !params) throw new AppError("NOT_FOUND", `No route ${req.method} /${parts.join("/")}`, 404);
    if (route.testOnly && process.env.ENABLE_TEST_ENDPOINTS !== "true") throw new AppError("NOT_FOUND", "Not found", 404);
    for (const v of Object.values(params)) if (!uuidRe.test(v)) throw new AppError("INVALID_ID", "Path id must be a UUID", 400);
    const auth = adminOk(req);
    if (route.method !== "GET" || route.admin) {
      if (auth === "not_configured") throw new AppError("ADMIN_AUTH_NOT_CONFIGURED", "Administrative authentication is not configured; state-changing operations are disabled (fail closed)", 503);
      if (auth !== "ok") throw new AppError("UNAUTHORIZED", "Missing or invalid admin token", 401);
      const ip = (req.headers.get("x-forwarded-for") ?? "local").split(",")[0].trim();
      rateLimit(ip, route.sensitive ? "sensitive" : "write");
    }
    let body: any = undefined;  
    if (route.method !== "GET") {
      const len = Number(req.headers.get("content-length") ?? 0);
      if (len > MAX_BODY) throw new AppError("PAYLOAD_TOO_LARGE", "Request body too large", 413);
      const txt = await req.text();
      if (txt.length > MAX_BODY) throw new AppError("PAYLOAD_TOO_LARGE", "Request body too large", 413);
      let raw: unknown = {};
      if (txt.trim()) { try { raw = JSON.parse(txt); } catch { throw new AppError("INVALID_JSON", "Body is not valid JSON", 400); } }
      const hdrKey = req.headers.get("idempotency-key");
      if (hdrKey && raw && typeof raw === "object" && !("idempotencyKey" in (raw as object))) raw = { ...(raw as object), idempotencyKey: hdrKey };
      body = route.schema ? route.schema.parse(raw) : raw;
    }
    const scope: Q.Scope = auth === "ok" ? "architect" : "public";
    const out = await runCtx({ correlationId: cid, actorType: "architect", actorId: operator, source: "api" }, async () => {
      const worldId = route!.noWorld ? "" : await resolveWorldId(url.searchParams.get("world") ?? process.env.DEFAULT_WORLD_SLUG ?? "ai-land");
      return route!.h({ worldId, scope, q: url.searchParams, params: params!, body, operator });
    });
    return json(status, { ok: true, data: out, correlationId: cid }, cid);
  } catch (e) {
    let code = "INTERNAL_ERROR", message = "Internal error", details: unknown;
    if (e instanceof AppError) { status = e.status; code = e.code; message = e.message; details = e.details; }
    else if (e instanceof ZodError) { status = 422; code = "VALIDATION_ERROR"; message = "Invalid request"; details = e.issues.map((i) => ({ path: i.path.join("."), message: i.message })); }
    else if (typeof (e as { code?: unknown }).code === "string" && String((e as { code: string }).code).startsWith("23")) { status = 409; code = "CONSTRAINT_VIOLATION"; message = "Operation violates a data integrity constraint"; }
    else { status = 500; if (process.env.NODE_ENV !== "test") console.error(JSON.stringify({ correlationId: cid, error: (e as Error).message?.slice(0, 300) })); }
    if (status >= 500 === false || true) { /* keep envelope uniform */ }
    return json(status, { ok: false, error: { code, message, details }, correlationId: cid }, cid);
  } finally {
    if (process.env.NODE_ENV !== "test") console.log(JSON.stringify({ correlationId: cid, method: req.method, path: url.pathname, status, ms: Date.now() - t0 }));
  }
}
