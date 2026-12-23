// Citizen runtime: goals, observation, strict action protocol, proposal pipeline, bounded autonomy.
// Pipeline: raw model output (stored verbatim) → strict schema → identity → permissions → world rules → atomic commit → feedback.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import * as s from "@/db/schema";
import { AppError, ctx, emit, mutate, requireCitizen, runCtx, type Tx, type W } from "./core";
import { purchase, walletOf } from "./economy";
import { applyForJob, endContract, enroll, study } from "./employment";
import { fileCase, submitDefense } from "./civic";
import { castVote, proposeRelationship, registerCandidate, respondRelationship, sendMessage } from "./society";
import { remember, retrieveMemories } from "./memory";
import { invokeForCitizen, type InvokeOpts } from "./gateway";

const id = z.string().uuid();
// Closed schemas: unknown fields (price, balance, ownership, penalty, vote count...) are REJECTED, not stripped.
export const ActionSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("noop"), reason: z.string().max(300).optional() }),
  z.strictObject({ type: z.literal("set_goal"), title: z.string().min(3).max(200), kind: z.string().max(40).optional(), priority: z.number().int().min(1).max(5).optional(), dependsOn: z.array(id).max(5).optional() }),
  z.strictObject({ type: z.literal("update_goal"), goalId: id, status: z.enum(["active", "blocked", "completed", "abandoned"]).optional(), progress: z.number().int().min(0).max(100).optional(), evidenceEventIds: z.array(id).max(10).optional(), note: z.string().max(300).optional() }),
  z.strictObject({ type: z.literal("purchase"), productId: id, quantity: z.number().int().min(1).max(1000) }),
  z.strictObject({ type: z.literal("apply_job"), openingId: id }),
  z.strictObject({ type: z.literal("resign"), contractId: id, reason: z.string().min(3).max(300) }),
  z.strictObject({ type: z.literal("enroll_course"), courseId: id }),
  z.strictObject({ type: z.literal("study"), enrollmentId: id, hours: z.number().int().min(1).max(8) }),
  z.strictObject({ type: z.literal("send_message"), kind: z.enum(["private", "public_post", "discussion"]), recipientIds: z.array(id).max(10).optional(), subject: z.string().max(120).optional(), body: z.string().min(1).max(2000) }),
  z.strictObject({ type: z.literal("file_complaint"), lawId: id, respondentId: id.optional(), summary: z.string().min(10).max(1000), citedEventIds: z.array(id).max(10).optional() }),
  z.strictObject({ type: z.literal("submit_defense"), caseId: id, content: z.string().min(5).max(2000) }),
  z.strictObject({ type: z.literal("register_candidate"), electionId: id, platform: z.string().min(10).max(1000) }),
  z.strictObject({ type: z.literal("cast_vote"), electionId: id, candidateId: id }),
  z.strictObject({ type: z.literal("remember_fact"), content: z.string().min(3).max(500) }),
  z.strictObject({ type: z.literal("propose_relationship"), otherCitizenId: id, relType: z.enum(["friend", "partner", "mentor_student", "business_partner", "rival", "colleague", "neighbor"]) }),
  z.strictObject({ type: z.literal("respond_relationship"), relationshipId: id, accept: z.boolean() }),
]);
export type Action = z.infer<typeof ActionSchema>;
export const ACTION_TYPES = ActionSchema.options.map((o) => o.shape.type.value);
/** Low-risk actions eligible for limited-autonomy auto-execution. Everything else always needs operator approval. */
export const AUTONOMOUS_WHITELIST = ["noop", "set_goal", "update_goal", "send_message", "apply_job", "enroll_course", "study", "remember_fact", "purchase", "submit_defense"];

export function parseAction(raw: string): { ok: true; action: Action } | { ok: false; error: string } {
  const t = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  let j: unknown;
  try { j = JSON.parse(t); } catch { return { ok: false, error: "output is not valid JSON" }; }
  const r = ActionSchema.safeParse(j);
  return r.success ? { ok: true, action: r.data } : { ok: false, error: r.error.issues.map((x) => `${x.path.join(".") || "(root)"}: ${x.message}`).join("; ").slice(0, 500) };
}

// ───────── goals ─────────
const GOAL_FLOW: Record<string, string[]> = { proposed: ["active", "abandoned"], active: ["blocked", "completed", "abandoned"], blocked: ["active", "abandoned"], completed: [], abandoned: [] };
export async function createGoal(tx: Tx, w: W, i: { citizenId: string; title: string; kind?: string; priority?: number; dependsOn?: string[]; deadlineAt?: Date; source?: string }) {
  await requireCitizen(tx, w.id, i.citizenId);
  const deps = i.dependsOn ?? [];
  if (deps.length) {
    const found = await tx.select({ id: s.citizenGoals.id }).from(s.citizenGoals).where(and(eq(s.citizenGoals.citizenId, i.citizenId), inArray(s.citizenGoals.id, deps)));
    if (found.length !== new Set(deps).size) throw new AppError("INVALID_DEPENDENCY", "Dependencies must be your own existing goals", 422);
  }
  const [g] = await tx.insert(s.citizenGoals).values({ worldId: w.id, citizenId: i.citizenId, title: i.title, kind: i.kind ?? "general", priority: i.priority ?? 3, dependsOn: deps, deadlineAt: i.deadlineAt, createdSimAt: w.simulatedAt, revisions: [{ at: w.simulatedAt.toISOString(), action: "created", source: i.source ?? "citizen" }] }).returning();
  const ev = await emit(tx, w, { type: "goal.created", visibility: "restricted", actorType: "citizen", actorId: i.citizenId, payload: { goalId: g.id, title: i.title } });
  return { goalId: g.id, eventId: ev.id };
}
export async function updateGoal(tx: Tx, w: W, i: { citizenId: string; goalId: string; status?: string; progress?: number; evidenceEventIds?: string[]; note?: string }) {
  const [g] = await tx.select().from(s.citizenGoals).where(and(eq(s.citizenGoals.id, i.goalId), eq(s.citizenGoals.citizenId, i.citizenId))).for("update");
  if (!g) throw new AppError("GOAL_NOT_FOUND", "Goal not found for this citizen", 404);
  const patch: Partial<typeof s.citizenGoals.$inferInsert> = {};
  if (i.status && i.status !== g.status) {
    if (!GOAL_FLOW[g.status].includes(i.status)) throw new AppError("INVALID_TRANSITION", `Goal cannot go from ${g.status} to ${i.status}`, 409);
    if (i.status === "completed") {
      const evIds = i.evidenceEventIds ?? [];
      if (!evIds.length) throw new AppError("EVIDENCE_REQUIRED", "Completing a goal requires canonical event evidence", 422);
      const found = await tx.select().from(s.events).where(and(eq(s.events.worldId, w.id), inArray(s.events.id, evIds)));
      if (found.length !== new Set(evIds).size || found.some((e) => e.visibility === "private" && e.actorId !== i.citizenId)) throw new AppError("EVIDENCE_INVALID", "Evidence events must exist and be visible to the citizen", 422);
      if (g.dependsOn.length) {
        const open = await tx.select({ id: s.citizenGoals.id }).from(s.citizenGoals).where(and(inArray(s.citizenGoals.id, g.dependsOn), sql`${s.citizenGoals.status} <> 'completed'`));
        if (open.length) throw new AppError("DEPENDENCY_OPEN", "Dependent goals are not completed", 409);
      }
      patch.completionEvidence = { eventIds: evIds }; patch.progress = 100;
    }
    patch.status = i.status;
  }
  if (i.progress !== undefined && i.status !== "completed") patch.progress = i.progress;
  await tx.update(s.citizenGoals).set({ ...patch, revisions: sql`${s.citizenGoals.revisions} || ${JSON.stringify([{ at: w.simulatedAt.toISOString(), action: "updated", change: { status: i.status, progress: i.progress }, note: i.note }])}::jsonb` }).where(eq(s.citizenGoals.id, g.id));
  const ev = await emit(tx, w, { type: "goal.updated", visibility: "restricted", actorType: "citizen", actorId: i.citizenId, payload: { goalId: g.id, status: patch.status ?? g.status, progress: patch.progress ?? g.progress } });
  return { goalId: g.id, status: patch.status ?? g.status, eventId: ev.id };
}

// ───────── observation (authorized data only) ─────────
export async function buildObservation(q: typeof db | Tx, worldId: string, citizenId: string) {
  const [w] = await q.select().from(s.worlds).where(eq(s.worlds.id, worldId));
  const [c] = await q.select().from(s.citizens).where(eq(s.citizens.id, citizenId));
  const [wal] = await q.select().from(s.wallets).where(and(eq(s.wallets.ownerType, "citizen"), eq(s.wallets.ownerId, citizenId), eq(s.wallets.worldId, worldId)));
  const [skills, quals, goals, contracts, openings, prods, evs, msgs, myCases, elections, enrolls, mems] = await Promise.all([
    q.select().from(s.citizenSkills).where(eq(s.citizenSkills.citizenId, citizenId)),
    q.select().from(s.qualifications).where(and(eq(s.qualifications.citizenId, citizenId), eq(s.qualifications.revoked, false))),
    q.select().from(s.citizenGoals).where(and(eq(s.citizenGoals.citizenId, citizenId), inArray(s.citizenGoals.status, ["active", "blocked", "proposed"]))).limit(10),
    q.select().from(s.employmentContracts).where(and(eq(s.employmentContracts.citizenId, citizenId), inArray(s.employmentContracts.status, ["active", "on_leave"]))),
    q.select().from(s.jobOpenings).where(and(eq(s.jobOpenings.worldId, worldId), eq(s.jobOpenings.status, "open"))).limit(5),
    q.select().from(s.products).where(and(eq(s.products.worldId, worldId), eq(s.products.active, true))).limit(8),
    q.select({ seq: s.events.seq, type: s.events.type, id: s.events.id }).from(s.events).where(and(eq(s.events.worldId, worldId), eq(s.events.visibility, "public"))).orderBy(desc(s.events.seq)).limit(10),
    q.select().from(s.messages).where(and(eq(s.messages.worldId, worldId), eq(s.messages.kind, "private"), sql`${citizenId}::uuid = any(${s.messages.recipientIds})`)).orderBy(desc(s.messages.simulatedAt)).limit(5),
    q.select({ id: s.cases.id, caseNo: s.cases.caseNo, status: s.cases.status, complainantId: s.cases.complainantId, respondentId: s.cases.respondentId, defenseDueAt: s.cases.defenseDueAt }).from(s.cases).where(and(eq(s.cases.worldId, worldId), sql`(${s.cases.complainantId} = ${citizenId} or ${s.cases.respondentId} = ${citizenId}) and ${s.cases.status} <> 'closed'`)),
    q.select({ id: s.elections.id, role: s.elections.role, status: s.elections.status }).from(s.elections).where(and(eq(s.elections.worldId, worldId), inArray(s.elections.status, ["registration", "campaign", "voting"]))),
    q.select().from(s.enrollments).where(and(eq(s.enrollments.citizenId, citizenId), eq(s.enrollments.status, "enrolled"))),
    retrieveMemories(q, citizenId, 8),
  ]);
  const stock = await q.select().from(s.inventory).where(and(eq(s.inventory.worldId, worldId), eq(s.inventory.ownerType, "business")));
  return {
    simulatedAt: w.simulatedAt.toISOString(), tickNo: w.tickNo, you: { id: c.id, name: c.name, activity: c.activity, reputation: c.reputation },
    balanceMinor: wal?.balanceMinor ?? 0, skills: skills.map((x) => ({ skill: x.skill, level: x.level })), qualifications: quals.map((x) => x.code),
    goals: goals.map((g) => ({ id: g.id, title: g.title, status: g.status, progress: g.progress })),
    employment: contracts.map((k) => ({ contractId: k.id, title: k.title, salaryMinor: k.salaryMinor, nextPayAt: k.nextPayAt.toISOString() })),
    openJobs: openings.map((o) => ({ openingId: o.id, title: o.title, salaryMinor: o.salaryMinor, requiredSkill: o.requiredSkill, minSkillLevel: o.minSkillLevel, requiredQualification: o.requiredQualification })),
    market: prods.map((p) => ({ productId: p.id, name: p.name, priceMinor: p.priceMinor, stock: p.kind === "service" ? null : stock.find((x) => x.productId === p.id && x.ownerId === p.businessId)?.quantity ?? 0 })),
    recentPublicEvents: evs.map((e) => ({ seq: e.seq, type: e.type, eventId: e.id })),
    privateMessagesToYou: msgs.map((m) => ({ from: m.senderId, body: m.body.slice(0, 300) })),
    yourOpenCases: myCases, openElections: elections, enrollments: enrolls.map((e) => ({ enrollmentId: e.id, courseId: e.courseId, studyHours: e.studyHours })),
    memories: mems.map((m) => ({ kind: m.kind, text: m.content, confidence: m.confidence, source: m.source })),
  };
}
export function buildPrompt(name: string, obs: unknown) {
  const system = `You are ${name}, a citizen of a simulated digital world. Reply with EXACTLY ONE JSON object and nothing else.
Allowed "type" values: ${ACTION_TYPES.join(", ")}.
You can only PROPOSE actions. The world engine decides. Never include price, balance, ownership, vote counts, penalties or evidence truth fields: such fields cause rejection.
Your private reasoning is never evidence. Use only ids that appear in the observation.`;
  return { system, prompt: `OBSERVATION:\n${JSON.stringify(obs)}\n\nChoose one action.` };
}

// ───────── proposals ─────────
export async function createProposal(worldId: string, i: { citizenId: string; rawOutput: string; source: "operator_manual" | "model_gateway" | "scripted_test"; deploymentId?: string }) {
  return mutate(worldId, { allowPaused: true }, async (tx, w) => {
    const c = await requireCitizen(tx, w.id, i.citizenId);
    if (!c.enabled) throw new AppError("CITIZEN_DISABLED", "Citizen is disabled by the operator", 409);
    if (i.rawOutput.length > 20000) throw new AppError("PAYLOAD_TOO_LARGE", "Raw output too large", 413);
    const p = parseAction(i.rawOutput);
    const [row] = await tx.insert(s.actionProposals).values({ worldId: w.id, citizenId: c.id, deploymentId: i.deploymentId, source: i.source, rawOutput: i.rawOutput, parsed: p.ok ? p.action : null, actionType: p.ok ? p.action.type : null, status: p.ok ? "pending_review" : "rejected_schema", schemaError: p.ok ? null : p.error, correlationId: ctx().correlationId }).returning();
    await emit(tx, w, { type: p.ok ? "proposal.recorded" : "proposal.rejected_schema", visibility: "restricted", actorType: "citizen", actorId: c.id, payload: { proposalId: row.id, source: i.source, actionType: row.actionType, schemaError: row.schemaError } });
    return { proposalId: row.id, status: row.status, actionType: row.actionType, schemaError: row.schemaError };
  });
}

export async function executeAction(tx: Tx, w: W, c: typeof s.citizens.$inferSelect, a: Action): Promise<{ summary: string; eventId?: string }> {
  switch (a.type) {
    case "noop": return { summary: "No action taken." };
    case "set_goal": { const r = await createGoal(tx, w, { citizenId: c.id, title: a.title, kind: a.kind, priority: a.priority, dependsOn: a.dependsOn }); return { summary: `Goal created`, eventId: r.eventId }; }
    case "update_goal": { const r = await updateGoal(tx, w, { citizenId: c.id, goalId: a.goalId, status: a.status, progress: a.progress, evidenceEventIds: a.evidenceEventIds, note: a.note }); return { summary: `Goal now ${r.status}`, eventId: r.eventId }; }
    case "purchase": { const r = await purchase(tx, w, { buyerType: "citizen", buyerId: c.id, productId: a.productId, quantity: a.quantity }); return { summary: `Purchased for ${r.totalMinor} (server price ${r.unitPriceMinor} each)`, eventId: r.eventId }; }
    case "apply_job": { const r = await applyForJob(tx, w, { openingId: a.openingId, citizenId: c.id }); return { summary: `Applied; assessment ${r.assessmentScore}`, eventId: r.eventId }; }
    case "resign": { const r = await endContract(tx, w, { contractId: a.contractId, kind: "resign", reason: a.reason, actorCitizenId: c.id }); return { summary: "Resigned", eventId: r.eventId }; }
    case "enroll_course": { const r = await enroll(tx, w, { courseId: a.courseId, citizenId: c.id }); return { summary: "Enrolled", eventId: r.eventId }; }
    case "study": { const r = await study(tx, w, { enrollmentId: a.enrollmentId, citizenId: c.id, hours: a.hours }); return { summary: `Studied; total ${r.totalHours}h`, eventId: r.eventId }; }
    case "send_message": { const r = await sendMessage(tx, w, { senderCitizenId: c.id, kind: a.kind, recipientIds: a.recipientIds, subject: a.subject, body: a.body }); return { summary: "Message sent", eventId: r.eventId }; }
    case "file_complaint": { const r = await fileCase(tx, w, { complainantId: c.id, lawId: a.lawId, respondentId: a.respondentId, summary: a.summary, citedEventIds: a.citedEventIds }); return { summary: `Case ${r.caseNo} filed`, eventId: r.eventId }; }
    case "submit_defense": { const r = await submitDefense(tx, w, { caseId: a.caseId, citizenId: c.id, content: a.content }); return { summary: "Defense recorded", eventId: r.eventId }; }
    case "register_candidate": { const r = await registerCandidate(tx, w, { electionId: a.electionId, citizenId: c.id, platform: a.platform }); return { summary: "Registered as candidate", eventId: r.eventId }; }
    case "cast_vote": { const r = await castVote(tx, w, { electionId: a.electionId, citizenId: c.id, candidateId: a.candidateId }); return { summary: "Vote cast", eventId: r.eventId }; }
    case "remember_fact": { await remember(tx, w, c.id, { kind: "semantic", source: "model_claim", content: a.content, confidence: 40 }); return { summary: "Stored as an unverified claim (confidence capped)" }; }
    case "propose_relationship": { const r = await proposeRelationship(tx, w, { aId: c.id, bId: a.otherCitizenId, type: a.relType, provenance: "citizen_action" }); return { summary: `Relationship ${r.status}`, eventId: r.eventId }; }
    case "respond_relationship": { const r = await respondRelationship(tx, w, { relationshipId: a.relationshipId, citizenId: c.id, accept: a.accept }); return { summary: `Relationship ${r.status}`, eventId: r.eventId }; }
  }
}

async function executeProposal(tx: Tx, w: W, p: typeof s.actionProposals.$inferSelect, decidedBy: string, reason?: string) {
  const c = await requireCitizen(tx, w.id, p.citizenId);
  if (!c.enabled) throw new AppError("CITIZEN_DISABLED", "Citizen is disabled", 409);
  if (p.source === "model_gateway") {
    const [dep] = await tx.select().from(s.citizenDeployments).where(and(eq(s.citizenDeployments.citizenId, c.id), eq(s.citizenDeployments.status, "active")));
    if (!dep || dep.id !== p.deploymentId) throw new AppError("DEPLOYMENT_MISMATCH", "Proposal was produced by a deployment that is no longer the citizen's active deployment", 409);
  }
  const parsed = parseAction(JSON.stringify(p.parsed)); // re-validate at execution time
  if (!parsed.ok) throw new AppError("SCHEMA_INVALID", parsed.error, 422);
  let status = "executed", feedback: string, resultEventId: string | undefined;
  try {
    const r = await runCtx({ ...ctx(), actorType: "citizen", actorId: c.id, source: `proposal:${p.id}` }, () => tx.transaction((sp) => executeAction(sp, w, c, parsed.action)));
    feedback = r.summary; resultEventId = r.eventId;
  } catch (e) {
    if (!(e instanceof AppError)) throw e;
    status = "failed"; feedback = `${e.code}: ${e.message}`;
    await emit(tx, w, { type: "action.failed", visibility: "restricted", actorType: "citizen", actorId: c.id, payload: { proposalId: p.id, actionType: p.actionType, code: e.code } });
    await remember(tx, w, c.id, { content: `Your proposed action '${p.actionType}' was refused by the world: ${e.message}`, source: "observation" });
  }
  await tx.update(s.actionProposals).set({ status }).where(eq(s.actionProposals.id, p.id));
  await tx.insert(s.actionDecisions).values({ worldId: w.id, proposalId: p.id, decision: status === "executed" ? "approved" : "failed", decidedBy, reason, feedback, resultEventId });
  return { proposalId: p.id, status, feedback };
}

export async function decideProposal(tx: Tx, w: W, i: { proposalId: string; decision: "approve" | "reject"; decidedBy: string; reason?: string }) {
  const [p] = await tx.select().from(s.actionProposals).where(and(eq(s.actionProposals.id, i.proposalId), eq(s.actionProposals.worldId, w.id))).for("update");
  if (!p) throw new AppError("PROPOSAL_NOT_FOUND", "Proposal not found", 404);
  if (p.status !== "pending_review") throw new AppError("INVALID_TRANSITION", `Proposal is ${p.status}`, 409);
  if (i.decision === "reject") {
    await tx.update(s.actionProposals).set({ status: "rejected" }).where(eq(s.actionProposals.id, p.id));
    await tx.insert(s.actionDecisions).values({ worldId: w.id, proposalId: p.id, decision: "rejected", decidedBy: i.decidedBy, reason: i.reason, feedback: i.reason ?? "Rejected by operator" });
    await emit(tx, w, { type: "proposal.rejected", visibility: "restricted", payload: { proposalId: p.id } });
    return { proposalId: p.id, status: "rejected" };
  }
  if (w.status !== "running") throw new AppError("WORLD_PAUSED", "World is paused; actions cannot be executed", 409);
  return executeProposal(tx, w, p, i.decidedBy, i.reason);
}

/** Tick phase: limited-autonomy execution of whitelisted pending model proposals, strictly bounded. */
export async function autonomousExecution(tx: Tx, w: W, limits: { maxActions: number; perCitizen: number }) {
  if (!w.autonomyEnabled) return { executed: 0, skipped: "autonomy disabled" };
  const pend = await tx.select({ p: s.actionProposals }).from(s.actionProposals).innerJoin(s.citizens, eq(s.citizens.id, s.actionProposals.citizenId))
    .where(and(eq(s.actionProposals.worldId, w.id), eq(s.actionProposals.status, "pending_review"), eq(s.actionProposals.source, "model_gateway"), eq(s.citizens.autonomyMode, "limited_autonomous"), eq(s.citizens.enabled, true), eq(s.citizens.status, "active"), inArray(s.actionProposals.actionType, AUTONOMOUS_WHITELIST)))
    .orderBy(s.actionProposals.createdAt).limit(limits.maxActions * 3).for("update", { skipLocked: true });
  const per = new Map<string, number>(); let executed = 0, failed = 0;
  for (const { p } of pend) {
    if (executed + failed >= limits.maxActions) break;
    if ((per.get(p.citizenId) ?? 0) >= limits.perCitizen) continue;
    per.set(p.citizenId, (per.get(p.citizenId) ?? 0) + 1);
    try { const r = await tx.transaction((sp) => executeProposal(sp, w, p, "autonomy:limited", "limited autonomous execution")); r.status === "executed" ? executed++ : failed++; }
    catch (e) { if (!(e instanceof AppError)) throw e; failed++; }
  }
  return { executed, failed };
}

/** One model turn for one citizen (network call happens OUTSIDE any DB transaction / world lock). */
export async function citizenTurn(worldId: string, citizenId: string, opts: Pick<InvokeOpts, "fetchImpl" | "maxAttempts" | "timeoutMs"> = {}) {
  const obs = await buildObservation(db, worldId, citizenId);
  const { system, prompt } = buildPrompt(obs.you.name, obs);
  const out = await invokeForCitizen(worldId, citizenId, { system, prompt, ...opts });
  const proposal = await createProposal(worldId, { citizenId, rawOutput: out.text, source: "model_gateway", deploymentId: out.deploymentId });
  return { ...proposal, identity: out.identity, usage: { inputTokens: out.inputTokens, outputTokens: out.outputTokens, costMicros: out.costMicros } };
}
export { walletOf };
